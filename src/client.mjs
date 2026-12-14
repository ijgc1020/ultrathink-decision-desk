export const DEFAULT_BASE_URL = 'https://api.eurocompliancestudio.com';

export const DEMO_ALLOWLISTS = Object.freeze({
  tickers: new Set(['NVDA', 'AAPL', 'MSFT', 'GOOGL', 'TSLA']),
  predictionQueries: new Set(['bitcoin', 'btc', 'ethereum', 'eth', 'fed', 'ai']),
  tokenAddresses: new Set([
    'so11111111111111111111111111111111111111112',
    'epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v',
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    '0x4200000000000000000000000000000000000006',
  ]),
  companies: new Set(['mistral', 'sap', 'spotify', 'eurocompliancestudio']),
  webHosts: new Set(['eurocompliancestudio.com', 'www.eurocompliancestudio.com', 'example.com', 'www.example.com']),
});

function isDemoWebUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password || u.port) return false;
    return DEMO_ALLOWLISTS.webHosts.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export class UltrathinkClient {
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || process.env.ULTRATHINK_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.apiKey = options.apiKey ?? process.env.ULTRATHINK_API_KEY ?? '';
    this.paymentSignature = options.paymentSignature ?? process.env.X402_PAYMENT_SIGNATURE ?? '';
    this.userAgent = options.userAgent || 'ultrathink-decision-desk/1.0.0';
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.timeoutMs = options.timeoutMs || 25000;
  }

  _headers(extra = {}) {
    const h = {
      accept: 'application/json',
      'user-agent': this.userAgent,
      ...extra,
    };
    if (this.apiKey) h['x-api-key'] = this.apiKey;
    if (this.paymentSignature) h['payment-signature'] = this.paymentSignature;
    return h;
  }

  async _get(path, params = {}, extraHeaders = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const url = `${this.baseUrl}${path}${qs.toString() ? `?${qs.toString()}` : ''}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const t0 = performance.now();
    try {
      const res = await this.fetchImpl(url, { headers: this._headers(extraHeaders), signal: controller.signal });
      const latencyMs = Math.round(performance.now() - t0);
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text };
      }
      return {
        ok: res.ok,
        status: res.status,
        latencyMs,
        cache: res.headers.get('x-ultrathink-cache') || null,
        serverTiming: res.headers.get('server-timing') || null,
        version: res.headers.get('x-ultrathink-version') || null,
        data: body?.data?.[0] ?? body,
        raw: body,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  _preferDemo(isAllowed) {
    return Boolean(isAllowed && !this.apiKey && !this.paymentSignature);
  }

  async equityDD(ticker, { limit = 6, forcePaid = false } = {}) {
    const t = String(ticker || '').trim().toUpperCase();
    const path = !forcePaid && this._preferDemo(DEMO_ALLOWLISTS.tickers.has(t))
      ? '/v1/demo/equity-dd'
      : '/v1/x402/equity-dd';
    return this._get(path, { ticker: t, limit });
  }

  async insiderTrades(ticker, { limit = 10 } = {}) {
    return this._get('/v1/x402/insider-trades', { ticker: String(ticker || '').trim().toUpperCase(), limit });
  }

  async predictionEdge(query, { limit = 5, forcePaid = false } = {}) {
    const q = String(query || '').trim();
    const path = !forcePaid && this._preferDemo(DEMO_ALLOWLISTS.predictionQueries.has(q.toLowerCase()))
      ? '/v1/demo/prediction-edge'
      : '/v1/x402/prediction-edge';
    return this._get(path, { q, limit });
  }

  async tokenVerdict(address, chain = '', { forcePaid = false } = {}) {
    const addr = String(address || '').trim();
    const resolvedChain = chain || (addr.startsWith('0x') ? 'base' : 'solana');
    const path = !forcePaid && this._preferDemo(DEMO_ALLOWLISTS.tokenAddresses.has(addr.toLowerCase()))
      ? '/v1/demo/token-verdict'
      : '/v1/x402/token-verdict';
    return this._get(path, { address: addr, chain: resolvedChain });
  }

  async companyComplianceDD(company, { country = '', vat = '', domain = '', forcePaid = false } = {}) {
    const c = String(company || '').trim();
    const normalized = c.toLowerCase().replace(/[^a-z0-9]/g, '');
    const path = !forcePaid && this._preferDemo(DEMO_ALLOWLISTS.companies.has(normalized))
      ? '/v1/demo/company-compliance-dd'
      : '/v1/x402/company-compliance-dd';
    return this._get(path, { company: c, country, vat, domain });
  }

  async webExtract(url, { maxChars = 12000, forcePaid = false } = {}) {
    const u = String(url || '').trim();
    const path = !forcePaid && this._preferDemo(isDemoWebUrl(u))
      ? '/v1/demo/web-extract'
      : '/v1/x402/web-extract';
    return this._get(path, { url: u, max_chars: maxChars });
  }

  async mcpRequest(payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/mcp`, {
        method: 'POST',
        headers: this._headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!text.trim()) return null;
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
    }
  }

  async listTools() {
    const resp = await this.mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    return resp?.result?.tools || [];
  }

  async callTool(name, args = {}) {
    return this.mcpRequest({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name, arguments: args },
    });
  }
}

