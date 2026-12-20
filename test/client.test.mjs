import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { UltrathinkClient, createAnthropicTools, createOpenAITools, startMcpStdioBridge } from '../index.mjs';

test('UltrathinkClient routes flagship assets to /v1/demo/* and custom assets to /v1/x402/*', async () => {
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return new Response(JSON.stringify({ ok: true, data: [{ demo: url.includes('/v1/demo/') }] }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-ultrathink-cache': 'L1_HIT', 'server-timing': 'edge;dur=1' },
    });
  };
  const client = new UltrathinkClient({ fetch: mockFetch, apiKey: '', paymentSignature: '' });

  const nvda = await client.equityDD('nvda');
  assert.equal(nvda.ok, true);
  assert.equal(nvda.cache, 'L1_HIT');
  assert(seen[0].url.includes('/v1/demo/equity-dd?ticker=NVDA'));

  await client.equityDD('AMD');
  assert(seen[1].url.includes('/v1/x402/equity-dd?ticker=AMD'));

  await client.predictionEdge('bitcoin');
  assert(seen[2].url.includes('/v1/demo/prediction-edge?q=bitcoin'));

  await client.predictionEdge('recession');
  assert(seen[3].url.includes('/v1/x402/prediction-edge?q=recession'));

  await client.tokenVerdict('So11111111111111111111111111111111111111112', 'solana');
  assert(seen[4].url.includes('/v1/demo/token-verdict'));

  // Rejects userinfo URL confusion for demo web-extract
  await assert.rejects(client.webExtract('https://eurocompliancestudio.com@evil.com/'), TypeError);
  assert.equal(seen.length, 5);
  await client.webExtract('https://public.example.org/');
  assert(seen[5].url.includes('/v1/x402/web-extract'));

  await client.webExtract('https://eurocompliancestudio.com/');
  assert.equal(new URL(seen.find(x => x.url.includes('/v1/demo/equity-dd')).url).searchParams.get('limit'),'5');
  assert(seen[6].url.includes('/v1/demo/web-extract'));
});

test('createOpenAITools exposes 6 schemas and dispatches cleanly', async () => {
  const mockFetch = async (url) => new Response(JSON.stringify({ ok: true, data: [{ url }] }), { status: 200 });
  const client = new UltrathinkClient({ fetch: mockFetch, apiKey: '', paymentSignature: '' });
  const { tools, execute } = createOpenAITools(client);
  assert.equal(tools.length, 6);
  const res = await execute('company_compliance_dd', { company: 'Mistral', country: 'FR' });
  assert.equal(res.status, 200);
  assert(res.data.url.includes('/v1/demo/company-compliance-dd'));
  const ins = await execute('insider_trades', { ticker: 'AAPL', limit: 5 });
  assert.equal(ins.status, 200);
  assert(ins.data.url.includes('/v1/x402/insider-trades'));
});

test('startMcpStdioBridge forwards JSON-RPC requests and ignores notifications', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const mockFetch = async (url, init) => {
    const req = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'equity_due_diligence' }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const client = new UltrathinkClient({ fetch: mockFetch, apiKey: '', paymentSignature: '' });
  const rl = startMcpStdioBridge({ client, input, output, stderr });

  const chunks = [];
  output.on('data', (c) => chunks.push(c.toString('utf8')));

  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' })}\n`);
  input.end();

  await new Promise((resolve) => setTimeout(resolve, 100));
  rl.close();

  const lines = chunks.join('').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 7);
  assert.deepEqual(lines[0].result, {});
  assert.equal(lines[1].id, 8);
  assert.equal(lines[1].result.tools[0].name, 'equity_due_diligence');
});

test('VAT on a demo company always selects the full route and includes the issuing country', async () => {
  const client = new UltrathinkClient({
    apiKey: '', paymentSignature: '',
    fetch: async url => Response.json({ url }),
  });
  for (const options of [
    { country: 'DE', vat: 'DE123456789' },
    { vatCountry: 'de', vatNumber: '123456789' },
    { vat: 'DE 123 456 789' },
    { country: 'de', vatNumber: '123456789' },
  ]) {
    const r = await client.companyComplianceDD('Mistral', options);
    const u = new URL(r.data.url);
    assert.equal(u.pathname, '/v1/x402/company-compliance-dd');
    assert.equal(u.searchParams.get('vat_country'), 'DE');
    assert.equal(u.searchParams.get('vat_number'), '123456789');
  }
  const { execute, tools } = createOpenAITools(client);
  const schema = tools.find(t => t.function.name === 'company_compliance_dd').function.parameters;
  assert.ok(schema.properties.vat_number && schema.properties.vat_country);
  const r = await execute('company_compliance_dd', { company: 'Sample', vat_country: 'GR', vat_number: '123456789' });
  assert.equal(new URL(r.data.url).searchParams.get('vat_country'), 'EL');
});

