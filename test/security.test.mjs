import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { UltrathinkClient, exportTradesCsv } from '../index.mjs';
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
