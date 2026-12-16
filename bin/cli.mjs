#!/usr/bin/env node
import { readSavedResult, tradesTable } from '../src/saved-result.mjs';
import { UltrathinkClient } from '../src/client.mjs';
import { startMcpStdioBridge } from '../src/mcp-bridge.mjs';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const free = args.includes('--free');
const cleanArgs = args.filter((a) => a !== '--json' && a !== '--free');
const cmd = (cleanArgs[0] || '').toLowerCase();

function parseSecArgs(values) {
  const options = Object.create(null);
  const names = new Map([['--limit','limit'],['--form-type','form_type'],['--transaction-type','transaction_type']]);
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
  const bad = () => { throw Object.assign(new Error('Supply one original gateway result or successful Desk JSON response on stdin.'), {code:'RESULT_INVALID'}); };
  if (cleanArgs.length !== 1 || process.stdin.isTTY) bad();
  const parts = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > 8 * 1024 * 1024) bad();
    parts.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(parts));
  } catch { bad(); }
}

function parseCompanyArgs(values) {
  const positional = [];
  const options = {};
  for (let i = 0; i < values.length; i++) {
    const arg = values[i];
    if (arg === '--vat' || arg === '--vat-country') {
      const field = arg === '--vat' ? 'vatNumber' : 'vatCountry';
      if (field in options || !values[i + 1]?.trim() || values[i + 1].startsWith('--')) {
        throw new Error('Provide one value for ' + arg + '.');
      }
      options[field] = values[++i];
    } else if (arg.startsWith('-') || positional.length >= 2) {
      throw new Error('Use compliance "Company" [country] [--vat NUMBER] [--vat-country CC].');
    } else {
      positional.push(arg);
    }
  }
  if (options.vatCountry && !options.vatNumber) throw new Error('--vat-country requires --vat.');
  const company = positional[0] || (options.vatNumber ? '' : 'Mistral');
  return { company, options: { ...options, country: positional[1] } };
}

function printHelp() {
  console.log(`
Ultrathink Agent Decision Desk CLI & MCP Bridge
Edge Gateway: https://api.eurocompliancestudio.com

USAGE:
  ultrathink-decision-desk                  Start stdio MCP bridge (41 tools for Claude/Cursor/Windsurf)
  ultrathink-decision-desk mcp              Start stdio MCP bridge explicitly
  ultrathink-decision-desk actors [words]   Search Apify listings locally for free. Starts no runs.
  ultrathink-decision-desk verify           Check a saved result's checksum offline via stdin
  ultrathink-decision-desk trades-csv       Read SEC result JSON from stdin and write CSV offline
  ultrathink-decision-desk quote insider-trades NVDA --json   Check USDC offers without credentials
  Quote products: insider-trades, equity-dd, prediction-edge, token-verdict, company-compliance-dd, web-extract
  ultrathink-decision-desk insider-trades <TICKER>  Full SEC filings route
  ultrathink-decision-desk equity <TICKER>  SEC XBRL fundamentals + Form 4 insiders (Free: NVDA AAPL MSFT GOOGL TSLA)
  ultrathink-decision-desk prediction <Q>   Polymarket CLOB depth + 5-tier slippage + indicative Kalshi comparison (Free: bitcoin eth fed ai)
  ultrathink-decision-desk token <ADDR> [chain]  Token risk indicators (Free: SOL, USDC, WETH)
  ultrathink-decision-desk compliance <CO> [CC]  Registry search (free sample: Mistral FR)
  ultrathink-decision-desk compliance --vat NUMBER --vat-country CC  VIES lookup on full route
  ultrathink-decision-desk web <URL>        Clean HTML-to-Markdown + OG + H1-H3 + tokens (Free: eurocompliancestudio.com)
  ultrathink-decision-desk tools            List all 41 live MCP tools on the edge gateway
  ultrathink-decision-desk bench            Measure 3 requests per public demo with observed cache status

SEC FLAGS after ticker (including quote):
  --limit N                                 Equity 1–8 (default 5), insider trades 1–10 (default 10)
  --form-type FORM                          4, 4/A, 5 or 5/A
  --transaction-type TYPE                   Code or label. P includes private purchases.

FLAGS & ENV:
  --json                                    Print the structured response as JSON
  --free                                    Ignore configured API and payment headers
  ULTRATHINK_API_KEY                        Optional gateway API key
  X402_PAYMENT_SIGNATURE                    One direct x402 request only. Do not persist or combine with a key.
  ULTRATHINK_BASE_URL                       Override gateway URL (default https://api.eurocompliancestudio.com)
`.trim());
}

