import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UltrathinkClient } from '../index.mjs';
import { parseMppChallenge, paymentResult, readQuote } from '../src/payment.mjs';
import { hasRepeatedJsonKeys } from '../src/result-json.mjs';

const origin = 'https://gateway.invalid';
const base = { network: 'eip155:8453', scheme: 'exact', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', amount: '20000', payTo: '0x' + 'b'.repeat(40) };
const sol = { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', scheme: 'exact', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '20000', payTo: 'a'.repeat(44) };
const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64');
const signed = (accepted = base) => encode({ x402Version: 2, accepted, payload: { synthetic: true } });
const secret = 'synthetic-marker-not-for-display';
const challenge = (path, offers = [base, sol]) => ({
  x402Version: 2, error: 'Payment Required', resource: { url: origin + path }, accepts: offers,
});
const receipt = (extra = {}) => ({
  success: true, network: base.network, transaction: '0x' + '3'.repeat(64),
  amount_usdc: '0.0200', payer: secret, facilitator: secret, ...extra,
});
const client = (fetch, options = {}) => new UltrathinkClient({
  baseUrl: origin, apiKey: '', paymentSignature: '', paymentAuthorization: '', fetch, ...options,
});
const ok = info => Response.json({ company: 'NVIDIA' }, { headers: {
  'payment-response': encode(info), 'x-feedback-code': 'ut-012345abcdef',
} });

test('quote always requests the full product anonymously, even for a demo ticker', async () => {
  const c = client(async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.ok(!init.headers['x-api-key'] && !init.headers['payment-signature']);
    const u = new URL(url);
    assert.equal(u.pathname, '/v1/x402/insider-trades');
    assert.equal(u.searchParams.get('ticker'), 'NVDA');
    const body = challenge(u.pathname, [base, sol]);
    return Response.json(body, { status: 402, headers: { 'payment-required': encode(body) } });
  }, { apiKey: secret, paymentSignature: signed() });
  assert.ok(!JSON.stringify(c).includes(secret) && !JSON.stringify(c).includes(signed()));
  const q = await c.quote('insider-trades', 'nvda');
  assert.equal(q.status, 'quote');
  assert.deepEqual(q.offers.map(o => [o.network, o.amountUsdc]), [[base.network, '0.02'], [sol.network, '0.02']]);
});

test('bad offers, rejection detail, inconsistent headers and unrelated resources are never quotes', async () => {
  const path = '/v1/x402/equity-dd';
  const valid = challenge(path);
  for (const [body, headers] of [
    [challenge('/another')], [challenge(path, [])], [challenge(path, [base, base])],
    [challenge(path, [{ ...base, asset: 'other' }])], [challenge(path, [{ ...sol, payTo: 'invalid' }])],
    [challenge(path, [{ ...base, amount: '-20' }])], [{ ...valid, invalidReason: 'declined' }],
    [valid, { 'payment-required': encode(challenge(path, [sol])) }],
  ]) {
    await assert.rejects(client(async () => Response.json(body, { status: 402, headers })).quote('equity-dd', 'NVDA'), /No valid/);
  }
  await assert.rejects(client(async () => Response.json(valid)).quote('equity-dd', 'NVDA'), /invalid or incomplete/);
  await assert.rejects(client(async () => Response.json({ company: 'NVDA' })).quote('equity-dd', 'NVDA'), /No valid/);
});

test('MCP never receives the signature or consumes its one direct attempt', async () => {
  let attempts = 0;
  const c = client(async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url.endsWith('/mcp')) {
      assert.equal(init.headers['payment-signature'], undefined);
      return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
    }
    attempts++;
    assert.equal(init.headers['payment-signature'], signed());
    return ok(receipt());
  }, { paymentSignature: signed() });
  assert.deepEqual(await c.listTools(), []);
  const first = c.equityDD('AMD');
  await assert.rejects(c.equityDD('AMD'), /already attempted/);
  const response = await first;
  assert.equal(response.ok, true);
  assert.deepEqual(response.payment, {
    status: 'gateway_reported',
    protocol: 'x402',
    settled: true,
    network: base.network,
    transaction: receipt().transaction,
    txHash: receipt().transaction,
    reference: receipt().transaction,
    amountUsdc: '0.02',
  });
  assert.equal(response.feedbackCode, 'ut-012345abcdef');
  assert.ok(!JSON.stringify(response).includes(secret));
  await assert.rejects(c.insiderTrades('AMD'), /already attempted/);
  assert.equal(attempts, 1);
});

test('matching Solana transaction and legacy receipt header', async () => {
  const r = receipt({ network: sol.network, transaction: 'q'.repeat(88) });
  const res = await client(async () => Response.json({ company: 'AAPL' }, {
    headers: { 'x-payment-response': encode(r) },
  }), { paymentSignature: signed(sol) }).equityDD('AAPL');
  assert.equal(res.payment.status, 'gateway_reported');
  assert.equal(res.payment.network, sol.network);
});

test('missing or inconsistent receipts cannot produce a paid success', async () => {
  for (const r of [undefined, receipt({ success: false }), receipt({ transaction: secret }),
    receipt({ network: sol.network }), receipt({ amount_usdc: '0.05' })]) {
    const c = client(async () => r ? ok(r) : Response.json({ data: [{ verdict: 'REVIEW' }] }), { paymentSignature: signed() });
    const res = await c.equityDD('AMD');
    assert.equal(res.ok, false);
    assert.equal(res.payment.status, 'unknown');
    assert.match(res.payment.message, /before retrying/);
    assert.ok(!JSON.stringify(res).includes(secret));
  }
});

test('explicit rejections, skipped settlement and unknown settlement have distinct messages', async () => {
  for (const [status, body, expected] of [
    [402, { error: 'Payment verification rejected: ' + secret }, 'rejected'],
    [402, { error: 'Payment settlement failed: ' + secret }, 'rejected'],
    [503, { error: secret, settled: false, charged: false }, 'not_settled'],
    [502, { code: 'SETTLEMENT_UNKNOWN', settled: null, charged: null }, 'unknown'],
  ]) {
    const c = client(async () => Response.json(body, { status }), { paymentSignature: signed() });
    const res = await c.equityDD('AMD');
    assert.equal(res.ok, false);
    assert.equal(res.payment.status, expected);
    assert.ok(!JSON.stringify(res).includes(secret));
    await assert.rejects(c.equityDD('AMD'), /already attempted/);
  }
});

test('transport failure after dispatch never retries or leaks the underlying error', async () => {
  const c = client(async () => { throw new Error(secret); }, { paymentSignature: signed() });
  await assert.rejects(c.insiderTrades('NVDA'), err => err.code === 'SETTLEMENT_UNKNOWN' &&
    /before retrying/.test(err.message) && !err.message.includes(secret));
  await assert.rejects(c.equityDD('AMD'), /already attempted/);
  await assert.rejects(c.listTools(), /^Error: MCP request failed/);
});

test('ambiguous credentials, invalid inputs and insecure transport fail before dispatch', async () => {
  let dispatched = 0;
  const send = async () => { dispatched++; throw new Error('Unexpected dispatch'); };
  const c = client(send, { apiKey: secret, paymentSignature: signed() });
  await assert.rejects(c.insiderTrades('NVDA'), /either/);
  await assert.rejects(client(send, { baseUrl: 'http://gateway.invalid', apiKey: secret }).listTools(), /HTTPS/);
  const visitor = client(send);
  for (const fn of [() => visitor.equityDD(''), () => visitor.equityDD('AMD', { limit: 9 }),
    () => visitor.insiderTrades('AMD', { limit: 11 }), () => visitor.predictionEdge('  '),
    () => visitor.tokenVerdict('1234'), () => visitor.webExtract('invalid'),
    () => visitor.webExtract('https://example.com/', { maxChars: -1 })]) await assert.rejects(fn());
  assert.equal(dispatched, 0);
});

