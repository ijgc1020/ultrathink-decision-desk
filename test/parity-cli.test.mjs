import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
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

function runCli(args, env = {}, stubFetch = null, stdinInput = undefined) {
  const spawnOpts = {
    encoding: 'utf8',
    env: { ULTRATHINK_BASE_URL: origin, ULTRATHINK_API_KEY: '', X402_PAYMENT_SIGNATURE: '', ULTRATHINK_TOOLSET: '', ...env },
    ...(stdinInput !== undefined ? { input: stdinInput } : {}),
  };
  if (stubFetch) {
    const entry = new URL('../bin/cli.mjs', import.meta.url);
    const script = `globalThis.fetch = ${stubFetch}; await import(${JSON.stringify(entry.href)});`;
    return spawnSync(process.execPath, ['--input-type=module', '--eval', script, cliPath, ...args], spawnOpts);
  }
  return spawnSync(process.execPath, [cliPath, ...args], spawnOpts);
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

test('Streamable HTTP 2025-11-25 headers, SSE parsing, and package mcpName metadata', async () => {
  assert.equal(pkg.mcpName, 'io.github.ijgc1020/ultrathink-api-gateway');

  const seenHeaders = [];
  const sseBody = [
    ': keepalive',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"equity_due_diligence"}]}}',
    '',
  ].join('\n');

  const c = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    fetch: async (_url, init) => {
      seenHeaders.push(init.headers);
      return new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    },
  });

  const tools = await c.listTools();
  assert.deepEqual(tools, [{ name: 'equity_due_diligence' }]);
  assert.equal(seenHeaders.length, 1);
  const h = new Headers(seenHeaders[0]);
  assert.equal(h.get('accept'), 'application/json, text/event-stream');
  assert.equal(h.get('mcp-protocol-version'), '2025-11-25');
  assert.equal(h.get('content-type'), 'application/json');
  assert.equal(Object.keys(seenHeaders[0]).filter(k => k.toLowerCase() === 'accept').length, 1);

  // Rejects malformed or mismatched SSE responses
  for (const badSse of [
    'event: message\ndata: {bad json\n\n',
    'event: message\ndata: {"jsonrpc":"2.0","id":999,"result":{"tools":[]}}\n\n',
    ': comment only\n\n',
  ]) {
    const badClient = new UltrathinkClient({
      baseUrl: origin,
      apiKey: '',
      paymentSignature: '',
      fetch: async () => new Response(badSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    });
    await assert.rejects(badClient.listTools(), /MCP/);
  }
});

test('Scoped vertical toolset routing, ULTRATHINK_TOOLSET env var, validation, and listTools cache isolation', async () => {
  const seenUrls = [];
  const mockFetch = async (url, init) => {
    seenUrls.push(url);
    const req = JSON.parse(init.body);
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'tool_' + url }] } });
  };

  // Default & 'all' preserve /mcp
  await new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: mockFetch }).listTools();
  await new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', toolset: 'all', fetch: mockFetch }).listTools();
  assert.equal(seenUrls[0], origin + '/mcp');
  assert.equal(seenUrls[1], origin + '/mcp');

  // Single vertical toolsets route to /mcp/<toolset>
  for (const vertical of ['desk', 'sec', 'markets', 'crypto', 'eu', 'web', 'DESK']) {
    const client = new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', toolset: vertical, fetch: mockFetch });
    assert.equal(client.toolset, vertical.toLowerCase());
    await client.listTools();
    assert.equal(seenUrls.at(-1), origin + '/mcp/' + vertical.toLowerCase());
  }

  // Comma-separated toolsets route to /mcp?toolset=... and deduplicate cleanly
  const multi = new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', toolset: 'sec, markets, sec', fetch: mockFetch });
  assert.equal(multi.toolset, 'sec,markets');
  await multi.listTools();
  assert.equal(seenUrls.at(-1), origin + '/mcp?toolset=sec,markets');

  const dupSingle = new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', toolset: 'sec,sec', fetch: mockFetch });
  assert.equal(dupSingle.toolset, 'sec');
  await dupSingle.listTools();
  assert.equal(seenUrls.at(-1), origin + '/mcp/sec');

  // ULTRATHINK_TOOLSET env var fallback & explicit override
  const prevEnv = process.env.ULTRATHINK_TOOLSET;
  try {
    process.env.ULTRATHINK_TOOLSET = 'crypto';
    const fromEnv = new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: mockFetch });
    assert.equal(fromEnv.toolset, 'crypto');
    await fromEnv.listTools();
    assert.equal(seenUrls.at(-1), origin + '/mcp/crypto');

    const explicitAll = new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', toolset: 'all', fetch: mockFetch });
    await explicitAll.listTools();
    assert.equal(seenUrls.at(-1), origin + '/mcp');
  } finally {
    if (prevEnv === undefined) delete process.env.ULTRATHINK_TOOLSET;
    else process.env.ULTRATHINK_TOOLSET = prevEnv;
  }

  // Rejects path traversal, query injection, invalid tokens, and contradictory 'all,desk'
  for (const bad of ['../admin', 'desk?foo=bar', 'desk#x', 'desk/sec', 'all,desk', 'desk,', ',desk', 'desk\n', 42]) {
    assert.throws(() => new UltrathinkClient({ baseUrl: origin, toolset: bad }), TypeError);
  }
  const mut = new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '', fetch: mockFetch });
  mut.toolset = '../evil';
  await assert.rejects(mut.listTools(), TypeError);

  // toolsCacheTtlMs isolates cache by resolved toolset endpoint
  let cacheFetches = 0;
  const cached = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    toolset: 'desk',
    toolsCacheTtlMs: 5000,
    fetch: async (url, init) => {
      cacheFetches++;
      const req = JSON.parse(init.body);
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: url }] } });
    },
  });
  const d1 = await cached.listTools();
  const d2 = await cached.listTools();
  assert.equal(cacheFetches, 1);
  assert.equal(d1[0].name, origin + '/mcp/desk');
  assert.equal(d2[0].name, origin + '/mcp/desk');
  cached.toolset = 'sec';
  const s1 = await cached.listTools();
  assert.equal(cacheFetches, 2);
  assert.equal(s1[0].name, origin + '/mcp/sec');

  // startMcpStdioBridge forwards toolset option and 2025-11-25 headers
  const bridgeSeen = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const bridge = startMcpStdioBridge({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    toolset: 'desk',
    input,
    output,
    stderr,
    fetch: async (url, init) => {
      bridgeSeen.push({ url, headers: new Headers(init.headers) });
      const req = JSON.parse(init.body);
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'desk_tool' }] } });
    },
  });
  const outChunks = [];
  output.on('data', d => outChunks.push(d.toString('utf8')));
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  await bridge.drained;
  assert.equal(bridgeSeen.length, 1);
  assert.equal(bridgeSeen[0].url, origin + '/mcp/desk');
  assert.equal(bridgeSeen[0].headers.get('accept'), 'application/json, text/event-stream');
  assert.equal(bridgeSeen[0].headers.get('mcp-protocol-version'), '2025-11-25');
  assert.equal(JSON.parse(outChunks.join('').trim()).result.tools[0].name, 'desk_tool');
});

