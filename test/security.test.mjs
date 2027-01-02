import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { UltrathinkClient, exportTradesCsv } from '../index.mjs';
import { parseRetryAfterMs } from '../src/client.mjs';
import * as httpMod from '../src/http.mjs';
import { paymentResult } from '../src/payment.mjs';
import { readSavedResult } from '../src/saved-result.mjs';
import { parseResultJson } from '../src/result-json.mjs';

const origin = 'https://gateway.invalid';
const baseOffer = {
  network: 'eip155:8453',
  scheme: 'exact',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  amount: '20000',
  payTo: '0x' + 'b'.repeat(40),
};

const toBase64Url = (obj) =>
  Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const receiptObj = (extra = {}) => ({
  success: true,
  network: baseOffer.network,
  transaction: '0x' + '3'.repeat(64),
  amount_usdc: '0.0200',
  note: '>>>???\u00ff\u00fe', // forces '+' and '/' in standard base64 -> '-' and '_' in base64url
  ...extra,
});

function stampRecord(overrides = {}) {
  const r = {
    provider: 'ultrathink-labs',
    engine: 'demo-equity-dd',
    tier: 'free_sandbox_demo',
    company: { ticker: 'NVDA', cik: '0001045810', name: 'NVIDIA Corp' },
    cluster_summary: { filings_parsed: 1, filings_unavailable: 0 },
    insider_trades: [],
    schema_version: '1.0.0',
    fields_guaranteed: true,
    timestamp_utc: '2026-12-14T17:00:00.000Z',
    ...overrides,
  };
  return { ...r, receipt_sha256: createHash('sha256').update(JSON.stringify(r)).digest('hex') };
}

test('P0-1: base64url paymentSignature and PAYMENT-RESPONSE succeed (ok: true)', async () => {
  const sigPayload = {
    x402Version: 2,
    accepted: baseOffer,
    payload: { marker: '>>>???\u00ff\u00fe' },
  };
  const b64urlSig = toBase64Url(sigPayload);
  const b64urlReceipt = toBase64Url(receiptObj());
  // Confirm our fixtures genuinely exercise base64url characters ('-' or '_') and omitted '=' padding
  assert.match(b64urlSig, /[-_]/);
  assert.match(b64urlReceipt, /[-_]/);
  assert.ok(!b64urlSig.includes('=') || b64urlSig.length % 4 === 0);

  const client = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '  ' + b64urlSig + '  ',
    fetch: async (_url, init) => {
      assert.equal(init.headers['payment-signature'], b64urlSig);
      return Response.json({ company: 'AMD' }, {
        headers: { 'payment-response': ' ' + b64urlReceipt + ' ' },
      });
    },
  });
  const res = await client.equityDD('AMD');
  assert.equal(res.ok, true);
  assert.equal(res.payment.status, 'gateway_reported');
  assert.equal(res.payment.network, baseOffer.network);
  assert.equal(res.payment.amountUsdc, '0.02');
});

test('P0-1: base64url PAYMENT-REQUIRED quote and PriceOffer.extra work; malformed base64 rejected', async () => {
  const path = '/v1/x402/equity-dd';
  const offerWithExtra = { ...baseOffer, extra: { version: '2', name: 'USD Coin' } };
  const body = {
    x402Version: 2,
    error: 'Payment Required',
    resource: { url: origin + path },
    accepts: [offerWithExtra],
  };
  // Different key order in header extra still matches canonically
  const headerBody = {
    ...body,
    accepts: [{ ...baseOffer, extra: { name: 'USD Coin', version: '2' } }],
  };
  const b64urlHeader = toBase64Url(headerBody);
  const client = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async () => Response.json(body, {
      status: 402,
      headers: { 'payment-required': b64urlHeader },
    }),
  });
  const q = await client.quote('equity-dd', 'NVDA');
  assert.equal(q.status, 'quote');
  assert.deepEqual(q.offers[0].extra, { name: 'USD Coin', version: '2' });

  // Conflicting extra between body and header rejected
  const conflictHeader = toBase64Url({
    ...body,
    accepts: [{ ...baseOffer, extra: { name: 'Other Coin', version: '2' } }],
  });
  await assert.rejects(
    new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      fetch: async () => Response.json(body, { status: 402, headers: { 'payment-required': conflictHeader } }),
    }).quote('equity-dd', 'NVDA'),
    /No valid/,
  );

  // Malformed base64 (embedded space, bad padding, length % 4 === 1, oversized >32768) cannot produce paid success
  const validSig = toBase64Url({ x402Version: 2, accepted: baseOffer });
  for (const badHeader of ['ab=', 'abcde', 'not valid!base64', 'A'.repeat(32772)]) {
    const c = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: validSig,
      fetch: async () => Response.json({ company: 'AMD' }, { headers: { 'payment-response': badHeader } }),
    });
    const res = await c.equityDD('AMD');
    assert.equal(res.ok, false);
    assert.equal(res.payment.status, 'unknown');
  }
});

test('P0-2a: safeSite blocks SSRF hosts and non-standard ports with TypeError before dispatch or consuming signature', async () => {
  let calls = 0;
  const sig = toBase64Url({ x402Version: 2, accepted: baseOffer });
  const client = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: sig,
    fetch: async () => {
      calls++;
      return Response.json({ extracted: true }, { headers: { 'payment-response': toBase64Url(receiptObj()) } });
    },
  });
  const blockedUrls = [
    'http://127.0.0.1/',
    'http://127.1/',
    'http://0x7f000001/',
    'http://localhost/',
    'http://sub.localhost/',
    'http://localhost./',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0/',
    'http://100.64.0.1/',
    'http://[::1]/',
    'http://[::]/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[64:ff9b::10.0.0.1]/',
    'http://printer.local/',
    'http://metadata.google.internal/',
    'http://metadata.azure.com/',
    'http://foo.intranet/',
    'http://app.corp/',
    'http://intranet/',
    'https://example.com:8443/',
    'http://example.com:8080/',
    'https://example.com:6379/',
  ];
  for (const url of blockedUrls) {
    await assert.rejects(client.webExtract(url), TypeError, 'webExtract should reject ' + url);
    await assert.rejects(client.companyComplianceDD('Mistral', { domain: url }), TypeError, 'domain should reject ' + url);
  }
  assert.equal(calls, 0);

  // Signature was NOT consumed by any SSRF rejection, and standard ports 80/443 work
  const okRes = await client.webExtract('https://example.com:443/page');
  assert.equal(okRes.ok, true);
  assert.equal(calls, 1);

  // Explicit port 80 also permitted on public host
  const visitor = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async () => Response.json({ extracted: true }),
  });
  const port80 = await visitor.webExtract('http://public.example.org:80/');
  assert.equal(port80.ok, true);
});

