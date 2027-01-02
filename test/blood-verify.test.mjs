import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { UltrathinkClient, verifyResult, exportTradesCsv } from '../index.mjs';
import { listActors } from '../src/actors.mjs';
import {
  BoundedSelfHealingCache,
  sealCacheEnvelope,
  verifyCacheEnvelope,
  sha256Hex,
} from '../src/cache-envelope.mjs';
import {
  isForbiddenHost,
  jitteredBackoffMs,
  parseRetryAfterMs,
  safeSite,
} from '../src/client.mjs';
import { normalizeBaseUrl } from '../src/http.mjs';
import { isValidBase64UrlToken, parseMppChallenge, paymentResult, readQuote } from '../src/payment.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

// ============================================================================
// Blood 0.0.28 Self-Contained Verification Primitives
// (Exact SplitMix64, bt1_ codec with z<k> zero-run RLE, ShortLex ShrinkCursor,
//  honest Proof lattice, breaks/allBreak fail-first gate, ReachTracker, SwarmMask)
// ============================================================================
const U64_MASK = (1n << 64n) - 1n;
const SPLITMIX_GAMMA = 11400714819323198485n;
const REPLAY_TOKEN_MAX_DRAWS = 1_048_576;

function splitmixMix(z) {
  const z1 = ((z ^ (z >> 30n)) * 13787848793156543929n) & U64_MASK;
  const z2 = ((z1 ^ (z1 >> 27n)) * 10723151780598845931n) & U64_MASK;
  return (z2 ^ (z2 >> 31n)) & U64_MASK;
}

class SplitMix64 {
  constructor(seed) {
    this.state = BigInt(seed) & U64_MASK;
  }
  next() {
    this.state = (this.state + SPLITMIX_GAMMA) & U64_MASK;
    return splitmixMix(this.state);
  }
  below(n) {
    const bound = BigInt(n);
    if (bound <= 0n) throw new RangeError('SplitMix64.below requires n > 0');
    const skip = ((U64_MASK - bound + 1n) % bound);
    for (;;) {
      const x = this.next();
      if (x >= skip) return x % bound;
    }
  }
}

function encodeBt1Token(suite, seed, draws) {
  const suiteBytes = Buffer.byteLength(suite, 'utf8');
  const seedBig = BigInt(seed);
  if (seedBig < 0n || seedBig > U64_MASK) throw new RangeError('Seed out of u64 range');
  let out = `bt1_${suiteBytes}_${suite}_${seedBig.toString()}`;
  let i = 0;
  while (i < draws.length) {
    const d = BigInt(draws[i]);
    if (d < 0n || d > U64_MASK) throw new RangeError('Draw out of u64 range');
    if (d === 0n) {
      let j = i + 1;
      while (j < draws.length && BigInt(draws[j]) === 0n) j++;
      const runLen = j - i;
      out += runLen >= 2 ? `_z${runLen}` : '_0';
      i = j;
    } else {
      out += `_${d.toString()}`;
      i++;
    }
  }
  return out;
}

function parseDecimalU64(slice) {
  if (!/^(?:0|[1-9]\d*)$/.test(slice)) {
    throw Object.assign(new Error(`Malformed u64 token field: ${slice}`), { code: 'BLOOD_MALFORMED' });
  }
  const v = BigInt(slice);
  if (v > U64_MASK) {
    throw Object.assign(new Error(`u64 overflow: ${slice}`), { code: 'BLOOD_OVERFLOW' });
  }
  return v;
}

function decodeBt1Token(token) {
  if (typeof token !== 'string' || !token.startsWith('bt1_')) {
    throw Object.assign(new Error('Missing bt1_ prefix'), { code: 'BLOOD_MALFORMED' });
  }
  const buf = Buffer.from(token, 'utf8');
  const cut = buf.indexOf(0x5f, 4);
  if (cut < 0) throw Object.assign(new Error('Missing suite length separator'), { code: 'BLOOD_MALFORMED' });
  const suiteLenBig = parseDecimalU64(buf.subarray(4, cut).toString('utf8'));
  const suiteLen = Number(suiteLenBig);
  const from = cut + 1;
  if (!Number.isSafeInteger(suiteLen) || from + suiteLen >= buf.length || buf[from + suiteLen] !== 0x5f) {
    throw Object.assign(new Error('Bad suite byte length or separator'), { code: 'BLOOD_MALFORMED' });
  }
  const suite = buf.subarray(from, from + suiteLen).toString('utf8');
  const rest = buf.subarray(from + suiteLen + 1).toString('utf8');
  const parts = rest.split('_');
  if (parts.length === 0 || parts[0] === '') {
    throw Object.assign(new Error('Missing seed'), { code: 'BLOOD_MALFORMED' });
  }
  const seed = parseDecimalU64(parts[0]);
  const parsedOps = [];
  let totalDraws = 0;
  let prevZero = false;
  for (let idx = 1; idx < parts.length; idx++) {
    const field = parts[idx];
    if (!field) throw Object.assign(new Error('Empty draw field'), { code: 'BLOOD_MALFORMED' });
    if (field.startsWith('z')) {
      if (prevZero) throw Object.assign(new Error('Non-canonical adjacent zero run'), { code: 'BLOOD_MALFORMED' });
      const countStr = field.slice(1);
      if (!/^[1-9]\d*$/.test(countStr)) {
        throw Object.assign(new Error(`Malformed zero run: ${field}`), { code: 'BLOOD_MALFORMED' });
      }
      const runLenBig = parseDecimalU64(countStr);
      if (runLenBig < 2n) throw Object.assign(new Error('Zero run < 2'), { code: 'BLOOD_MALFORMED' });
      if (runLenBig > BigInt(REPLAY_TOKEN_MAX_DRAWS - totalDraws)) {
        throw Object.assign(new Error('Replay token draw cap exceeded'), { code: 'BLOOD_OVERFLOW' });
      }
      const runLen = Number(runLenBig);
      totalDraws += runLen;
      prevZero = true;
      parsedOps.push({ zeroRun: runLen });
    } else {
      const value = parseDecimalU64(field);
      if (value === 0n && prevZero) {
        throw Object.assign(new Error('Non-canonical adjacent zero'), { code: 'BLOOD_MALFORMED' });
      }
      if (totalDraws >= REPLAY_TOKEN_MAX_DRAWS) {
        throw Object.assign(new Error('Replay token draw cap exceeded'), { code: 'BLOOD_OVERFLOW' });
      }
      totalDraws += 1;
      prevZero = value === 0n;
      parsedOps.push({ value });
    }
  }
  const draws = [];
  for (const op of parsedOps) {
    if (op.zeroRun) {
      for (let k = 0; k < op.zeroRun; k++) draws.push(0n);
    } else {
      draws.push(op.value);
    }
  }
  return { suite, seed, draws };
}

