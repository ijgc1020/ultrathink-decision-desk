import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UltrathinkClient } from '../index.mjs';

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
  baseUrl: origin, apiKey: '', paymentSignature: '', fetch, ...options,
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
  assert.deepEqual(response.payment, { status: 'gateway_reported', transaction: receipt().transaction, network: base.network, amountUsdc: '0.02' });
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
  const wwwValid = `Payment id="challengeId1234567890abcdef", realm="gateway.invalid", method="tempo", intent="charge", request="${tempoReq}", expires="2026-12-25T00:00:00.000Z"`;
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
    wwwValid.replace('2026-12-25T00:00:00.000Z', '1'),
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