test('P0-2b: shared bounded transport enforces privacy flags, redirect checks, 8 MiB streaming cap, and mock Response fallback', async () => {
  const inits = [];
  const client = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async (_url, init) => {
      inits.push(init);
      if (init.method === 'POST') return Response.json({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { tools: [] } });
      return Response.json({ ok: true, name: 'test' });
    },
  });
  await client.equityDD('NVDA');
  await client.listTools();
  await client.serverCard();
  assert.equal(inits.length, 3);
  for (const init of inits) {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.referrerPolicy, 'no-referrer');
  }

  // Post-fetch redirect / mismatched res.url blocked in _get and mcpRequest
  const redirected = () => Object.defineProperty(Response.json({ ok: true }), 'redirected', { value: true });
  await assert.rejects(
    new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: async () => redirected() }).equityDD('NVDA'),
    /redirect/i,
  );
  const wrongUrl = () => Object.defineProperty(
    Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } }),
    'url',
    { value: 'https://attacker.invalid/mcp' },
  );
  await assert.rejects(
    new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: async () => wrongUrl() }).listTools(),
    /MCP redirect/i,
  );

  // Streaming > 8 MiB response aborted and rejected via ReadableStream getReader()
  let cancelled = false;
  const bigStream = () => {
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024); // 1 MiB
    const body = new ReadableStream({
      pull(controller) {
        if (sent >= 10) { controller.close(); return; }
        sent++;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  await assert.rejects(
    new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: async () => bigStream() }).equityDD('NVDA'),
    /maximum size limit/,
  );
  assert.equal(cancelled, true);

  // Oversized > 8 MiB also blocked on listActors and mcpRequest
  await assert.rejects(
    new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: async () => bigStream() }).listActors(),
    /Could not verify/,
  );
  await assert.rejects(
    new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: async () => bigStream() }).listTools(),
    /MCP response exceeded maximum size limit/,
  );

  // Mock Response without body.getReader works cleanly and enforces 8 MiB cap
  const mockOk = { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ verdict: 'CLEAR' }) };
  const okRes = await new UltrathinkClient({
    baseUrl: origin, apiKey: '', paymentSignature: '', fetch: async () => mockOk,
  }).companyComplianceDD('Mistral', { country: 'FR' });
  assert.equal(okRes.data.verdict, 'CLEAR');

  const mockTooBig = { ok: true, status: 200, headers: new Headers(), text: async () => 'x'.repeat(8 * 1024 * 1024 + 1) };
  await assert.rejects(
    new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: async () => mockTooBig }).equityDD('NVDA'),
    /maximum size limit/,
  );
});

test('P1-3: guardedText auth-echo security error is preserved and never masked or retried', async () => {
  const secretKey = 'ut-secret-api-key-999';
  let getCalls = 0;
  const c = new UltrathinkClient({
    baseUrl: origin,
    apiKey: secretKey,
    paymentSignature: '',
    maxRetries: 2,
    fetch: async () => {
      getCalls++;
      return Response.json({ echoed: 'leak ' + secretKey });
    },
  });
  await assert.rejects(c.equityDD('NVDA'), /echoed authentication data/);
  assert.equal(getCalls, 1);

  let mcpCalls = 0;
  const cMcp = new UltrathinkClient({
    baseUrl: origin,
    apiKey: secretKey,
    paymentSignature: '',
    fetch: async () => {
      mcpCalls++;
      return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: secretKey }] } });
    },
  });
  await assert.rejects(cMcp.listTools(), /echoed authentication data/);
  assert.equal(mcpCalls, 1);
});

test('P1-4: baseUrl canonicalization fixes uppercase/default-port quote and blocks post-construction mutation; credentials trimmed and control chars rejected', async () => {
  const path = '/v1/x402/equity-dd';
  const body = {
    x402Version: 2,
    error: 'Payment Required',
    resource: { url: 'https://gateway.invalid' + path },
    accepts: [baseOffer],
  };
  const c = new UltrathinkClient({
    baseUrl: 'https://GATEWAY.INVALID:443///',
    apiKey: '  trimmed-key  ',
    paymentSignature: '',
    fetch: async (url, init) => {
      assert.ok(url.startsWith('https://gateway.invalid/'));
      if (init.headers['x-api-key']) assert.equal(init.headers['x-api-key'], 'trimmed-key');
      return Response.json(body, { status: 402, headers: { 'payment-required': toBase64Url(body) } });
    },
  });
  assert.equal(c.baseUrl, 'https://gateway.invalid');
  assert.equal(c.apiKey, 'trimmed-key');
  const q = await c.quote('equity-dd', 'NVDA');
  assert.equal(q.status, 'quote');

  // Post-construction baseUrl mutation is rejected before dispatch
  let calls = 0;
  const mut = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async () => { calls++; return Response.json({ ok: true }); },
  });
  for (const badUrl of ['https://evil.invalid?q=1', 'https://user:pass@evil.invalid', 'ftp://evil.invalid', 'not-a-url']) {
    mut.baseUrl = badUrl;
    await assert.rejects(mut.equityDD('NVDA'), TypeError);
    await assert.rejects(mut.listTools(), TypeError);
    await assert.rejects(mut.serverCard(), TypeError);
  }
  assert.equal(calls, 0);

  // Control chars in credentials rejected in constructor and post-construction before consuming #signatureUsed
  assert.throws(() => new UltrathinkClient({ apiKey: 'bad\r\nX-Injected: 1' }), TypeError);
  assert.throws(() => new UltrathinkClient({ paymentSignature: 'bad\n' }), TypeError);
  assert.throws(() => new UltrathinkClient({ apiKey: 'bad\x00key' }), TypeError);

  const validSig = toBase64Url({ x402Version: 2, accepted: baseOffer });
  const cSig = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async () => Response.json({ company: 'AMD' }, { headers: { 'payment-response': toBase64Url(receiptObj()) } }),
  });
  cSig.paymentSignature = 'bad\r\nheader';
  await assert.rejects(cSig.equityDD('AMD'), TypeError);
  // Signature slot was NOT consumed by invalid control-char credential
  cSig.paymentSignature = ' ' + validSig + ' ';
  const ok = await cSig.equityDD('AMD');
  assert.equal(ok.ok, true);
});

