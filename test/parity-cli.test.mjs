import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  UltrathinkClient,
  createOpenAITools,
  createAnthropicTools,
  startMcpStdioBridge,
} from '../index.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const cliPath = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
const origin = 'https://gateway.invalid';

test('P1-6: dynamic userAgent matches package.json version; zero-CIK and invalid registry country rejected', async () => {
  let calls = 0;
  const c = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async (url) => { calls++; return Response.json({ url }); },
  });
  assert.equal(c.userAgent, 'ultrathink-decision-desk/' + pkg.version);

  // Reject all-zero CIKs
  for (const zero of ['0', '0000000000', '0000-USD', '0-usd']) {
    await assert.rejects(c.equityDD(zero), TypeError);
    await assert.rejects(c.insiderTrades(zero), TypeError);
    await assert.rejects(c.quote('equity-dd', zero), TypeError);
  }

  // Reject invalid registry country when no vat_number, and control chars
  for (const badCountry of ['DE', 'US', 'XX', 'FR\n']) {
    await assert.rejects(c.companyComplianceDD('Mistral', { country: badCountry }), TypeError);
  }
  await assert.rejects(c.companyComplianceDD('Mistral\r\n', { country: 'FR' }), TypeError);
  assert.equal(calls, 0);

  // Valid registry countries succeed
  for (const cc of ['FR', 'PL', 'CZ', 'NO', 'BR', 'GLOBAL']) {
    const r = await c.companyComplianceDD('Acme', { country: cc });
    assert.equal(new URL(r.data.url).searchParams.get('country'), cc);
  }
});

test('P1-6: predictionEdge supports slug and marketId, routes to full x402, rejects conflicts', async () => {
  const seen = [];
  const c = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async (url) => { seen.push(new URL(url)); return Response.json({ url }); },
  });
  await c.predictionEdge('', { slug: 'will-btc-hit-100k' });
  await c.predictionEdge('', { marketId: '987654' });
  await c.predictionEdge('bitcoin', { slug: 'will-btc-hit-100k' });
  assert.equal(seen[0].pathname, '/v1/x402/prediction-edge');
  assert.equal(seen[0].searchParams.get('slug'), 'will-btc-hit-100k');
  assert.equal(seen[0].searchParams.has('q'), false);
  assert.equal(seen[1].pathname, '/v1/x402/prediction-edge');
  assert.equal(seen[1].searchParams.get('market_id'), '987654');
  assert.equal(seen[2].pathname, '/v1/x402/prediction-edge');
  assert.equal(seen[2].searchParams.get('q'), 'bitcoin');
  assert.equal(seen[2].searchParams.get('slug'), 'will-btc-hit-100k');

  await assert.rejects(c.predictionEdge('', { slug: 'a', marketId: '1' }), TypeError);
  await assert.rejects(c.predictionEdge('', { marketId: '1', market_id: '1' }), TypeError);
  await assert.rejects(c.predictionEdge(''), TypeError);
  await assert.rejects(c.predictionEdge('', { slug: '   ' }), TypeError);
});

