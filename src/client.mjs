export const DEFAULT_BASE_URL = 'https://api.eurocompliancestudio.com';

export const DEMO_ALLOWLISTS = Object.freeze({
  tickers: new Set(['NVDA', 'AAPL', 'MSFT', 'GOOGL', 'TSLA', '0001045810', '0000320193', '0000789019', '0001652044', '0001318605']),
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

function isDemoWebUrl(rawUrl, company = false) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password || u.port) return false;
    return DEMO_ALLOWLISTS.webHosts.has(u.hostname.toLowerCase()) || (company && ['mistral.ai', 'www.mistral.ai'].includes(u.hostname));
  } catch {
    return false;
  }
}

const VIES_COUNTRIES = new Set('AT BE BG CY CZ DE DK EE EL ES FI FR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK XI'.split(' '));
const vatCode = code => code === 'GR' ? 'EL' : code;

function vatQuery(options, country) {
  const { vat, vatNumber, vatCountry } = options;
  if (vat === undefined && vatNumber === undefined && vatCountry === undefined) return {};
  if (vat !== undefined && vatNumber !== undefined && vat !== vatNumber) {
    throw new TypeError('Supply a single VAT number using vatNumber or vat.');
  }
  const number = vatNumber ?? vat;
  if (typeof number !== 'string' || (vatCountry !== undefined && typeof vatCountry !== 'string')) {
    throw new TypeError('Provide the VAT number as text, including any leading zeroes.');
  }
  const normalized = number.trim().toUpperCase().replace(/[ .-]/g, '');
  const prefix = vatCode(normalized.slice(0, 2));
  const prefixed = VIES_COUNTRIES.has(prefix);
  const explicit = vatCode((vatCountry || '').trim().toUpperCase());
  const issuingCountry = explicit || (prefixed ? prefix : vatCode(country));
  const digits = prefixed ? normalized.slice(2) : normalized;
  if (!VIES_COUNTRIES.has(issuingCountry) || (prefixed && issuingCountry !== prefix) ||
      !/^[A-Z0-9]{2,12}$/.test(digits) || !/\d/.test(digits) || /^0+$/.test(digits) ||
      (issuingCountry === 'DE' && !/^\d{9}$/.test(digits))) {
    throw new TypeError('Supply a VAT number and matching VIES country code.');
  }
  // The gateway also normalizes prefixes. Keep the full value if the remaining
  // characters could be mistaken for another issuer (e.g. FR + DE + 9 digits).
  const needsPrefix = prefixed && VIES_COUNTRIES.has(vatCode(digits.slice(0, 2)));
  return { vat_country: issuingCountry, vat_number: needsPrefix ? normalized : digits };
}

const SINGLE_RESULT_PATHS = new Set([
  'company-compliance-dd', 'equity-dd', 'prediction-edge', 'token-verdict', 'web-extract',
]);

function validRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length > 0 && value.ok !== false && value.success !== false &&
    !value.error && !value.__httpError &&
    (!value.errors || (Array.isArray(value.errors) && value.errors.length === 0));
}

function validateSuccess(path, response, body) {
  if (response.status !== 200 || response.headers.get('content-range') ||
      !validRecord(body)) {
    throw new Error('Gateway returned an invalid or incomplete success response.');
  }
  // Demo and paid responses use direct objects. Some integrations wrap them in
  // data arrays. A collection may be empty, but it cannot stand in for a dossier.
  if (Object.hasOwn(body, 'data')) {
    const single = SINGLE_RESULT_PATHS.has(path.split('/').pop());
    if (!Array.isArray(body.data) || (single && body.data.length !== 1) ||
        !body.data.every(validRecord)) {
      throw new Error('Gateway returned an invalid or incomplete data envelope.');
    }
  }
}

export class UltrathinkClient {
  constructor(options = {}) {
    const env = globalThis.process?.env || {};
    this.baseUrl = (options.baseUrl || env.ULTRATHINK_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.apiKey = options.apiKey ?? env.ULTRATHINK_API_KEY ?? '';
    this.paymentSignature = options.paymentSignature ?? env.X402_PAYMENT_SIGNATURE ?? '';
    this.userAgent = options.userAgent || 'ultrathink-decision-desk/1.1.1';
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 25000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0 || this.timeoutMs > 2147483647) {
      throw new RangeError('timeoutMs must be a positive integer up to 2147483647.');
    }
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
      const text = await res.text();
      const latencyMs = Math.round(performance.now() - t0);
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        if (res.ok) throw new Error('Gateway returned a non-JSON success response.');
        body = { raw: text };
      }
      if (res.ok) validateSuccess(path, res, body);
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