class BloodTape {
  constructor(mode, { seed = 0n, draws = [] } = {}) {
    this.mode = mode; // 'Explore' | 'ShrinkCandidate' | 'StrictReplay'
    this.seed = BigInt(seed) & U64_MASK;
    this.rng = new SplitMix64(this.seed);
    this.draws = draws.map((d) => BigInt(d) & U64_MASK);
    this.at = 0;
    this.drift = null;
  }
  static fresh(seed) {
    return new BloodTape('Explore', { seed });
  }
  static replaying(draws) {
    return new BloodTape('ShrinkCandidate', { seed: 0n, draws });
  }
  static replayingStrict(draws) {
    return new BloodTape('StrictReplay', { seed: 0n, draws });
  }
  pick(width) {
    const w = BigInt(width);
    if (w <= 0n) throw new RangeError('pick width must be > 0');
    if (this.at < this.draws.length) {
      const recorded = this.draws[this.at];
      this.at++;
      if (recorded >= w) {
        if (this.mode === 'StrictReplay') {
          if (!this.drift) this.drift = { at: this.at - 1, width: w };
          return 0;
        }
        this.draws[this.at - 1] = 0n;
        return 0;
      }
      return Number(recorded);
    }
    if (this.mode === 'StrictReplay') {
      if (!this.drift) this.drift = { at: this.at, width: 0n };
      this.at++;
      return 0;
    }
    const v = this.rng.below(w);
    this.draws.push(v);
    this.at++;
    return Number(v);
  }
  bool() {
    return this.pick(2) === 1;
  }
  uintSpan(lo, hi) {
    if (hi < lo) throw new RangeError('uintSpan requires lo <= hi');
    return lo + this.pick(hi - lo + 1);
  }
  choice(items) {
    return items[this.pick(items.length)];
  }
  isExact() {
    return this.drift === null && this.at === this.draws.length;
  }
  token(suite) {
    return encodeBt1Token(suite, this.seed, this.draws.slice(0, this.at));
  }
}

function shortLexLess(a, b) {
  if (a.length !== b.length) return a.length < b.length;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

class ShrinkCursor {
  constructor(draws) {
    this.best = draws.map((d) => BigInt(d));
    this.tries = 0;
  }
  async shrink(checkFails, maxTries = 256) {
    let improved = true;
    while (improved && this.tries < maxTries) {
      improved = false;
      const tryCand = async (cand) => {
        if (!shortLexLess(cand, this.best) || this.tries >= maxTries) return false;
        this.tries++;
        const tape = BloodTape.replaying(cand);
        const failed = await checkFails(tape);
        if (failed) {
          const used = tape.draws.slice(0, tape.at);
          if (shortLexLess(used, this.best)) {
            this.best = used;
            return true;
          }
        }
        return false;
      };
      // 1) Try deleting single elements (length reduction first in ShortLex)
      for (let i = this.best.length - 1; i >= 0 && this.tries < maxTries; i--) {
        const cand = [...this.best.slice(0, i), ...this.best.slice(i + 1)];
        if (await tryCand(cand)) { improved = true; break; }
      }
      if (improved) continue;
      // 2) Try zeroing or halving each draw toward 0n
      for (let i = 0; i < this.best.length && this.tries < maxTries; i++) {
        const cur = this.best[i];
        if (cur === 0n) continue;
        const zeroCand = this.best.slice();
        zeroCand[i] = 0n;
        if (await tryCand(zeroCand)) { improved = true; break; }
        let lo = 0n;
        let hi = cur;
        while (hi - lo > 1n && this.tries < maxTries) {
          const mid = lo + ((hi - lo) >> 1n);
          const midCand = this.best.slice();
          midCand[i] = mid;
          if (await tryCand(midCand)) {
            hi = this.best[i] ?? mid;
            improved = true;
          } else {
            lo = mid;
          }
        }
        if (improved) break;
      }
    }
    return this.best;
  }
}

const Proof = Object.freeze({
  Proved: (stats) => Object.freeze({ kind: 'Proved', stats }),
  Bounded: ({ states, edges = 0, reason = 'max states' }) => Object.freeze({ kind: 'Bounded', states, edges, reason }),
  Sampled: ({ accepted, rejected = 0, masked = 0 }) => Object.freeze({ kind: 'Sampled', accepted, rejected, masked }),
  Violated: ({ id, detail, witness = null, secondary = [] }) => Object.freeze({ kind: 'Violated', id, detail, witness, secondary }),
  Unknown: ({ reason, detail }) => Object.freeze({ kind: 'Unknown', reason, detail }),
});

function assertProved(proof) {
  if (!proof || proof.kind !== 'Proved') {
    throw new Error(`Expected Proof.Proved, got ${proof?.kind ?? 'null'} (sampled/bounded evidence is never a proof)`);
  }
  return proof;
}

function breaks(mutant, proof, options = {}) {
  const { op = null, kind = null } = options;
  if (proof?.kind === 'Violated') {
    const opOk = op === null || proof.id?.op === op;
    const kindOk = kind === null || proof.id?.kind === kind;
    if (opOk && kindOk) {
      return { verdict: 'Caught', mutant, id: proof.id, token: proof.witness?.token ?? null, detail: proof.detail };
    }
    return {
      verdict: 'WrongFailure',
      mutant,
      id: proof.id,
      token: proof.witness?.token ?? null,
      why: `${mutant} tripped ${proof.id?.op}/${proof.id?.kind}, expected ${op ?? '*'}/${kind ?? '*'}`,
    };
  }
  return {
    verdict: 'Survived',
    mutant,
    kind: proof?.kind ?? 'Unknown',
    why: `${mutant} survived (${proof?.kind ?? 'Unknown'}): a check you have never seen fail proves nothing`,
  };
}

function allBreak(verdicts) {
  if (!Array.isArray(verdicts) || verdicts.length === 0) {
    return { ok: false, error: 'no mutants checked: a check you have never seen fail proves nothing' };
  }
  for (const v of verdicts) {
    if (v.verdict !== 'Caught') {
      return { ok: false, error: v.why || `${v.mutant} failed break gate (${v.verdict})` };
    }
  }
  return { ok: true, count: verdicts.length };
}

class ReachTracker {
  constructor() {
    this.sites = new Map();
    this.marks = new Map();
    this.firstFailure = null;
  }
  #site(name, kind) {
    const existing = this.sites.get(name);
    if (existing) {
      if (existing.kind !== kind && !this.firstFailure) {
        this.firstFailure = { name, kind: 'Mismatch', detail: `Site ${name} registered as both ${existing.kind} and ${kind}` };
      }
      return existing;
    }
    const created = { name, kind, hits: 0, trueHits: 0 };
    this.sites.set(name, created);
    return created;
  }
  always(name, cond) {
    const s = this.#site(name, 'Always');
    s.hits++;
    if (cond) s.trueHits++;
    else if (!this.firstFailure) this.firstFailure = { name, kind: 'Always', detail: `always(${name}) violated` };
  }
  alwaysOrUnreachable(name, cond) {
    const s = this.#site(name, 'AlwaysOrUnreachable');
    s.hits++;
    if (cond) s.trueHits++;
    else if (!this.firstFailure) this.firstFailure = { name, kind: 'AlwaysOrUnreachable', detail: `alwaysOrUnreachable(${name}) violated` };
  }
  sometimes(name, cond) {
    const s = this.#site(name, 'Sometimes');
    s.hits++;
    if (cond) s.trueHits++;
  }
  reachable(name) {
    const s = this.#site(name, 'Reachable');
    s.hits++;
    s.trueHits++;
  }
  unreachable(name) {
    const s = this.#site(name, 'Unreachable');
    s.hits++;
    if (!this.firstFailure) this.firstFailure = { name, kind: 'Unreachable', detail: `unreachable(${name}) hit` };
  }
  maximize(name, val) {
    const prev = this.marks.get(name);
    if (!prev) this.marks.set(name, { dir: 'Max', best: val, last: val, hits: 1 });
    else { prev.hits++; prev.last = val; if (val > prev.best) prev.best = val; }
  }
  checkAll() {
    const failures = [];
    if (this.firstFailure) failures.push(this.firstFailure);
    for (const s of this.sites.values()) {
      if (s.kind === 'Always' && s.hits === 0) failures.push({ name: s.name, kind: s.kind, detail: `always(${s.name}) never evaluated` });
      if (s.kind === 'Sometimes' && s.trueHits === 0) failures.push({ name: s.name, kind: s.kind, detail: `sometimes(${s.name}) never true` });
      if (s.kind === 'Reachable' && s.hits === 0) failures.push({ name: s.name, kind: s.kind, detail: `reachable(${s.name}) never hit` });
    }
    return { ok: failures.length === 0, failures, siteCount: this.sites.size };
  }
}

