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
  const endpoint = { method: 'GET', path: '/v1/x402/equity-dd', params: { ticker: 'NVDA' } };
  for (let i = 0; i < 400; i++) {
    const hdrVal = randStr(rng, alpha, 140);
    const headers = new Headers({ 'payment-required': hdrVal, 'payment-response': hdrVal, 'www-authenticate': 'Payment ' + hdrVal });
    assert.equal(parseMppChallenge('Payment ' + hdrVal, 'https://api.eurocompliancestudio.com/v1/x402/equity-dd', '20000'), null);
    try {
      const q = readQuote({ x402Version: i % 3, accepts: i % 2 ? [] : [hdrVal] }, headers, endpoint);
      assert.equal(typeof q, 'object');
    } catch (err) {
      assert.ok(err instanceof Error);
    }
    const resp = new Response('{}', { status: i % 2 ? 402 : 200, headers });
    const pr = paymentResult(resp, { error: hdrVal }, hdrVal);
    assert.ok(['quote', 'gateway_reported', 'rejected', 'not_settled', 'unknown'].includes(pr.status));
  }
});

test('Fuzz: parseResultJson & verifyResult reject 300 seeded corrupted/tampered JSON records', async () => {
  const rng = mulberry32(0x172002);
  const alpha = '{}[]":,.-0123456789abcdefABCDEFxyz\\/\n\r\t ';
  for (let i = 0; i < 300; i++) {
    const raw = randStr(rng, alpha, 160);
    try {
      const parsed = parseResultJson(raw);
      assert.ok(parsed && typeof parsed === 'object');
    } catch (err) {
      assert.ok(err instanceof Error);
    }
    await assert.rejects(() => verifyResult({ receipt_sha256: randStr(rng, '0123456789abcdef', 64), data: raw }));
  }
});

test('v1.7.2 Security & Schema Parity: expanded SSRF denylist & TOOL_SPECS enums', async () => {
  const client = new UltrathinkClient({ fetch: async () => { throw new Error('Should not fetch blocked URL'); } });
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
    await assert.rejects(() => client.webExtract(blocked), /public|private|local|forbidden|host|url/i, blocked);
  }
  const { tools } = createOpenAITools(client);
  const tok = tools.find((t) => t.function.name === 'token_safety_verdict');
  const comp = tools.find((t) => t.function.name === 'company_compliance_dd');
  assert.deepEqual(tok.function.parameters.properties.chain.enum, ['solana', 'base', 'ethereum', 'arbitrum', 'polygon', 'bsc']);
  assert.deepEqual(comp.function.parameters.properties.country.enum, ['FR', 'PL', 'CZ', 'NO', 'BR', 'GLOBAL']);
});