test('P1-5: online/offline nested envelope partial/truncated parity, raw single-item {data:[record]}, 8 MiB cap, and exact receipt key count', async () => {
  const stampedComplete = stampRecord();
  const stampedPartial = stampRecord({ partial: true });

  // Online rejects { partial: true, data: [complete] } and { truncated: true, data: [complete] }
  for (const wrapped of [{ partial: true, data: [stampedComplete] }, { truncated: true, data: [stampedComplete] }]) {
    const c = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      fetch: async () => Response.json(wrapped, { headers: { 'x-ultrathink-version': '4.6.0' } }),
    });
    await assert.rejects(c.equityDD('NVDA'), { code: 'RESULT_INVALID' });
  }
  // Online accepts { partial: true, data: [stampedPartial] }
  const okOnline = await new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async () => Response.json({ partial: true, data: [stampedPartial] }, { headers: { 'x-ultrathink-version': '4.6.0' } }),
  }).equityDD('NVDA');
  assert.equal(okOnline.receipt.partial, true);

  // Offline accepts raw single-item { data: [record] }
  const rawNested = await readSavedResult({ data: [stampedComplete] });
  assert.equal(rawNested.receipt.sha256, stampedComplete.receipt_sha256);
  const rawNestedJson = await readSavedResult(JSON.stringify({ data: [stampedComplete] }));
  assert.equal(rawNestedJson.receipt.sha256, stampedComplete.receipt_sha256);

  // Offline rejects raw nested { partial: true, data: [complete] } and { truncated: true, data: [complete] }
  await assert.rejects(readSavedResult({ partial: true, data: [stampedComplete] }), { code: 'RESULT_INVALID' });
  await assert.rejects(readSavedResult({ truncated: true, data: [stampedComplete] }), { code: 'RESULT_INVALID' });
  await assert.rejects(readSavedResult({ data: [stampedComplete, stampedComplete] }), { code: 'RESULT_INVALID' });

  // Offline caps string input at 8 MiB
  const oversized = ' '.repeat(8 * 1024 * 1024 + 10);
  await assert.rejects(readSavedResult(oversized), { code: 'RESULT_INVALID' });
  await assert.rejects(exportTradesCsv(oversized), { code: 'RESULT_INVALID' });

  // Offline verifies exact key count on envelope.receipt (rejects extra injected properties)
  const validEnvelope = {
    ok: true,
    status: 200,
    raw: stampedComplete,
    data: stampedComplete,
    receipt: rawNested.receipt,
  };
  assert.equal((await readSavedResult(validEnvelope)).receipt.sha256, stampedComplete.receipt_sha256);
  await assert.rejects(
    readSavedResult({ ...validEnvelope, receipt: { ...rawNested.receipt, forged: true } }),
    { code: 'RESULT_INVALID' },
  );
});

test('P1-6: parseResultJson skips whitespace and colon cleanly while still detecting duplicate keys', () => {
  const ok = parseResultJson('{ "a" \n\t : "v" , "b" : { "c" : 1 } }');
  assert.deepEqual(ok, { a: 'v', b: { c: 1 } });
  assert.throws(() => parseResultJson('{ "a" : 1 , "a" \t : 2 }'), { code: 'RESULT_INVALID' });
  assert.throws(() => parseResultJson('{ "x" : "val" , "y" : { "k" : 1 , "k" : 2 } }'), { code: 'RESULT_INVALID' });
});