test('network-specific demo eligibility preserves Solana case, EVM case and USD aliases', async () => {
  const c = client(async url => Response.json({ url }));
  const mint = 'So11111111111111111111111111111111111111112';
  assert.match((await c.equityDD('nvda-usd')).data.url, /\/demo\//);
  assert.match((await c.tokenVerdict(mint)).data.url, /\/demo\//);
  assert.match((await c.tokenVerdict(mint.toLowerCase())).data.url, /\/x402\//);
  assert.match((await c.tokenVerdict(base.asset, 'base')).data.url, /\/demo\//);
  assert.match((await c.tokenVerdict(base.asset, 'ethereum')).data.url, /\/x402\//);
});

test('CLI quote never attaches ambient credentials and prints decimal USDC', () => {
  const body = challenge('/v1/x402/insider-trades');
  const stub = 'globalThis.fetch=async (url,init)=>{if(init.redirect!=="error"||init.headers["payment-signature"]||init.headers["x-api-key"])throw Error("unexpected headers");return Response.json(' +
    JSON.stringify(body) + ',' + JSON.stringify({status:402, headers:{'payment-required':encode(body)}}) + ')}';
  const script = stub + ';await import(' + JSON.stringify(new URL('../bin/cli.mjs', import.meta.url).href) + ');';
  const r = spawnSync(process.execPath, ['--input-type=module', '--eval', script,
    fileURLToPath(new URL('../bin/cli.mjs', import.meta.url)), 'quote', 'insider-trades', 'NVDA', '--json'], {
    encoding: 'utf8', env: { ULTRATHINK_BASE_URL: origin, ULTRATHINK_API_KEY: secret, X402_PAYMENT_SIGNATURE: secret },
  });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).offers[0].amountUsdc, '0.02');
  assert.ok(!(r.stdout + r.stderr).includes(secret));
});

test('quote parses dual-protocol Tempo MPP WWW-Authenticate challenge and rejects spoofed/mismatched MPP headers', async () => {
  const path = '/v1/x402/equity-dd';
  const body = challenge(path, [base, sol]);
  const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const tempoReq = b64u({
    amount: '20000',
    currency: '0x20C000000000000000000000b9537d11c60E8b50',
    methodDetails: { chainId: 4217 },
    recipient: base.payTo,
  });
  const wwwValid = `Payment id="challengeId1234567890abcdef", realm="gateway.invalid", method="tempo", intent="charge", request="${tempoReq}", expires="2099-12-31T23:59:59.000Z"`;
  const q = await client(async () => Response.json(body, {
    status: 402,
    headers: { 'payment-required': encode(body), 'www-authenticate': wwwValid },
  })).quote('equity-dd', 'AMD');
  assert.equal(q.offers.length, 2);
  assert.equal(q.mppOffers?.length, 1);
  assert.equal(q.mppOffers[0].protocol, 'mpp');
  assert.equal(q.mppOffers[0].network, 'eip155:4217');
  assert.equal(q.mppOffers[0].amountUsdc, '0.02');
  assert.equal(q.mppOffers[0].payTo, base.payTo);
  assert.equal(q.mppOffers[0].realm, 'gateway.invalid');

  // Spoofed realm, mismatched price, wrong chainId, case-colliding params, non-ISO expires, duplicate JSON keys, or ReDoS payload MUST fail closed cleanly
  const dupReq = Buffer.from(`{"amount":"999999","amount":"20000","currency":"0x20C000000000000000000000b9537d11c60E8b50","methodDetails":{"chainId":4217},"recipient":"${base.payTo}"}`).toString('base64url');
  const redosHdr = ('Payment ' + 'a'.repeat(8000) + '="' + 'b'.repeat(8000)).slice(0, 16384);
  const t0 = performance.now();
  for (const badWww of [
    wwwValid.replace('gateway.invalid', 'evil.example'),
    `Payment id="challengeId1234567890abcdef", realm="gateway.invalid", method="tempo", intent="charge", request="${b64u({ amount: '999999', currency: '0x20C000000000000000000000b9537d11c60E8b50', methodDetails: { chainId: 4217 }, recipient: base.payTo })}"`,
    `Payment id="challengeId1234567890abcdef", realm="gateway.invalid", method="tempo", intent="charge", request="${b64u({ amount: '20000', currency: '0x20C000000000000000000000b9537d11c60E8b50', methodDetails: { chainId: 1 }, recipient: base.payTo })}"`,
    `Payment id="short", realm="gateway.invalid", method="tempo", intent="charge", request="${tempoReq}"`,
    `${wwwValid}, ID="evilChallengeId1234567890"`,
    wwwValid.replace('2099-12-31T23:59:59.000Z', '1'),
    `Payment id="challengeId1234567890abcdef", realm="gateway.invalid", method="tempo", intent="charge", request="${dupReq}"`,
    redosHdr,
  ]) {
    const q2 = await client(async () => Response.json(body, {
      status: 402,
      headers: { 'payment-required': encode(body), 'www-authenticate': badWww },
    })).quote('equity-dd', 'AMD');
    assert.equal(q2.mppOffers, undefined);
  }
  assert.ok(performance.now() - t0 < 50, 'parseMppChallenge must stay strictly O(N) on 16 KiB adversarial headers');
});

test('P1-11: parseMppChallenge unescapes RFC 9110 quoted-pairs in a single pass', () => {
  const endpoint = `${origin}/v1/x402/equity-dd`;
  const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const tempoReq = b64u({
    amount: '20000',
    currency: '0x20C000000000000000000000b9537d11c60E8b50',
    methodDetails: { chainId: 4217 },
    recipient: base.payTo,
  });
  // realm="a\\b" unescapes to a\b -> rejected against endpoint host
  const escapedRealm = `Payment id="challengeId1234567890abcdef", realm="a\\\\b", method="tempo", intent="charge", request="${tempoReq}"`;
  assert.equal(parseMppChallenge(escapedRealm, endpoint, '20000'), null);
  const trailingBackslashRealm = `Payment id="challengeId1234567890abcdef", realm="gateway.invalid\\\\", method="tempo", intent="charge", request="${tempoReq}"`;
  assert.equal(parseMppChallenge(trailingBackslashRealm, endpoint, '20000'), null);

  // description="x\\\"y" MUST unescape in single pass to x\"y (backslash + quote)
  const testNowMs = Date.parse('2026-12-24T00:00:00.000Z');
  const escapedDesc = `Payment id="challengeId1234567890abcdef", realm="gateway.invalid", method="tempo", intent="charge", request="${tempoReq}", description="x\\\\\\"y", expires="2026-12-25T00:00:00.000Z"`;
  const parsed = parseMppChallenge(escapedDesc, endpoint, '20000', testNowMs);
  assert.ok(parsed);
  assert.equal(parsed.description, 'x\\"y');
  assert.equal(parsed.expires, '2026-12-25T00:00:00.000Z');

  // Escaped backslash right before closing quote must not swallow subsequent parameters
  const trailingBackslashDesc = `Payment id="challengeId1234567890abcdef", realm="gateway.invalid", method="tempo", intent="charge", request="${tempoReq}", description="trail\\\\", expires="2026-12-25T00:00:00.000Z"`;
  const parsedTrail = parseMppChallenge(trailingBackslashDesc, endpoint, '20000', testNowMs);
  assert.ok(parsedTrail);
  assert.equal(parsedTrail.description, 'trail\\');
  assert.equal(parsedTrail.expires, '2026-12-25T00:00:00.000Z');

  // Control chars in WWW-Authenticate header fail closed
  assert.equal(parseMppChallenge(escapedDesc + '\r\nX-Evil: 1', endpoint, '20000', testNowMs), null);
});

test('P1-11: paymentResult decodes MPP Payment-Receipt and preserves x402 backward compatibility', () => {
  const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const txHash = '0x' + 'a'.repeat(64);
  const timestamp = '2026-12-25T01:00:00.000Z';
  const mppReceiptHdr = b64u({ method: 'tempo', reference: txHash, status: 'success', timestamp });
  const tempoReq = b64u({
    amount: '20000',
    currency: '0x20C000000000000000000000b9537d11c60E8b50',
    methodDetails: { chainId: 4217 },
    recipient: base.payTo,
  });
  const mppCredToken = b64u({
    challenge: { id: 'challengeId1234567890abcdef', realm: 'gateway.invalid', method: 'tempo', intent: 'charge', request: tempoReq },
    payload: { type: 'hash', hash: txHash },
  });

  // 1) Direct MPP Payment-Receipt decoding with Authorization header
  const mppResp = Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': mppReceiptHdr } });
  const pr = paymentResult(mppResp, { company: 'AMD' }, 'Payment ' + mppCredToken);
  assert.equal(pr.status, 'gateway_reported');
  assert.equal(pr.protocol, 'mpp');
  assert.equal(pr.method, 'tempo');
  assert.equal(pr.settled, true);
  assert.equal(pr.network, 'eip155:4217');
  assert.equal(pr.reference, txHash);
  assert.equal(pr.txHash, txHash);
  assert.equal(pr.transaction, txHash);
  assert.equal(pr.amountUsdc, '0.02');
  assert.equal(pr.timestamp, timestamp);

  // 2) Direct MPP Payment-Receipt decoding without credential argument
  const prNoCred = paymentResult(mppResp, { company: 'AMD' });
  assert.equal(prNoCred.status, 'gateway_reported');
  assert.equal(prNoCred.protocol, 'mpp');
  assert.equal(prNoCred.settled, true);
  assert.equal(prNoCred.reference, txHash);
  assert.equal(prNoCred.txHash, txHash);
  assert.equal(prNoCred.network, 'eip155:4217');

  // 3) Rejects malformed/spoofed/conflicting MPP receipts and cross-protocol mismatches
  const dupReceiptHdr = Buffer.from(`{"method":"tempo","status":"failed","status":"success","reference":"${txHash}"}`).toString('base64url');
  for (const [headers, cred] of [
    [{}, 'Payment ' + mppCredToken],
    [{ 'payment-receipt': b64u({ method: 'tempo', reference: txHash, status: 'failed' }) }, 'Payment ' + mppCredToken],
    [{ 'payment-receipt': b64u({ method: 'other', reference: txHash, status: 'success' }) }, 'Payment ' + mppCredToken],
    [{ 'payment-receipt': b64u({ method: 'tempo', reference: 'not-a-tx', status: 'success' }) }, 'Payment ' + mppCredToken],
    [{ 'payment-receipt': b64u({ method: 'tempo', reference: txHash, status: 'success', timestamp: 'invalid-date' }) }, 'Payment ' + mppCredToken],
    [{ 'payment-receipt': dupReceiptHdr }, 'Payment ' + mppCredToken],
    [{ 'payment-receipt': mppReceiptHdr, 'payment-response': encode(receipt()) }, 'Payment ' + mppCredToken],
    [{ 'payment-receipt': mppReceiptHdr }, signed()],
    [{ 'payment-response': encode(receipt()) }, 'Payment ' + mppCredToken],
    [{ 'payment-receipt': b64u({ method: 'tempo', reference: '0x' + 'f'.repeat(64), status: 'success' }) }, 'Payment ' + mppCredToken],
  ]) {
    const bad = paymentResult(Response.json({ company: 'AMD' }, { headers }), { company: 'AMD' }, cred);
    assert.equal(bad.status, 'unknown');
  }

  // 4) MPP 402 rejection detail
  const rejInvalid = paymentResult(Response.json({ error: 'Invalid MPP credential: bad_sig' }, { status: 402 }), { error: 'Invalid MPP credential: bad_sig' }, 'Payment ' + mppCredToken);
  assert.equal(rejInvalid.status, 'rejected');
  assert.match(rejInvalid.message, /Invalid MPP payment authorization/);
  const rejSettle = paymentResult(Response.json({ error: 'MPP settlement failed: reverted' }, { status: 402 }), { error: 'MPP settlement failed: reverted' }, 'Payment ' + mppCredToken);
  assert.equal(rejSettle.status, 'rejected');
  assert.match(rejSettle.message, /Settlement failed/);

  // 5) x402 paymentResult exposes all typed fields as enumerable properties (JSON/spread parity with index.d.ts and MPP)
  const x402Pr = paymentResult(ok(receipt()), { company: 'NVIDIA' }, signed());
  assert.deepEqual(x402Pr, {
    status: 'gateway_reported',
    protocol: 'x402',
    settled: true,
    network: base.network,
    transaction: receipt().transaction,
    txHash: receipt().transaction,
    reference: receipt().transaction,
    amountUsdc: '0.02',
  });

  // 6) Empty or whitespace payment-response alongside x-payment-response MUST fail closed as conflicting
  for (const emptyPrimary of ['', '   ']) {
    const conflict = paymentResult(
      Response.json({ company: 'NVIDIA' }, { headers: { 'payment-response': emptyPrimary, 'x-payment-response': encode(receipt()) } }),
      { company: 'NVIDIA' },
      signed(),
      'x402',
    );
    assert.equal(conflict.status, 'unknown', `Empty primary payment-response (${JSON.stringify(emptyPrimary)}) must not fall through to x-payment-response`);
  }
});

test('P1-11: UltrathinkClient supports constructor and per-call paymentAuthorization with fail-closed validation', async () => {
  const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const txHash1 = '0x' + '1'.repeat(64);
  const txHash2 = '0x' + '2'.repeat(64);
  const mppReceipt = hash => b64u({ method: 'tempo', reference: hash, status: 'success', timestamp: '2026-12-25T01:15:00.000Z' });
  const tok1 = b64u({ challenge: { id: 'challengeOne1234567890', method: 'tempo', intent: 'charge' }, payload: { type: 'transaction', signature: '0x76aa' } });
  const tok2 = b64u({ challenge: { id: 'challengeTwo1234567890', method: 'tempo', intent: 'charge' }, payload: { type: 'transaction', signature: '0x76bb' } });

  // 1) Constructor paymentAuthorization: sends Authorization: Payment <token>, routes demo ticker to /v1/x402/, hidden from JSON, single-use, never sent to MCP or quote
  let seenAuth = [];
  const c = client(async (url, init) => {
    if (url.endsWith('/mcp')) {
      assert.equal(init.headers['authorization'], undefined);
      return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
    }
    if (url.includes('ticker=MSFT')) {
      assert.equal(init.headers['authorization'], undefined);
      const qBody = challenge('/v1/x402/equity-dd', [base]);
      return Response.json(qBody, { status: 402, headers: { 'payment-required': encode(qBody) } });
    }
    seenAuth.push({ url, auth: init.headers['authorization'] });
    return Response.json({ company: 'NVIDIA' }, { headers: { 'payment-receipt': mppReceipt(txHash1) } });
  }, { paymentAuthorization: '  Payment ' + tok1 + '  ', maxRetries: 2 });

  assert.ok(!JSON.stringify(c).includes(tok1));
  assert.deepEqual(await c.listTools(), []);
  assert.equal((await c.quote('equity-dd', 'MSFT')).status, 'quote');
  const res = await c.equityDD('NVDA');
  assert.equal(res.ok, true);
  assert.equal(seenAuth.length, 1);
  assert.match(seenAuth[0].url, /\/v1\/x402\/equity-dd/);
  assert.equal(seenAuth[0].auth, 'Payment ' + tok1);
  assert.equal(res.payment.status, 'gateway_reported');
  assert.equal(res.payment.protocol, 'mpp');
  assert.equal(res.payment.settled, true);
  assert.equal(res.payment.txHash, txHash1);
  assert.equal(res.payment.network, 'eip155:4217');
  // Instance-level paymentAuthorization is single-use
  await assert.rejects(c.equityDD('AMD'), /already attempted/);

  // 2) Per-call paymentAuthorization across sequential requests on one shared client
  const perCallLog = [];
  const shared = client(async (url, init) => {
    perCallLog.push({ url, auth: init.headers['authorization'] });
    const hash = perCallLog.length === 1 ? txHash1 : txHash2;
    return Response.json({ ok: true, url }, { headers: { 'payment-receipt': mppReceipt(hash) } });
  });
  const r1 = await shared.equityDD('NVDA', { paymentAuthorization: tok1 });
  const r2 = await shared.webExtract('https://example.com/page', { paymentAuthorization: 'Payment ' + tok2 });
  assert.equal(r1.ok, true);
  assert.equal(r1.payment.txHash, txHash1);
  assert.equal(r2.ok, true);
  assert.equal(r2.payment.txHash, txHash2);
  assert.equal(perCallLog[0].auth, 'Payment ' + tok1);
  assert.match(perCallLog[0].url, /\/v1\/x402\/equity-dd/);
  assert.equal(perCallLog[1].auth, 'Payment ' + tok2);
  assert.match(perCallLog[1].url, /\/v1\/x402\/web-extract/);

  // 3) Fail-closed validation: CR/LF/control chars, bad schemes, conflicting auth headers, HTTP gateway, quote option, echoed token, missing receipt
  let badCalls = 0;
  const spyFetch = async () => { badCalls++; return Response.json({ ok: true }); };
  for (const badToken of ['tok\r\nX-Injected: 1', 'tok\n', 'tok\x00', 'Bearer secret', 'Payment ', 'tok with space', 12345]) {
    assert.throws(() => new UltrathinkClient({ baseUrl: origin, paymentAuthorization: badToken }), TypeError);
    await assert.rejects(client(spyFetch).equityDD('AMD', { paymentAuthorization: badToken }), TypeError);
  }
  await assert.rejects(client(spyFetch, { apiKey: secret, paymentAuthorization: tok1 }).equityDD('AMD'), /either/);
  await assert.rejects(client(spyFetch, { paymentSignature: signed(), paymentAuthorization: tok1 }).equityDD('AMD'), /either/);
  await assert.rejects(client(spyFetch, { apiKey: secret }).equityDD('AMD', { paymentAuthorization: tok1 }), /either/);
  await assert.rejects(client(spyFetch, { paymentSignature: signed() }).equityDD('AMD', { paymentAuthorization: tok1 }), /either/);
  await assert.rejects(client(spyFetch, { baseUrl: 'http://gateway.invalid', paymentAuthorization: tok1 }).equityDD('AMD'), /HTTPS/);
  await assert.rejects(client(spyFetch).quote('equity-dd', 'NVDA', { paymentAuthorization: tok1 }), TypeError);
  assert.equal(badCalls, 0);

  // Missing Payment-Receipt on 200 fails closed (ok: false, status: 'unknown')
  const noReceiptRes = await client(async () => Response.json({ company: 'AMD' })).equityDD('AMD', { paymentAuthorization: tok1 });
  assert.equal(noReceiptRes.ok, false);
  assert.equal(noReceiptRes.payment.status, 'unknown');

  // Gateway echoing paymentAuthorization token triggers guardedText -> SETTLEMENT_UNKNOWN without leaking token
  const echoClient = client(async () => Response.json({ leaked: tok1 }, { headers: { 'payment-receipt': mppReceipt(txHash1) } }));
  await assert.rejects(
    echoClient.equityDD('AMD', { paymentAuthorization: tok1 }),
    err => err.code === 'SETTLEMENT_UNKNOWN' && !err.message.includes(tok1),
  );
});

test('Apex v2 Security Regressions: fail-closed MPP receipt, no cross-protocol spoof, LLM tool strip, dual MPP conflict, strict quoted-pair', async () => {
  const { createOpenAITools, createAnthropicTools } = await import('../index.mjs');
  const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const txHash = '0x' + '9'.repeat(64);
  const validMppReceipt = b64u({ method: 'tempo', reference: txHash, status: 'success', timestamp: '2026-12-25T02:00:00.000Z' });
  const tok1 = b64u({ challenge: { id: 'challengeOne1234567890', method: 'tempo', intent: 'charge' }, payload: { type: 'transaction', signature: '0x76aa' } });
  const tok2 = b64u({ challenge: { id: 'challengeTwo1234567890', method: 'tempo', intent: 'charge' }, payload: { type: 'transaction', signature: '0x76bb' } });

  // 1) Duplicate-key / malformed MPP credential MUST fail closed (never silently skip credential validation)
  const dupCred = Buffer.from('{"challenge":{"method":"other","method":"tempo"},"payload":{"type":"hash","hash":"0x00"}}').toString('base64url');
  const nonStrReqCred = b64u({ challenge: { id: 'challengeOne1234567890', method: 'tempo', intent: 'charge', request: { amount: '1' } } });
  const missingHashCred = b64u({ challenge: { id: 'challengeOne1234567890', method: 'tempo', intent: 'charge' }, payload: { type: 'hash' } });
  for (const badCred of ['Payment ' + dupCred, 'Payment !!!not-b64!!!', 'Payment ' + nonStrReqCred, 'Payment ' + missingHashCred]) {
    const res = paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': validMppReceipt } }), { company: 'AMD' }, badCred, 'mpp');
    assert.equal(res.status, 'unknown', 'Expected fail-closed unknown for ' + badCred);
  }

  // 2) Cross-protocol receipt spoofing blocked: x402 Payment-Signature (even v1 or 'Payment '-prefixed) NEVER accepts Payment-Receipt
  const x402V1Sig = encode({ x402Version: 1, accepted: base, payload: {} });
  for (const spoofedSig of [x402V1Sig, 'Payment ' + tok1, signed()]) {
    const res = await client(
      async () => Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': validMppReceipt } }),
      { paymentSignature: spoofedSig },
    ).equityDD('AMD');
    assert.equal(res.ok, false);
    assert.equal(res.payment.status, 'unknown');
  }
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': validMppReceipt } }), { company: 'AMD' }, x402V1Sig).status,
    'unknown',
  );

  // 3) LLM tool executor MUST strip paymentAuthorization alongside forcePaid
  const toolCalls = [];
  const toolClient = client(async (url, init) => {
    toolCalls.push({ url, auth: init.headers['authorization'] });
    return Response.json({ company: 'NVIDIA' });
  });
  const oai = createOpenAITools(toolClient);
  const ant = createAnthropicTools(toolClient);
  const rEq = await oai.execute('equity_due_diligence', { ticker: 'NVDA', forcePaid: true, paymentAuthorization: tok1 });
  const rIn = await ant.execute('insider_trades', { ticker: 'NVDA', forcePaid: true, paymentAuthorization: tok1 });
  assert.equal(rEq.ok, true);
  assert.equal(rIn.ok, true);
  assert.match(toolCalls[0].url, /\/v1\/demo\/equity-dd/);
  assert.equal(toolCalls[0].auth, undefined);
  assert.equal(toolCalls[1].auth, undefined);

  // 4) Combining constructor paymentAuthorization + per-call paymentAuthorization throws before dispatch
  let conflictCalls = 0;
  await assert.rejects(
    client(async () => { conflictCalls++; return Response.json({}); }, { paymentAuthorization: tok1 })
      .equityDD('AMD', { paymentAuthorization: tok2 }),
    /either/,
  );
  assert.equal(conflictCalls, 0);

  // 5) Invalid quoted-pair escape (\a) in WWW-Authenticate is rejected
  const reqB64 = b64u({ amount: '20000', currency: '0x20c000000000000000000000b9537d11c60e8b50', recipient: '0x' + 'b'.repeat(40), methodDetails: { chainId: 4217 } });
  const badEsc = `Payment id="challengeOne1234567890", realm="api.eurocompliancestudio.com", method="tempo", intent="charge", description="bad\\aescape", request="${reqB64}"`;
  assert.equal(parseMppChallenge(badEsc, 'https://api.eurocompliancestudio.com/v1/x402/equity-dd', '20000'), null);

  // 6) x402 duplicate-key quote & receipt headers MUST fail closed (decodeStrictJson)
  const dupX402Receipt = Buffer.from(
    `{"success":false,"success":true,"network":"${base.network}","amount_usdc":"999999","amount_usdc":"0.02","transaction":"${txHash}"}`,
  ).toString('base64');
  assert.equal(paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-response': dupX402Receipt } }), { company: 'AMD' }, signed()).status, 'unknown');
  const dupX402QuoteBody = challenge('/v1/x402/equity-dd', [base]);
  const dupX402QuoteHdr = Buffer.from(
    `{"x402Version":1,"x402Version":2,"resource":{"url":"${origin}/v1/x402/equity-dd"},"accepts":[${JSON.stringify(base)}]}`,
  ).toString('base64');
  assert.equal(readQuote(dupX402QuoteBody, new Headers({ 'payment-required': dupX402QuoteHdr }), `${origin}/v1/x402/equity-dd`), null);

  // 7) MPP receipt rejects empty {}, challengeId mismatch, invalid recipient, bogus payload.type, and impossible calendar dates (Feb 31)
  const badRecipReq = b64u({ amount: '20000', currency: '0x20c000000000000000000000b9537d11c60e8b50', recipient: 'NOT_AN_ADDRESS', methodDetails: { chainId: 4217 } });
  const cidReceipt = b64u({ method: 'tempo', reference: txHash, status: 'success', challengeId: 'expectedChallengeId123456' });
  const feb31Receipt = b64u({ method: 'tempo', reference: txHash, status: 'success', timestamp: '2026-02-31T00:00:00Z' });
  for (const [hdr, cred] of [
    [validMppReceipt, 'Payment ' + b64u({})],
    [cidReceipt, 'Payment ' + b64u({ challenge: { id: 'wrongChallengeId99999999', method: 'tempo', intent: 'charge' } })],
    [validMppReceipt, 'Payment ' + b64u({ challenge: { id: 'challengeOne1234567890', method: 'tempo', intent: 'charge', request: badRecipReq } })],
    [validMppReceipt, 'Payment ' + b64u({ challenge: { id: 'challengeOne1234567890', method: 'tempo', intent: 'charge' }, payload: { type: 'bogus' } })],
    [feb31Receipt, 'Payment ' + tok1],
  ]) {
    assert.equal(paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': hdr } }), { company: 'AMD' }, cred, 'mpp').status, 'unknown');
  }
  const feb31Challenge = `Payment id="challengeOne1234567890", realm="api.eurocompliancestudio.com", method="tempo", intent="charge", expires="2026-02-31T00:00:00Z", request="${reqB64}"`;
  assert.equal(parseMppChallenge(feb31Challenge, 'https://api.eurocompliancestudio.com/v1/x402/equity-dd', '20000'), null);

  // 8) safeSite rejects backslash parser-differential SSRF and cross-scheme ports (:80 on https, :443 on http)
  const cNoNet = client(async () => { throw new Error('must not fetch'); });
  for (const badSite of ['https://public.example\\@127.0.0.1/', 'https://public.example:80/foo', 'http://public.example:443/foo']) {
    await assert.rejects(cNoNet.webExtract(badSite), TypeError);
  }
});

test('Red-Team P2: decodeStrictJson rejects mixed base64/base64url and non-canonical trailing pad bits; decodeMppReceipt rejects conflicting challengeId/id', () => {
  const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const txHash = '0x' + 'c'.repeat(64);
  const cid = 'challengeOne1234567890';
  const validCred = 'Payment ' + b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge' }, payload: { type: 'transaction', signature: '0x76aa' } });

  // 1) Mixed base64 (+/) and base64url (-_) alphabet in the same encoded string MUST be rejected
  const mixedPayload = { method: 'tempo', reference: txHash, status: 'success', note: '>>>???\u00ff\u00fe' };
  const stdB64 = Buffer.from(JSON.stringify(mixedPayload), 'utf8').toString('base64');
  assert.ok(stdB64.includes('+') && stdB64.includes('/'), 'fixture must contain both + and /');
  const mixedB64 = stdB64.replace('+', '-'); // keeps '/' (standard) while introducing '-' (base64url)
  assert.ok(mixedB64.includes('/') && mixedB64.includes('-'));
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': mixedB64 } }), { company: 'AMD' }, validCred, 'mpp').status,
    'unknown',
    'mixed base64/base64url receipt must fail closed',
  );
  // Canonical std base64 and canonical base64url of the same payload both succeed
  const canonUrl = Buffer.from(JSON.stringify(mixedPayload), 'utf8').toString('base64url');
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': stdB64 } }), { company: 'AMD' }, validCred, 'mpp').status,
    'gateway_reported',
  );
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': canonUrl } }), { company: 'AMD' }, validCred, 'mpp').status,
    'gateway_reported',
  );

  // 2) Non-canonical trailing pad bits (e.g. ...fR== vs ...fQ==) MUST be rejected
  // Find a valid receipt whose JSON byte length % 3 === 1 so standard base64 ends with 'fQ==' (closing '}' = 0x7d)
  const padPayload = { method: 'tempo', reference: txHash, status: 'success', k: 'x' };
  while (Buffer.byteLength(JSON.stringify(padPayload), 'utf8') % 3 !== 1) padPayload.k += 'x';
  const canonPadded = Buffer.from(JSON.stringify(padPayload), 'utf8').toString('base64');
  assert.ok(canonPadded.endsWith('fQ=='), 'expected canonical ending fQ==, got ' + canonPadded.slice(-6));
  const mutatedPadded = canonPadded.slice(0, -4) + 'fR==';
  const mutatedUnpadded = mutatedPadded.slice(0, -2);
  // Sanity check that raw atob() would silently decode mutatedPadded to identical JSON!
  assert.equal(atob(mutatedPadded), atob(canonPadded));
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': canonPadded } }), { company: 'AMD' }, validCred, 'mpp').status,
    'gateway_reported',
  );
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': mutatedPadded } }), { company: 'AMD' }, validCred, 'mpp').status,
    'unknown',
    'non-canonical trailing pad bits (padded fR==) must fail closed',
  );
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': mutatedUnpadded } }), { company: 'AMD' }, validCred, 'mpp').status,
    'unknown',
    'non-canonical trailing pad bits (unpadded fR) must fail closed',
  );

  // Also verify non-canonical base64url is rejected in parseMppChallenge request parameter
  const reqObj = { amount: '20000', currency: '0x20c000000000000000000000b9537d11c60e8b50', recipient: base.payTo, methodDetails: { chainId: 4217 }, p: '' };
  while (Buffer.byteLength(JSON.stringify(reqObj), 'utf8') % 3 !== 1) reqObj.p += 'a';
  const canonReq = Buffer.from(JSON.stringify(reqObj), 'utf8').toString('base64url');
  assert.ok(canonReq.endsWith('fQ'), 'expected canonical base64url ending fQ, got ' + canonReq.slice(-4));
  const mutatedReq = canonReq.slice(0, -2) + 'fR';
  const endpoint = `${origin}/v1/x402/equity-dd`;
  assert.ok(parseMppChallenge(`Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${canonReq}"`, endpoint, '20000'));
  assert.equal(parseMppChallenge(`Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${mutatedReq}"`, endpoint, '20000'), null);

  // 3) Conflicting receipt.challengeId and receipt.id MUST fail closed (with and without credential)
  const conflictingReceipt = b64u({ method: 'tempo', reference: txHash, status: 'success', challengeId: cid, id: 'otherChallenge99999999' });
  const agreeingReceipt = b64u({ method: 'tempo', reference: txHash, status: 'success', challengeId: cid, id: cid });
  const badTypeIdReceipt = b64u({ method: 'tempo', reference: txHash, status: 'success', challengeId: cid, id: 12345 });
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': conflictingReceipt } }), { company: 'AMD' }, validCred, 'mpp').status,
    'unknown',
    'conflicting challengeId and id must fail closed with credential',
  );
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': conflictingReceipt } }), { company: 'AMD' }).status,
    'unknown',
    'conflicting challengeId and id must fail closed without credential',
  );
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': badTypeIdReceipt } }), { company: 'AMD' }, validCred, 'mpp').status,
    'unknown',
    'non-string id alongside challengeId must fail closed',
  );
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': agreeingReceipt } }), { company: 'AMD' }, validCred, 'mpp').status,
    'gateway_reported',
    'agreeing challengeId and id matching credential must succeed',
  );

  // 4) Omega v3: reject empty/invalid challengeId and missing payload in decodeMppReceipt
  const emptyCidReceipt = b64u({ method: 'tempo', reference: txHash, status: 'success', challengeId: '' });
  const emptyCidCred = b64u({ challenge: { id: '', method: 'tempo', intent: 'charge' }, payload: { type: 'transaction', signature: '0x76aa' } });
  const noPayloadCred = b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge' } });
  assert.equal(paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': emptyCidReceipt } }), { company: 'AMD' }, 'Payment ' + emptyCidCred, 'mpp').status, 'unknown');
  assert.equal(paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': agreeingReceipt } }), { company: 'AMD' }, 'Payment ' + noPayloadCred, 'mpp').status, 'unknown');
});