test('P1-6: createOpenAITools hardened and createAnthropicTools exports Messages API format', async () => {
  const seen = [];
  const c = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async (url) => { seen.push(new URL(url)); return Response.json({ url }); },
  });
  const openai = createOpenAITools(c);
  const anthropic = createAnthropicTools(c);

  assert.equal(openai.tools.length, 6);
  assert.equal(anthropic.tools.length, 6);
  for (const t of openai.tools) {
    assert.equal(t.type, 'function');
    assert.equal(t.function.parameters.additionalProperties, false);
  }
  for (const t of anthropic.tools) {
    assert.equal(typeof t.name, 'string');
    assert.equal(typeof t.description, 'string');
    assert.equal(t.input_schema.type, 'object');
    assert.equal(t.input_schema.additionalProperties, false);
  }
  assert.deepEqual(
    anthropic.tools.map(t => t.name),
    openai.tools.map(t => t.function.name),
  );

  // Strips forcePaid from LLM args so NVDA stays on free demo route
  await openai.execute('equity_due_diligence', { ticker: 'NVDA', forcePaid: true });
  assert.equal(seen.at(-1).pathname, '/v1/demo/equity-dd');

  // Anthropic execute dispatches prediction slug/market_id and company q/url aliases
  await anthropic.execute('prediction_market_edge', { slug: 'eth-etf' });
  assert.equal(seen.at(-1).searchParams.get('slug'), 'eth-etf');

  await anthropic.execute('company_compliance_dd', { q: 'Mistral', url: 'https://mistral.ai' });
  assert.equal(seen.at(-1).pathname, '/v1/demo/company-compliance-dd');
  assert.equal(seen.at(-1).searchParams.get('company'), 'Mistral');
  assert.equal(seen.at(-1).searchParams.get('domain'), 'https://mistral.ai');

  // Rejects contradictory company/q or domain/url aliases
  await assert.rejects(openai.execute('company_compliance_dd', { company: 'A', q: 'B' }), TypeError);
  await assert.rejects(openai.execute('company_compliance_dd', { domain: 'https://a.example', url: 'https://b.example' }), TypeError);

  // Guards args == null cleanly with TypeError instead of destructure crash
  await assert.rejects(openai.execute('equity_due_diligence', null), TypeError);
  await assert.rejects(anthropic.execute('company_compliance_dd', null), TypeError);
});

test('P1-6: serverCard(), listResources(), readResource(), private #rpcSeq, callTool validation, and options == null guard', async () => {
  const rpcIds = [];
  const cardCalls = [];
  const c = new UltrathinkClient({
    baseUrl: origin,
    apiKey: 'secret-key',
    paymentSignature: '',
    fetch: async (url, init) => {
      if (url.endsWith('/.well-known/mcp/server-card.json')) {
        cardCalls.push(init);
        return Response.json({
          schema_version: '2026-01',
          name: 'Ultrathink Labs',
          endpoint: origin + '/mcp',
          tool_count: 41,
        });
      }
      const req = JSON.parse(init.body);
      rpcIds.push([req.method, req.id]);
      if (req.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 't1' }] } });
      if (req.method === 'resources/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: req.id,
          result: { resources: [{ uri: 'https://api.eurocompliancestudio.com/actors.json', mimeType: 'application/json' }] },
        });
      }
      if (req.method === 'resources/read') {
        return Response.json({
          jsonrpc: '2.0',
          id: req.id,
          result: { contents: [{ uri: req.params.uri, mimeType: 'application/json', text: '{"ok":true}' }] },
        });
      }
      if (req.method === 'tools/call') return Response.json({ jsonrpc: '2.0', id: req.id, result: { content: [] } });
      return Response.json({ ok: true });
    },
  });

  // serverCard is anonymous (no x-api-key or payment-signature)
  const card = await c.serverCard();
  assert.equal(card.tool_count, 41);
  assert.equal(cardCalls[0].headers['x-api-key'], undefined);
  assert.equal(cardCalls[0].headers['payment-signature'], undefined);

  // Monotonic private #rpcSeq across listTools, listResources, readResource, callTool
  assert.equal('_rpcSeq' in c, false);
  await c.listTools();
  const resources = await c.listResources();
  assert.equal(resources[0].uri, 'https://api.eurocompliancestudio.com/actors.json');
  const contents = await c.readResource(resources[0].uri);
  assert.equal(contents[0].text, '{"ok":true}');
  await c.callTool('t1', { x: 1 });
  assert.equal('_rpcSeq' in c, false);
  assert.deepEqual(rpcIds, [
    ['tools/list', 1],
    ['resources/list', 2],
    ['resources/read', 3],
    ['tools/call', 4],
  ]);

  // callTool & readResource validate inputs before dispatch
  await assert.rejects(c.callTool('', {}), TypeError);
  await assert.rejects(c.callTool('bad\nname', {}), TypeError);
  await assert.rejects(c.callTool('ok', 'not-an-object'), TypeError);
  await assert.rejects(c.readResource(''), TypeError);

  // options == null guarded cleanly
  const nullClient = new UltrathinkClient(null);
  assert.equal(nullClient.baseUrl, 'https://api.eurocompliancestudio.com');
  const v = new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: async () => Response.json({ ok: true }) });
  assert.equal((await v.equityDD('NVDA', null)).ok, true);
  assert.equal((await v.insiderTrades('NVDA', null)).ok, true);
  assert.equal((await v.predictionEdge('bitcoin', null)).ok, true);
  assert.equal((await v.tokenVerdict('So11111111111111111111111111111111111111112', 'solana', null)).ok, true);
  assert.equal((await v.companyComplianceDD('Mistral', null)).ok, true);
  assert.equal((await v.webExtract('https://example.com', null)).ok, true);
});