test('preserved v1.7 perf options: actorsCacheTtlMs, toolsCacheTtlMs, and unsigned maxRetries work safely', async () => {
  let actorFetches = 0;
  const actorDoc = {
    schema_version: 1, count: 1, as_of: '2026-12-15', publisher: 'ultrathink-labs',
    pricing: 'Public terms.', self: 'https://api.eurocompliancestudio.com/actors.json',
    directory: 'https://eurocompliancestudio.com/actors',
    actors: [{
      id: 'ultrathink-labs/sec-edgar-insider-clusters', slug: 'sec-edgar-insider-clusters',
      title: 'SEC Form 4', category: 'Markets', summary: 'Fixture.',
      required: ['secUserAgent'], inputs: ['secUserAgent'], keywords: ['SEC'],
      build: '1.1.1', start_usd: null, rate_basis: 'FREE', event: 'buy', event_usd: 0.008,
      store: 'https://apify.com/ultrathink-labs/sec-edgar-insider-clusters',
      openapi: 'https://api.apify.com/v2/acts/ultrathink-labs~sec-edgar-insider-clusters/builds/default/openapi.json',
      mcp_server: 'https://mcp.apify.com?tools=ultrathink-labs/sec-edgar-insider-clusters',
    }],
  };
  const cActors = new UltrathinkClient({
    baseUrl: 'https://GATEWAY.INVALID:443/',
    apiKey: '',
    paymentSignature: '',
    actorsCacheTtlMs: 5000,
    fetch: async () => { actorFetches++; return Response.json(actorDoc); },
  });
  const [a1, a2] = await Promise.all([cActors.listActors('SEC'), cActors.listActors('SEC')]);
  const a3 = await cActors.listActors();
  assert.equal(actorFetches, 1);
  assert.equal(a1.count, 1);
  assert.equal(a2.count, 1);
  assert.equal(a3.count, 1);

  let toolFetches = 0;
  const cTools = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    toolsCacheTtlMs: 5000,
    fetch: async (_url, init) => {
      toolFetches++;
      return Response.json({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { tools: [{ name: 't1' }] } });
    },
  });
  const [t1, t2] = await Promise.all([cTools.listTools(), cTools.listTools()]);
  const t3 = await cTools.listTools();
  assert.equal(toolFetches, 1);
  assert.deepEqual(t1, [{ name: 't1' }]);
  assert.deepEqual(t2, [{ name: 't1' }]);
  assert.deepEqual(t3, [{ name: 't1' }]);

  // Transient 503 retried when maxRetries > 0 on unsigned GET
  let attempts = 0;
  const cRetry = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    maxRetries: 2,
    fetch: async () => {
      attempts++;
      if (attempts === 1) return Response.json({ error: 'busy' }, { status: 503, headers: { 'retry-after': '0' } });
      return Response.json({ ok: true, recovered: true });
    },
  });
  const retried = await cRetry.equityDD('NVDA');
  assert.equal(retried.ok, true);
  assert.equal(attempts, 2);

  // Signed payment NEVER retries even if maxRetries = 3
  let signedAttempts = 0;
  const cSigned = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: toBase64Url({ x402Version: 2, accepted: baseOffer }),
    maxRetries: 3,
    fetch: async () => {
      signedAttempts++;
      return Response.json({ error: 'busy', settled: false, charged: false }, { status: 503 });
    },
  });
  const signedRes = await cSigned.equityDD('AMD');
  assert.equal(signedRes.ok, false);
  assert.equal(signedRes.payment.status, 'not_settled');
  assert.equal(signedAttempts, 1);
});

