#!/usr/bin/env node
import { readSavedResult, tradesTable } from '../src/saved-result.mjs';
import { CLIENT_VERSION, UltrathinkClient } from '../src/client.mjs';
import { startMcpStdioBridge } from '../src/mcp-bridge.mjs';

const VALUE_FLAGS = new Set([
  '--vat', '--vat-country', '--limit', '--form-type', '--transaction-type',
  '--domain', '--max-chars', '--slug', '--market-id', '--toolset',
]);

const rawArgs = process.argv.slice(2);
let asJson = false;
let free = false;
let missingFlagValue = null;
const cleanArgs = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (VALUE_FLAGS.has(a)) {
    cleanArgs.push(a);
    const next = rawArgs[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      cleanArgs.push(rawArgs[++i]);
    } else if (missingFlagValue === null) {
      missingFlagValue = a;
    }
  } else if (a === '--json') {
    asJson = true;
  } else if (a === '--free') {
    free = true;
  } else {
    cleanArgs.push(a);
  }
}
const cmd = (cleanArgs[0] || '').toLowerCase();

function parseSecArgs(values) {
  const options = Object.create(null);
  const names = new Map([['--limit', 'limit'], ['--form-type', 'form_type'], ['--transaction-type', 'transaction_type']]);
  for (let i = 0; i < values.length; i += 2) {
    const key = names.get(values[i]), val = values[i + 1];
    if (!key || key in options || !val?.trim() || val.startsWith('--')) {
      throw new Error('Supply one value per SEC flag after the ticker.');
    }
    if (key === 'limit' && !/^[1-9]\d?$/.test(val)) throw new Error('Use a positive integer filing limit.');
    options[key] = key === 'limit' ? Number(val) : val;
  }
  return options;
}

async function readStdin() {
  const bad = () => { throw Object.assign(new Error('Supply one original gateway result or successful Desk JSON response on stdin.'), { code: 'RESULT_INVALID' }); };
  if (cleanArgs.length !== 1 || process.stdin.isTTY) bad();
  const parts = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > 8 * 1024 * 1024) bad();
    parts.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
  } catch { bad(); }
}

function parseCompanyArgs(values, allowDefault = true) {
  const positional = [];
  const options = {};
  for (let i = 0; i < values.length; i++) {
    const arg = values[i];
    if (arg === '--vat' || arg === '--vat-country' || arg === '--domain') {
      const field = arg === '--vat' ? 'vatNumber' : arg === '--vat-country' ? 'vatCountry' : 'domain';
      if (field in options || !values[i + 1]?.trim() || values[i + 1].startsWith('--')) {
        throw new Error('Provide one value for ' + arg + '.');
      }
      options[field] = values[++i];
    } else if (arg.startsWith('-') || positional.length >= 2) {
      throw new Error('Use compliance "Company" [country] [--vat NUMBER] [--vat-country CC] [--domain URL].');
    } else {
      positional.push(arg);
    }
  }
  if (options.vatCountry && !options.vatNumber) throw new Error('--vat-country requires --vat.');
  const company = positional[0] || (options.vatNumber || options.domain || !allowDefault ? '' : 'Mistral');
  const companyOptions = positional[1] !== undefined ? { ...options, country: positional[1] } : options;
  return { company, options: companyOptions };
}

function parsePredictionArgs(values, allowDefault = true) {
  const positional = [];
  const options = {};
  for (let i = 0; i < values.length; i++) {
    const arg = values[i];
    if (arg === '--slug' || arg === '--market-id') {
      const field = arg === '--slug' ? 'slug' : 'marketId';
      const val = values[i + 1];
      if (field in options || !val?.trim() || val.startsWith('--')) {
        throw new Error('Provide one value for ' + arg + '.');
      }
      options[field] = val;
      i++;
    } else if (arg.startsWith('-') || positional.length >= 1) {
      throw new Error('Usage: prediction [query] [--slug SLUG | --market-id ID]');
    } else {
      positional.push(arg);
    }
  }
  if (options.slug && options.marketId) {
    throw new Error('Specify only one of --slug or --market-id.');
  }
  const query = positional[0] || (!options.slug && !options.marketId && allowDefault ? 'bitcoin' : '');
  if (!query && !options.slug && !options.marketId) {
    throw new Error('Usage: prediction <query> | --slug SLUG | --market-id ID');
  }
  return { query, options };
}

