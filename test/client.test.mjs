import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { UltrathinkClient, createOpenAITools, startMcpStdioBridge } from '../index.mjs';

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
  await client.webExtract('https://eurocompliancestudio.com@evil.com/');
  assert(seen[5].url.includes('/v1/x402/web-extract'));

  await client.webExtract('https://eurocompliancestudio.com/');
  assert(seen[6].url.includes('/v1/demo/web-extract'));
});

test('createOpenAITools exposes 5 schemas and dispatches cleanly', async () => {
  const mockFetch = async (url) => new Response(JSON.stringify({ ok: true, data: [{ url }] }), { status: 200 });
  const client = new UltrathinkClient({ fetch: mockFetch, apiKey: '', paymentSignature: '' });
  const { tools, execute } = createOpenAITools(client);
  assert.equal(tools.length, 5);
  const res = await execute('company_compliance_dd', { company: 'Mistral', country: 'FR' });
  assert.equal(res.status, 200);
  assert(res.data.url.includes('/v1/demo/company-compliance-dd'));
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
  const client = new UltrathinkClient({ fetch: mockFetch });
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