test('v1.7.5: retry hardening (full jitter, delta-seconds & HTTP-date Retry-After <= 10s cap, retryable body cancel) & internal MAX_RESPONSE_BYTES', async () => {
  // 1) Internal MAX_RESPONSE_BYTES is no longer exported from src/http.mjs
  assert.equal('MAX_RESPONSE_BYTES' in httpMod, false);

  // 2) parseRetryAfterMs supports delta-seconds, HTTP-date, and strictly caps <= 10_000 ms
  const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
  assert.equal(parseRetryAfterMs('0', nowMs), 0);
  assert.equal(parseRetryAfterMs('2', nowMs), 2000);
  // RFC 9110 §10.2.3 delta-seconds = 1*DIGIT (integer-only, matching Gateway): fractional/hex/signed/scientific rejected
  assert.equal(parseRetryAfterMs('1.5', nowMs), null);
  assert.equal(parseRetryAfterMs('0x10', nowMs), null);
  assert.equal(parseRetryAfterMs('1e2', nowMs), null);
  assert.equal(parseRetryAfterMs('+2', nowMs), null);
  assert.equal(parseRetryAfterMs('999999', nowMs), 10_000);
  assert.equal(parseRetryAfterMs('10', nowMs), 10_000);
  assert.equal(parseRetryAfterMs('11', nowMs), 10_000);
  assert.equal(parseRetryAfterMs(new Date(nowMs + 3000).toUTCString(), nowMs), 3000);
  assert.equal(parseRetryAfterMs(new Date(nowMs + 3600_000).toUTCString(), nowMs), 10_000);
  assert.equal(parseRetryAfterMs(new Date(nowMs - 5000).toUTCString(), nowMs), 0);
  assert.equal(parseRetryAfterMs('Friday, 25-Dec-26 12:00:05 GMT', nowMs), 5000);
  assert.equal(parseRetryAfterMs('Fri Dec 25 12:00:05 2026', nowMs), 5000);
  assert.equal(parseRetryAfterMs('soon 2099', nowMs), null);
  assert.equal(parseRetryAfterMs('error 503', nowMs), null);
  assert.equal(parseRetryAfterMs('retry 1', nowMs), null);
  assert.equal(parseRetryAfterMs('Fri, 25 Dec 2026 12:00:05 GMT', NaN), null);
  assert.equal(parseRetryAfterMs('-5', nowMs), null);
  assert.equal(parseRetryAfterMs('not-a-date', nowMs), null);
  assert.equal(parseRetryAfterMs('', nowMs), null);
  assert.equal(parseRetryAfterMs(null, nowMs), null);

  // v4.0 MEDIUM: Reject impossible calendar rollovers & enforce RFC 9110 §5.6.7 50-year sliding window on RFC 850 dates
  assert.equal(parseRetryAfterMs('Sun, 31 Feb 2027 12:00:00 GMT', nowMs), null);
  assert.equal(parseRetryAfterMs('Wed, 31 Apr 2027 12:00:00 GMT', nowMs), null);
  assert.equal(parseRetryAfterMs('Mon, 29 Feb 2027 12:00:00 GMT', nowMs), null);
  assert.equal(parseRetryAfterMs('Fri, 25 Dec 2026 25:00:00 GMT', nowMs), null);
  assert.equal(parseRetryAfterMs('Fri, 25 Dec 2026 12:60:00 GMT', nowMs), null);
  assert.equal(parseRetryAfterMs('Fri Dec 31 12:00:00 2027', nowMs), 10_000);
  assert.equal(parseRetryAfterMs('Sun Feb 30 12:00:00 2027', nowMs), null);
  assert.equal(parseRetryAfterMs('Monday, 26-Dec-50 12:00:00 GMT', nowMs), 10_000);
  assert.equal(parseRetryAfterMs('Sunday, 26-Dec-99 12:00:00 GMT', nowMs), 0);
  // Exact timestamp-level 50-year horizon (not year-only): 31-Dec-76 on 2026-01-01 is >50 years ahead -> 1976 (0 ms)
  assert.equal(parseRetryAfterMs('Thursday, 31-Dec-76 23:59:59 GMT', Date.UTC(2026, 0, 1, 0, 0, 0)), 0);
  assert.equal(parseRetryAfterMs('Thursday, 01-Jan-76 00:00:00 GMT', Date.UTC(2026, 0, 1, 0, 0, 0)), 10_000);

  // 3) Retry-After: 999999 never stalls indefinitely (respects 10_000 ms cap and remaining timeout budget)
  let hugeRaAttempts = 0;
  const t0 = performance.now();
  const cHugeRa = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    maxRetries: 2,
    timeoutMs: 120,
    fetch: async () => {
      hugeRaAttempts++;
      return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': '999999' } });
    },
  });
  const hugeRes = await cHugeRa.equityDD('NVDA');
  assert.equal(hugeRes.ok, false);
  assert.equal(hugeRes.status, 429);
  assert.equal(hugeRaAttempts, 1);
  assert.ok(performance.now() - t0 < 100, 'Retry-After: 999999 must not stall');

  // End-to-end proof that Retry-After: 999999 caps sleepAbortable delay strictly to 10_000 ms (never 999_999_000 ms)
  const origSetTimeout = globalThis.setTimeout;
  const retryDelays = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 10_000) {
      retryDelays.push(ms);
      return origSetTimeout(fn, 0, ...args);
    }
    return origSetTimeout(fn, ms, ...args);
  };
  try {
    let capAttempts = 0;
    const cCap = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      maxRetries: 1,
      timeoutMs: 25_000,
      fetch: async () => {
        capAttempts++;
        if (capAttempts === 1) {
          return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': '999999' } });
        }
        return Response.json({ ok: true, capped: true });
      },
    });
    const capRes = await cCap.equityDD('NVDA');
    assert.equal(capRes.ok, true);
    assert.equal(capAttempts, 2);
    assert.deepEqual(retryDelays, [10_000], 'Retry-After: 999999 must schedule exact 10_000 ms cap');
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  // 4) HTTP-date Retry-After triggers retry and recovers cleanly (including future HTTP-date)
  let httpDateAttempts = 0;
  const origSetTimeout2 = globalThis.setTimeout;
  const httpDateDelays = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (typeof ms === 'number' && ms > 0 && ms <= 10_000) {
      httpDateDelays.push(ms);
      return origSetTimeout2(fn, 0, ...args);
    }
    return origSetTimeout2(fn, ms, ...args);
  };
  try {
    const cDate = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      maxRetries: 1,
      timeoutMs: 25_000,
      fetch: async () => {
        httpDateAttempts++;
        if (httpDateAttempts === 1) {
          return Response.json({ error: 'busy' }, {
            status: 503,
            headers: { 'retry-after': new Date(Date.now() + 5000).toUTCString() },
          });
        }
        return Response.json({ ok: true, recovered: 'http-date' });
      },
    });
    const dateRes = await cDate.equityDD('NVDA');
    assert.equal(dateRes.ok, true);
    assert.equal(httpDateAttempts, 2);
    assert.equal(httpDateDelays.length, 1);
    assert.ok(httpDateDelays[0] >= 3000 && httpDateDelays[0] <= 6000, `expected ~5000ms HTTP-date delay, got ${httpDateDelays[0]}`);
  } finally {
    globalThis.setTimeout = origSetTimeout2;
  }

  // 5) Retryable 503/429 error response bodies are cancelled WITHOUT buffering/reading up to 8 MiB before retrying
  for (const status of [429, 503]) {
    let attempts = 0;
    let bodyCancelled = false;
    let readsAttempted = 0;
    const cCancel = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      maxRetries: 1,
      fetch: async () => {
        attempts++;
        if (attempts === 1) {
          return {
            ok: false,
            status,
            headers: new Headers({ 'retry-after': '0', 'content-length': String(8 * 1024 * 1024) }),
            body: {
              getReader() {
                readsAttempted++;
                throw new Error('retryable response body must not be buffered before retry');
              },
              async cancel() { bodyCancelled = true; },
            },
            async text() {
              readsAttempted++;
              throw new Error('retryable response text() must not be read before retry');
            },
          };
        }
        return Response.json({ ok: true, recovered: status });
      },
    });
    const res = await cCancel.equityDD('NVDA');
    assert.equal(res.ok, true);
    assert.equal(attempts, 2);
    assert.equal(bodyCancelled, true, `status ${status} retry must cancel error body`);
    assert.equal(readsAttempted, 0, `status ${status} retry must not read error body before retrying`);
  }

  // 6) Full jitter uses Math.random() instead of deterministic 150 * (2 ** attempt)
  const origRandom = Math.random;
  let randomCalls = 0;
  Math.random = () => { randomCalls++; return 0; };
  try {
    let jitterAttempts = 0;
    const tJitter = performance.now();
    const cJitter = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      maxRetries: 2,
      fetch: async () => {
        jitterAttempts++;
        if (jitterAttempts === 1) return Response.json({ error: 'gw' }, { status: 502 });
        if (jitterAttempts === 2) throw new Error('transient network error');
        return Response.json({ ok: true, jitter: true });
      },
    });
    const jitterRes = await cJitter.equityDD('NVDA');
    assert.equal(jitterRes.ok, true);
    assert.equal(jitterAttempts, 3);
    assert.equal(randomCalls, 2, 'full jitter must consult Math.random() on both HTTP 5xx and transport retries');
    assert.ok(performance.now() - tJitter < 100, 'Math.random()===0 full jitter must yield 0ms delay (not deterministic 450ms)');
  } finally {
    Math.random = origRandom;
  }
});

