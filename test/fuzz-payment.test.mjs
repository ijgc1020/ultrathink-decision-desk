import assert from 'node:assert/strict';
import test from 'node:test';
import { UltrathinkClient, createOpenAITools, verifyResult } from '../index.mjs';
import { parseMppChallenge, paymentResult, readQuote } from '../src/payment.mjs';
import { parseResultJson } from '../src/result-json.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randStr(rng, alphabet, maxLen) {
  const n = Math.floor(rng() * (maxLen + 1));
  let s = '';
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(rng() * alphabet.length)];
  return s;
}

test('Fuzz: readQuote & paymentResult reject 400 seeded malformed payment headers/bodies safely', () => {
  const rng = mulberry32(0x172001);
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=-_{}[]":, !@#';
  const endpoint = 'https://api.eurocompliancestudio.com/v1/x402/equity-dd';
  for (let i = 0; i < 400; i++) {
    const hdrVal = randStr(rng, alpha, 140);
    const headers = new Headers({
      'payment-required': hdrVal,
      'payment-response': hdrVal,
      'payment-receipt': hdrVal,
      'www-authenticate': 'Payment ' + hdrVal,
    });
    assert.equal(parseMppChallenge('Payment ' + hdrVal, endpoint, '20000'), null);
    const q = readQuote({ x402Version: i % 3, accepts: i % 2 ? [] : [hdrVal] }, headers, endpoint);
    assert.equal(q, null);
    const status = i % 2 ? 402 : 200;
    const resp = new Response('{}', { status, headers });
    const pr = paymentResult(resp, { error: hdrVal }, hdrVal);
    assert.notEqual(pr.status, 'gateway_reported');
    assert.equal(pr.status, status === 402 ? 'rejected' : 'unknown');
  }
  // Positive control: a valid x402 quote produces a non-null quote object, and invalid headers throw TypeError strictly
  const validOffer = {
    network: 'eip155:8453',
    scheme: 'exact',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    amount: '20000',
    payTo: '0x' + 'b'.repeat(40),
  };
  const validBody = {
    x402Version: 2,
    error: 'Payment Required',
    resource: { url: endpoint },
    accepts: [validOffer],
  };
  const validHeaders = new Headers({
    'payment-required': Buffer.from(JSON.stringify(validBody)).toString('base64'),
  });
  const q = readQuote(validBody, validHeaders, endpoint);
  assert.ok(q !== null && typeof q === 'object');
  assert.equal(q.status, 'quote');
  assert.equal(q.offers.length, 1);
  assert.throws(() => readQuote(validBody, null, endpoint), TypeError);
});

test('Fuzz: parseResultJson & verifyResult reject 300 seeded corrupted/tampered JSON records', async () => {
  const rng = mulberry32(0x172002);
  const alpha = '{}[]":,.-0123456789abcdefABCDEFxyz\\/\n\r\t ';
  for (let i = 0; i < 300; i++) {
    const raw = randStr(rng, alpha, 160);
    let parsed;
    let threw = false;
    try {
      parsed = parseResultJson(raw);
    } catch (err) {
      threw = true;
      assert.ok(
        err instanceof SyntaxError || err?.code === 'RESULT_INVALID',
        `Unexpected error from parseResultJson: ${err?.name} ${err?.code} ${err?.message}`,
      );
    }
    if (!threw) {
      assert.deepEqual(parsed, JSON.parse(raw));
    }
    await assert.rejects(
      () => verifyResult({ receipt_sha256: randStr(rng, '0123456789abcdef', 64), data: raw }),
      { code: 'RESULT_INVALID' },
    );
  }
});

test('v1.7.2 Security & Schema Parity: expanded SSRF denylist & TOOL_SPECS enums', async () => {
  let fetchCalls = 0;
  const client = new UltrathinkClient({
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async (url) => {
      fetchCalls++;
      return Response.json({ url, markdown: '# ok' });
    },
  });
  for (const blocked of [
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://metadata.goog/',
    'https://127.0.0.1.nip.io/',
    'https://10.0.0.1.sslip.io/',
    'https://a.xip.io/',
    'https://dev.localtest.me/',
    'https://localtest.me/',
    'https://app.lvh.me/',
    'https://lvh.me/',
    'https://x.vcap.me/',
    'https://vcap.me/',
    'https://router.lan/',
    'https://1.0.0.127.in-addr.arpa/',
    'https://[2001:db8::1]/',
    'https://[64:ff9b:1::8.8.8.8]/',
    'https://192.88.99.1/',
    'https://198.51.100.5/',
    'https://203.0.113.9/',
  ]) {
    await assert.rejects(() => client.webExtract(blocked), TypeError, blocked);
  }
  assert.equal(fetchCalls, 0, 'Blocked SSRF URLs must never reach fetch');

  // Positive control: a public URL must pass safeSite and reach fetch once
  const pubRes = await client.webExtract('https://public.example.org/report');
  assert.equal(pubRes.ok, true);
  assert.equal(fetchCalls, 1, 'Public URL positive control must reach fetch once');

  const { tools } = createOpenAITools(client);
  const tok = tools.find((t) => t.function.name === 'token_safety_verdict');
  const comp = tools.find((t) => t.function.name === 'company_compliance_dd');
  assert.deepEqual(tok.function.parameters.properties.chain.enum, ['solana', 'base', 'ethereum', 'arbitrum', 'polygon', 'bsc']);
  assert.deepEqual(comp.function.parameters.properties.country.enum, ['FR', 'PL', 'CZ', 'NO', 'BR', 'GLOBAL']);
});