test('CLI supports --toolset and ULTRATHINK_TOOLSET on mcp and tools, and rejects malformed --toolset args', () => {
  const mcpStub = `async (url, init) => {
    const req = JSON.parse(init.body);
    return Response.json({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [{
          name: url,
          description: (init.headers['mcp-protocol-version'] || '') + '|' + (init.headers.accept || ''),
        }],
      },
    });
  }`;
  const reqLine = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n';

  // mcp --toolset desk
  const rDesk = runCli(['mcp', '--toolset', 'desk', '--free'], {}, mcpStub, reqLine);
  assert.equal(rDesk.status, 0, rDesk.stderr);
  const deskTool = JSON.parse(rDesk.stdout.trim()).result.tools[0];
  assert.equal(deskTool.name, origin + '/mcp/desk');
  assert.equal(deskTool.description, '2025-11-25|application/json, text/event-stream');

  // mcp --toolset=sec,markets
  const rMulti = runCli(['mcp', '--toolset=sec,markets'], {}, mcpStub, reqLine);
  assert.equal(rMulti.status, 0, rMulti.stderr);
  assert.equal(JSON.parse(rMulti.stdout.trim()).result.tools[0].name, origin + '/mcp?toolset=sec,markets');

  // Bare --toolset eu (implicit mcp)
  const rBare = runCli(['--toolset', 'eu'], {}, mcpStub, reqLine);
  assert.equal(rBare.status, 0, rBare.stderr);
  assert.equal(JSON.parse(rBare.stdout.trim()).result.tools[0].name, origin + '/mcp/eu');

  // ULTRATHINK_TOOLSET env var on mcp
  const rEnv = runCli(['mcp'], { ULTRATHINK_TOOLSET: 'markets' }, mcpStub, reqLine);
  assert.equal(rEnv.status, 0, rEnv.stderr);
  assert.equal(JSON.parse(rEnv.stdout.trim()).result.tools[0].name, origin + '/mcp/markets');

  // tools --toolset desk --free --json
  const rTools = runCli(['tools', '--toolset', 'desk', '--free', '--json'], {}, mcpStub);
  assert.equal(rTools.status, 0, rTools.stderr);
  const toolsJson = JSON.parse(rTools.stdout);
  assert.equal(toolsJson[0].name, origin + '/mcp/desk');

  // Rejects flag-eating, missing values, duplicates, and invalid toolset names
  for (const badArgs of [
    ['mcp', '--toolset'],
    ['mcp', '--toolset', '--free'],
    ['mcp', '--toolset='],
    ['mcp', '--toolset', 'desk', '--toolset', 'sec'],
    ['mcp', '--toolset', '../evil'],
    ['tools', '--toolset', '--json'],
    ['tools', '--toolset', 'all,desk'],
  ]) {
    const r = runCli(badArgs, {}, mcpStub, '');
    assert.equal(r.status, 1, 'Expected failure for ' + badArgs.join(' '));
  }
});