  async predictionEdge(query, { forcePaid = false } = {}) {
    const q = String(query || '').trim();
    const path = !forcePaid && this._preferDemo(DEMO_ALLOWLISTS.predictionQueries.has(q.toLowerCase()))
      ? '/v1/demo/prediction-edge'
      : '/v1/x402/prediction-edge';
    return this._get(path, { q });
  }

  async tokenVerdict(address, chain = '', { forcePaid = false } = {}) {
    const addr = String(address || '').trim();
    const resolvedChain = chain || (addr.startsWith('0x') ? 'base' : 'solana');
    const path = !forcePaid && this._preferDemo(DEMO_ALLOWLISTS.tokenAddresses.has(addr.toLowerCase()))
      ? '/v1/demo/token-verdict'
      : '/v1/x402/token-verdict';
    return this._get(path, { address: addr, chain: resolvedChain });
  }

  async companyComplianceDD(company, options = {}) {
    const { country = '', domain = '', forcePaid = false } = options;
    const c = String(company || '').trim();
    const cc = String(country || '').trim().toUpperCase();
    const vat = vatQuery(options, cc);
    const site = String(domain || '').trim();
    if (!c && !site && !vat.vat_number) throw new TypeError('Provide a company, website or VAT number.');
    const allowed = !vat.vat_number && DEMO_ALLOWLISTS.companies.has(c.toLowerCase()) &&
      (!site || isDemoWebUrl(site, true));
    const path = !forcePaid && this._preferDemo(allowed)
      ? '/v1/demo/company-compliance-dd'
      : '/v1/x402/company-compliance-dd';
    return this._get(path, { company: c, country: cc, ...vat, domain: site });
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
      if (!res.ok) throw new Error('MCP request failed with HTTP ' + res.status + '.');
      if (res.status === 206 || res.headers.get('content-range')) throw new Error('MCP response was incomplete.');
      if (!text.trim() && payload?.id === undefined) return null;
      let message;
      try { message = JSON.parse(text); }
      catch { throw new Error('MCP gateway returned an empty or invalid JSON response.'); }
      if (!message || message.jsonrpc !== '2.0' || (payload.id !== undefined && message.id !== payload.id) ||
          Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error') ||
          ('error' in message && (!Number.isInteger(message.error?.code) || typeof message.error?.message !== 'string'))) {
        throw new Error('MCP gateway returned an invalid or mismatched response.');
      }
      return message;
    } finally {
      clearTimeout(timer);
    }
  }

  async listTools() {
    const resp = await this.mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    if (!Array.isArray(resp?.result?.tools) ||
        resp.result.tools.some(tool => typeof tool?.name !== 'string' || !tool.name.trim())) {
      throw new Error('MCP tool discovery failed.');
    }
    return resp.result.tools;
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
        description: 'SEC financial facts and insider activity. Check the reported period and XBRL staleness flags.',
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
        description: 'One Polymarket market with order-book depth, slippage estimates and a possible indicative Kalshi comparison. Settlement terms are unverified.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Topic query (e.g. bitcoin, ethereum, fed, ai)' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'token_safety_verdict',
        description: 'Token market and risk indicators from available sources. Review coverage and risk flags.',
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
        description: 'Company registry search or EU VAT validation, with optional website checks. Review source coverage before using results.',
        parameters: {
          type: 'object',
          properties: {
            company: { type: 'string', description: 'Company name (e.g. Mistral, SAP)' },
            country: { type: 'string', description: 'Registry lookup in FR, PL, CZ, NO, BR or GLOBAL.' },
            vat_country: { type: 'string', description: 'Two-letter issuing country for VIES.' },
            vat_number: { type: 'string', description: 'VAT number for VIES lookup on the full route.' },
            domain: { type: 'string', description: 'Optional public website URL.' },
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
        return client.predictionEdge(args.query);
      case 'token_safety_verdict':
        return client.tokenVerdict(args.address, args.chain);
      case 'company_compliance_dd':
        return client.companyComplianceDD(args.company, {
          country: args.country, domain: args.domain, vatCountry: args.vat_country ?? args.vatCountry,
          vatNumber: args.vat_number ?? args.vatNumber, vat: args.vat,
        });
      case 'web_extract_markdown':
        return client.webExtract(args.url);
      default:
        throw new Error(`Unknown Ultrathink tool: ${name}`);
    }
  }

  return { tools: schemas, execute };
}