test('v1.7.5: MPP expiration enforcement (expires <= nowMs rejected, +1000ms accepted), identical dual headers, and escaped \\u0061 duplicate keys', () => {
  const endpoint = `${origin}/v1/x402/equity-dd`;
  const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const tempoReq = b64u({
    amount: '20000',
    currency: '0x20C000000000000000000000b9537d11c60E8b50',
    methodDetails: { chainId: 4217 },
    recipient: base.payTo,
  });
  const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
  const mkHdr = (exp) => `Payment id="challengeId1234567890abcdef", realm="gateway.invalid", method="tempo", intent="charge", request="${tempoReq}", expires="${exp}"`;

  // Expired (expires < nowMs) and boundary (expires === nowMs) MUST return null
  assert.equal(parseMppChallenge(mkHdr(new Date(nowMs - 1000).toISOString()), endpoint, '20000', nowMs), null);
  assert.equal(parseMppChallenge(mkHdr(new Date(nowMs).toISOString()), endpoint, '20000', nowMs), null);
  assert.equal(parseMppChallenge(mkHdr(''), endpoint, '20000', nowMs), null);

  // Strictly future (expires === nowMs + 1000) MUST pass
  const futureExp = new Date(nowMs + 1000).toISOString();
  const validMpp = parseMppChallenge(mkHdr(futureExp), endpoint, '20000', nowMs);
  assert.ok(validMpp);
  assert.equal(validMpp.expires, futureExp);
  assert.equal(validMpp.amountUsdc, '0.02');

  // readQuote forwards nowMs and skips duplicate decode when payment-required === x-payment-required
  const body = challenge('/v1/x402/equity-dd', [base, sol]);
  const encodedBody = encode(body);
  const expiredQuote = readQuote(
    body,
    new Headers({
      'payment-required': encodedBody,
      'x-payment-required': encodedBody,
      'www-authenticate': mkHdr(new Date(nowMs).toISOString()),
    }),
    endpoint,
    nowMs,
  );
  assert.ok(expiredQuote);
  assert.equal(expiredQuote.offers.length, 2);
  assert.equal(expiredQuote.mppOffers, undefined, 'expired MPP offer must be omitted from readQuote');

  const freshQuote = readQuote(
    body,
    new Headers({
      'payment-required': encodedBody,
      'x-payment-required': encodedBody,
      'www-authenticate': mkHdr(futureExp),
    }),
    endpoint,
    nowMs,
  );
  assert.ok(freshQuote);
  assert.equal(freshQuote.mppOffers?.length, 1);
  assert.equal(freshQuote.mppOffers[0].expires, futureExp);

  // Mismatched x-payment-required still fails closed
  const alteredBody = challenge('/v1/x402/equity-dd', [{ ...base, amount: '30000' }]);
  assert.equal(
    readQuote(
      body,
      new Headers({ 'payment-required': encodedBody, 'x-payment-required': encode(alteredBody) }),
      endpoint,
      nowMs,
    ),
    null,
  );

  // Escaped \u0061 duplicate keys caught in optimized hasRepeatedJsonKeys & decodeStrictJson
  assert.equal(hasRepeatedJsonKeys('{"a":1,"\\u0061":2}'), true);
  assert.equal(hasRepeatedJsonKeys('{"\\u0061":1,"a":2}'), true);
  assert.equal(hasRepeatedJsonKeys('{"a":1,"\\u0062":2}'), false);
  assert.equal(hasRepeatedJsonKeys('{"nested":{"k":1,"\\u006b":2}}'), true);
  const escDupReq = Buffer.from(
    `{"\\u0061mount":"999999","amount":"20000","currency":"0x20C000000000000000000000b9537d11c60E8b50","methodDetails":{"chainId":4217},"recipient":"${base.payTo}"}`,
  ).toString('base64url');
  assert.equal(
    parseMppChallenge(`Payment id="challengeId1234567890abcdef", realm="gateway.invalid", method="tempo", intent="charge", request="${escDupReq}"`, endpoint, '20000', nowMs),
    null,
  );
  const escDupX402 = Buffer.from(
    `{"x402Version":2,"resource":{"url":"${endpoint}"},"accepts":[{"\\u0061mount":"999999","amount":"20000","network":"${base.network}","scheme":"exact","asset":"${base.asset}","payTo":"${base.payTo}"}]}`,
  ).toString('base64');
  assert.equal(
    readQuote(challenge('/v1/x402/equity-dd', [base]), new Headers({ 'payment-required': escDupX402 }), endpoint, nowMs),
    null,
  );

  // Leading UTF-8 BOM (0xEF 0xBB 0xBF) in base64url payment-required & MPP payment-receipt MUST fail closed (RFC 8259 §8.1)
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const bomQuoteHdr = Buffer.concat([bom, Buffer.from(JSON.stringify(body), 'utf8')]).toString('base64url');
  assert.equal(readQuote(body, new Headers({ 'payment-required': bomQuoteHdr }), endpoint, nowMs), null);
  const txHash = '0x' + 'd'.repeat(64);
  const mppReceiptPayload = JSON.stringify({ method: 'tempo', reference: txHash, status: 'success' });
  const bomMppReceipt = Buffer.concat([bom, Buffer.from(mppReceiptPayload, 'utf8')]).toString('base64url');
  const validMppReceiptClean = Buffer.from(mppReceiptPayload, 'utf8').toString('base64url');
  const mppCred = 'Payment ' + b64u({ challenge: { id: 'challengeId1234567890abcdef', method: 'tempo', intent: 'charge' }, payload: { type: 'transaction', signature: '0x76aa' } });
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': validMppReceiptClean } }), { company: 'AMD' }, mppCred, 'mpp').status,
    'gateway_reported',
  );
  assert.equal(
    paymentResult(Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': bomMppReceipt } }), { company: 'AMD' }, mppCred, 'mpp').status,
    'unknown',
    'UTF-8 BOM prefixed MPP payment-receipt must fail closed',
  );
});