test('P2: MCP stdio bridge drops oversized streamed single-line chunks without OOM, enforces UTF-8 byte cap, and respects output backpressure', async () => {
  // 1) Streamed 4 MiB single line across 64 KiB chunks with NO newline until the end -> -32600 once, zero upstream calls, clean recovery
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  let upstreamCalls = 0;
  const c = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async () => { upstreamCalls++; return Response.json({ jsonrpc: '2.0', id: 1, result: {} }); },
  });
  const bridge = startMcpStdioBridge({ client: c, input, output, stderr });
  const outChunks = [];
  output.on('data', d => outChunks.push(d.toString('utf8')));

  const chunk64k = Buffer.alloc(64 * 1024, 0x61); // 64 KiB of 'a'
  for (let i = 0; i < 64; i++) { // 4 MiB total on one line
    input.write(chunk64k);
  }
  input.write('\n');

  // Multi-byte UTF-8 line: 350_000 4-byte emoji = 700_000 UTF-16 code units (< 1 MiB) but 1_400_000 UTF-8 bytes (> 1 MiB)
  input.write(Buffer.from('😀'.repeat(350_000) + '\n', 'utf8'));

  // Split CRLF across chunk boundary + split multi-byte UTF-8 char (€ = E2 82 AC) across chunks
  const euroPrefix = Buffer.from('{"jsonrpc":"2.0","id":"eu-', 'utf8');
  const euroPart1 = Buffer.from([0xe2, 0x82]);
  const euroPart2 = Buffer.from([0xac]);
  const euroSuffix = Buffer.from('","method":"ping"}\r', 'utf8');
  input.write(Buffer.concat([euroPrefix, euroPart1]));
  input.write(Buffer.concat([euroPart2, euroSuffix]));
  input.write('\n');
  input.end();

  await bridge.drained;
  assert.equal(upstreamCalls, 0);
  const frames = outChunks.join('').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(frames.length, 3);
  assert.equal(frames[0].error?.code, -32600);
  assert.match(frames[0].error?.message, /1 MiB/);
  assert.equal(frames[1].error?.code, -32600);
  assert.match(frames[1].error?.message, /1 MiB/);
  assert.equal(frames[2].id, 'eu-€');
  assert.deepEqual(frames[2].result, {});

  // 2) Output backpressure: when output.write() returns false, input is paused, writes wait for 'drain', and bridge.drained waits until flushed
  const bpInput = new EventEmitter();
  let pauseCalls = 0;
  let resumeCalls = 0;
  bpInput.pause = () => { pauseCalls++; };
  bpInput.resume = () => { resumeCalls++; };

  const bpOutput = new EventEmitter();
  const written = [];
  let blockWrites = true;
  bpOutput.write = (chunk) => {
    written.push(chunk);
    if (blockWrites) {
      blockWrites = false;
      return false; // Trigger backpressure on first write
    }
    return true;
  };

  let drainedResolved = false;
  const bpBridge = startMcpStdioBridge({ client: c, input: bpInput, output: bpOutput, stderr });
  bpBridge.drained.then(() => { drainedResolved = true; });

  bpInput.emit('data', Buffer.from(
    JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'ping' }) + '\n' +
    JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'ping' }) + '\n',
  ));
  bpInput.emit('end');

  await new Promise(r => setTimeout(r, 20));
  assert.ok(pauseCalls >= 1, 'input.pause() must be called when output.write() returns false');
  assert.equal(written.length, 1, 'second frame must wait for drain rather than hammering backpressured output');
  assert.equal(drainedResolved, false, 'bridge.drained must not resolve while output is backpressured');

  bpOutput.emit('drain');
  await bpBridge.drained;
  assert.equal(drainedResolved, true);
  assert.equal(written.length, 2);
  assert.deepEqual(written.map(w => JSON.parse(w).id), [101, 102]);
  assert.equal(resumeCalls, 0); // input had already ended before drain, so no spurious resume after EOF

  // Verify input.resume() IS called after drain when input has NOT ended yet
  const bpInput2 = new EventEmitter();
  let pause2 = 0;
  let resume2 = 0;
  bpInput2.pause = () => { pause2++; };
  bpInput2.resume = () => { resume2++; };
  const bpOutput2 = new EventEmitter();
  const written2 = [];
  let first2 = true;
  bpOutput2.write = (chunk) => {
    written2.push(chunk);
    if (first2) { first2 = false; return false; }
    return true;
  };
  const bpBridge2 = startMcpStdioBridge({ client: c, input: bpInput2, output: bpOutput2, stderr });
  bpInput2.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 201, method: 'ping' }) + '\n'));
  assert.equal(pause2, 1);
  assert.equal(resume2, 0);
  bpOutput2.emit('drain');
  assert.equal(resume2, 1, 'input.resume() must be called after drain while input is open');
  bpInput2.emit('end');
  await bpBridge2.drained;
  assert.deepEqual(written2.map(w => JSON.parse(w).id), [201]);
});