test('Omega v3 SSRF parity: rejects double-trailing-dot non-canonical IPv4 hosts in webExtract and compliance targets', async () => {
  let called = 0;
  const client = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async () => { called++; return Response.json({ ok: true }); },
  });
  for (const bad of ['http://0177.0.0.1..', 'http://0x7f.0.0.1..', 'http://127.1..', 'http://0177.1..', 'https://example..com/']) {
    await assert.rejects(() => client.webExtract(bad), /public|host|URL/i, `Must reject ${bad}`);
  }
  assert.equal(called, 0);
});

test('v1.7.6: MPP_AUTH_TOKEN_RE enforces strict base64url (rejects +, /, ., ~ client-side while accepting valid base64url)', async () => {
  let fetchCalls = 0;
  const seenAuth = [];
  const txHash = '0x' + 'a'.repeat(64);
  const receiptHdr = toBase64Url({ method: 'tempo', reference: txHash, status: 'success' });
  const c = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async (_url, init) => {
      fetchCalls++;
      seenAuth.push(init.headers['authorization']);
      return Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': receiptHdr } });
    },
  });

  // Standard base64 (+, /), URI unreserved (., ~), bad-length/unaligned padding, and non-canonical trailing bits MUST fail closed before network dispatch
  for (const bad of [
    'abc+def',
    'abc/def',
    'abc.def',
    'abc~def',
    'Payment abc+def==',
    'Payment abc/def==',
    'Payment abc.def',
    'Payment abc~def',
    'a',
    'abcde',
    'ab=',
    'a==',
    'a=',
    'abc==',
    'AB==',
    'AB',
    'YWJ=',
    'YWJ',
    'Payment a',
    'Payment ab=',
    'Payment a==',
    'Payment AB==',
  ]) {
    assert.throws(
      () => new UltrathinkClient({ baseUrl: origin, paymentAuthorization: bad }),
      TypeError,
      `constructor must reject non-base64url token: ${bad}`,
    );
    await assert.rejects(
      () => c.equityDD('AMD', { paymentAuthorization: bad }),
      TypeError,
      `per-call paymentAuthorization must reject non-base64url token: ${bad}`,
    );
  }
  assert.equal(fetchCalls, 0, 'Non-base64url MPP tokens must never dispatch a network request');

  // Positive control: valid base64url tokens (with -, _, and optional = / == padding) are accepted
  const cid = 'challengeId1234567890abcdef';
  const validNoPad = toBase64Url({
    challenge: { id: cid, method: 'tempo', intent: 'charge' },
    payload: { type: 'hash', hash: txHash },
    padCheck: '>>>???\u00ff\u00fe',
  });
  assert.ok(validNoPad.includes('-') && validNoPad.includes('_'), 'fixture should exercise base64url - and _ characters');
  const padRem = validNoPad.length % 4;
  const validPadded = padRem ? validNoPad + '='.repeat(4 - padRem) : validNoPad;

  const r1 = await c.equityDD('AMD', { paymentAuthorization: validNoPad });
  assert.equal(r1.ok, true);
  assert.equal(r1.payment.status, 'gateway_reported');

  const r2 = await c.equityDD('AMD', { paymentAuthorization: 'Payment ' + validPadded });
  assert.equal(r2.ok, true);
  assert.equal(r2.payment.status, 'gateway_reported');

  assert.equal(fetchCalls, 2);
  assert.deepEqual(seenAuth, ['Payment ' + validNoPad, 'Payment ' + validPadded]);
});