function parseWebArgs(values, allowDefault = true) {
  const positional = [];
  const options = {};
  for (let i = 0; i < values.length; i++) {
    const arg = values[i];
    if (arg === '--max-chars') {
      const val = values[i + 1];
      if ('maxChars' in options || !val?.trim() || val.startsWith('--')) {
        throw new Error('Provide one integer value for --max-chars.');
      }
      if (!/^[1-9]\d*$/.test(val)) throw new Error('Use a positive integer for --max-chars.');
      options.maxChars = Number(val);
      i++;
    } else if (arg.startsWith('-') || positional.length >= 1) {
      throw new Error('Usage: web <URL> [--max-chars N]');
    } else {
      positional.push(arg);
    }
  }
  const url = positional[0] || (allowDefault ? 'https://eurocompliancestudio.com' : '');
  if (!url) throw new Error('Usage: web <URL> [--max-chars N]');
  return { url, options };
}

function parseMcpArgs(values, usage) {
  const opts = {};
  for (let i = 0; i < values.length; i++) {
    const arg = values[i];
    if (arg === '--toolset' || arg.startsWith('--toolset=')) {
      const val = arg === '--toolset' ? values[++i] : arg.slice('--toolset='.length);
      if ('toolset' in opts || !val?.trim() || val.startsWith('-')) {
        throw new Error('Provide one value for --toolset.');
      }
      opts.toolset = val;
    } else {
      throw new Error(usage);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`
Ultrathink Agent Decision Desk CLI & MCP Bridge (v${CLIENT_VERSION})
Edge Gateway: https://api.eurocompliancestudio.com

USAGE:
  ultrathink-decision-desk [--toolset NAME] Start stdio MCP bridge (41 tools for Claude/Cursor/Windsurf)
  ultrathink-decision-desk mcp [--toolset NAME]  Start stdio MCP bridge explicitly (desk|sec|markets|crypto|eu|web|all)
  ultrathink-decision-desk actors [words]   Search Apify listings locally for free. Starts no runs.
  ultrathink-decision-desk verify           Check a saved result's checksum offline via stdin
  ultrathink-decision-desk trades-csv       Read SEC result JSON from stdin and write CSV offline
  ultrathink-decision-desk quote insider-trades NVDA --json   Check USDC offers without credentials
  Quote products: insider-trades, equity-dd, prediction-edge, token-verdict, company-compliance-dd, web-extract
  ultrathink-decision-desk insider-trades <TICKER>  Full SEC filings route
  ultrathink-decision-desk equity <TICKER>  SEC XBRL fundamentals + Form 4 insiders (Free: NVDA AAPL MSFT GOOGL TSLA)
  ultrathink-decision-desk prediction <Q> [--slug SLUG | --market-id ID]  Polymarket CLOB depth + slippage + Kalshi (Free: bitcoin eth fed ai)
  ultrathink-decision-desk token <ADDR> [chain]  Token risk indicators (Free: SOL, USDC, WETH)
  ultrathink-decision-desk compliance <CO> [CC] [--domain URL]  Registry search (free sample: Mistral FR)
  ultrathink-decision-desk compliance --vat NUMBER --vat-country CC  VIES lookup on full route
  ultrathink-decision-desk web <URL> [--max-chars N]  Clean HTML-to-Markdown + OG + H1-H3 + tokens (Free: eurocompliancestudio.com)
  ultrathink-decision-desk tools [--toolset NAME]  List live MCP tools on the edge gateway
  ultrathink-decision-desk bench            Measure 3 requests per public demo with observed cache status
  ultrathink-decision-desk --version        Print CLI version

SEC FLAGS after ticker (including quote):
  --limit N                                 Equity 1–8 (default 5), insider trades 1–10 (default 10)
  --form-type FORM                          4, 4/A, 5 or 5/A
  --transaction-type TYPE                   Code or label. P includes private purchases.

FLAGS & ENV:
  --toolset NAME                            Scope MCP tools (desk, sec, markets, crypto, eu, web, all, or comma-separated)
  --json                                    Print the structured response as JSON
  --free                                    Ignore configured API and payment headers
  --version, -v                             Print package version
  ULTRATHINK_TOOLSET                        Default MCP vertical toolset (overridden by --toolset)
  ULTRATHINK_API_KEY                        Optional gateway API key
  X402_PAYMENT_SIGNATURE                    One direct x402 request only. Do not persist or combine with a key.
  MPP_PAYMENT_AUTHORIZATION                 One direct Tempo MPP credential token. Do not persist or combine with other auth.
  ULTRATHINK_BASE_URL                       Override gateway URL (default https://api.eurocompliancestudio.com)
`.trim());
}

function printOffers(payment) {
  console.log('Quote only. No payment was submitted.');
  if (payment.request) {
    const { path, params, withheld } = payment.request;
    console.log('GET ' + path + '  ' + JSON.stringify(params));
    if (withheld?.length) console.log('Private inputs omitted from display: ' + withheld.join(', '));
  }
  for (const offer of payment.offers) {
    console.log('  ' + offer.amountUsdc + ' USDC on ' + offer.network + ' to ' + offer.payTo);
  }
  for (const mpp of payment.mppOffers || []) {
    console.log('  ' + mpp.amountUsdc + ' USDC.e on ' + mpp.network + ' (Tempo MPP charge) to ' + mpp.payTo);
  }
}

function printActors(result) {
  console.log(result.count + ' matching Apify Actor' + (result.count === 1 ? '' : 's') + ' · ' + result.as_of + ' UTC');
  if (!result.count) {
    console.log('Try fewer words or run actors without a search.');
    return;
  }
  console.log(result.pricing);
  for (const a of result.actors) {
    console.log('\n' + a.title + ' · ' + a.id);
    console.log('  ' + (a.rate_basis === 'FREE' ? 'Apify FREE plan' : 'Flat rate') + ' · $' + a.event_usd + ' per ' + a.event +
      (a.start_usd === null ? '' : ' + $' + a.start_usd + ' per start event'));
    if (result.count <= 5) {
      console.log('  ' + a.summary);
      if (a.required.length) console.log('  Required fields  ' + a.required.join(', '));
      console.log('  ' + a.store);
    }
  }
}

const formatResultJson = (res) => {
  if (res && typeof res === 'object' && res.data === res.raw && res.raw !== null && typeof res.raw === 'object') {
    const shared = JSON.stringify(res.raw, null, 2);
    if (shared !== undefined) {
      const indented = shared.replace(/\n/g, '\n  ');
      const parts = [];
      for (const [k, v] of Object.entries(res)) {
        if (v === undefined) continue;
        const valStr = (k === 'data' || k === 'raw') ? indented : JSON.stringify(v, null, 2)?.replace(/\n/g, '\n  ');
        if (valStr !== undefined) parts.push(`  ${JSON.stringify(k)}: ${valStr}`);
      }
      return parts.length ? `{\n${parts.join(',\n')}\n}` : '{}';
    }
  }
  return JSON.stringify(res, null, 2);
};

const render = (res, label) => {
  if (!res.ok) process.exitCode = 1;
  if (asJson) {
    console.log(formatResultJson(res));
    return;
  }
  console.log(`\n[${label}] HTTP ${res.status} | ${res.latencyMs}ms | cache=${res.cache || 'n/a'} | timing=${res.serverTiming || 'n/a'}`);
  if (res.payment?.status === 'quote') {
    printOffers(res.payment);
    return;
  }
  if (res.payment?.status === 'gateway_reported') {
    const unit = res.payment.protocol === 'mpp' ? 'USDC.e' : 'USDC';
    const amountText = res.payment.amountUsdc ? res.payment.amountUsdc + ' ' + unit + ' on ' : 'settlement on ';
    console.log('Gateway reported ' + amountText + res.payment.network +
      '. Transaction ' + res.payment.transaction);
  } else if (res.payment?.message) {
    console.error(res.payment.message);
    return;
  } else if (res.status === 402) {
    console.error('No valid payment quote. Check the requested product and access method.');
    return;
  }
  if (res.receipt) console.log('Result checksum verified ' + res.receipt.feedbackCode +
    (res.receipt.partial ? ' (partial coverage)' : ''));
  console.log(JSON.stringify(res.data, null, 2));
};

const options = free || ['bench', 'quote', 'actors'].includes(cmd)
  ? { apiKey: '', paymentSignature: '', paymentAuthorization: '', maxRetries: 0 }
  : {};

async function run() {
  if (!cmd || cmd === 'mcp' || cmd === '--toolset' || cmd.startsWith('--toolset=')) {
    if (asJson) throw new Error('The stdio MCP bridge speaks JSON-RPC directly; remove --json or specify a subcommand.');
    if (missingFlagValue) throw new Error('Provide one value for ' + missingFlagValue + '.');
    const mcpArgs = cmd === 'mcp' ? cleanArgs.slice(1) : cleanArgs;
    const mcpOptions = parseMcpArgs(mcpArgs, 'Usage: mcp [--toolset NAME] [--free]');
    const bridge = startMcpStdioBridge({ ...options, ...mcpOptions });
    await bridge.drained;
    return;
  }
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    return;
  }
  if (cmd === 'trades-csv') {
    if (asJson) throw new Error('trades-csv writes CSV only. Remove --json from this command.');
    if (missingFlagValue) throw new Error('Provide one value for ' + missingFlagValue + '.');
    const table = await tradesTable(await readStdin());
    if (table.partial) console.error('Warning: partial filing coverage. Some filings were unavailable.');
    if (!table.rows) console.error('No transactions returned for this selection. Wrote the CSV header only.');
    process.stdout.write(table.csv);
    return;
  }
  if (missingFlagValue) {
    throw new Error('Provide one value for ' + missingFlagValue + '.');
  }
  if (cmd === '--version' || cmd === '-v') {
    if (cleanArgs.length > 1) throw new Error('Usage: --version [--json]');
    console.log(asJson ? JSON.stringify({ version: CLIENT_VERSION }) : CLIENT_VERSION);
    return;
  }
  if (cmd === 'verify') {
    const { receipt: proof } = await readSavedResult(await readStdin());
    if (asJson) console.log(JSON.stringify(proof, null, 2));
    else console.log('Checksum verified for ' + proof.engine + ' at ' + proof.timestampUtc +
      (proof.partial ? ' (partial)' : '') + '. This does not confirm payment or source accuracy.');
    return;
  }
  const client = new UltrathinkClient(options);
  if (cmd === 'token' && (cleanArgs.length - 1 > 2 ||
      cleanArgs.slice(1).some(arg => !arg.trim() || arg.startsWith('-')))) {
    throw new Error('Check command arguments. Quote multiword inputs as one value.');
  }
  if ((client.paymentSignature || client.paymentAuthorization) && ['token', 'prediction', 'web', 'equity', 'insider-trades', 'compliance'].includes(cmd) && cleanArgs.length < 2) {
    throw new Error('Specify the intended input before using a payment authorization.');
  }
  if (cmd === 'actors') {
    const words = cleanArgs.slice(1);
    if (words.some(w => w.startsWith('-'))) throw new Error('Usage: actors [search words] [--json]');
    const result = await client.listActors(words.join(' '));
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else printActors(result);
  } else if (cmd === 'quote') {
    const [, product, value, modifier] = cleanArgs;
    let params = {}, target = value;
    if (product === 'equity-dd' || product === 'insider-trades') {
      if (!value?.trim() || value.startsWith('--')) {
        throw new Error('Usage: quote ' + product + ' <ticker> [--limit N] [--form-type FORM] [--transaction-type TYPE] [--json]');
      }
      params = parseSecArgs(cleanArgs.slice(3));
    } else if (product === 'company-compliance-dd' && cleanArgs.length > 2) {
      const parsed = parseCompanyArgs(cleanArgs.slice(2), false);
      params = parsed.options;
      target = parsed.company;
    } else if (product === 'prediction-edge' && cleanArgs.length > 2) {
      const parsed = parsePredictionArgs(cleanArgs.slice(2), false);
      params = parsed.options;
      target = parsed.query;
    } else if (product === 'web-extract' && cleanArgs.length > 2) {
      const parsed = parseWebArgs(cleanArgs.slice(2), false);
      params = parsed.options;
      target = parsed.url;
    } else if (!value?.trim() || value.startsWith('--') || cleanArgs.length > (product === 'token-verdict' ? 4 : 3)) {
      throw new Error('Usage: quote <product> <value> [chain or country] [--json]');
    } else if (product === 'token-verdict') {
      if (modifier !== undefined && (!modifier.trim() || modifier.startsWith('--'))) {
        throw new Error('Usage: quote token-verdict <address> [chain] [--json]');
      }
      params.chain = modifier;
    }
    const quote = await client.quote(product, target, params);
    if (asJson) console.log(JSON.stringify(quote, null, 2));
    else printOffers(quote);
  } else if (cmd === 'insider-trades') {
    render(await client.insiderTrades(cleanArgs[1], parseSecArgs(cleanArgs.slice(2))), 'insider-trades');
  } else if (cmd === 'equity') {
    const ticker = cleanArgs[1] ?? 'NVDA';
    render(await client.equityDD(ticker, parseSecArgs(cleanArgs.slice(2))), `equity-dd ${ticker.toUpperCase()}`);
  } else if (cmd === 'prediction') {
    const { query, options: predOptions } = parsePredictionArgs(cleanArgs.slice(1), !client.paymentSignature && !client.paymentAuthorization);
    render(await client.predictionEdge(query, predOptions), 'prediction-edge');
  } else if (cmd === 'token') {
    const addr = cleanArgs[1] || 'So11111111111111111111111111111111111111112';
    const chain = cleanArgs[2] || '';
    render(await client.tokenVerdict(addr, chain), `token-verdict ${addr.slice(0, 10)}...`);
  } else if (cmd === 'compliance') {
    const { company, options: companyOptions } = parseCompanyArgs(cleanArgs.slice(1), !client.paymentSignature && !client.paymentAuthorization);
    render(await client.companyComplianceDD(company, companyOptions), 'company-compliance-dd');
  } else if (cmd === 'web') {
    const { url, options: webOptions } = parseWebArgs(cleanArgs.slice(1), !client.paymentSignature && !client.paymentAuthorization);
    render(await client.webExtract(url, webOptions), 'web-extract');
  } else if (cmd === 'tools') {
    const mcpOptions = parseMcpArgs(cleanArgs.slice(1), 'Usage: tools [--toolset NAME] [--free] [--json]');
    const toolsClient = mcpOptions.toolset ? new UltrathinkClient({ ...options, ...mcpOptions }) : client;
    const tools = await toolsClient.listTools();
    if (asJson) {
      console.log(JSON.stringify(tools, null, 2));
    } else {
      console.log(`\nUltrathink MCP Gateway — ${tools.length} Live Read-Only Tools:\n`);
      for (const t of tools) {
        console.log(`  - ${t.name}: ${String(t.description || '').slice(0, 96)}`);
      }
    }
  } else if (cmd === 'bench') {
    if (cleanArgs.length > 1) throw new Error('Usage: bench [--json]');
    const probes = [
      ['equity-dd (NVDA)', () => client.equityDD('NVDA')],
      ['prediction-edge (bitcoin)', () => client.predictionEdge('bitcoin')],
      ['token-verdict (SOL)', () => client.tokenVerdict('So11111111111111111111111111111111111111112', 'solana')],
      ['company-compliance (Mistral)', () => client.companyComplianceDD('Mistral', { country: 'FR' })],
      ['web-extract (homepage)', () => client.webExtract('https://eurocompliancestudio.com')],
    ];
    const rows = await Promise.all(probes.map(async ([name, fn]) => {
      const r1 = await fn();
      const r2 = await fn();
      const r3 = await fn();
      const samples = [r1, r2, r3];
      if (samples.some(r => !r.ok)) process.exitCode = 1;
      return {
        endpoint: name,
        status: r3.status,
        statuses: samples.map(r => r.status).join(' -> '),
        median_ms: samples.map(r => r.latencyMs).sort((a, b) => a - b)[1],
        run1_ms: r1.latencyMs,
        run2_ms: r2.latencyMs,
        run3_ms: r3.latencyMs,
        caches: `${r1.cache || '-'} -> ${r2.cache || '-'} -> ${r3.cache || '-'}`,
      };
    }));
    if (asJson) console.log(JSON.stringify(rows, null, 2));
    else console.table(rows);
  } else {
    console.error('Unknown command.');
    printHelp();
    process.exitCode = 1;
  }
}

try {
  await run();
} catch (err) {
  if (asJson && cmd !== 'trades-csv' && cmd && cmd !== 'mcp' && cmd !== '--toolset' && !cmd.startsWith('--toolset=')) {
    console.log(JSON.stringify({ ok: false, code: err?.code || 'REQUEST_FAILED', error: err.message }));
  } else {
    console.error('Error: ' + err.message);
  }
  process.exitCode = 1;
}
