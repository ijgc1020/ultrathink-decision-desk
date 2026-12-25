# Ultrathink Decision Desk

[![Checked by What Agents Buy](https://whatagentsbuy.com/badge/api.eurocompliancestudio.com.svg)](https://whatagentsbuy.com/s/api.eurocompliancestudio.com?utm_source=badge) [![ijgc1020/ultrathink-decision-desk MCP server](https://glama.ai/mcp/servers/ijgc1020/ultrathink-decision-desk/badges/score.svg)](https://glama.ai/mcp/servers/ijgc1020/ultrathink-decision-desk) [![npm version](https://img.shields.io/npm/v/ultrathink-decision-desk.svg)](https://www.npmjs.com/package/ultrathink-decision-desk)

Zero-dependency Node.js 18+ MCP server bridge, CLI, and TypeScript SDK for the [Ultrathink Agent Decision Desk](https://eurocompliancestudio.com/benchmarks) — 41 read-only edge tools spanning SEC XBRL/Form 4 filings, Polymarket & Kalshi order books, token risk indicators, EU company registry/VAT checks, and clean web-to-markdown extraction.

[![Add to Cursor](https://img.shields.io/badge/Add%20to%20Cursor-MCP%20Server-000000?style=for-the-badge)](https://cursor.com/en/install-mcp?name=ultrathink-desk&config=eyJ1cmwiOiJodHRwczovL2FwaS5ldXJvY29tcGxpYW5jZXN0dWRpby5jb20vbWNwL2Rlc2sifQ%3D%3D) [![Add to VS Code](https://img.shields.io/badge/Add%20to%20VS%20Code-MCP%20Server-007ACC?style=for-the-badge)](https://vscode.dev/redirect/mcp/install?name=ultrathink-desk&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fapi.eurocompliancestudio.com%2Fmcp%2Fdesk%22%7D)

## Quick Install

**Claude Code** (Streamable HTTP `2025-11-25`, core Decision Desk toolset):
```sh
claude mcp add --transport http ultrathink https://api.eurocompliancestudio.com/mcp/desk
```

**Codex**:
```sh
codex mcp add ultrathink --url https://api.eurocompliancestudio.com/mcp/desk
```

**Zero-config npm stdio bridge** (Claude Desktop, Windsurf, Cline, Zed — no git or build step):
```sh
# All 41 tools
npx -y ultrathink-decision-desk mcp

# Core Decision Desk toolset (cuts agent context token overhead by up to 85%)
npx -y ultrathink-decision-desk mcp --toolset desk
```

Browse all 41 tools, check the quality score, or test online with [MCP Inspector](https://glama.ai/mcp/inspector) on the [Glama MCP server listing](https://glama.ai/mcp/servers/ijgc1020/ultrathink-decision-desk).

## Scoped Vertical Toolsets (`--toolset`)

The bridge and SDK speak **MCP Streamable HTTP `2025-11-25`** (`Accept: application/json, text/event-stream` and `MCP-Protocol-Version: 2025-11-25`). Pass `--toolset <name>`, set `ULTRATHINK_TOOLSET`, or pass `{ toolset }` to `UltrathinkClient` / `startMcpStdioBridge` to load only the vertical your agent needs (up to 85% smaller context):

| Toolset | MCP Route | Focus |
| --- | --- | --- |
| `all` (default) | `/mcp` | All 41 live read-only tools |
| `desk` | `/mcp/desk` | Core Agent Decision Desk bundle (SEC, Polymarket/Kalshi, token risk, EU KYB/VAT, web extract) |
| `sec` | `/mcp/sec` | SEC EDGAR XBRL fundamentals & Form 4/5 insider filings |
| `markets` | `/mcp/markets` | Polymarket CLOB depth, slippage & Kalshi comparisons |
| `crypto` | `/mcp/crypto` | Solana & EVM token liquidity, holder, contract & tax checks |
| `eu` | `/mcp/eu` | EU company registries (FR, PL, CZ, NO, BR, GLOBAL) & VIES VAT verification |
| `web` | `/mcp/web` | Clean HTML-to-Markdown, Open Graph & heading extraction |
| `sec,markets` | `/mcp?toolset=sec,markets` | Comma-separated multi-vertical combination |

Desktop stdio config (Claude Desktop, Windsurf, Cline, Zed):

```json
{
  "mcpServers": {
    "ultrathink-decision-desk": {
      "command": "npx",
      "args": ["-y", "ultrathink-decision-desk", "mcp", "--toolset", "desk", "--free"]
    }
  }
}
```

Clients with direct remote HTTP MCP support can connect to `https://api.eurocompliancestudio.com/mcp/desk` (scoped) or `https://api.eurocompliancestudio.com/mcp` (all 41 tools).

## Install the SDK

```sh
npm install ultrathink-decision-desk
```

Save this as `example.mjs` and run `node example.mjs`. Empty credential options keep flagship requests on the free public demo route.

```js
import { UltrathinkClient, createOpenAITools, createAnthropicTools } from 'ultrathink-decision-desk';

const desk = new UltrathinkClient({ apiKey: '', paymentSignature: '', paymentAuthorization: '', toolset: 'desk' });
const result = await desk.equityDD('NVDA');
if (!result.ok) throw new Error('Gateway HTTP ' + result.status);
console.log(result.data.fundamentals, result.data.cluster_summary);

const { tools, execute } = createOpenAITools(desk);
console.log(tools.map(tool => tool.function.name));
const lookup = await execute('company_compliance_dd', { company: 'Mistral', country: 'FR' });
console.log(lookup.status, lookup.data.findings);

const anthropic = createAnthropicTools(desk);
console.log(anthropic.tools.map(tool => tool.name));
```

The six core Decision Desk function schemas are exported in both OpenAI (`createOpenAITools`) and Anthropic Messages API (`createAnthropicTools`) formats with a shared `execute` dispatcher.

### Runnable Starter Kits (`examples/`)

Ready-to-run starters (zero API keys required for dry-run demo checks):

- [`examples/claude-agent-sdk.mjs`](./examples/claude-agent-sdk.mjs) — Anthropic Claude tool-use loop with `createAnthropicTools`
- [`examples/openai-agents-sdk.mjs`](./examples/openai-agents-sdk.mjs) — OpenAI function-calling loop with `createOpenAITools`
- [`examples/dual-protocol-quote.mjs`](./examples/dual-protocol-quote.mjs) — Inspect both x402 v2 (`PAYMENT-REQUIRED`, Base & Solana USDC) and MPP (`WWW-Authenticate: Payment`, Tempo Mainnet USDC.e) challenges without spending funds

### MCP Discovery (SEP-1649) and Resources

Inspect the gateway's [SEP-1649 MCP Server Card](https://api.eurocompliancestudio.com/.well-known/mcp/server-card.json) anonymously, or list scoped tools and read-only MCP resources over Streamable HTTP JSON-RPC:

```js
const desk = new UltrathinkClient({ apiKey: '', paymentSignature: '', paymentAuthorization: '', toolset: 'desk' });
const card = await desk.serverCard();
const mcpTools = await desk.listTools();
const resources = await desk.listResources();
const contents = await desk.readResource(resources[0].uri);
```

## Try the public examples

Run these from a terminal with Node.js and npm. The `--free` flag disables API and payment headers even if you have configured credentials.

```sh
npx -y ultrathink-decision-desk equity NVDA --free
npx -y ultrathink-decision-desk prediction bitcoin --free
npx -y ultrathink-decision-desk token So11111111111111111111111111111111111111112 solana --free
npx -y ultrathink-decision-desk compliance Mistral FR --free
npx -y ultrathink-decision-desk web https://example.com --free
npx -y ultrathink-decision-desk tools --toolset desk --free
npx -y ultrathink-decision-desk actors SEC Form 4 --json
npx -y ultrathink-decision-desk bench
```

Add `--json` for machine-readable results. HTTP errors produce a nonzero exit code. The benchmark always omits credentials. It makes three requests to each of five demos and records response status, elapsed time through body download, and observed cache labels. A first request can already be cached.

| Command | What to examine |
| --- | --- |
| `equity` | SEC facts in `fundamentals` and insider activity in `cluster_summary`. Check the reported `period_end`, balance-sheet point-in-time labels (`cash_period_end`, `debt_period_end`, `shares_period_end`), and any XBRL lag before using the figures. |
| `prediction` | One Polymarket market, order-book depth, slippage estimates and a possible Kalshi comparison. Supports `--slug` or `--market-id` for exact markets. Prices are indicative. Contract equivalence and simultaneous fills are unverified. |
| `token` | Available liquidity, holder, contract and tax indicators. Check source coverage for the chosen chain. |
| `compliance` | Company registry matches, source status and applicable French notice checks. Supports `--domain` for optional website checks. A registry match alone does not establish identity or financial standing. |
| `web` | Extracted Markdown, headings, Open Graph metadata and a token estimate. Supports `--max-chars` (500–50000). |

## Check a result before using it

A filing lookup, its price quote and a payment receipt answer different questions. Start with a free result in a terminal that supports pipes:

```sh
npx -y ultrathink-decision-desk equity NVDA --free --json | npx -y ultrathink-decision-desk verify --json
npx -y ultrathink-decision-desk quote insider-trades NVDA --form-type 4 --transaction-type P --limit 5 --json
```

Once the CLI is installed, `verify` and `trades-csv` work offline. Pipe one gateway result or one successful Desk JSON response to stdin in UTF-8, up to 8 MiB. Both commands reject duplicate JSON keys and check SHA-256 over the compact record in its original key order. Whitespace outside strings may change. Keep the original file and avoid sorting its keys. Anyone able to replace the record can recompute its checksum. A matching digest cannot prove origin, freshness, accuracy or settlement.

The SDK checks stamped HTTP results automatically. It compares the route and, where available, the requested issuer or token chain and address. The optional `response.receipt` contains the result of that check. Unstamped responses from legacy adapters have no receipt. To check the original record later, use `await verifyResult(response.data)`. A failed result check raises `RESULT_INVALID`. If a payment authorization was sent, delivery failure raises `SETTLEMENT_UNKNOWN`. Check the transaction before retrying.

## Export SEC transactions with filing links

With the CLI installed, save one free example and convert it locally. These commands use a shell with input redirection.

```sh
ultrathink-decision-desk equity NVDA --free --json > nvda.json
ultrathink-decision-desk trades-csv < nvda.json > nvda.csv
```

Use the same command for a saved `equity-dd` or `insider-trades` result. Only the first command contacts the gateway. The converter writes UTF-8 CSV with CRLF line endings to stdout and sends warnings to stderr. Keep `--json` on the lookup only. Check the exit status before importing.

The SDK accepts the original JSON text, a parsed gateway record or a successful Desk response. Pass the original text to detect duplicate keys before a JSON parser discards them.

```js
import { readFile, writeFile } from 'node:fs/promises';
import { exportTradesCsv } from 'ultrathink-decision-desk';

const saved = await readFile('nvda.json', 'utf8');
const csv = await exportTradesCsv(saved);
await writeFile('nvda.csv', csv);
```

- Each returned transaction keeps its filing URL, accession, reported ticker, observation time and checksum. Import `issuer_cik` as text to preserve leading zeros. Missing values are blank. A reported zero stays zero. Older records may omit the form, filing row, security title or acquisition/disposition code.
- `coverage` describes the selected filings. Check `filings_unavailable` on partial rows. A complete selection with no matching transactions produces a header only. A partial selection with no rows fails because there is no row to carry the warning. Invalid SEC rows or filing links raise `SEC_TABLE_INVALID`.
- One filing can contain several rows. A transaction filter can narrow the exported rows while the summary still covers all parsed transactions. Summing rounded row values can also differ by a cent from a total rounded once.
- For spreadsheet imports, the converter replaces embedded line breaks and control characters with spaces and prefixes formula-like text with an apostrophe. Use the original JSON for the exact text and checksum.

## Find an Apify Actor

Run `actors` to list the directory, or add search words in any order. Try `actors EU VAT`, `actors secUserAgent` or `actors ultrathink-labs/sec-edgar-insider-clusters`. The SDK returns the same data with `await desk.listActors('SEC Form 4')`. A valid search with no matches returns an empty `actors` array and `count: 0`.

Each search gets the complete `/actors.json` snapshot from your configured gateway. Search terms stay local. The request omits cookies, API keys and payment signatures. Viewing the directory is free and starts no Actor runs.

Check `as_of` for the UTC snapshot date. The `FREE` plan can charge per event. A flat rate applies across plans. A null `start_usd` means no separate start event was listed. Check the linked Store price, OpenAPI inputs and spending limit before authorizing a run.

## Registry and VAT lookups

The gateway supports registry queries for FR, PL, CZ, NO, BR and GLOBAL. Some registries need a local identifier. A VAT lookup uses the full company route even for a demo company. Use CLI options `--vat` and `--vat-country` or pass `vatNumber` and `vatCountry` to `companyComplianceDD`. The existing `vat` alias remains supported. A country prefix on the number or the supplied registry country can provide the issuing country. The client sends both `vat_country` and `vat_number` and rejects contradictory VAT details.

## Check a price before a purchase

Run a quote to see the current USDC amount, public recipient and network offered by the gateway. The quote sends the requested lookup to the full route with both authorization headers disabled. It expects an HTTP 402 challenge. A valid quote exits successfully. The lookup itself still requires separate authorization.

```sh
ultrathink-decision-desk quote insider-trades NVDA --json
ultrathink-decision-desk quote equity-dd AAPL
ultrathink-decision-desk quote prediction-edge "federal reserve"
ultrathink-decision-desk quote token-verdict So11111111111111111111111111111111111111112 solana
ultrathink-decision-desk quote company-compliance-dd Mistral FR
ultrathink-decision-desk quote web-extract https://example.com
```

The SDK accepts the same product names. Decimal USDC and atomic amounts are strings so callers can compare them exactly.

```js
import { UltrathinkClient } from 'ultrathink-decision-desk';

const desk = new UltrathinkClient({ apiKey: '', paymentSignature: '', paymentAuthorization: '' });
const quote = await desk.quote('insider-trades', 'NVDA');
for (const { network, amountUsdc } of quote.offers) {
  console.log(network, amountUsdc, 'USDC');
}
```

A quote requires the v2 `PAYMENT-REQUIRED` response header. The client checks the offers against the JSON body and rejects conflicting network prices. Use `quote.request` to check the selected product and public inputs. A discovery example can describe a different issuer. The client omits free text, VAT identifiers and custom URLs from the quote display. The names of omitted inputs appear under `request.withheld`. The price quote still sends those inputs to your chosen gateway for validation. The payment protocol does not bind the displayed filters to a future request. Review the exact selectors before authorizing it.

Equity and insider queries accept `limit`, `transactionType` and `formType`. The wire spellings `transaction_type` and `form_type` also work. Use each selector once. The CLI accepts `--limit`, `--transaction-type` and `--form-type` after the ticker for both lookups and quotes. Transaction filters narrow the listed rows. Cluster summaries retain the filing sample. Code P includes private purchases.

For insider trades, use the existing SDK method `insiderTrades` or the command `ultrathink-decision-desk insider-trades NVDA`. The default is ten recent filings. Equity reports use five by default, up to eight. Quote requests validate the payment terms and do not establish that the underlying data is available.

## Access and costs

A regular lookup without credentials can return HTTP 402 and a quote. The CLI exits with an error for the unfulfilled lookup. The client never signs payments or automatically retries. Check the recipient, price and network before authorizing. Use `ULTRATHINK_API_KEY`, a request-specific `X402_PAYMENT_SIGNATURE`, or a request-specific `MPP_PAYMENT_AUTHORIZATION` (Tempo MPP `Authorization: Payment <token>`). Choose only one method for a direct lookup. An authenticated client selects full routes even for demo inputs. MCP accepts the API key and never receives payment credentials. Requests carrying authorization require HTTPS. Redirects are disabled.

Supply a signature only to the process performing the intended request. Do not persist it in a shell profile or desktop configuration. Each client permits one attempt, including timeouts and rejections. Starting another process or creating another client resets that local safeguard. The CLI does not manage wallet nonces.

Inspect the returned payment status before acting on paid results.

| Status | Meaning |
| --- | --- |
| quote | Public network and price terms. No payment sent. |
| gateway_reported | The gateway returned a successful receipt with a matching network, amount and correctly formatted transaction ID. Confirm settlement independently with your payment provider. |
| rejected | The authorization was rejected or settlement failed. Review the failure and payment history before requesting new authorization. |
| not_settled | The gateway explicitly reported no charge and no settlement. |
| unknown | The receipt is missing or inconsistent, or settlement is uncertain. Check your payment provider before retrying. |

A signed request can throw an error with code `SETTLEMENT_UNKNOWN` if the transport fails or the response cannot be read. An HTTP 200 without a matching receipt returns `ok=false`. A `feedbackCode`, when present, can help support locate the request. Keep credentials out of source files and support messages. Use `ULTRATHINK_BASE_URL` only with a gateway you trust.

## License

MIT © Ultrathink Labs