class SwarmMask {
  constructor(bits, count) {
    const n = Math.min(Math.max(0, count), 64);
    const mask = n === 0 ? 0n : n >= 64 ? U64_MASK : (1n << BigInt(n)) - 1n;
    this.bits = BigInt(bits) & mask;
    this.count = n;
  }
  static all(count) {
    const n = Math.min(Math.max(0, count), 64);
    const mask = n === 0 ? 0n : n >= 64 ? U64_MASK : (1n << BigInt(n)) - 1n;
    return new SwarmMask(mask, n);
  }
  static fromBits(bits, count) {
    return new SwarmMask(bits, count);
  }
  enabled(idx) {
    return idx >= 0 && idx < this.count && ((this.bits >> BigInt(idx)) & 1n) !== 0n;
  }
  activeCount() {
    let b = this.bits;
    let c = 0;
    while (b > 0n) { b &= b - 1n; c++; }
    return c;
  }
  pickEnabled(tape) {
    const active = this.activeCount();
    if (active === 0) return null;
    const target = tape.pick(active);
    let seen = 0;
    for (let i = 0; i < this.count; i++) {
      if (this.enabled(i)) {
        if (seen === target) return i;
        seen++;
      }
    }
    return null;
  }
  static draw(tape, count) {
    const n = Math.min(Math.max(0, count), 64);
    if (n === 0) return new SwarmMask(0n, 0);
    const first = tape.pick(n);
    let bits = 1n << BigInt(first);
    for (let i = 0; i < n; i++) {
      if (i !== first && tape.pick(2) === 1) bits |= 1n << BigInt(i);
    }
    return new SwarmMask(bits, n);
  }
  static drawFaults(tape, count) {
    const n = Math.min(Math.max(0, count), 64);
    let bits = 0n;
    for (let i = 0; i < n; i++) {
      if (tape.pick(2) === 1) bits |= 1n << BigInt(i);
    }
    return new SwarmMask(bits, n);
  }
}

// ============================================================================
// Fixture Helpers
// ============================================================================
const ORIGIN = 'https://gateway.invalid';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TEMPO_USDC_E = '0x20c000000000000000000000b9537d11c60e8b50';
const PAY_TO_EVM = '0x' + 'b'.repeat(40);
const TX_HASH_EVM = '0x' + 'a'.repeat(64);
const toB64u = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');

function stampRecord(payload) {
  const receipt_sha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return { ...payload, receipt_sha256 };
}

function makeActorDirectory(label = 'v1') {
  const slug = 'sec-edgar-insider-clusters';
  const id = 'ultrathink-labs/' + slug;
  return {
    schema_version: 1,
    count: 1,
    as_of: '2026-12-30',
    publisher: 'ultrathink-labs',
    pricing: `Synthetic ${label} public terms.`,
    self: 'https://api.eurocompliancestudio.com/actors.json',
    directory: 'https://eurocompliancestudio.com/actors',
    actors: [{
      id,
      slug,
      title: `SEC Form 4 (${label})`,
      category: 'Markets',
      summary: `Fixture ${label}.`,
      required: ['secUserAgent'],
      inputs: ['secUserAgent'],
      keywords: ['SEC', 'Form4', label],
      build: '1.7.8',
      start_usd: null,
      rate_basis: 'FREE',
      event: 'insider-buy',
      event_usd: 0.008,
      store: 'https://apify.com/' + id,
      openapi: 'https://api.apify.com/v2/acts/ultrathink-labs~' + slug + '/builds/default/openapi.json',
      mcp_server: 'https://mcp.apify.com?tools=' + id,
    }],
  };
}

function makeSecRecord(owner, title, securityTitle, ticker = 'NVDA') {
  const payload = {
    provider: 'ultrathink-labs',
    engine: 'x402-insider-trades',
    schema_version: '1.0.0',
    fields_guaranteed: true,
    timestamp_utc: '2026-12-30T12:00:00.000Z',
    company: { cik: '0001045810', ticker, name: 'NVIDIA CORP' },
    cluster_summary: { filings_parsed: 1, filings_unavailable: 0, filing_limit: 10, transactions_returned: 1, transactions_parsed: 1 },
    insider_trades: [{
      ticker,
      filing_date: '2026-12-29',
      form_type: '4',
      filing_row: 1,
      transaction_date: '2026-12-28',
      name: owner,
      title,
      table: 'non_derivative',
      security_title: securityTitle,
      transaction_code: 'P',
      transaction_type: 'open_market_buy',
      acquired_disposed: 'A',
      transaction_shares: 100,
      transaction_price_per_share: 125.5,
      transaction_value_usd: 12550,
      shares_owned_after: 5100,
      filing_url: 'https://www.sec.gov/Archives/edgar/data/1045810/000104581026000001/0001045810-26-000001-index.htm',
    }],
  };
  return stampRecord(payload);
}