export function createOpenAITools(client = new UltrathinkClient()) {
  const schemas = [
    {
      type: 'function',
      function: {
        name: 'equity_due_diligence',
        description: 'Live SEC XBRL fundamentals (revenue, YoY, margin, cash, debt), Form 4 insider trades, and 10-K/8-K filings.',
        parameters: {
          type: 'object',
          properties: { ticker: { type: 'string', description: 'US public stock ticker (e.g. NVDA, AAPL, MSFT)' } },
          required: ['ticker'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'prediction_market_edge',
        description: 'Live Polymarket CLOB orderbook depth, 5-tier slippage ($100-$10k), imbalance, and Kalshi net arb edge.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Topic query (e.g. bitcoin, ethereum, fed, ai)' },
            limit: { type: 'number', description: 'Max markets to return (default 3)' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'token_safety_verdict',
        description: 'Solana/Base/EVM token rugpull & honeypot check (RugCheck/GoPlus + DexScreener 4-pillar risk breakdown).',
        parameters: {
          type: 'object',
          properties: {
            address: { type: 'string', description: 'Token mint or 0x contract address' },
            chain: { type: 'string', description: 'Chain name: solana, base, ethereum, arbitrum, bsc' },
          },
          required: ['address'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'company_compliance_dd',
        description: 'Company KYB, sanctions (OpenSanctions/OFAC/EU), EU VIES VAT, GLEIF LEI, and UCP audit.',
        parameters: {
          type: 'object',
          properties: {
            company: { type: 'string', description: 'Company name (e.g. Mistral, SAP)' },
            country: { type: 'string', description: '2-letter ISO country code' },
          },
          required: ['company'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'web_extract_markdown',
        description: 'Fast clean HTML-to-Markdown extraction with OpenGraph metadata, H1-H3 outline, and token estimate.',
        parameters: {
          type: 'object',
          properties: { url: { type: 'string', description: 'Public https:// URL to extract' } },
          required: ['url'],
        },
      },
    },
  ];

  async function execute(name, args = {}) {
    switch (name) {
      case 'equity_due_diligence':
        return client.equityDD(args.ticker);
      case 'prediction_market_edge':
        return client.predictionEdge(args.query, { limit: args.limit ?? 3 });
      case 'token_safety_verdict':
        return client.tokenVerdict(args.address, args.chain);
      case 'company_compliance_dd':
        return client.companyComplianceDD(args.company, { country: args.country });
      case 'web_extract_markdown':
        return client.webExtract(args.url);
      default:
        throw new Error(`Unknown Ultrathink tool: ${name}`);
    }
  }

  return { tools: schemas, execute };
}