test('v1.7.6: parseMppChallenge preserves request & opaque and decodeMppReceipt accepts validated object-form challenge.request', async () => {
  const path = '/v1/x402/equity-dd';
  const endpoint = `${origin}${path}`;
  const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const nowMs = Date.parse('2026-12-26T12:00:00.000Z');
  const futureExp = '2099-12-31T23:59:59.000Z';
  const reqObj = {
    amount: '20000',
    currency: '0x20C000000000000000000000b9537d11c60E8b50',
    methodDetails: { chainId: 4217 },
    recipient: base.payTo,
  };
  const requestB64 = b64u(reqObj);
  const opaqueB64 = b64u({ _mpp_nonce: 'nonce_1234567890abcdef', route: path });
  const cid = 'challengeId1234567890abcdef';

  // 1) parseMppChallenge and client.quote() preserve raw request & opaque on mppOffers[0]
  const wwwWithOpaque = `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", description="Equity DD", expires="${futureExp}", opaque="${opaqueB64}"`;
  const parsed = parseMppChallenge(wwwWithOpaque, endpoint, '20000', nowMs);
  assert.ok(parsed);
  assert.equal(parsed.request, requestB64);
  assert.equal(parsed.opaque, opaqueB64);
  assert.equal(parsed.challengeId, cid);
  assert.equal(parsed.realm, 'gateway.invalid');
  assert.equal(parsed.expires, futureExp);

  // Verify via full client.quote() path
  const quoteBody = challenge(path, [base, sol]);
  const q = await client(async () => Response.json(quoteBody, {
    status: 402,
    headers: { 'payment-required': encode(quoteBody), 'www-authenticate': wwwWithOpaque },
  })).quote('equity-dd', 'AMD');
  assert.equal(q.mppOffers?.length, 1);
  assert.equal(q.mppOffers[0].request, requestB64);
  assert.equal(q.mppOffers[0].opaque, opaqueB64);

  // When opaque is omitted, request is still preserved and opaque is omitted (not undefined property noise)
  const wwwNoOpaque = `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", expires="${futureExp}"`;
  const parsedNoOpaque = parseMppChallenge(wwwNoOpaque, endpoint, '20000', nowMs);
  assert.ok(parsedNoOpaque);
  assert.equal(parsedNoOpaque.request, requestB64);
  assert.equal(Object.hasOwn(parsedNoOpaque, 'opaque'), false);

  // Canonical padded opaque values (rem 2 zero low 4 bits, rem 3 zero low 2 bits) succeed
  for (const goodOpaque of ['AA==', 'YWI=']) {
    const parsedGood = parseMppChallenge(
      `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", expires="${futureExp}", opaque="${goodOpaque}"`,
      endpoint,
      '20000',
      nowMs,
    );
    assert.ok(parsedGood, `Must accept canonical padded opaque=${goodOpaque}`);
    assert.equal(parsedGood.opaque, goodOpaque);
  }

  // Request explicit length bound (<= 8192 accepted, > 8192 rejected while still well below 16384 header cap)
  const boundedReqB64 = b64u({ ...reqObj, pad: 'x'.repeat(5900) });
  assert.ok(boundedReqB64.length > 7500 && boundedReqB64.length <= 8192, `expected <=8192 request, got ${boundedReqB64.length}`);
  const parsedBoundedReq = parseMppChallenge(
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${boundedReqB64}", expires="${futureExp}"`,
    endpoint,
    '20000',
    nowMs,
  );
  assert.ok(parsedBoundedReq);
  assert.equal(parsedBoundedReq.request, boundedReqB64);

  const oversizeReqB64 = b64u({ ...reqObj, pad: 'x'.repeat(6100) });
  assert.ok(oversizeReqB64.length > 8192 && oversizeReqB64.length < 10000, `expected >8192 and <10000 request, got ${oversizeReqB64.length}`);
  const oversizeHdr = `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${oversizeReqB64}", expires="${futureExp}"`;
  assert.ok(oversizeHdr.length < 16384, 'oversize request test must stay under 16384 header cap to test 8192 request cap non-vacuously');

  // Malformed opaque (including non-canonical trailing bits AB== / YWJ=) or non-base64url / oversize request fails closed
  const stdReqB64 = Buffer.from(JSON.stringify({ ...reqObj, note: '>>>???\u00ff' }), 'utf8').toString('base64');
  assert.ok(stdReqB64.includes('+') || stdReqB64.includes('/'));
  for (const badHeader of [
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque=""`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="abc+def/ghi="`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="abc.def~ghi"`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="abc def"`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="a"`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="ab="`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="a=="`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="AB=="`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="AB"`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="YWJ="`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="YWJ"`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${requestB64}", opaque="${'a'.repeat(4097)}"`,
    `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${stdReqB64}"`,
    oversizeHdr,
  ]) {
    assert.equal(parseMppChallenge(badHeader, endpoint, '20000', nowMs), null, `Must reject invalid challenge header: ${badHeader.slice(0, 120)}`);
  }

  // 2) paymentResult() accepts valid object-form cred.challenge.request (both hash and transaction payloads, plus top-level chainId)
  const txHash = '0x' + 'e'.repeat(64);
  const receiptTimestamp = '2026-12-26T12:01:00.000Z';
  const mppReceiptHdr = b64u({ method: 'tempo', reference: txHash, status: 'success', timestamp: receiptTimestamp, challengeId: cid });

  const objReqHashCred = b64u({
    challenge: { id: cid, realm: 'gateway.invalid', method: 'tempo', intent: 'charge', request: reqObj, expires: futureExp, opaque: opaqueB64 },
    payload: { type: 'hash', hash: txHash },
  });
  const prObjHash = paymentResult(
    Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': mppReceiptHdr } }),
    { company: 'AMD' },
    'Payment ' + objReqHashCred,
    'mpp',
  );
  assert.equal(prObjHash.status, 'gateway_reported');
  assert.equal(prObjHash.protocol, 'mpp');
  assert.equal(prObjHash.method, 'tempo');
  assert.equal(prObjHash.settled, true);
  assert.equal(prObjHash.network, 'eip155:4217');
  assert.equal(prObjHash.reference, txHash);
  assert.equal(prObjHash.txHash, txHash);
  assert.equal(prObjHash.transaction, txHash);
  assert.equal(prObjHash.amountUsdc, '0.02');
  assert.equal(prObjHash.timestamp, receiptTimestamp);

  const objReqTxCred = b64u({
    challenge: { id: cid, realm: 'gateway.invalid', method: 'tempo', intent: 'charge', request: reqObj, expires: futureExp, opaque: opaqueB64 },
    payload: { type: 'transaction', signature: '0x76aa' },
  });
  const prObjTx = paymentResult(
    Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': mppReceiptHdr } }),
    { company: 'AMD' },
    'Payment ' + objReqTxCred,
    'mpp',
  );
  assert.equal(prObjTx.status, 'gateway_reported');
  assert.equal(prObjTx.amountUsdc, '0.02');

  // Top-level chainId object form (accepted by Gateway mpp.js:819)
  const objReqTopChainCred = b64u({
    challenge: {
      id: cid,
      realm: 'gateway.invalid',
      method: 'tempo',
      intent: 'charge',
      request: { amount: '20000', currency: reqObj.currency, recipient: base.payTo, chainId: 4217 },
    },
    payload: { type: 'hash', hash: txHash },
  });
  const prTopChain = paymentResult(
    Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': mppReceiptHdr } }),
    { company: 'AMD' },
    'Payment ' + objReqTopChainCred,
    'mpp',
  );
  assert.equal(prTopChain.status, 'gateway_reported');
  assert.equal(prTopChain.amountUsdc, '0.02');

  // End-to-end UltrathinkClient with object-form cred.challenge.request never misclassifies confirmed payment as SETTLEMENT_UNKNOWN
  const e2eRes = await client(async () => Response.json(
    { company: 'AMD' },
    { headers: { 'payment-receipt': mppReceiptHdr } },
  )).equityDD('AMD', { paymentAuthorization: objReqHashCred });
  assert.equal(e2eRes.ok, true);
  assert.equal(e2eRes.payment.status, 'gateway_reported');
  assert.equal(e2eRes.payment.txHash, txHash);
  assert.equal(e2eRes.payment.amountUsdc, '0.02');

  // 3) paymentResult() still fails closed on null, array, missing fields, mismatched method/intent, bad chainId, and prototype-polluted objects
  const protoPollutedRaw = Buffer.from(
    `{"challenge":{"id":"${cid}","method":"tempo","intent":"charge","request":{"__proto__":{"polluted":true},"amount":"20000","currency":"${reqObj.currency}","recipient":"${base.payTo}","methodDetails":{"chainId":4217}}},"payload":{"type":"hash","hash":"${txHash}"}}`,
    'utf8',
  ).toString('base64url');
  const nestedProtoPollutedRaw = Buffer.from(
    `{"challenge":{"id":"${cid}","method":"tempo","intent":"charge","request":{"amount":"20000","currency":"${reqObj.currency}","recipient":"${base.payTo}","methodDetails":{"__proto__":{"polluted":true},"chainId":4217}}},"payload":{"type":"hash","hash":"${txHash}"}}`,
    'utf8',
  ).toString('base64url');
  const constructorPollutedRaw = Buffer.from(
    `{"challenge":{"id":"${cid}","method":"tempo","intent":"charge","request":{"constructor":{"prototype":{"polluted":true}},"amount":"20000","currency":"${reqObj.currency}","recipient":"${base.payTo}","methodDetails":{"chainId":4217}}},"payload":{"type":"hash","hash":"${txHash}"}}`,
    'utf8',
  ).toString('base64url');

  const badObjectCreds = [
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: null }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: [reqObj] }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: 12345 }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: {} }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: { currency: reqObj.currency, recipient: base.payTo, methodDetails: { chainId: 4217 } } }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: { amount: '20000', recipient: base.payTo, methodDetails: { chainId: 4217 } } }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: { amount: '20000', currency: reqObj.currency, methodDetails: { chainId: 4217 } } }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: { amount: '20000', currency: reqObj.currency, recipient: base.payTo } }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: { amount: '20000', currency: reqObj.currency, recipient: base.payTo, methodDetails: { chainId: 1 } } }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: { amount: '20000', currency: reqObj.currency, recipient: base.payTo, methodDetails: { chainId: '4217' } } }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: { amount: '20000', currency: reqObj.currency, recipient: base.payTo, methodDetails: { chainId: 4217 }, chainId: 1 } }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: { amount: '20000', currency: reqObj.currency, recipient: base.payTo, methodDetails: null } }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'other', intent: 'charge', request: reqObj }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'session', request: reqObj }, payload: { type: 'hash', hash: txHash } }),
    b64u({ challenge: { id: cid, method: 'tempo', intent: 'charge', request: stdReqB64 }, payload: { type: 'hash', hash: txHash } }),
    protoPollutedRaw,
    nestedProtoPollutedRaw,
    constructorPollutedRaw,
  ];
  for (const badCred of badObjectCreds) {
    const res = paymentResult(
      Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': mppReceiptHdr } }),
      { company: 'AMD' },
      'Payment ' + badCred,
      'mpp',
    );
    assert.equal(res.status, 'unknown', `Expected unknown for invalid cred: ${badCred.slice(0, 80)}`);
  }
});