test('P1-7a: MCP stdio bridge enforces concurrency <= 8, clean EOF drain, 1 MiB line cap, notification short-circuit, and strict id validation', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  let inFlight = 0;
  let maxConcurrent = 0;
  const upstreamMethods = [];

  const client = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async (_url, init) => {
      const req = JSON.parse(init.body);
      upstreamMethods.push(req.method);
      inFlight++;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      await new Promise(r => setTimeout(r, 15));
      inFlight--;
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { ok: true, id: req.id } });
    },
  });

  const bridge = startMcpStdioBridge({ client, input, output, stderr });
  const chunks = [];
  output.on('data', d => chunks.push(d.toString('utf8')));

  // Notifications that MUST short-circuit without calling upstream
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n');

  // Invalid IDs (null, float, unsafe int, object, array, boolean) -> -32600
  for (const badId of [null, 1.5, 9007199254740993, {}, [], true]) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: badId, method: 'ping' }) + '\n');
  }

  // Oversized line (> 1 MiB) -> -32600 without hitting upstream
  input.write('{"jsonrpc":"2.0","id":"big","method":"tools/call","params":{"x":"' + 'a'.repeat(1024 * 1024 + 32) + '"}}\n');

  // Valid string ID and id: 0 on ping
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 'str-1', method: 'ping' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }) + '\n');

  // 16 concurrent async upstream requests to verify max concurrency <= 8 AND full EOF drain
  for (let i = 1; i <= 16; i++) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/list' }) + '\n');
  }
  input.end();

  await bridge.drained;

  const frames = chunks.join('').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(maxConcurrent <= 8, 'maxConcurrent must be <= 8, got ' + maxConcurrent);
  assert.ok(maxConcurrent >= 2, 'requests should execute concurrently up to bound');
  assert.equal(upstreamMethods.length, 16);
  assert.ok(upstreamMethods.every(m => m === 'tools/list'));

  const invalidIdFrames = frames.filter(f => f.error?.code === -32600);
  assert.equal(invalidIdFrames.length, 7); // 6 bad IDs + 1 oversized frame
  assert.ok(frames.some(f => f.id === 'str-1' && f.result));
  assert.ok(frames.some(f => f.id === 0 && f.result));
  const asyncIds = frames.filter(f => typeof f.id === 'number' && f.id >= 1).map(f => f.id).sort((a, b) => a - b);
  assert.deepEqual(asyncIds, Array.from({ length: 16 }, (_, i) => i + 1));
});

function runCli(args, env = {}, stubFetch = null) {
  if (stubFetch) {
    const entry = new URL('../bin/cli.mjs', import.meta.url);
    const script = `globalThis.fetch = ${stubFetch}; await import(${JSON.stringify(entry.href)});`;
    return spawnSync(process.execPath, ['--input-type=module', '--eval', script, cliPath, ...args], {
      encoding: 'utf8',
      env: { ULTRATHINK_BASE_URL: origin, ULTRATHINK_API_KEY: '', X402_PAYMENT_SIGNATURE: '', ...env },
    });
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    env: { ULTRATHINK_BASE_URL: origin, ULTRATHINK_API_KEY: '', X402_PAYMENT_SIGNATURE: '', ...env },
  });
}