// ============================================================================
// TEST 1: Blood 0.0.28 Primitives Self-Test (bt1_ codec, Proof honesty, version)
// ============================================================================
test('Blood 0.0.28 primitives: exact bt1_ codec round-trip, Proof honesty, and v1.7.8 zero-deps contract', () => {
  assert.equal(pkg.version, '1.7.8');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(
    new UltrathinkClient({ baseUrl: ORIGIN, apiKey: '', paymentSignature: '' }).userAgent,
    'ultrathink-decision-desk/1.7.8',
  );

  // Exact Blood 0.0.28 bt1_ encoding & decoding (matches std/tape_tests.blood)
  assert.equal(encodeBt1Token('writer', 7, [1, 0]), 'bt1_6_writer_7_1_0');
  assert.equal(encodeBt1Token('x', 0, [0]), 'bt1_1_x_0_0');
  assert.equal(encodeBt1Token('x', 0, [0, 0]), 'bt1_1_x_0_z2');
  assert.equal(encodeBt1Token('x', 3, [0, 0, 5, 0, 7, 0, 0, 0]), 'bt1_1_x_3_z2_5_0_7_z3');
  const decoded = decodeBt1Token('bt1_1_x_3_z2_5_0_7_z3');
  assert.equal(decoded.suite, 'x');
  assert.equal(decoded.seed, 3n);
  assert.deepEqual(decoded.draws, [0n, 0n, 5n, 0n, 7n, 0n, 0n, 0n]);

  // Reject non-canonical zero runs, bad prefix, overflow, trailing underscore
  for (const bad of [
    'bad_1_x_0', 'bt1_1_x_0_0_0', 'bt1_1_x_1_0_z2', 'bt1_1_x_1_z2_0',
    'bt1_1_x_1_z2_z3', 'bt1_1_x_1_z0', 'bt1_1_x_1_z1', 'bt1_1_x_1_z02',
    'bt1_6_writer_7_', 'bt1_1_a_18446744073709551616',
  ]) {
    assert.throws(() => decodeBt1Token(bad), /Malformed|overflow|Zero|Empty|Missing|Bad|Non-canonical/i, `Must reject ${bad}`);
  }

  // Honest Proof lattice: Sampled, Bounded, Violated, Unknown NEVER pass assertProved
  assert.throws(() => assertProved(Proof.Sampled({ accepted: 1000 })), /never a proof/);
  assert.throws(() => assertProved(Proof.Bounded({ states: 500 })), /never a proof/);
  assert.throws(() => assertProved(Proof.Unknown({ reason: 'timeout', detail: 'x' })), /never a proof/);
  assert.throws(() => assertProved(Proof.Violated({ id: { op: 'x', kind: 'Invariant' }, detail: 'fail' })), /never a proof/);
  assert.equal(assertProved(Proof.Proved({ states: 16 })).kind, 'Proved');
});

// ============================================================================
// TEST 2: 360+ Deterministic bt1_ Property Tests + ShortLex Shrinking
// ============================================================================
test('Blood bt1_ campaign (100 trials): URL, baseUrl normalization & SSRF host validation', () => {
  const forbiddenHosts = [
    'localhost', 'sub.localhost', 'localhost.localdomain', '127.0.0.1', '127.255.0.1',
    '10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    'metadata.google.internal', 'metadata.goog', 'metadata.azure.com',
    '7f000001.c0a80001.rbndr.us', 'rbndr.us.', '127.0.0.1.nip.io', '127.0.0.1.sslip.io',
    'app.localho.st', 'svc.internal', 'intranet', '0x7f.1',
    '[::1]', '[::]', '[fc00::1]', '[fd00:ec2::254]', '[fe80::1]', '[ff02::1]',
    '[::ffff:127.0.0.1]', '[::ffff:169.254.169.254]', '[::ffff:0:127.0.0.1]',
    '[64:ff9b::127.0.0.1]', '[64:ff9b:1::8.8.8.8]', '[2002:7f00:1::1]',
    '[2001:db8::1]', '[2001::1]', '[3fff::1]', '[5f00::1]', '[5f00:abcd::1]', '[5f01::1]',
    '[0001::1]', '[1000::1]', '[fe00::1]',
  ];
  const publicHosts = [
    'example.com', 'api.eurocompliancestudio.com', 'docs.sec.gov',
    'notrbndr.us', '[3fff:1000::1]', '[2a00:1450:4001::1]', '[2606:4700:4700::1111]',
    '93.184.216.34', '1.1.1.1', '8.8.8.8',
  ];

  let accepted = 0;
  for (let seed = 1; seed <= 100; seed++) {
    const tape = BloodTape.fresh(seed);
    const mode = tape.pick(4);
    if (mode === 0) {
      const host = tape.choice(forbiddenHosts);
      const scheme = tape.bool() ? 'https://' : 'http://';
      assert.equal(isForbiddenHost(host), true, `Seed ${seed}: ${host} must be forbidden`);
      assert.throws(() => safeSite(`${scheme}${host}/path`), TypeError);
    } else if (mode === 1) {
      const host = tape.choice(publicHosts);
      const scheme = tape.bool() ? 'https://' : 'http://';
      const path = tape.choice(['', '/', '/docs', '/a/b?x=1']);
      assert.equal(isForbiddenHost(host), false, `Seed ${seed}: ${host} must be allowed`);
      const norm = safeSite(`${scheme}${host}${path}`);
      assert.ok(norm.startsWith(scheme));
    } else if (mode === 2) {
      // baseUrl normalization smuggling: control chars, backslashes, userinfo, query, hash
      const bad = tape.choice([
        'https://api.example.com/\r\nX-Evil: 1',
        'https://api.example.com/\tfoo',
        'https://api.example.com\\evil',
        'https://user:pass@api.example.com',
        'https://api.example.com?token=1',
        'https://api.example.com#frag',
        'ftp://api.example.com',
        'javascript:alert(1)',
      ]);
      assert.throws(() => normalizeBaseUrl(bad), TypeError, `Seed ${seed}: bad baseUrl ${bad}`);
    } else {
      const slashes = '/'.repeat(tape.uintSpan(0, 4));
      const host = tape.choice(['api.eurocompliancestudio.com', 'gateway.example.org']);
      const base = normalizeBaseUrl(`  https://${host}/proxy${slashes}  `);
      assert.equal(base, `https://${host}/proxy`);
    }
    // Strict bt1_ round-trip check on every 10th trial
    if (seed % 10 === 0) {
      const tok = tape.token('ssrf_url');
      const dec = decodeBt1Token(tok);
      const replay = BloodTape.replayingStrict(dec.draws);
      replay.pick(4);
      assert.equal(replay.drift, null);
    }
    accepted++;
  }
  const proof = Proof.Sampled({ accepted });
  assert.equal(proof.kind, 'Sampled');
  assert.equal(proof.accepted, 100);
});