test('Apex v2 MCP Bridge Regressions: bounded pendingWrites under backpressure, post-close chunk halt, and closed-output safety', async () => {
  const c = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async () => Response.json({ jsonrpc: '2.0', id: 1, result: {} }),
  });

  // 1) Bounded pendingWrites: 2,000 ping lines in one chunk while output.write() returns false must cap queued frames <= 256
  const floodInput = new EventEmitter();
  floodInput.pause = () => {};
  floodInput.resume = () => {};
  const floodOutput = new EventEmitter();
  const floodWritten = [];
  let stalled = true;
  floodOutput.write = (chunk) => {
    floodWritten.push(chunk);
    return !stalled;
  };
  const floodErr = new PassThrough();
  const errChunks = [];
  floodErr.on('data', d => errChunks.push(d.toString('utf8')));
  const floodBridge = startMcpStdioBridge({ client: c, input: floodInput, output: floodOutput, stderr: floodErr });
  const bulk = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'ping' })).join('\n') + '\n';
  floodInput.emit('data', Buffer.from(bulk));
  floodInput.emit('end');
  assert.equal(floodWritten.length, 1, 'backpressured output must only receive initial frame before drain');
  stalled = false;
  floodOutput.emit('drain');
  await floodBridge.drained;
  // Upper bound = MAX_PENDING_WRITES (256) + MAX_QUEUE_DEPTH (128) + MAX_CONCURRENCY (8) = 392 << 2000
  assert.ok(floodWritten.length <= 392, `pendingWrites must stay bounded, wrote ${floodWritten.length}`);
  assert.match(errChunks.join(''), /backpressure cap reached/);

  // 2) Calling bridge.close() inside 'line' listener immediately halts remaining lines in the SAME chunk
  const closeInput = new EventEmitter();
  closeInput.pause = () => {};
  closeInput.resume = () => {};
  const closeOutput = new EventEmitter();
  const closeWritten = [];
  closeOutput.write = (chunk) => { closeWritten.push(chunk); return true; };
  const seenLines = [];
  const closeBridge = startMcpStdioBridge({ client: c, input: closeInput, output: closeOutput, stderr: new PassThrough() });
  closeBridge.on('line', (line) => {
    seenLines.push(line);
    closeBridge.close();
  });
  closeInput.emit('data', Buffer.from(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n' +
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n' +
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) + '\n',
  ));
  await closeBridge.drained;
  assert.equal(seenLines.length, 1);
  assert.equal(closeWritten.length, 0);

  // 3) Output close/error or throwing output.write() never resumes input and resolves drained cleanly without uncaught exception
  const deadInput = new EventEmitter();
  let deadResumes = 0;
  let deadPauses = 0;
  deadInput.pause = () => { deadPauses++; };
  deadInput.resume = () => { deadResumes++; };
  const deadOutput = new EventEmitter();
  let calls = 0;
  deadOutput.write = () => {
    calls++;
    if (calls === 1) return false;
    throw new Error('ERR_STREAM_WRITE_AFTER_END');
  };
  const deadBridge = startMcpStdioBridge({ client: c, input: deadInput, output: deadOutput, stderr: new PassThrough() });
  deadInput.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n'));
  deadOutput.emit('close');
  await deadBridge.drained;
  assert.equal(deadResumes, 0);
  assert.ok(deadPauses >= 1);

  const throwInput = new EventEmitter();
  throwInput.pause = () => {};
  throwInput.resume = () => {};
  const throwOutput = new EventEmitter();
  throwOutput.write = () => { throw new Error('ERR_STREAM_WRITE_AFTER_END'); };
  const throwBridge = startMcpStdioBridge({ client: c, input: throwInput, output: throwOutput, stderr: new PassThrough() });
  throwInput.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n'));
  await throwBridge.drained;

  // 4) Apex v2: closed stderr EPIPE + un-backpressured stdout 'error' never crash; bridge.close() drops queued calls; exact 1 MiB split-CRLF succeeds
  const errIn = new EventEmitter();
  errIn.pause = () => {};
  errIn.resume = () => {};
  const errOutStream = new EventEmitter();
  const errWritten = [];
  errOutStream.write = (chunk) => { errWritten.push(chunk); return true; };
  const brokenStderr = { write() { throw new Error('EPIPE_STDERR'); } };
  const failingClient = new UltrathinkClient({
    baseUrl: 'https://gateway.invalid',
    fetch: async () => { throw new Error('UPSTREAM_FAIL'); },
  });
  const errBridge = startMcpStdioBridge({ client: failingClient, input: errIn, output: errOutStream, stderr: brokenStderr });
  errIn.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/list' }) + '\n'));
  errIn.emit('end');
  await errBridge.drained;
  assert.equal(errWritten.length, 1);
  assert.equal(JSON.parse(errWritten[0]).id, 77);
  assert.equal(JSON.parse(errWritten[0]).error.code, -32000);

  // Un-backpressured stdout async 'error' must be handled without uncaught EventEmitter crash
  const rawErrIn = new EventEmitter();
  rawErrIn.pause = () => {};
  rawErrIn.resume = () => {};
  const rawErrOut = new EventEmitter();
  rawErrOut.write = () => true;
  const rawErrBridge = startMcpStdioBridge({ client: c, input: rawErrIn, output: rawErrOut, stderr: new PassThrough() });
  rawErrOut.emit('error', new Error('EPIPE_STDOUT'));
  await rawErrBridge.drained;

  // bridge.close() drops queued (not yet dispatched) requests instead of dispatching them after close
  let gateCalls = 0;
  let releaseAll;
  const hold = new Promise((r) => { releaseAll = r; });
  const slowClient = new UltrathinkClient({
    baseUrl: 'https://gateway.invalid',
    fetch: async () => {
      gateCalls++;
      await hold;
      return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
    },
  });
  const qIn = new EventEmitter();
  qIn.pause = () => {};
  qIn.resume = () => {};
  const qOut = new EventEmitter();
  qOut.write = () => true;
  const qBridge = startMcpStdioBridge({ client: slowClient, input: qIn, output: qOut, stderr: new PassThrough() });
  const batch12 = Array.from({ length: 12 }, (_, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/list' })).join('\n') + '\n';
  qIn.emit('data', Buffer.from(batch12));
  assert.equal(gateCalls, 8, 'MAX_CONCURRENCY=8 dispatched initially');
  qBridge.close();
  releaseAll();
  await qBridge.drained;
  assert.equal(gateCalls, 8, 'Queued 4 requests must NOT dispatch after bridge.close()');

  // Exact 1 MiB (1,048,576 bytes) valid JSON-RPC ping with split CR / LF across chunks must succeed
  const capIn = new EventEmitter();
  capIn.pause = () => {};
  capIn.resume = () => {};
  const capOut = new EventEmitter();
  const capWritten = [];
  capOut.write = (chunk) => { capWritten.push(chunk); return true; };
  const capBridge = startMcpStdioBridge({ client: c, input: capIn, output: capOut, stderr: new PassThrough() });
  const prefix = '{"jsonrpc":"2.0","id":9,"method":"ping","params":{"pad":"';
  const suffix = '"}}';
  const padLen = 1024 * 1024 - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  const exact1M = prefix + 'a'.repeat(padLen) + suffix;
  assert.equal(Buffer.byteLength(exact1M, 'utf8'), 1024 * 1024);
  capIn.emit('data', Buffer.from(exact1M + '\r', 'utf8'));
  capIn.emit('data', Buffer.from('\n', 'utf8'));
  capIn.emit('end');
  await capBridge.drained;
  assert.equal(capWritten.length, 1);
  assert.deepEqual(JSON.parse(capWritten[0]), { jsonrpc: '2.0', id: 9, result: {} });
});