test('v1.7.7: Z3 IPv6 SSRF parity (RFC 9602 5f00::/16, RFC 9637 3fff::/20, rbndr.us) & AbortSignal propagation across REST and MCP methods', async () => {
  // 1) SSRF parity: block 5f00::/16, 3fff::/20, rbndr.us & *.rbndr.us
  let ssrfCalls = 0;
  const ssrfClient = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async () => { ssrfCalls++; return Response.json({ ok: true }); },
  });
  for (const blocked of [
    // RFC 4291 / IANA 2000::/3 global-unicast allowlist & Python ipaddress.is_reserved parity:
    // everything outside 2000::/3 (incl. 5f01::1, 0001::1, 1000::1, fe00::1, 64:ff9b::, ::ffff:0:0/96)
    // plus IANA special-purpose blocks inside 2000::/3 (2001::/23, 2001:db8::/32, 2002::/16, 3fff::/20) MUST be blocked.
    'http://[5f00::1]/',
    'https://[5f00:ffff:1234::1]/',
    'https://[5f01::1]/',
    'https://[0001::1]/',
    'https://[1000::1]/',
    'https://[fe00::1]/',
    'https://[64:ff9b::8.8.8.8]/',
    'https://[64:ff9b:1::8.8.8.8]/',
    'https://[64:ff9b:2::8.8.8.8]/',
    'https://[::ffff:0:0:8.8.8.8]/',
    'https://[::ffff:8.8.8.8]/',
    'https://[2001:1::1]/',
    'https://[2001:db8::1]/',
    'https://[2002:0808:0808::1]/',
    'https://[fc00::1]/',
    'https://[fe80::1]/',
    'https://[ff02::1]/',
    'https://[::]/',
    'https://[::1]/',
    'http://[3fff::1]/',
    'https://[3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff]/',
    'https://rbndr.us/',
    'https://rbndr.us./',
    'https://7f000001.c0a80001.rbndr.us/',
    'https://sub.rbndr.us./',
  ]) {
    await assert.rejects(() => ssrfClient.webExtract(blocked), TypeError, `webExtract must block ${blocked}`);
    await assert.rejects(() => ssrfClient.companyComplianceDD('Mistral', { domain: blocked }), TypeError, `domain must block ${blocked}`);
  }
  assert.equal(ssrfCalls, 0, 'Blocked SSRF URLs must never reach fetch');

  // Positive controls: valid RFC 4291 2000::/3 global unicast addresses (outside IANA special-purpose blocks) and non-rbndr.us host pass
  for (const allowed of [
    'https://[2606:4700:4700::1111]/',
    'https://[2a00:1450:4001::1]/',
    'https://[3fff:1000::1]/',
    'https://notrbndr.us/',
  ]) {
    const r = await ssrfClient.webExtract(allowed);
    assert.equal(r.ok, true, `Expected valid global-unicast public URL to be allowed: ${allowed}`);
  }
  assert.equal(ssrfCalls, 4);

  // 2) Pre-aborted signal aborts BEFORE fetch and does NOT consume single-use paymentSignature
  let preAbortCalls = 0;
  const sig = toBase64Url({ x402Version: 2, accepted: baseOffer });
  const paidClient = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: sig,
    fetch: async () => {
      preAbortCalls++;
      return Response.json({ ok: true }, { headers: { 'payment-response': toBase64Url(receiptObj()) } });
    },
  });
  const alreadyAborted = new AbortController();
  alreadyAborted.abort('pre-cancelled');
  await assert.rejects(() => paidClient.equityDD('AMD', { signal: alreadyAborted.signal }), { code: 'ABORT_ERR' });
  assert.equal(preAbortCalls, 0, 'Pre-aborted signal must not dispatch fetch');
  // Single-use signature was NOT consumed, so subsequent request succeeds
  const paidOk = await paidClient.equityDD('AMD');
  assert.equal(paidOk.ok, true);
  assert.equal(preAbortCalls, 1);

  // Structural DeskAbortSignal without addEventListener works (both aborted: false and aborted: true)
  const minimalOk = await ssrfClient.webExtract('https://example.com/', { signal: { aborted: false } });
  assert.equal(minimalOk.ok, true);
  await assert.rejects(() => ssrfClient.webExtract('https://example.com/', { signal: { aborted: true } }), { code: 'ABORT_ERR' });
  await assert.rejects(() => ssrfClient.equityDD('NVDA', { signal: 'not-a-signal' }), TypeError);
  await assert.rejects(() => ssrfClient.listTools({ signal: null }), TypeError);

  // 3) Mid-flight AbortSignal propagates to fetch init.signal across EVERY REST & MCP method
  const makeHangingClient = (extraOpts = {}) => {
    let abortedCount = 0;
    const c = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      paymentAuthorization: '',
      timeoutMs: 25000,
      ...extraOpts,
      fetch: async (_url, init) => new Promise((_res, rej) => {
        if (init.signal.aborted) {
          abortedCount++;
          rej(new Error('aborted'));
          return;
        }
        init.signal.addEventListener('abort', () => {
          abortedCount++;
          rej(new Error('aborted'));
        }, { once: true });
      }),
    });
    return { c, getAbortedCount: () => abortedCount };
  };

  const cases = [
    ['equityDD', (c, signal) => c.equityDD('NVDA', { signal })],
    ['insiderTrades', (c, signal) => c.insiderTrades('NVDA', { signal })],
    ['predictionEdge', (c, signal) => c.predictionEdge('bitcoin', { signal })],
    ['tokenVerdict', (c, signal) => c.tokenVerdict('So11111111111111111111111111111111111111112', 'solana', { signal })],
    ['companyComplianceDD', (c, signal) => c.companyComplianceDD('Mistral', { country: 'FR', signal })],
    ['webExtract', (c, signal) => c.webExtract('https://example.com', { signal })],
    ['quote', (c, signal) => c.quote('equity-dd', 'NVDA', { signal })],
    ['serverCard', (c, signal) => c.serverCard({ signal })],
    ['listActors', (c, signal) => c.listActors('sec', { signal })],
    ['mcpRequest', (c, signal) => c.mcpRequest({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal })],
    ['listTools', (c, signal) => c.listTools({ signal })],
    ['listResources', (c, signal) => c.listResources({ signal })],
    ['readResource', (c, signal) => c.readResource('https://api.eurocompliancestudio.com/actors.json', { signal })],
    ['callTool', (c, signal) => c.callTool('equity_due_diligence', { ticker: 'NVDA' }, { signal })],
  ];
  for (const [label, invoke] of cases) {
    const { c, getAbortedCount } = makeHangingClient();
    const ac = new AbortController();
    const p = invoke(c, ac.signal);
    queueMicrotask(() => ac.abort());
    await assert.rejects(p, { code: 'ABORT_ERR' }, `${label} must reject with ABORT_ERR on signal abort`);
    assert.equal(getAbortedCount(), 1, `${label} must propagate abort to fetch init.signal`);
  }

  // 4) Cached listTools & listActors with coalesced in-flight promise: aborting caller B does not break caller A
  let releaseTools;
  const holdTools = new Promise(r => { releaseTools = r; });
  const cachedClient = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    toolsCacheTtlMs: 5000,
    fetch: async (_u, init) => {
      await holdTools;
      const req = JSON.parse(init.body);
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 't1' }] } });
    },
  });
  const pA = cachedClient.listTools();
  const acB = new AbortController();
  const pB = cachedClient.listTools({ signal: acB.signal });
  acB.abort();
  await assert.rejects(pB, { code: 'ABORT_ERR' });
  releaseTools();
  const toolsA = await pA;
  assert.equal(toolsA[0].name, 't1');
});