function printOffers(payment) {
  console.log('Quote only. No payment was submitted.');
  if (payment.request) {
    const {path, params, withheld} = payment.request;
    console.log('GET ' + path + '  ' + JSON.stringify(params));
    if (withheld?.length) console.log('Private inputs omitted from display: ' + withheld.join(', '));
  }
  for (const offer of payment.offers) {
    console.log('  ' + offer.amountUsdc + ' USDC on ' + offer.network + ' to ' + offer.payTo);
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

const options = free || ['bench', 'quote', 'actors'].includes(cmd) ? { apiKey: '', paymentSignature: '' } : {};
if (!cmd || cmd === 'mcp') {
  startMcpStdioBridge(options);
} else if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  printHelp();
} else {
  const render = (res, label) => {
    if (!res.ok) process.exitCode = 1;
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`\n[${label}] HTTP ${res.status} | ${res.latencyMs}ms | cache=${res.cache || 'n/a'} | timing=${res.serverTiming || 'n/a'}`);
    if (res.payment?.status === 'quote') {
      printOffers(res.payment);
      return;
    }
    if (res.payment?.status === 'gateway_reported') {
      console.log('Gateway reported ' + res.payment.amountUsdc + ' USDC on ' + res.payment.network +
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

  async function run() {
    if (cmd === 'trades-csv') {
      if (asJson) throw new Error('trades-csv writes CSV only. Remove --json from this command.');
      const table = await tradesTable(await readStdin());
      if (table.partial) console.error('Warning: partial filing coverage. Some filings were unavailable.');
      if (!table.rows) console.error('No transactions returned for this selection. Wrote the CSV header only.');
      process.stdout.write(table.csv);
      return;
    }
    if (cmd === 'verify') {
      const {receipt:proof} = await readSavedResult(await readStdin());
      if (asJson) console.log(JSON.stringify(proof, null, 2));
      else console.log('Checksum verified for ' + proof.engine + ' at ' + proof.timestampUtc +
        (proof.partial ? ' (partial)' : '') + '. This does not confirm payment or source accuracy.');
      return;
    }
    const client = new UltrathinkClient(options);
    const maxArgs = new Map([['token', 2], ['prediction', 1], ['web', 1]]);
    if (maxArgs.has(cmd) && (cleanArgs.length - 1 > maxArgs.get(cmd) ||
        cleanArgs.slice(1).some(arg => !arg.trim() || arg.startsWith('--')))) {
      throw new Error('Check command arguments. Quote multiword inputs as one value.');
    }
    if (client.paymentSignature && (maxArgs.has(cmd) || ['equity','insider-trades','compliance'].includes(cmd)) && cleanArgs.length < 2) {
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
        params = parseSecArgs(cleanArgs.slice(3));
      } else if (product === 'company-compliance-dd' && cleanArgs.length > 2) {
        const parsed = parseCompanyArgs(cleanArgs.slice(2));
        params = parsed.options;
        target = parsed.company;
      } else if (!value?.trim() || value.startsWith('--') || cleanArgs.length > (product === 'token-verdict' ? 4 : 3)) {
        throw new Error('Usage: quote <product> <value> [chain or country] [--json]');
      } else if (product === 'token-verdict') params.chain = modifier;
      const quote = await client.quote(product, target, params);
      if (asJson) console.log(JSON.stringify(quote, null, 2));
      else printOffers(quote);
    } else if (cmd === 'insider-trades') {
      render(await client.insiderTrades(cleanArgs[1], parseSecArgs(cleanArgs.slice(2))), 'insider-trades');
    } else if (cmd === 'equity') {
      const ticker = cleanArgs[1] ?? 'NVDA';
      render(await client.equityDD(ticker, parseSecArgs(cleanArgs.slice(2))), `equity-dd ${ticker.toUpperCase()}`);
    } else if (cmd === 'prediction') {
      const q = cleanArgs[1] || 'bitcoin';
      render(await client.predictionEdge(q), 'prediction-edge');
    } else if (cmd === 'token') {
      const addr = cleanArgs[1] || 'So11111111111111111111111111111111111111112';
      const chain = cleanArgs[2] || '';
      render(await client.tokenVerdict(addr, chain), `token-verdict ${addr.slice(0, 10)}...`);
    } else if (cmd === 'compliance') {
      const { company, options: companyOptions } = parseCompanyArgs(cleanArgs.slice(1));
      render(await client.companyComplianceDD(company, companyOptions), 'company-compliance-dd');
    } else if (cmd === 'web') {
      const url = cleanArgs[1] || 'https://eurocompliancestudio.com';
      render(await client.webExtract(url), 'web-extract');
    } else if (cmd === 'tools') {
      const tools = await client.listTools();
      if (asJson) {
        console.log(JSON.stringify(tools, null, 2));
      } else {
        console.log(`\nUltrathink MCP Gateway — ${tools.length} Live Read-Only Tools:\n`);
        for (const t of tools) {
          console.log(`  - ${t.name}: ${String(t.description || '').slice(0, 96)}`);
        }
      }
    } else if (cmd === 'bench') {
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
    if (asJson && cmd !== 'trades-csv') console.log(JSON.stringify({ ok: false, code: err?.code || 'REQUEST_FAILED', error: err.message }));
    else console.error('Error: ' + err.message);
    process.exitCode = 1;
  }
}