test('missing or contradictory VAT details cannot fall back to a name search', async () => {
  let sent = 0;
  const client = new UltrathinkClient({ apiKey: '', paymentSignature: '', fetch: async () => { sent++; return Response.json({}); } });
  for (const options of [
    { vat: '123456789' }, { vat: 'DE123456789', vatCountry: 'FR' }, { vatCountry: 'DE' },
    { vat: '' }, { vatNumber: 123456789, country: 'DE' }, { vatNumber: 'DE123456789', vat: 'DE123456780' },
  ]) await assert.rejects(client.companyComplianceDD('Mistral', options), TypeError);
  assert.equal(sent, 0);
});

test('company demo routing uses exact gateway queries and permitted optional website hosts', async () => {
  const client = new UltrathinkClient({ apiKey: '', paymentSignature: '', fetch: async url => Response.json({ url }) });
  for (const [q, domain, route] of [
    ['Mistral', 'https://mistral.ai', 'demo'],
    ['Mistral', 'https://example.com', 'demo'],
    ['Mistral', 'https://shop.example', 'x402'],
    ['Mistral!', '', 'x402'],
  ]) {
    const result = await client.companyComplianceDD(q, { domain });
    assert.equal(new URL(result.data.url).pathname, `/v1/${route}/company-compliance-dd`);
  }
});

test('tool descriptions reflect available data and market lookup is singular', async () => {
  const client = new UltrathinkClient({ apiKey: '', paymentSignature: '', fetch: async url => Response.json({ url }) });
  const { tools, execute } = createOpenAITools(client);
  const market = tools.find(t => t.function.name === 'prediction_market_edge');
  assert.equal(market.function.parameters.properties.limit, undefined);
  assert.doesNotMatch(JSON.stringify(tools), /sanctions|OpenCorporates|net arb|guaranteed|executable/i);
  const result = await execute('prediction_market_edge', { query: 'ai' });
  assert.equal(new URL(result.data.url).searchParams.has('limit'), false);
});

test('MCP discovery rejects error responses and broken JSON instead of reporting zero tools', async () => {
  for (const response of [
    new Response('Error', { status: 503 }), new Response(''), new Response('not JSON'),
    Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32600 } }),
    Response.json({ jsonrpc: '2.0', id: 2, result: { tools: [] } }),
  ]) {
    const client = new UltrathinkClient({ apiKey: '', paymentSignature: '', fetch: async () => response });
    await assert.rejects(client.listTools(), /MCP/);
  }
});

test('bridge responds to malformed frames and continues to process valid pings', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = [];
  output.on('data', line => frames.push(JSON.parse(line.toString())));
  const rl = startMcpStdioBridge({ input, output, apiKey: '', paymentSignature: '' });
  const closed = new Promise(resolve => rl.once('close', resolve));
  input.end('{\nnull\n{"jsonrpc":"2.0","id":42,"method":"ping"}\n');
  await closed;
  assert.deepEqual(frames.map(f => f.error?.code ?? f.id), [-32700, -32600, 42]);
});

function fixture(response) {
  return new UltrathinkClient({ apiKey: '', paymentSignature: '', fetch: async () => response });
}

test('successful HTTP status cannot mask missing, partial or errored decision results', async () => {
  for (const payload of [
    null, false, 'offline', [], {}, { ok: false }, { success: false }, { error: 'source failure' },
    { errors: { reason: 'timeout' } }, { errors: ['source failure'] }, { data: [] }, { data: null },
    { data: [null] }, { data: [{ error: 'offline' }] }, { data: [{ verdict: 'CLEAR' }, { verdict: 'REVIEW' }] },
  ]) {
    await assert.rejects(fixture(Response.json(payload)).companyComplianceDD('Mistral'), /Gateway returned/);
  }
  for (const init of [{ status: 206 }, { headers: { 'content-range': 'bytes 0-10/96' } }]) {
    await assert.rejects(fixture(Response.json({ verdict: 'CLEAR' }, init)).companyComplianceDD('Mistral'), /incomplete/);
  }
});