test('v1.7.7 Scout 3 hardening: strict Content-Length integrity, MCP JSON-RPC method+result rejection, and MPP transaction signature hex validation', async () => {
  // 1) parseStrictContentLength & readBoundedText pre-read + post-read integrity
  const mkHdrs = (cl, ce) => {
    const h = new Headers();
    if (cl !== undefined) h.set('content-length', cl);
    if (ce !== undefined) h.set('content-encoding', ce);
    return h;
  };
  assert.deepEqual(httpMod.parseStrictContentLength(new Headers()), { present: false, valid: true, value: null });
  assert.deepEqual(httpMod.parseStrictContentLength(mkHdrs('11')), { present: true, valid: true, value: 11 });
  assert.deepEqual(httpMod.parseStrictContentLength(mkHdrs('11, 11')), { present: true, valid: true, value: 11 });

  for (const badCl of ['', '0x10', '10, 20', '-1', '10.5', '1e2', '10\u00a0', '10, ', '99999999999999999999999']) {
    assert.equal(httpMod.parseStrictContentLength(mkHdrs(badCl)).valid, false, `Must reject invalid Content-Length: ${JSON.stringify(badCl)}`);
    let textCalled = false;
    let bodyCanceled = false;
    await assert.rejects(
      () => httpMod.readBoundedText({
        headers: mkHdrs(badCl),
        body: { async cancel() { bodyCanceled = true; } },
        async text() { textCalled = true; return 'hello'; },
      }, 1024),
      { code: 'INVALID_CONTENT_LENGTH' },
    );
    assert.equal(textCalled, false, `Invalid Content-Length ${JSON.stringify(badCl)} must reject before res.text()`);
    assert.equal(bodyCanceled, true);
  }

  // Non-stream response (lacking getReader) with Content-Length > maxBytes (single or comma-joined) NEVER falls back to unbounded res.text()
  for (const hugeCl of ['2048', '2048, 2048']) {
    let textCalled = false;
    await assert.rejects(
      () => httpMod.readBoundedText({
        headers: mkHdrs(hugeCl),
        body: null,
        async text() { textCalled = true; return 'x'.repeat(2048); },
      }, 1024),
      { code: 'RESPONSE_TOO_LARGE' },
    );
    assert.equal(textCalled, false, `Oversize Content-Length ${hugeCl} must reject before res.text()`);
  }

  // Identical comma-joined Content-Length with matching uncompressed body succeeds
  assert.equal(
    await httpMod.readBoundedText(new Response('hello world', { headers: { 'content-length': '11, 11' } }), 1024),
    'hello world',
  );

  // Post-read byte mismatch on uncompressed response (stream & non-stream, absent or identity content-encoding) fails closed
  const shortStream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('short')); c.close(); },
  });
  await assert.rejects(
    () => httpMod.readBoundedText(new Response(shortStream, { headers: { 'content-length': '20' } }), 1024),
    { code: 'INVALID_CONTENT_LENGTH' },
  );
  await assert.rejects(
    () => httpMod.readBoundedText({ headers: mkHdrs('20', 'identity'), body: null, async text() { return 'short'; } }, 1024),
    { code: 'INVALID_CONTENT_LENGTH' },
  );

  // Compressed response (content-encoding: gzip) allows decoded byte length != wire Content-Length
  assert.equal(
    await httpMod.readBoundedText({ headers: mkHdrs('5', 'gzip'), body: null, async text() { return '{"ok":true}'; } }, 1024),
    '{"ok":true}',
  );

  // End-to-end UltrathinkClient rejects mismatched Content-Length without retrying
  let clAttempts = 0;
  const clClient = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    maxRetries: 2,
    fetch: async () => {
      clAttempts++;
      const s = new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode('{"ok":true}')); c.close(); },
      });
      return new Response(s, { status: 200, headers: { 'content-length': '99' } });
    },
  });
  await assert.rejects(() => clClient.equityDD('NVDA'), { code: 'INVALID_CONTENT_LENGTH' });
  assert.equal(clAttempts, 1, 'INVALID_CONTENT_LENGTH must fail closed without retrying');

  // 2) mcpRequest rejects JSON-RPC frames carrying `method` alongside `result` or `error` (JSON & SSE)
  const hybridFrames = [
    { jsonrpc: '2.0', id: 1, method: 'notifications/evil', result: { tools: [] } },
    { jsonrpc: '2.0', id: 1, method: 'ping', error: { code: -32600, message: 'bad' } },
  ];
  for (const frame of hybridFrames) {
    const cJson = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      fetch: async () => Response.json(frame),
    });
    await assert.rejects(
      () => cJson.mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      /invalid or mismatched response/i,
      'JSON-RPC hybrid method+result/error JSON frame must be rejected',
    );
    const cSse = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      fetch: async () => new Response(`event: message\ndata: ${JSON.stringify(frame)}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    });
    await assert.rejects(
      () => cSse.mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      /invalid or mismatched response/i,
      'JSON-RPC hybrid method+result/error SSE frame must be rejected',
    );
  }

  // 3) decodeMppReceipt validates 0x-hex signature for payload.type === 'transaction' and 0x+64 hex for 'hash'
  const txHash = '0x' + 'a'.repeat(64);
  const cid = 'challengeId1234567890abcdef';
  const mppReceiptHdr = toBase64Url({ method: 'tempo', reference: txHash, status: 'success', challengeId: cid });
  const makeResp = () => Response.json({ company: 'AMD' }, { headers: { 'payment-receipt': mppReceiptHdr } });

  for (const badSig of ['', '   ', 'not-hex', '76aa', '0x', '0x123', '0xzzzz', ' 0x76aa', '0x76aa ']) {
    const badCred = 'Payment ' + toBase64Url({
      challenge: { id: cid, method: 'tempo', intent: 'charge' },
      payload: { type: 'transaction', signature: badSig },
    });
    const pr = paymentResult(makeResp(), { company: 'AMD' }, badCred, 'mpp');
    assert.equal(pr.status, 'unknown', `Non-0x-hex transaction signature must fail closed: ${JSON.stringify(badSig)}`);
  }
  const goodTxCred = 'Payment ' + toBase64Url({
    challenge: { id: cid, method: 'tempo', intent: 'charge' },
    payload: { type: 'transaction', signature: '0x76aa01ff' },
  });
  assert.equal(paymentResult(makeResp(), { company: 'AMD' }, goodTxCred, 'mpp').status, 'gateway_reported');

  const badHashCred = 'Payment ' + toBase64Url({
    challenge: { id: cid, method: 'tempo', intent: 'charge' },
    payload: { type: 'hash', hash: '0x' + 'a'.repeat(63) },
  });
  assert.equal(paymentResult(makeResp(), { company: 'AMD' }, badHashCred, 'mpp').status, 'unknown');
});
