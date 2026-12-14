#!/usr/bin/env node
import { UltrathinkClient } from '../src/client.mjs';
import { startMcpStdioBridge } from '../src/mcp-bridge.mjs';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const cleanArgs = args.filter((a) => a !== '--json');
const cmd = (cleanArgs[0] || '').toLowerCase();

function printHelp() {
  console.log(`
Ultrathink Agent Decision Desk CLI & MCP Bridge (v1.0.0)
Edge Gateway: https://api.eurocompliancestudio.com

USAGE:
  ultrathink-decision-desk                  Start stdio MCP bridge (41 tools for Claude/Cursor/Windsurf)
  ultrathink-decision-desk mcp              Start stdio MCP bridge explicitly
  ultrathink-decision-desk equity <TICKER>  SEC XBRL fundamentals + Form 4 insiders (Free: NVDA AAPL MSFT GOOGL TSLA)
  ultrathink-decision-desk prediction <Q>   Polymarket CLOB depth + 5-tier slippage + Kalshi arb (Free: bitcoin eth fed ai)
  ultrathink-decision-desk token <ADDR> [chain]  Solana/Base/EVM rug & honeypot shield (Free: SOL, USDC, WETH)
  ultrathink-decision-desk compliance <CO> [CC]  EU/US KYB, sanctions, VIES VAT, GLEIF LEI (Free: Mistral SAP Spotify)
  ultrathink-decision-desk web <URL>        Clean HTML-to-Markdown + OG + H1-H3 + tokens (Free: eurocompliancestudio.com)
  ultrathink-decision-desk tools            List all 41 live MCP tools on the edge gateway
  ultrathink-decision-desk bench            Run live COLD vs WARM Cloudflare Edge latency benchmark

FLAGS & ENV:
  --json                                    Print raw JSON response
  ULTRATHINK_API_KEY                        Optional API key for full universe access
  X402_PAYMENT_SIGNATURE                    Optional x402 v2 Base/Solana USDC payment signature
  ULTRATHINK_BASE_URL                       Override gateway URL (default https://api.eurocompliancestudio.com)
`.trim());
}

if (!cmd || cmd === 'mcp') {
  startMcpStdioBridge();
} else if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  printHelp();
} else {
  const client = new UltrathinkClient();
  const render = (res, label) => {
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`\n[${label}] HTTP ${res.status} | ${res.latencyMs}ms | cache=${res.cache || 'n/a'} | timing=${res.serverTiming || 'n/a'}`);
    if (res.status === 402) {
      console.log('Payment Required (x402 v2 micropayment):');
      for (const opt of res.raw?.accepts || []) {
        console.log(`  - ${opt.network} (${opt.scheme}): ${opt.maxAmountRequired || opt.amount} atomic USDC -> ${opt.payTo}`);
      }
      console.log('Tip: Try a Free Sandbox flagship asset or set X402_PAYMENT_SIGNATURE / ULTRATHINK_API_KEY.');
      return;
    }
    console.log(JSON.stringify(res.data, null, 2));
  };

  try {
    if (cmd === 'equity') {
      const ticker = cleanArgs[1] || 'NVDA';
      render(await client.equityDD(ticker), `equity-dd ${ticker.toUpperCase()}`);
    } else if (cmd === 'prediction') {
      const q = cleanArgs[1] || 'bitcoin';
      render(await client.predictionEdge(q), `prediction-edge "${q}"`);
    } else if (cmd === 'token') {
      const addr = cleanArgs[1] || 'So11111111111111111111111111111111111111112';
      const chain = cleanArgs[2] || '';
      render(await client.tokenVerdict(addr, chain), `token-verdict ${addr.slice(0, 10)}...`);
    } else if (cmd === 'compliance') {
      const company = cleanArgs[1] || 'Mistral';
      const country = cleanArgs[2] || '';
      render(await client.companyComplianceDD(company, { country }), `company-compliance-dd ${company}`);
    } else if (cmd === 'web') {
      const url = cleanArgs[1] || 'https://eurocompliancestudio.com';
      render(await client.webExtract(url), `web-extract ${url}`);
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
        ['prediction-edge (bitcoin)', () => client.predictionEdge('bitcoin', { limit: 3 })],
        ['token-verdict (SOL)', () => client.tokenVerdict('So11111111111111111111111111111111111111112', 'solana')],
        ['company-compliance (Mistral)', () => client.companyComplianceDD('Mistral', { country: 'FR' })],
        ['web-extract (homepage)', () => client.webExtract('https://eurocompliancestudio.com')],
      ];
      const rows = [];
      for (const [name, fn] of probes) {
        const r1 = await fn();
        const r2 = await fn();
        const r3 = await fn();
        rows.push({
          endpoint: name,
          status: r3.status,
          run1_ms: r1.latencyMs,
          run2_ms: r2.latencyMs,
          run3_ms: r3.latencyMs,
          caches: `${r1.cache || '-'} -> ${r2.cache || '-'} -> ${r3.cache || '-'}`,
        });
      }
      if (asJson) console.log(JSON.stringify(rows, null, 2));
      else console.table(rows);
    } else {
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`Error: ${err?.message || String(err)}`);
    process.exitCode = 1;
  }
}