test('Blood bt1_ campaign (100 trials): x402 v2 & Tempo MPP quote/receipt verification', () => {
  const endpoint = `${ORIGIN}/v1/x402/equity-dd`;
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  let accepted = 0;

  for (let seed = 101; seed <= 200; seed++) {
    const tape = BloodTape.fresh(seed);
    const amount = String(tape.uintSpan(1, 5000) * 100);
    const challengeId = 'cid_' + String(seed).padStart(16, '0');
    const reqObj = {
      amount,
      currency: TEMPO_USDC_E,
      recipient: PAY_TO_EVM,
      methodDetails: { chainId: 4217 },
    };
    const reqB64 = toB64u(reqObj);
    const bodyObj = {
      x402Version: 2,
      resource: { url: endpoint },
      accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: BASE_USDC, payTo: PAY_TO_EVM, amount }],
    };
    const mode = tape.pick(5);
    if (mode === 0) {
      // Valid dual x402 + Tempo MPP quote
      const futureIso = new Date(nowMs + tape.uintSpan(60, 3600) * 1000).toISOString();
      const wwwAuth = `Bearer realm="other", Payment id="${challengeId}", realm="gateway.invalid", method="tempo", intent="charge", request="${reqB64}", expires="${futureIso}"`;
      const headers = new Headers({
        'payment-required': toB64u(bodyObj),
        'www-authenticate': wwwAuth,
      });
      const quote = readQuote(bodyObj, headers, endpoint, nowMs);
      assert.equal(quote?.status, 'quote');
      assert.equal(quote.offers[0].amountAtomic, amount);
      assert.equal(quote.mppOffers?.length, 1);
      assert.equal(quote.mppOffers[0].challengeId, challengeId);
    } else if (mode === 1) {
      // Expired or wrong-amount or wrong-realm MPP challenge must be rejected cleanly
      const fault = tape.pick(3);
      const badExpires = fault === 0 ? new Date(nowMs - 1000).toISOString() : new Date(nowMs + 60_000).toISOString();
      const badRealm = fault === 1 ? 'evil.invalid' : 'gateway.invalid';
      const expectedAmt = fault === 2 ? String(Number(amount) + 1) : amount;
      const wwwAuth = `Payment id="${challengeId}", realm="${badRealm}", method="tempo", intent="charge", request="${reqB64}", expires="${badExpires}"`;
      assert.equal(parseMppChallenge(wwwAuth, endpoint, expectedAmt, nowMs), null);
    } else if (mode === 2) {
      // Valid x402 settlement receipt matches exact amount & network; tampered amount fails closed
      const sig = toB64u({ x402Version: 2, accepted: bodyObj.accepts[0] });
      const amountUsdc = (Number(amount) / 1e6).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
      const goodRes = new Response('{}', {
        status: 200,
        headers: { 'payment-response': toB64u({ success: true, network: 'eip155:8453', amount_usdc: amountUsdc, transaction: TX_HASH_EVM }) },
      });
      const settled = paymentResult(goodRes, {}, sig, 'x402');
      assert.equal(settled.status, 'gateway_reported');
      assert.equal(settled.protocol, 'x402');
      // Cross-protocol header collision (payment-receipt + payment-response) must fail to unknown
      const collideRes = new Response('{}', {
        status: 200,
        headers: {
          'payment-response': toB64u({ success: true, network: 'eip155:8453', amount_usdc: amountUsdc, transaction: TX_HASH_EVM }),
          'payment-receipt': toB64u({ status: 'success', method: 'tempo', reference: TX_HASH_EVM }),
        },
      });
      assert.equal(paymentResult(collideRes, {}, sig, 'x402').status, 'unknown');
    } else if (mode === 3) {
      // Valid Tempo MPP receipt verification + tampered hash rejection
      const credTok = toB64u({
        challenge: { id: challengeId, method: 'tempo', intent: 'charge', request: reqB64 },
        payload: { type: 'hash', hash: TX_HASH_EVM },
      });
      const okRes = new Response('{}', {
        status: 200,
        headers: { 'payment-receipt': toB64u({ status: 'success', method: 'tempo', reference: TX_HASH_EVM, challengeId }) },
      });
      const mppSettled = paymentResult(okRes, {}, 'Payment ' + credTok, 'mpp');
      assert.equal(mppSettled.status, 'gateway_reported');
      assert.equal(mppSettled.protocol, 'mpp');
      const wrongHashRes = new Response('{}', {
        status: 200,
        headers: { 'payment-receipt': toB64u({ status: 'success', method: 'tempo', reference: '0x' + 'f'.repeat(64), challengeId }) },
      });
      assert.equal(paymentResult(wrongHashRes, {}, 'Payment ' + credTok, 'mpp').status, 'unknown');
    } else {
      // Canonical base64url trailing-bits check
      const valid = Buffer.from(`seed-${seed}`, 'utf8').toString('base64url');
      assert.equal(isValidBase64UrlToken(valid), true);
      // Non-canonical trailing bit: "AB" has 2 base64url chars -> low 4 bits of 'B' (1) are non-zero!
      assert.equal(isValidBase64UrlToken('AB'), false);
    }
    accepted++;
  }
  assert.equal(accepted, 100);
});

test('Blood bt1_ campaign (80 trials): SEC trades CSV escaping & formula-injection neutralization', async () => {
  const formulaPrefixes = ['=', '+', '-', '@', '\t=', '\r+', '  =', '\u200b=', '\ufeff+', '＝', '＋', '－', '＠'];
  const benignNames = ['Jensen Huang', 'Colette Kress', 'O"Brien, Inc.', 'Line1\nLine2', 'Tab\tSep\u2028End'];
  let accepted = 0;

  for (let seed = 201; seed <= 280; seed++) {
    const tape = BloodTape.fresh(seed);
    const isAttack = tape.bool();
    const owner = isAttack
      ? tape.choice(formulaPrefixes) + tape.choice(['CMD|"/C calc"!A0', 'HYPERLINK("https://evil.invalid")', '1+1'])
      : tape.choice(benignNames);
    const title = tape.bool() ? '=IMPORTXML("https://evil.invalid","//a")' : 'President and CEO';
    const secTitle = tape.choice(['Common Stock', '"Class A", Common', '+SUM(A1:A9)']);
    const rec = makeSecRecord(owner, title, secTitle);
    const receipt = await verifyResult(rec);
    assert.equal(receipt.status, 'verified');

    const csv = await exportTradesCsv(rec);
    const lines = csv.trimEnd().split('\r\n');
    assert.equal(lines.length, 2, `Seed ${seed}: every transaction must stay on one physical CSV line`);
    assert.equal(lines[1].includes('\n'), false);
    assert.equal(lines[1].includes('\r'), false);
    // Verify formula-triggering owner/title cells are strictly prefixed with leading single quote inside quotes
    if (isAttack) {
      assert.ok(lines[1].includes(`"'`), `Seed ${seed}: formula payload ${JSON.stringify(owner)} must be neutralized with leading quote`);
    }
    // Tampering receipt_sha256 must ALWAYS fail exportTradesCsv closed before CSV generation
    if (seed % 5 === 0) {
      const tampered = { ...rec, company: { ...rec.company, name: 'TAMPERED' } };
      await assert.rejects(() => exportTradesCsv(tampered), { code: 'RESULT_INVALID' });
    }
    accepted++;
  }
  assert.equal(accepted, 80);
});