test('preserves business-level review signals, empty collections and ordinary HTTP errors', async () => {
  const review = { verdict: 'REVIEW', partial: true, results: [], errors: [] };
  for (const payload of [review, { data: [review] }]) {
    const result = await fixture(Response.json(payload)).companyComplianceDD('Mistral');
    assert.deepEqual(result.data, review);
    assert.deepEqual(result.raw, payload);
  }
  const empty = { count: 0, data: [] };
  const insiders = await fixture(Response.json(empty)).insiderTrades('NVDA');
  assert.equal(insiders.ok, true);
  assert.deepEqual(insiders.raw, empty);
  const payment = { error: 'Payment required', accepts: [] };
  const res = await fixture(Response.json(payment, { status: 402 })).equityDD('AMD');
  assert.equal(res.ok, false);
  assert.equal(res.status, 402);
  assert.deepEqual(res.raw, payment);
});

test('only one issuer prefix is stripped across the SDK and gateway', async () => {
  const client = new UltrathinkClient({
    apiKey: '', paymentSignature: '',
    fetch: async url => Response.json({ url }),
  });
  for (const core of ['DE123456789', 'FR123456789', 'GR123456789', '00123456789']) {
    const res = await client.companyComplianceDD('', { vatNumber: 'FR ' + core });
    const params = new URL(res.data.url).searchParams;
    assert.equal(params.get('vat_country'), 'FR');
    assert.equal(params.get('vat_number'), core.startsWith('00') ? core : 'FR' + core);
  }
});

test('MCP rejects ambiguous JSON-RPC frames, incomplete transport and malformed discovery entries', async () => {
  const id = 1;
  const jsonrpc = '2.0';
  const result = { tools: [] };
  const error = { code: -32602, message: 'Bad request' };
  for (const response of [
    Response.json({ jsonrpc, id, result, error }),
    Response.json({ jsonrpc, id, result, error: null }),
    Response.json({ jsonrpc, id, result }, { status: 206 }),
    Response.json({ jsonrpc, id, result: { tools: [null] } }),
    Response.json({ jsonrpc, id, result: { tools: [{ name: ' ' }] } }),
  ]) await assert.rejects(fixture(response).listTools(), /MCP/);
  const request = { jsonrpc, id, method: 'tools/list' };
  await assert.rejects(fixture(Response.json({ jsonrpc, id, error: null })).mcpRequest(request), /MCP/);
  const rpcError = await fixture(Response.json({ jsonrpc, id, error })).mcpRequest(request);
  assert.deepEqual(rpcError.error, error);
  assert.deepEqual(await fixture(Response.json({ jsonrpc, id, result })).listTools(), []);
  assert.equal(await fixture(new Response(null, { status: 202 })).mcpRequest({
    jsonrpc, method: 'notifications/initialized',
  }), null);
});

test('createToolExecutor rejects conflicting snake_case and camelCase tool arguments before any network call', async () => {
  let calls = 0;
  const client = new UltrathinkClient({
    apiKey: '',
    paymentSignature: '',
    fetch: async (url) => { calls++; return Response.json({ url }); },
  });
  for (const factory of [createOpenAITools, createAnthropicTools]) {
    const { execute } = factory(client);
    await assert.rejects(
      execute('company_compliance_dd', { company: 'Sample', vat_country: 'DE', vatCountry: 'FR', vat_number: '123456789' }),
      /vat_country or vatCountry/,
    );
    await assert.rejects(
      execute('company_compliance_dd', { company: 'Sample', vat_country: 'DE', vat_number: '123456789', vatNumber: '987654321' }),
      /vat_number or vatNumber/,
    );
    await assert.rejects(
      execute('web_extract_markdown', { url: 'https://eurocompliancestudio.com/', max_chars: 1000, maxChars: 2000 }),
      /max_chars or maxChars/,
    );
    assert.equal(calls, 0);
  }
  const { execute } = createOpenAITools(client);
  const sameVat = await execute('company_compliance_dd', {
    company: 'Sample', vat_country: 'DE', vatCountry: 'DE', vat_number: '123456789', vatNumber: '123456789',
  });
  assert.equal(new URL(sameVat.data.url).searchParams.get('vat_country'), 'DE');
  assert.equal(new URL(sameVat.data.url).searchParams.get('vat_number'), '123456789');
  const sameChars = await execute('web_extract_markdown', {
    url: 'https://eurocompliancestudio.com/', max_chars: 1500, maxChars: 1500,
  });
  assert.equal(new URL(sameChars.data.url).searchParams.get('max_chars'), '1500');
  assert.equal(calls, 2);
});