test('v1.7.7: enumerable x402 PaymentResult serialization, null/non-object response guard, and RFC 9110 multi-challenge WWW-Authenticate', async () => {
  // 1) Bug #8: x402 PaymentResult serializes protocol, settled, txHash, reference cleanly via JSON.stringify and object spread
  const x402Pr = paymentResult(ok(receipt()), { company: 'NVIDIA' }, signed(), 'x402');
  const expected = {
    status: 'gateway_reported',
    protocol: 'x402',
    settled: true,
    network: base.network,
    transaction: receipt().transaction,
    txHash: receipt().transaction,
    reference: receipt().transaction,
    amountUsdc: '0.02',
  };
  assert.deepEqual(JSON.parse(JSON.stringify(x402Pr)), expected);
  assert.deepEqual({ ...x402Pr }, expected);

  // 2) Bug #8 / Fuzzer guard: null, undefined, primitive, or headerless response returns unknownPayment() without throwing TypeError
  for (const badResp of [null, undefined, 'bad', 42, true, { ok: true, status: 200 }, { ok: true, status: 200, headers: null }]) {
    const res = paymentResult(badResp, { company: 'NVIDIA' }, signed());
    assert.equal(res.status, 'unknown');
    assert.match(res.message, /before retrying/);
    const mppRes = paymentResult(badResp, { company: 'NVIDIA' }, 'Payment abc', 'mpp');
    assert.equal(mppRes.status, 'unknown');
  }

  // 3) Bug #10: RFC 9110 multi-challenge WWW-Authenticate parsing (Bearer + Payment, Payment + Bearer, Basic/Negotiate token68, Digest unquoted tokens, quoted Payment trap)
  const path = '/v1/x402/equity-dd';
  const endpoint = `${origin}${path}`;
  const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const nowMs = Date.parse('2026-12-26T12:00:00.000Z');
  const futureExp = '2099-12-31T23:59:59.000Z';
  const reqObj = {
    amount: '20000',
    currency: '0x20C000000000000000000000b9537d11c60E8b50',
    methodDetails: { chainId: 4217 },
    recipient: base.payTo,
  };
  const reqB64 = b64u(reqObj);
  const cid = 'challengeId1234567890abcdef';
  const paymentChal = `Payment id="${cid}", realm="gateway.invalid", method="tempo", intent="charge", request="${reqB64}", expires="${futureExp}"`;

  const validMultiHeaders = [
    `Bearer realm="api.example.com", error="invalid_token", ${paymentChal}`,
    `${paymentChal}, Bearer realm="api.example.com", error="invalid_token"`,
    `Basic, ${paymentChal}, Negotiate`,
    `Negotiate YII+abc/def==, ${paymentChal}`,
    `${paymentChal}, Negotiate dG9rZW4=`,
    `Digest realm="api", qop=auth, nonce="abc123", ${paymentChal}, Bearer realm="other"`,
    `Bearer realm="Payment id=\\"fake\\", realm=\\"gateway.invalid\\"", ${paymentChal}`,
    new Headers([['www-authenticate', 'Bearer realm="api.example.com"'], ['www-authenticate', paymentChal]]).get('www-authenticate'),
  ];
  for (const hdr of validMultiHeaders) {
    const parsed = parseMppChallenge(hdr, endpoint, '20000', nowMs);
    assert.ok(parsed, `Expected valid multi-challenge header to parse: ${hdr}`);
    assert.equal(parsed.challengeId, cid);
    assert.equal(parsed.amountAtomic, '20000');
    assert.equal(parsed.request, reqB64);
  }

  // End-to-end client.quote() with multi-challenge WWW-Authenticate
  const quoteBody = challenge(path, [base, sol]);
  const q = await client(async () => Response.json(quoteBody, {
    status: 402,
    headers: {
      'payment-required': encode(quoteBody),
      'www-authenticate': `Bearer realm="api.example.com", error="invalid_token", ${paymentChal}`,
    },
  })).quote('equity-dd', 'AMD');
  assert.equal(q.mppOffers?.length, 1);
  assert.equal(q.mppOffers[0].challengeId, cid);

  // Reject duplicate Payment challenges, quoted-only fake Payment, and malformed multi-challenge headers
  const otherCid = 'challengeId9876543210fedcba';
  const secondPayment = `Payment id="${otherCid}", realm="gateway.invalid", method="tempo", intent="charge", request="${reqB64}"`;
  const invalidMultiHeaders = [
    `${paymentChal}, ${secondPayment}`,
    `${paymentChal}, Bearer realm="api", ${secondPayment}`,
    `Payment, ${paymentChal}`,
    `${paymentChal}, Payment`,
    `Bearer error_description="Use ${paymentChal.replace(/"/g, '\\"')}"`,
    `Bearer realm="unclosed, ${paymentChal}`,
    `${paymentChal}, Bearer realm="unclosed`,
    `Bearer realm="ok" ${paymentChal}`,
    `${paymentChal}, `,
    `, ${paymentChal}`,
    `Negotiate dG9rZW4==, foo=bar, ${paymentChal}`,
    `Bearer a b, ${paymentChal}`,
  ];
  for (const bad of invalidMultiHeaders) {
    assert.equal(parseMppChallenge(bad, endpoint, '20000', nowMs), null, `Must reject invalid/ambiguous WWW-Authenticate: ${bad.slice(0, 120)}`);
  }

  // Strictly O(n) ReDoS check on 16 KiB adversarial multi-challenge headers
  const advHeaders = [
    ('Bearer ' + 'a=b,'.repeat(4000)).slice(0, 16384),
    ('Basic, '.repeat(2500)).slice(0, 16384),
    ('Bearer ' + 'a'.repeat(8000) + '="' + 'b'.repeat(8000)).slice(0, 16384),
  ];
  const t0 = performance.now();
  for (const adv of advHeaders) {
    assert.equal(parseMppChallenge(adv, endpoint, '20000', nowMs), null);
  }
  assert.ok(performance.now() - t0 < 50, 'Multi-challenge parser must remain strictly O(n) on 16 KiB adversarial headers');
});