test('Red-Team P1: bridge.close() with in-flight RPC and backpressured output prevents write-after-close, drain leak, and deadlock', async () => {
  let resolveRpc;
  const rpcStarted = new Promise((r) => { resolveRpc = r; });
  let releaseRpc;
  const rpcDone = new Promise((r) => { releaseRpc = r; });

  const pendingClient = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async (_url, init) => {
      const req = JSON.parse(init.body);
      resolveRpc(req.id);
      await rpcDone;
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { tools: [] } });
    },
  });

  const inStream = new EventEmitter();
  inStream.pause = () => {};
  inStream.resume = () => {};

  const outStream = new EventEmitter();
  let bridgeClosed = false;
  let writesAfterClose = 0;
  outStream.write = () => {
    if (bridgeClosed) writesAfterClose++;
    return false;
  };

  const b = startMcpStdioBridge({
    client: pendingClient,
    input: inStream,
    output: outStream,
    stderr: new PassThrough(),
  });

  inStream.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 501, method: 'tools/list' }) + '\n'));
  const startedId = await rpcStarted;
  assert.equal(startedId, 501);

  bridgeClosed = true;
  b.close();

  // Resolve the in-flight RPC after bridge.close(), then close output
  releaseRpc();
  await new Promise(r => setImmediate(r));
  outStream.emit('close');

  await b.drained;
  assert.equal(writesAfterClose, 0, 'in-flight RPC must never write to output after bridge.close()');
  assert.equal(outStream.listenerCount('drain'), 0, 'no drain listener may remain attached after bridge.close()');
  assert.equal(outStream.listenerCount('close'), 0, 'no output close listener may remain attached after bridge.close()');
  assert.equal(outStream.listenerCount('error'), 0, 'no output error listener may remain attached after bridge.close()');
});