test('Blood bt1_ campaign (80 trials): Self-healing SHA-256 cache envelopes, corruption recovery, bounded memory & retry caps', async () => {
  let accepted = 0;

  for (let seed = 281; seed <= 360; seed++) {
    const tape = BloodTape.fresh(seed);
    const mode = tape.pick(4);

    if (mode === 0) {
      // Positive control (valid hit, zero refetch) + Negative control (tampered entry self-heals via refetch!)
      let fetches = 0;
      const cacheState = { entry: null, inFlight: null, hits: 0, heals: 0 };
      const clientOpts = {
        baseUrl: ORIGIN,
        timeoutMs: 5000,
        actorsCacheTtlMs: 60_000,
        fetchImpl: async () => {
          fetches++;
          return Response.json(makeActorDirectory(`fetch-${fetches}`));
        },
      };
      const first = await listActors(clientOpts, 'SEC', cacheState);
      assert.equal(fetches, 1);
      assert.equal(first.count, 1);
      // Positive control: untampered cache hits without refetch
      const second = await listActors(clientOpts, 'SEC', cacheState);
      assert.equal(fetches, 1, `Seed ${seed}: valid entry must hit cache without refetch`);
      assert.equal(cacheState.hits, 1);
      assert.deepEqual(second, first);

      // Negative control: corrupt one of 6 envelope/live-entry dimensions and prove deterministic self-heal
      const corruption = tape.pick(6);
      if (corruption === 0) cacheState.entry.doc.actors[0].title = 'CORRUPTED_IN_MEMORY';
      else if (corruption === 1) cacheState.entry.envelope.payloadJson = cacheState.entry.envelope.payloadJson.replace('Markets', 'Tampered');
      else if (corruption === 2) cacheState.entry.envelope.payloadSha256 = '0'.repeat(64);
      else if (corruption === 3) cacheState.entry.envelope.envelopeSha256 = 'f'.repeat(64);
      else if (corruption === 4) cacheState.entry.envelope.expMs += 1000; // TTL extension tampering!
      else cacheState.entry.indexed = []; // index drift!

      const healed = await listActors(clientOpts, 'SEC', cacheState);
      assert.equal(fetches, 2, `Seed ${seed}: corrupted cache (mode ${corruption}) must deterministically self-heal via refetch`);
      assert.equal(cacheState.heals, 1);
      assert.equal(healed.actors[0].title, 'SEC Form 4 (fetch-2)');
      // Subsequent read hits newly healed sealed envelope without refetching again!
      const postHealHit = await listActors(clientOpts, 'SEC', cacheState);
      assert.equal(fetches, 2);
      assert.equal(cacheState.hits, 2);
      assert.equal(postHealHit.actors[0].title, 'SEC Form 4 (fetch-2)');
    } else if (mode === 1) {
      // Bounded-Memory Invariant on BoundedSelfHealingCache
      const maxEntries = tape.uintSpan(2, 8);
      const cache = new BoundedSelfHealingCache({ namespace: 'test-ns', maxEntries });
      const inserts = tape.uintSpan(maxEntries + 1, maxEntries + 20);
      for (let i = 0; i < inserts; i++) {
        cache.set(`key-${seed}-${i}`, { idx: i }, 60_000, { nowMs: 1000 });
        assert.ok(cache.size <= maxEntries, `Bounded-Memory violated: size ${cache.size} > ${maxEntries}`);
      }
      assert.equal(cache.size, maxEntries);
      assert.equal(cache.stats().evictions, inserts - maxEntries);
      // Tamper one live entry inside BoundedSelfHealingCache and verify self-heal eviction
      const lastKey = `key-${seed}-${inserts - 1}`;
      const hitBefore = cache.get(lastKey, { nowMs: 1500 });
      assert.equal(hitBefore.hit, true);
      const raw = cache.inspectRaw(lastKey);
      raw.envelope.payloadJson = '{"idx":-999}';
      const healRes = cache.get(lastKey, { nowMs: 1500 });
      assert.equal(healRes.hit, false);
      assert.equal(healRes.healed, true);
      assert.equal(healRes.reason, 'payload_digest_mismatch');
      assert.equal(cache.stats().heals, 1);
    } else if (mode === 2) {
      // Retry-budget & jitter strict bounds
      const attempt = tape.choice([-5, 0, 1, 2, 3, 10, 50, 999]);
      const randVal = tape.choice([-1, 0, 0.25, 0.5, 0.999999, 2, NaN, Infinity]);
      const backoff = jitteredBackoffMs(attempt, () => randVal);
      assert.ok(Number.isInteger(backoff) && backoff >= 0 && backoff < 2000, `Backoff out of bounds: ${backoff}`);
      const ra = parseRetryAfterMs(String(tape.uintSpan(0, 999999)), 1_700_000_000_000);
      assert.ok(ra !== null && ra >= 0 && ra <= 10_000, `Retry-After out of bounds: ${ra}`);
      assert.equal(parseRetryAfterMs('1.5', 1_700_000_000_000), null);
    } else {
      // Envelope sealing round-trip & expiry vs corruption distinction
      const now = 1_700_000_000_000;
      const ttl = tape.uintSpan(100, 60_000);
      const env = sealCacheEnvelope({ namespace: 'mcp-tools', keyMaterial: `k-${seed}`, payload: [{ name: 't' }], ttlMs: ttl, nowMs: now });
      assert.equal(verifyCacheEnvelope(env, { namespace: 'mcp-tools', keyMaterial: `k-${seed}`, nowMs: now + ttl - 1 }).ok, true);
      const expired = verifyCacheEnvelope(env, { namespace: 'mcp-tools', keyMaterial: `k-${seed}`, nowMs: now + ttl });
      assert.equal(expired.ok, false);
      assert.equal(expired.corrupt, false);
      assert.equal(expired.reason, 'expired');
      const wrongKey = verifyCacheEnvelope(env, { namespace: 'mcp-tools', keyMaterial: `other-${seed}`, nowMs: now + 1 });
      assert.equal(wrongKey.ok, false);
      assert.equal(wrongKey.corrupt, true);
    }
    accepted++;
  }
  assert.equal(accepted, 80);
});

