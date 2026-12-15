import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UltrathinkClient } from '../index.mjs';

const baseUrl = 'https://desk.invalid/api';
const marker = 'synthetic-credential';
const listing = (slug, keywords, inputs) => {
  const id = 'ultrathink-labs/' + slug;
  return {
    id, slug, title: slug.replaceAll('-', ' '), category: 'Markets', summary: 'Fixture only.',
    required: [inputs[0]], inputs, keywords, build: '1.1.1', start_usd: 0.00005,
    rate_basis: 'FREE', event: 'insider-buy', event_usd: 0.008,
    store: 'https://apify.com/' + id,
    openapi: 'https://api.apify.com/v2/acts/ultrathink-labs~' + slug + '/builds/default/openapi.json',
    mcp_server: 'https://mcp.apify.com?tools=' + id,
  };
};
const sec = listing('sec-edgar-insider-clusters', ['SEC Form 4', 'insider trades', 'EDGAR insider clusters', 'private purchases'], ['secUserAgent', 'minPurchaseUsd']);
const other = { ...listing('tender-feed-normalizer', ['CSV', 'OCDS', 'sector'], ['records', 'timeoutSeconds']), category: 'Business',
  rate_basis: 'flat', event: 'normalized-tender', event_usd: 0.001 };
const directory = {
  schema_version: 1, count: 2, as_of: '2026-12-15', publisher: 'ultrathink-labs',
  pricing: 'Synthetic public terms.', self: 'https://api.eurocompliancestudio.com/actors.json',
  directory: 'https://eurocompliancestudio.com/actors', actors: [sec, other],
};
const client = fetch => new UltrathinkClient({ baseUrl, fetch, apiKey: marker, paymentSignature: marker, userAgent: marker });

test('search is local, order independent and case insensitive, even with ambient credentials', async () => {
  const requests = [];
  const desk = client(async (url, init) => {
    requests.push({ url, init });
    return Response.json(directory);
  });
  assert.deepEqual(await desk.listActors(), directory);
  for (const query of ['4 form SEC', 'SEC', 'insider trades', 'clusters EDGAR insider', 'SECuseragent',
    'MinPurchaseUSD', sec.id, sec.slug, 'markets', 'SEC form4', 'min purchase USD']) {
    assert.deepEqual(await desk.listActors(query), { ...directory, count: 1, actors: [sec] });
  }
  const empty = await desk.listActors('unmatched customer search');
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.actors, []);
  assert.equal((await desk.listActors('EU VAT')).count, 0);
  assert.equal((await desk.listActors('!!!')).count, 0);
  await assert.rejects(desk.listActors({}), TypeError);
  assert.equal((await desk.listActors('US')).count, 0);
  assert.equal(requests.length, 16);
  for (const { url, init } of requests) {
    assert.equal(url, baseUrl + '/actors.json');
    assert.equal(init.method, 'GET');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.deepEqual(init.headers, { accept: 'application/json' });
    assert.equal(init.body, undefined);
  }
});

test('a malformed entry anywhere invalidates the whole catalog before filtering', async () => {
  for (const bad of [
    { id: 'other/actor' }, { slug: '../actor' }, { store: sec.store + '/runs' },
    { openapi: sec.openapi.replace('api.apify.com', 'api.apify.com.invalid') },
    { mcp_server: sec.mcp_server + '&other=1' }, { required: ['unknown'] }, { inputs: 'q' },
    { keywords: [] }, { title: '\x1b[2J' }, { start_usd: -1 }, { event_usd: null }, { event_usd: 1e100 },
    { rate_basis: 'GOLD' }, { build: 'latest' }, { partial: true }, { error: marker },
    { isPartial: true }, { success: 0 }, { title: 'new\u2028line' }, { summary: '\u202eabc' },
  ]) {
    const data = { ...directory, actors: [{ ...sec, ...bad }, other] };
    await assert.rejects(client(async () => Response.json(data)).listActors('OCDS'), /Could not verify/);
  }
});

test('malformed, incomplete, redirected and non-JSON responses never become search results', async () => {
  for (const bad of [
    { schema_version: 2 }, { publisher: 'other' }, { directory: sec.store }, { self: 'https://wrong.invalid' },
    { pricing: '' }, { as_of: '2026-02-30' }, { count: undefined }, { count: 1 }, { actors: [sec, sec] },
    { actors: [], count: 0 }, { partial: true }, { complete: false }, { truncated: true }, { errors: [marker] },
    { status: 'error' }, { has_more: true }, { complete: 'false' }, { ok: 'false' }, { hasMore: true },
    { next_cursor: 'more' }, { more: true }, { nextCursor: 'next' },
  ]) await assert.rejects(client(async () => Response.json({ ...directory, ...bad })).listActors(), /Could not verify/);
  for (const reply of [
    new Response(JSON.stringify(directory)), new Response('{', { headers: { 'content-type': 'application/json' } }),
    Response.json(directory, { status: 206 }), Response.json(directory, { status: 302 }),
    Response.json(directory, { headers: { 'content-range': 'bytes 0-99/250' } }),
    Object.defineProperty(Response.json(directory), 'redirected', { value: true }),
    Object.defineProperty(Response.json(directory), 'url', { value: 'https://other.invalid/actors.json' }),
  ]) await assert.rejects(client(async () => reply).listActors(), /Could not verify/);
  let calls = 0;
  const desk = client(async () => { calls++; });
  desk.baseUrl = 'https://api.apify.com';
  await assert.rejects(desk.listActors(), /Could not verify/);
  assert.equal(calls, 0);
});

function cli(args, response) {
  const entry = new URL('../bin/cli.mjs', import.meta.url);
  const script = 'let n=0;globalThis.fetch=async (url,i)=>{' +
    'if(++n>1||url!=="https://desk.invalid/api/actors.json"||i.credentials!=="omit"||i.redirect!=="error"||' +
    'JSON.stringify(i.headers)!==JSON.stringify({accept:"application/json"}))throw Error("unexpected request");' +
    response + '};await import(' + JSON.stringify(entry.href) + ')';
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', script, fileURLToPath(entry), 'actors', ...args], {
    encoding: 'utf8', env: { ULTRATHINK_BASE_URL: baseUrl, ULTRATHINK_API_KEY: marker, X402_PAYMENT_SIGNATURE: marker },
  });
  assert.ok(!(run.stdout + run.stderr).includes(marker));
  return run;
}

test('CLI supports multiple words and JSON, ignores credential settings and rejects run flags', () => {
  const ok = 'return Response.json(' + JSON.stringify(directory) + ')';
  const run = cli(['SEC', 'Form', '4', '--json'], ok);
  assert.equal(run.status, 0);
  assert.deepEqual(JSON.parse(run.stdout).actors, [sec]);
  const plain = cli(['secUserAgent'], ok);
  assert.equal(plain.status, 0);
  for (const term of [sec.id, sec.store, 'Apify FREE plan', '$0.008', '$0.00005', 'secUserAgent']) assert.ok(plain.stdout.includes(term));
  assert.equal(cli(['--run'], ok).status, 1);
});

test('CLI error JSON omits raw network exceptions and upstream error messages', () => {
  for (const response of ['throw Error("' + marker + '")', 'return Response.json({error:"' + marker + '"},{status:503})']) {
    const run = cli(['--json'], response);
    assert.equal(run.status, 1);
    assert.equal(JSON.parse(run.stdout).ok, false);
    assert.match(JSON.parse(run.stdout).error, /Could not verify/);
  }
});