test('Omega v3: MCP bridge detaches output/stderr listeners on normal EOF, aborts in-flight RPC on close, guards stderr EPIPE, and CLI rejects bare --json', async () => {
  // 1) Normal stdin EOF detaches output close/error & stderr error listeners (zero leak across repeated sessions)
  const sharedOut = new EventEmitter();
  sharedOut.write = () => true;
  const sharedErr = new EventEmitter();
  sharedErr.write = () => true;
  const c = new UltrathinkClient({
    baseUrl: origin, apiKey: '', paymentSignature: '', paymentAuthorization: '',
    fetch: async () => Response.json({ jsonrpc: '2.0', id: 1, result: {} }),
  });
  for (let i = 0; i < 3; i++) {
    const inp = new EventEmitter();
    inp.pause = () => {};
    inp.resume = () => {};
    const br = startMcpStdioBridge({ client: c, input: inp, output: sharedOut, stderr: sharedErr });
    inp.emit('end');
    await br.drained;
  }
  assert.equal(sharedOut.listenerCount('close'), 0);
  assert.equal(sharedOut.listenerCount('error'), 0);
  assert.equal(sharedErr.listenerCount('error'), 0);

  // 2) bridge.close() immediately aborts in-flight mcpRequest via AbortSignal so drained resolves without hanging 25s
  let signalAborted = false;
  const hangingClient = new UltrathinkClient({
    baseUrl: origin, apiKey: '', paymentSignature: '', paymentAuthorization: '', timeoutMs: 25000,
    fetch: async (_u, init) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => { signalAborted = true; rej(new Error('aborted')); }, { once: true });
    }),
  });
  const hIn = new EventEmitter();
  hIn.pause = () => {};
  hIn.resume = () => {};
  const hOut = new EventEmitter();
  hOut.write = () => true;
  const hErr = new EventEmitter();
  hErr.write = () => { hErr.emit('error', new Error('EPIPE_STDERR')); return false; };
  const hBridge = startMcpStdioBridge({ client: hangingClient, input: hIn, output: hOut, stderr: hErr });
  hIn.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/list' }) + '\n'));
  hBridge.close();
  await hBridge.drained;
  assert.equal(signalAborted, true);

  // 3) CLI rejects bare --json (does not silently launch stdio MCP bridge)
  const badJson = runCli(['--json']);
  assert.equal(badJson.status, 1);
  assert.match(badJson.stderr, /stdio MCP bridge/);

  // 4) SSRF blocks traefik.me and localho.st
  await assert.rejects(() => c.webExtract('https://127.0.0.1.traefik.me/'), TypeError);
  await assert.rejects(() => c.webExtract('https://app.localho.st/'), TypeError);
});

