# `ultrathink-decision-desk`

Zero-dependency **MCP Bridge (41 tools)**, **CLI**, and **TypeScript/JS SDK** for the [Ultrathink Agent Decision Desk](https://api.eurocompliancestudio.com/benchmarks) on Cloudflare Edge.

Give Claude Desktop, Cursor, Windsurf, Cline, or your own autonomous AI agents live, citation-backed institutional intelligence in **10 seconds** with **zero signup**:

- **SEC EDGAR XBRL + Form 4 Insiders (`equity`)** — Live revenue, YoY growth, operating margin, cash, debt, parsed insider buys/sells, and 10-K/10-Q/8-K filings.
- **Polymarket CLOB + Kalshi Arb (`prediction`)** — Live orderbook depth, 5-tier execution slippage (`$100` to `$10,000`), orderbook imbalance, and net-of-fees cross-venue arbitrage bps.
- **Solana & Base Rug Shield (`token`)** — RugCheck/GoPlus + DexScreener 4-pillar risk breakdown (contract, liquidity, holder, tax), honeypot check, and liquidity-to-FDV ratio.
- **EU/US Company KYB & Sanctions (`compliance`)** — OpenSanctions/OFAC/EU watchlists, EU VIES VAT, GLEIF LEI, OpenCorporates, and live UCP website audit.
- **Clean Web-to-Markdown (`web`)** — Edge HTML-to-Markdown with OpenGraph metadata, H1–H3 outline, and `estimated_tokens`.
- **+36 EU Regulatory & AI-Commerce MCP Tools** — EN 16931 XRechnung/Factur-X validation, EUDR Sentinel-2 deforestation checks, EU CBAM, German EPR LUCID, UCP auditing.

---

## 1. Try Instantly in Your Terminal (Zero Signup, Free Sandbox)

```bash
# SEC XBRL fundamentals + Form 4 insider buying/selling (Free: NVDA, AAPL, MSFT, GOOGL, TSLA)
npx -y github:ijgc1020/ultrathink-decision-desk equity NVDA

# Live Polymarket CLOB orderbook depth + 5-tier slippage + Kalshi arb (Free: bitcoin, eth, fed, ai)
npx -y github:ijgc1020/ultrathink-decision-desk prediction bitcoin

# Solana / Base rugpull & honeypot screening (Free: SOL, Solana USDC, Base USDC, Base WETH)
npx -y github:ijgc1020/ultrathink-decision-desk token So11111111111111111111111111111111111111112 solana

# EU/US company KYB & sanctions screening (Free: Mistral, SAP, Spotify)
npx -y github:ijgc1020/ultrathink-decision-desk compliance Mistral FR

# Run live COLD vs WARM Cloudflare Edge latency benchmark
npx -y github:ijgc1020/ultrathink-decision-desk bench

# List all 41 live MCP tools
npx -y github:ijgc1020/ultrathink-decision-desk tools
```

---

## 2. Connect All 41 Tools to Claude Desktop / Cursor / Windsurf

Add to `claude_desktop_config.json` or `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "ultrathink-decision-desk": {
      "command": "npx",
      "args": ["-y", "github:ijgc1020/ultrathink-decision-desk"]
    }
  }
}
```

Or connect natively via Streamable HTTP MCP (no local process needed):
`https://api.eurocompliancestudio.com/mcp`

---

## 3. Full Universe via x402 v2 Micropayments (Base & Solana USDC)

Query **any** US ticker, Polymarket event, Solana/Base/EVM contract, global company, or public URL with zero subscription (`$0.015`–`$0.05` USDC per call via HTTP `402` x402 v2 on Base Mainnet `eip155:8453` or Solana Mainnet `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`).

```js
import { UltrathinkClient, createOpenAITools } from 'ultrathink-decision-desk';

const desk = new UltrathinkClient();
const nvda = await desk.equityDD('NVDA');
console.log(nvda.data.fundamentals, nvda.data.insider_summary);

// Drop-in OpenAI function calling
const { tools, execute } = createOpenAITools(desk);
```

---

## 4. Install the Agent Skills (`skills.sh`)

```bash
npx skills add ijgc1020/ultrathink-api-gateway
```

## License
MIT © Ultrathink Labs