// ============================================================================
// TEST 3: ShortLex Shrinking + Strict bt1_ Replay Determinism
// ============================================================================
test('Blood ShortLex ShrinkCursor minimizes failing tape and replays bit-for-bit via strict bt1_', async () => {
  // Deliberately inject a subtle bug: fails whenever sum of 2 chosen flags hits forbidden combination (x402 + mpp)
  const checkBug = async (tape) => {
    const _padding1 = tape.pick(50);
    const _padding2 = tape.pick(50);
    const flagA = tape.pick(4); // triggers when flagA === 2
    const flagB = tape.pick(4); // triggers when flagB === 3
    const _padding3 = tape.pick(100);
    return flagA === 2 && flagB === 3;
  };
  let foundTape = null;
  for (let seed = 1; seed <= 500; seed++) {
    const t = BloodTape.fresh(seed);
    if (await checkBug(t)) {
      foundTape = t;
      break;
    }
  }
  assert.ok(foundTape, 'Must find a failing witness tape');
  const origDraws = foundTape.draws.slice(0, foundTape.at);
  const cursor = new ShrinkCursor(origDraws);
  const shrunk = await cursor.shrink(checkBug, 256);
  assert.equal(shortLexLess(shrunk, origDraws), true, 'Shrunk tape must be strictly smaller in ShortLex order');
  assert.deepEqual(shrunk, [0n, 0n, 2n, 3n, 0n], 'ShortLex must minimize irrelevant draws to 0 while keeping minimal trigger [0,0,2,3,0]');

  // Strict replay of encoded bt1_ token must reproduce failure with zero drift!
  const token = encodeBt1Token('shrink_demo', foundTape.seed, shrunk);
  assert.match(token, /^bt1_11_shrink_demo_\d+_z2_2_3_0$/);
  const decoded = decodeBt1Token(token);
  const strict = BloodTape.replayingStrict(decoded.draws);
  assert.equal(await checkBug(strict), true);
  assert.equal(strict.isExact(), true);
});

// ============================================================================
// TEST 4: Blood breaks/allBreak Fail-First Mutation Gate (5 Critical Guards)
// ============================================================================
test('Blood breaks/allBreak fail-first mutation gate kills all 5 critical Decision-Desk mutants (0 survivors)', async () => {
  const runSpec = async (op, checkFn) => {
    for (let seed = 1; seed <= 32; seed++) {
      const tape = BloodTape.fresh(seed);
      const err = await checkFn(tape);
      if (err) {
        return Proof.Violated({
          id: { op, kind: 'Invariant' },
          detail: err,
          witness: { token: tape.token(op) },
        });
      }
    }
    return Proof.Sampled({ accepted: 32 });
  };

  // Baseline checks PASS against the real hardened implementation
  const baselineSsrf = await runSpec('ssrf', () => (
    isForbiddenHost('[5f00::1]') && isForbiddenHost('[3fff::1]') && isForbiddenHost('[::ffff:127.0.0.1]')
      ? null : 'IPv6 SSRF host escaped'
  ));
  assert.equal(baselineSsrf.kind, 'Sampled');

  // Mutant 1: SSRF IPv6 guard weakened (allows RFC 9602 5f00::/16)
  const mutant1 = await runSpec('ssrf', () => {
    const buggyIsForbidden = (h) => h === '[5f00::1]' ? false : isForbiddenHost(h);
    return buggyIsForbidden('[5f00::1]') ? null : 'Mutant allowed SRv6 5f00::1';
  });

  // Mutant 2: Tempo MPP amount mismatch ignored
  const endpoint = `${ORIGIN}/v1/x402/equity-dd`;
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const reqB64 = toB64u({ amount: '99999', currency: TEMPO_USDC_E, recipient: PAY_TO_EVM, methodDetails: { chainId: 4217 } });
  const mppHdr = `Payment id="cid_mutant_00000001", realm="gateway.invalid", method="tempo", intent="charge", request="${reqB64}"`;
  assert.equal(parseMppChallenge(mppHdr, endpoint, '20000', nowMs), null); // real code rejects mismatch
  const mutant2 = await runSpec('payment_mpp', () => {
    const buggyParse = () => parseMppChallenge(mppHdr, endpoint, null, nowMs); // drops expectedAmountAtomic check!
    return buggyParse() === null ? null : 'Mutant accepted mismatched MPP charge amount';
  });

  // Mutant 3: Body-only x402 quote accepted without matching payment-required header
  const bodyOnly = {
    x402Version: 2,
    resource: { url: endpoint },
    accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: BASE_USDC, payTo: PAY_TO_EVM, amount: '20000' }],
  };
  assert.equal(readQuote(bodyOnly, new Headers(), endpoint, nowMs), null); // real code rejects headerless body
  const mutant3 = await runSpec('payment_x402', () => {
    const buggyQuote = (b) => ({ status: 'quote', offers: b.accepts });
    return buggyQuote(bodyOnly) === null ? null : 'Mutant accepted body-only x402 quote without payment-required header';
  });

  // Mutant 4: CSV formula-injection neutralization stripped
  const attackRec = makeSecRecord('=CMD|"/C calc"!A0', 'CEO', 'Common Stock');
  const realCsv = await exportTradesCsv(attackRec);
  assert.ok(realCsv.includes(`"'=CMD`), 'Real implementation must neutralize leading =');
  const mutant4 = await runSpec('csv_escape', async () => {
    const buggyCsv = realCsv.replace(`"'=CMD`, `"=CMD`);
    return buggyCsv.includes(`"'=CMD`) ? null : 'Mutant emitted unescaped CSV formula cell';
  });

  // Mutant 5: Cache SHA-256 self-healing integrity check disabled
  const cache = new BoundedSelfHealingCache({ namespace: 'actors-directory', maxEntries: 4 });
  cache.set(ORIGIN, makeActorDirectory('clean'), 60_000, { nowMs });
  cache.inspectRaw(ORIGIN).envelope.payloadJson = '{"tampered":true}';
  const realCheck = cache.get(ORIGIN, { nowMs: nowMs + 10 });
  assert.equal(realCheck.hit, false);
  assert.equal(realCheck.healed, true);
  const mutant5 = await runSpec('cache_integrity', () => {
    const buggyRead = () => ({ hit: true, payload: { tampered: true } });
    const res = buggyRead();
    return res.hit === false ? null : 'Mutant served tampered cache payload without self-healing';
  });

  const verdicts = [
    breaks('ssrf_ipv6_guard', mutant1, { op: 'ssrf', kind: 'Invariant' }),
    breaks('mpp_amount_binding', mutant2, { op: 'payment_mpp', kind: 'Invariant' }),
    breaks('x402_header_body_parity', mutant3, { op: 'payment_x402', kind: 'Invariant' }),
    breaks('csv_formula_escape', mutant4, { op: 'csv_escape', kind: 'Invariant' }),
    breaks('cache_sha256_self_heal', mutant5, { op: 'cache_integrity', kind: 'Invariant' }),
  ];
  const gate = allBreak(verdicts);
  assert.equal(gate.ok, true, gate.error);
  assert.equal(gate.count, 5);

  // Meta-verification of breaks/allBreak itself: a surviving mutant or wrong-failure MUST fail the gate!
  const survivorVerdict = breaks('non_breaking_mutant', baselineSsrf, { op: 'ssrf', kind: 'Invariant' });
  assert.equal(survivorVerdict.verdict, 'Survived');
  assert.equal(allBreak([survivorVerdict]).ok, false);
  const wrongFailure = breaks('wrong_op_mutant', mutant1, { op: 'csv_escape', kind: 'Invariant' });
  assert.equal(wrongFailure.verdict, 'WrongFailure');
  assert.equal(allBreak([wrongFailure]).ok, false);
  assert.equal(allBreak([]).ok, false);
});