test('v1.7.6: MCP bridge enforces 4 MiB queueBytes cap (-32000 Server overloaded) and 16 MiB pendingWriteBytes cap; userAgent matches pkg.version', async () => {
  assert.equal(new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '' }).userAgent, 'ultrathink-decision-desk/' + pkg.version);

  // 1) queueBytes cap (4 MiB): 8 slow in-flight requests + 6 x ~900 KiB queued requests (< 128 count, > 4 MiB bytes)
  let releaseHold;
  const hold = new Promise((r) => { releaseHold = r; });
  let dispatched = 0;
  const slowClient = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async (_url, init) => {
      dispatched++;
      const req = JSON.parse(init.body);
      await hold;
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { ok: true } });
    },
  });

  const qIn = new EventEmitter();
  qIn.pause = () => {};
  qIn.resume = () => {};
  const qOut = new EventEmitter();
  const qWritten = [];
  qOut.write = (chunk) => { qWritten.push(chunk); return true; };
  const qBridge = startMcpStdioBridge({ client: slowClient, input: qIn, output: qOut, stderr: new PassThrough() });

  // Fill all 8 concurrency slots first
  const initial8 = Array.from({ length: 8 }, (_, i) =>
    JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/list' }),
  ).join('\n') + '\n';
  qIn.emit('data', Buffer.from(initial8));
  assert.equal(dispatched, 8);

  // Now send 6 x ~900 KiB requests + 1 large notification (~900 KiB) in one chunk -> 4 fit (~3.6 MiB <= 4 MiB), 5th & 6th overflow byte cap!
  const pad900k = 'x'.repeat(900 * 1024);
  const bigBatch = [
    ...Array.from({ length: 6 }, (_, i) =>
      JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'tools/list', params: { pad: pad900k } }),
    ),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { pad: pad900k } }),
  ].join('\n') + '\n';
  qIn.emit('data', Buffer.from(bigBatch));

  // Overload errors for IDs 104 and 105 must be emitted immediately; notification must get NO reply
  const immediateErrors = qWritten.map(w => JSON.parse(w));
  assert.equal(immediateErrors.length, 2, `expected 2 byte-cap overload errors, got ${immediateErrors.length}`);
  assert.deepEqual(immediateErrors.map(e => e.id), [104, 105]);
  for (const errFrame of immediateErrors) {
    assert.equal(errFrame.error.code, -32000);
    assert.match(errFrame.error.message, /Server overloaded/);
  }

  // Release held requests and verify remaining 4 queued requests finish cleanly and queueBytes drops to 0
  releaseHold();
  qIn.emit('end');
  await qBridge.drained;
  assert.equal(dispatched, 12, '8 in-flight + 4 within 4 MiB byte cap = 12 dispatched');

  // 2) pendingWriteBytes cap (16 MiB): backpressured output receiving 6 x ~4 MiB responses (<< 256 frames, > 16 MiB bytes)
  const big4m = 'y'.repeat(4 * 1024 * 1024);
  const bigClient = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async (_url, init) => {
      const req = JSON.parse(init.body);
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { blob: big4m } });
    },
  });
  const pIn = new EventEmitter();
  pIn.pause = () => {};
  pIn.resume = () => {};
  const pOut = new EventEmitter();
  const pWritten = [];
  let pStalled = true;
  pOut.write = (chunk) => {
    pWritten.push(chunk);
    return !pStalled;
  };
  const pErr = new PassThrough();
  const pErrChunks = [];
  pErr.on('data', d => pErrChunks.push(d.toString('utf8')));
  const pBridge = startMcpStdioBridge({ client: bigClient, input: pIn, output: pOut, stderr: pErr });

  // Send 6 concurrent requests whose responses are ~4 MiB each (total ~24 MiB)
  const sixReqs = Array.from({ length: 6 }, (_, i) =>
    JSON.stringify({ jsonrpc: '2.0', id: 200 + i, method: 'tools/call' }),
  ).join('\n') + '\n';
  pIn.emit('data', Buffer.from(sixReqs));
  // Wait for all 6 async mock fetches to complete and attempt writeFrame while backpressured
  await new Promise(r => setTimeout(r, 60));
  assert.equal(pWritten.length, 1, 'only first 4 MiB frame written directly before drain');
  assert.match(pErrChunks.join(''), /backpressure cap reached/, '16 MiB pendingWriteBytes overflow must shed safely');

  // Drain output and verify buffered frames never exceeded 16 MiB (<= 3 buffered 4 MiB+ frames + 1 initial = <= 4 total)
  pStalled = false;
  pOut.emit('drain');
  pIn.emit('end');
  await pBridge.drained;
  assert.ok(pWritten.length <= 4, `pendingWriteBytes cap (16 MiB) must shed frames past 16 MiB, wrote ${pWritten.length}`);
  const bufferedBytes = pWritten.slice(1).reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0);
  assert.ok(bufferedBytes <= 16 * 1024 * 1024, `buffered pendingWrites bytes ${bufferedBytes} must be <= 16 MiB`);
});