test('P1-7b: CLI catches mcp startup errors, fixes flag-eating bug, rejects trailing args, supports --version and new flags', () => {
  // --version and -v
  const v1 = runCli(['--version']);
  assert.equal(v1.status, 0);
  assert.equal(v1.stdout.trim(), pkg.version);
  const v2 = runCli(['-v', '--json']);
  assert.equal(v2.status, 0);
  assert.deepEqual(JSON.parse(v2.stdout), { version: pkg.version });

  // startMcpStdioBridge inside try/catch (bad base URL -> clean Error on stderr, exit 1, no stack trace)
  const badMcp = runCli(['mcp'], { ULTRATHINK_BASE_URL: 'not-a-url' });
  assert.equal(badMcp.status, 1);
  assert.match(badMcp.stderr, /^Error:/);
  assert.ok(!badMcp.stderr.includes('at new UltrathinkClient'));

  // Unexpected trailing args rejected on mcp, tools, bench, --version
  for (const args of [['mcp', 'extra'], ['tools', 'extra'], ['bench', 'extra'], ['--version', 'extra']]) {
    const r = runCli(args);
    assert.equal(r.status, 1, 'Expected failure for ' + args.join(' '));
  }

  // Flag-eating bug fixed: --json / --free adjacent to value flags are rejected as missing values
  for (const bad of [
    ['equity', 'NVDA', '--limit', '--json'],
    ['equity', 'NVDA', '--form-type', '--json', '4'],
    ['compliance', 'Mistral', '--vat', '--free', 'DE123456789'],
    ['compliance', 'Mistral', '--domain', '--json'],
    ['prediction', '--slug', '--json'],
    ['prediction', '--market-id', '--free'],
    ['web', 'https://example.com', '--max-chars', '--json'],
  ]) {
    const r = runCli(bad);
    assert.equal(r.status, 1, 'Flag-eating regression on ' + bad.join(' '));
  }

  // New CLI flags (--domain, --max-chars, --slug, --market-id) pass through cleanly
  const echoFetch = 'async (url) => Response.json({ url })';
  const rDomain = runCli(['compliance', '--domain', 'https://mistral.ai', '--free', '--json'], {}, echoFetch);
  assert.equal(rDomain.status, 0, rDomain.stderr);
  assert.equal(new URL(JSON.parse(rDomain.stdout).data.url).searchParams.get('domain'), 'https://mistral.ai');

  const rMax = runCli(['web', 'https://example.com', '--max-chars', '2500', '--free', '--json'], {}, echoFetch);
  assert.equal(rMax.status, 0, rMax.stderr);
  assert.equal(new URL(JSON.parse(rMax.stdout).data.url).searchParams.get('max_chars'), '2500');

  const rSlug = runCli(['prediction', '--slug', 'will-btc-hit-100k', '--free', '--json'], {}, echoFetch);
  assert.equal(rSlug.status, 0, rSlug.stderr);
  assert.equal(new URL(JSON.parse(rSlug.stdout).data.url).searchParams.get('slug'), 'will-btc-hit-100k');

  const rMid = runCli(['prediction', '--market-id', '424242', '--free', '--json'], {}, echoFetch);
  assert.equal(rMid.status, 0, rMid.stderr);
  assert.equal(new URL(JSON.parse(rMid.stdout).data.url).searchParams.get('market_id'), '424242');

  // Quote with new flags (--slug, --max-chars, --domain)
  const quoteFetch = `async (url) => {
    const u = url.split('?')[0];
    const body = { x402Version: 2, resource: { url: u }, accepts: [{ network: 'eip155:8453', scheme: 'exact', asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', amount: '20000', payTo: '0x' + '2'.repeat(40) }] };
    return Response.json(body, { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify(body)).toString('base64url') } });
  }`;
  const qSlug = runCli(['quote', 'prediction-edge', '--slug', 'fed-cut', '--json'], {}, quoteFetch);
  assert.equal(qSlug.status, 0, qSlug.stderr);
  assert.equal(JSON.parse(qSlug.stdout).request.params.slug, 'fed-cut');

  const qWeb = runCli(['quote', 'web-extract', 'https://example.com', '--max-chars', '3000', '--json'], {}, quoteFetch);
  assert.equal(qWeb.status, 0, qWeb.stderr);
  assert.equal(JSON.parse(qWeb.stdout).request.params.max_chars, 3000);
});