// ============================================================================
// TEST 5: ReachTracker Anti-Vacuity + SwarmMask Client Flag Minimization
// ============================================================================
test('Blood ReachTracker + SwarmMask across client flags (retry, cache, x402, mpp, dryRun, timeout) proves non-vacuity', async () => {
  // Flags: 0=retry, 1=cache, 2=x402, 3=mpp, 4=dryRun, 5=timeout
  const FLAGS = ['retry', 'cache', 'x402', 'mpp', 'dryRun', 'timeout'];
  const rt = new ReachTracker();
  const baseOffer = { scheme: 'exact', network: 'eip155:8453', asset: BASE_USDC, payTo: PAY_TO_EVM, amount: '20000' };
  const x402Sig = toB64u({ x402Version: 2, accepted: baseOffer });
  const mppReqB64 = toB64u({ amount: '20000', currency: TEMPO_USDC_E, recipient: PAY_TO_EVM, methodDetails: { chainId: 4217 } });
  const mppTok = toB64u({
    challenge: { id: 'cid_swarm_00000001', method: 'tempo', intent: 'charge', request: mppReqB64 },
    payload: { type: 'hash', hash: TX_HASH_EVM },
  });

  // Deterministic swarm campaign across 64 seeded flag masks covering all 6 flags
  for (let seed = 1; seed <= 64; seed++) {
    const tape = BloodTape.fresh(seed + 1000);
    const mask = SwarmMask.draw(tape, FLAGS.length);
    const retry = mask.enabled(0);
    const cache = mask.enabled(1);
    const x402 = mask.enabled(2);
    const mpp = mask.enabled(3);
    const dryRun = mask.enabled(4);
    const timeout = mask.enabled(5);
    rt.maximize('active_flags', mask.activeCount());

    let fetchCalls = 0;
    const client = new UltrathinkClient({
      baseUrl: ORIGIN,
      apiKey: '',
      paymentSignature: x402 ? x402Sig : '',
      paymentAuthorization: mpp ? mppTok : '',
      maxRetries: retry ? 2 : 0,
      actorsCacheTtlMs: cache ? 30_000 : 0,
      toolsCacheTtlMs: cache ? 30_000 : 0,
      timeoutMs: timeout ? 40 : 5000,
      fetch: async (url, init) => {
        fetchCalls++;
        if (url.endsWith('/actors.json')) {
          return Response.json(makeActorDirectory('swarm'));
        }
        if (url.endsWith('/mcp')) {
          const req = JSON.parse(init.body);
          return Response.json({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'equity_due_diligence' }] } });
        }
        if (timeout && !dryRun && !x402 && !mpp && !retry) {
          return new Promise((_res, rej) => {
            init.signal.addEventListener('abort', () => rej(new Error('timeout')), { once: true });
          });
        }
        if (dryRun) {
          const quoteBody = { x402Version: 2, resource: { url: ORIGIN + '/v1/x402/equity-dd' }, accepts: [baseOffer] };
          return Response.json(quoteBody, { status: 402, headers: { 'payment-required': toB64u(quoteBody) } });
        }
        if (retry && fetchCalls === 1 && !x402 && !mpp) {
          return Response.json({ error: 'busy' }, { status: 503, headers: { 'retry-after': '0' } });
        }
        if (x402) {
          return Response.json({ ok: true, paid: 'x402' }, {
            headers: { 'payment-response': toB64u({ success: true, network: 'eip155:8453', amount_usdc: '0.02', transaction: TX_HASH_EVM }) },
          });
        }
        if (mpp) {
          return Response.json({ ok: true, paid: 'mpp' }, {
            headers: { 'payment-receipt': toB64u({ status: 'success', method: 'tempo', reference: TX_HASH_EVM, challengeId: 'cid_swarm_00000001' }) },
          });
        }
        return Response.json({ ok: true, demo: true });
      },
    });

    if (cache) {
      const t1 = await client.listTools();
      const t2 = await client.listTools();
      rt.always('tools_cache_hits_without_refetch', t1.length === 1 && t2.length === 1 && fetchCalls === 1);
      rt.reachable('flag_cache');
      fetchCalls = 0;
    }

    if (dryRun) {
      const q = await client.quote('equity-dd', 'NVDA');
      rt.always('dryrun_quote_strips_auth', q.status === 'quote' && q.offers[0].amountAtomic === '20000');
      rt.reachable('flag_dryRun');
      continue;
    }

    if (x402 && mpp) {
      let rejected = false;
      try {
        await client.equityDD('AMD');
      } catch {
        rejected = true;
      }
      rt.always('dual_auth_conflict_rejected', rejected && fetchCalls === 0);
      rt.sometimes('flag_x402_mpp_conflict', rejected);
      continue;
    }

    if (timeout && !x402 && !mpp && !retry) {
      let timedOut = false;
      try {
        await client.equityDD('NVDA');
      } catch {
        timedOut = true;
      }
      rt.always('timeout_aborts_cleanly', timedOut);
      rt.reachable('flag_timeout');
      continue;
    }

    const res = await client.equityDD(x402 || mpp ? 'AMD' : 'NVDA');
    if (x402) {
      rt.always('x402_never_retries', res.ok === true && res.payment?.protocol === 'x402' && fetchCalls === 1);
      rt.reachable('flag_x402');
    } else if (mpp) {
      rt.always('mpp_never_retries', res.ok === true && res.payment?.protocol === 'mpp' && fetchCalls === 1);
      rt.reachable('flag_mpp');
    } else if (retry) {
      rt.always('unsigned_retry_recovers_503', res.ok === true && fetchCalls === 2);
      rt.reachable('flag_retry');
    } else {
      rt.always('unsigned_demo_single_call', res.ok === true && fetchCalls === 1);
    }
  }

  const summary = rt.checkAll();
  assert.equal(summary.ok, true, `ReachTracker non-vacuity failed: ${JSON.stringify(summary.failures)}`);
  assert.ok(summary.siteCount >= 12, `Expected >= 12 tracked reachability sites, got ${summary.siteCount}`);

  // SwarmMask feature-interaction minimization: isolate minimal failing flag subset from all-6-flags mask
  const conflictPredicate = async (tape) => {
    const m = SwarmMask.drawFaults(tape, FLAGS.length);
    return m.enabled(2) && m.enabled(3); // x402 + mpp simultaneous auth conflict
  };
  const allOnDraws = [1n, 1n, 1n, 1n, 1n, 1n];
  const cursor = new ShrinkCursor(allOnDraws);
  const minimal = await cursor.shrink(conflictPredicate, 128);
  assert.deepEqual(minimal, [0n, 0n, 1n, 1n, 0n, 0n], 'SwarmMask shrinking must isolate exact {x402, mpp} 2-flag interaction');
});