test('v1.7.7: HTTP 202 JSON-RPC client responses (client + bridge), CLI missing-value --json output, enumerable CLI x402 JSON, and userAgent parity', async () => {
  assert.match(pkg.version, /^1\.7\.\d+$/);
  assert.equal(new UltrathinkClient({ baseUrl: origin, apiKey: '', paymentSignature: '' }).userAgent, 'ultrathink-decision-desk/' + pkg.version);

  // 1) Bug #7: client.mcpRequest accepts HTTP 202 empty body for valid JSON-RPC client responses & notifications, still rejects 202 empty for requests and 200 empty for responses
  const forwarded = [];
  const respClient = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async (_url, init) => {
      const msg = JSON.parse(init.body);
      forwarded.push(msg);
      if ('result' in msg || 'error' in msg || msg.id === undefined) {
        return new Response('', { status: 202 });
      }
      return Response.json({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ok' }] } });
    },
  });
  assert.equal(await respClient.mcpRequest({ jsonrpc: '2.0', id: 99, result: { roots: [] } }), null);
  assert.equal(await respClient.mcpRequest({ jsonrpc: '2.0', id: 's-1', error: { code: -32601, message: 'Method not found' } }), null);
  assert.equal(await respClient.mcpRequest({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }), null);
  assert.equal(await respClient.mcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  // HTTP 202 empty body for a JSON-RPC REQUEST (with method & id) MUST still reject
  const bad202ReqClient = new UltrathinkClient({
    baseUrl: origin, apiKey: '', paymentSignature: '', paymentAuthorization: '',
    fetch: async () => new Response('', { status: 202 }),
  });
  await assert.rejects(
    () => bad202ReqClient.mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    /empty or invalid JSON/,
  );

  // HTTP 200 empty body for a client response MUST still reject (only 202 Accepted)
  const bad200RespClient = new UltrathinkClient({
    baseUrl: origin, apiKey: '', paymentSignature: '', paymentAuthorization: '',
    fetch: async () => new Response('', { status: 200 }),
  });
  await assert.rejects(
    () => bad200RespClient.mcpRequest({ jsonrpc: '2.0', id: 99, result: {} }),
    /empty or invalid JSON/,
  );

  // 2) Bug #7: startMcpStdioBridge forwards valid JSON-RPC client responses without emitting -32600, and still rejects invalid frames
  const bIn = new PassThrough();
  const bOut = new PassThrough();
  const bErr = new PassThrough();
  const outChunks = [];
  const errChunks = [];
  bOut.on('data', d => outChunks.push(d.toString('utf8')));
  bErr.on('data', d => errChunks.push(d.toString('utf8')));
  const bridgeForwarded = [];
  const bClient = new UltrathinkClient({
    baseUrl: origin,
    apiKey: '',
    paymentSignature: '',
    paymentAuthorization: '',
    fetch: async (_url, init) => {
      const msg = JSON.parse(init.body);
      bridgeForwarded.push(msg);
      if ('result' in msg || 'error' in msg) return new Response('', { status: 202 });
      return Response.json({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    },
  });
  const br = startMcpStdioBridge({ client: bClient, input: bIn, output: bOut, stderr: bErr });
  bIn.write(JSON.stringify({ jsonrpc: '2.0', id: 501, result: { roots: [] } }) + '\n');
  bIn.write(JSON.stringify({ jsonrpc: '2.0', id: 's-2', error: { code: -32601, message: 'Method not found' } }) + '\n');
  // Malformed frames must still get -32600
  bIn.write(JSON.stringify({ jsonrpc: '2.0', id: 502 }) + '\n');
  bIn.write(JSON.stringify({ jsonrpc: '2.0', id: 503, result: {}, error: { code: -1, message: 'both' } }) + '\n');
  bIn.write(JSON.stringify({ jsonrpc: '2.0', id: 504, method: 'ping', result: {} }) + '\n');
  bIn.write(JSON.stringify({ jsonrpc: '2.0', id: null, result: {} }) + '\n');
  // Valid request after client responses still succeeds
  bIn.write(JSON.stringify({ jsonrpc: '2.0', id: 505, method: 'tools/list' }) + '\n');
  bIn.end();
  await br.drained;

  assert.equal(errChunks.join(''), '', 'Valid client responses returning HTTP 202 must produce zero stderr errors');
  assert.equal(bridgeForwarded.length, 3, '2 client responses + 1 tools/list request should reach upstream');
  assert.deepEqual(bridgeForwarded.map(m => m.id), [501, 's-2', 505]);
  const outFrames = outChunks.join('').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(outFrames.length, 5, '4 malformed frames (-32600) + 1 tools/list reply (505)');
  assert.equal(outFrames.filter(f => f.error?.code === -32600).length, 4);
  assert.ok(outFrames.some(f => f.id === 505 && f.result?.ok === true));

  // 3) Bug #9: CLI missing-value flags adjacent to --json still emit valid JSON { ok: false, ... }
  for (const args of [
    ['equity', 'NVDA', '--limit', '--json'],
    ['equity', 'NVDA', '--form-type', '--json', '4'],
    ['equity', 'NVDA', '--limit', '--form-type', '4', '--json'],
    ['compliance', 'Mistral', '--domain', '--json'],
    ['prediction', '--slug', '--json'],
    ['web', 'https://example.com', '--max-chars', '--json'],
    ['tools', '--toolset', '--json'],
  ]) {
    const r = runCli(args);
    assert.equal(r.status, 1, `Expected exit 1 for ${args.join(' ')}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, false, `Expected JSON { ok: false } for ${args.join(' ')}`);
    assert.equal(typeof parsed.error, 'string');
    assert.ok(parsed.error.length > 0);
  }

  // 4) Bug #8 end-to-end through CLI --json: x402 payment includes enumerable protocol, settled, txHash, reference
  const txHash = '0x' + 'c'.repeat(64);
  const baseOffer = {
    network: 'eip155:8453',
    scheme: 'exact',
    asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    amount: '20000',
    payTo: '0x' + '2'.repeat(40),
  };
  const x402Sig = Buffer.from(JSON.stringify({ x402Version: 2, accepted: baseOffer })).toString('base64url');
  const x402ReceiptHdr = Buffer.from(JSON.stringify({
    success: true,
    network: baseOffer.network,
    transaction: txHash,
    amount_usdc: '0.02',
  })).toString('base64url');
  const paidCli = runCli(
    ['equity', 'AMD', '--json'],
    { X402_PAYMENT_SIGNATURE: x402Sig },
    `async () => Response.json({ ticker: 'AMD' }, { headers: { 'payment-response': '${x402ReceiptHdr}' } })`,
  );
  assert.equal(paidCli.status, 0, paidCli.stderr);
  const cliOut = JSON.parse(paidCli.stdout);
  assert.equal(cliOut.payment.status, 'gateway_reported');
  assert.equal(cliOut.payment.protocol, 'x402');
  assert.equal(cliOut.payment.settled, true);
  assert.equal(cliOut.payment.txHash, txHash);
  assert.equal(cliOut.payment.reference, txHash);
  assert.equal(cliOut.payment.transaction, txHash);
});
