# Ultrathink Decision Desk

A Node.js 18+ command line, JavaScript client with TypeScript declarations, and local stdio bridge for the [Ultrathink gateway](https://api.eurocompliancestudio.com/benchmarks). There are no runtime package dependencies.

## Try the public examples

Run these from a terminal with Node.js, npm and Git. The examples use the GitHub repository. The `--free` flag disables the API and payment headers even if you have configured credentials.

```sh
npx -y github:ijgc1020/ultrathink-decision-desk equity NVDA --free
npx -y github:ijgc1020/ultrathink-decision-desk prediction bitcoin --free
npx -y github:ijgc1020/ultrathink-decision-desk token So11111111111111111111111111111111111111112 solana --free
npx -y github:ijgc1020/ultrathink-decision-desk compliance Mistral FR --free
npx -y github:ijgc1020/ultrathink-decision-desk web https://example.com --free
npx -y github:ijgc1020/ultrathink-decision-desk tools --free
npx -y github:ijgc1020/ultrathink-decision-desk bench
```

Add `--json` for machine-readable results. HTTP errors produce a nonzero exit code. The benchmark always omits credentials. It makes three requests to each of five demos and records response status, elapsed time through body download, and observed cache labels. A first request can already be cached.

| Command | What to examine |
| --- | --- |
| `equity` | SEC facts in `fundamentals` and insider activity in `cluster_summary`. Check the reported period and any XBRL lag before using the figures. |
| `prediction` | One Polymarket market, order-book depth, slippage estimates and a possible Kalshi comparison. Prices are indicative. Contract equivalence and simultaneous fills are unverified. |
| `token` | Available liquidity, holder, contract and tax indicators. Check source coverage for the chosen chain. |
| `compliance` | Company registry matches, source status and applicable French notice checks. A registry match alone does not establish identity or financial standing. |
| `web` | Extracted Markdown, headings, Open Graph metadata and a token estimate. |

## Install the SDK

```sh
npm install github:ijgc1020/ultrathink-decision-desk
```

Save this as `example.mjs` and run `node example.mjs`. Empty credential options keep the request on the public demo.

```js
import { UltrathinkClient, createOpenAITools } from 'ultrathink-decision-desk';

const desk = new UltrathinkClient({ apiKey: '', paymentSignature: '' });
const result = await desk.equityDD('NVDA');
if (!result.ok) throw new Error('Gateway HTTP ' + result.status);
console.log(result.data.fundamentals, result.data.cluster_summary);

const { tools, execute } = createOpenAITools(desk);
console.log(tools.map(tool => tool.function.name));
const lookup = await execute('company_compliance_dd', { company: 'Mistral', country: 'FR' });
console.log(lookup.status, lookup.data.findings);
```

The five function schemas are a separate adapter for applications using function calling. The gateway's MCP tool list is available through `await desk.listTools()`.

## Connect a desktop MCP client

Add this server to the client's MCP configuration. The bridge reads newline-delimited JSON-RPC on standard input and writes protocol replies to standard output.

```json
{
  "mcpServers": {
    "ultrathink-decision-desk": {
      "command": "npx",
      "args": ["-y", "github:ijgc1020/ultrathink-decision-desk", "mcp", "--free"]
    }
  }
}
```

Clients with remote HTTP MCP support can connect directly to [the MCP endpoint](https://api.eurocompliancestudio.com/mcp).

## Registry and VAT lookups

The gateway supports registry queries for FR, PL, CZ, NO, BR and GLOBAL. Some registries need a local identifier. A VAT lookup uses the full company route even for a demo company. Use CLI options `--vat` and `--vat-country` or pass `vatNumber` and `vatCountry` to `companyComplianceDD`. The existing `vat` alias remains supported. A country prefix on the number or the supplied registry country can provide the issuing country. The client sends both `vat_country` and `vat_number` and rejects contradictory VAT details.

## Access and costs

Outside the public examples the gateway can return HTTP 402 with an x402 payment challenge. The client never signs a payment or automatically retries a challenge. Read the returned price and network before authorizing a request. For a request you intend to authorize, use `ULTRATHINK_API_KEY` or a request-specific `X402_PAYMENT_SIGNATURE`. Keep credentials out of source files. An authenticated client prefers the full routes, including for demo queries. Use `ULTRATHINK_BASE_URL` only with a gateway you trust.

## License

MIT © Ultrathink Labs
