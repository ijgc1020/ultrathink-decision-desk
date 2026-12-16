import { checkResponse } from './receipt.mjs';
import { parseResultJson } from './result-json.mjs';
import { paymentResult, readQuote, unknownPayment } from './payment.mjs';
import { listActors } from './actors.mjs';

export const DEFAULT_BASE_URL = 'https://api.eurocompliancestudio.com';

export const DEMO_ALLOWLISTS = Object.freeze({
  tickers: new Set(['NVDA', 'AAPL', 'MSFT', 'GOOGL', 'TSLA', '0001045810', '0000320193', '0000789019', '0001652044', '0001318605']),
  predictionQueries: new Set(['bitcoin', 'btc', 'ethereum', 'eth', 'fed', 'ai']),
  tokenAddresses: new Set([
    'So11111111111111111111111111111111111111112',
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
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
    !value.error && !value.__httpError && value.payment_required !== true &&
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

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError('Provide a nonempty ' + label + '.');
  }
  return value.trim();
}

const quoteFields = new Map([
  ['prediction-edge',[]], ['web-extract',['maxChars']], ['token-verdict',['chain']],
  ['company-compliance-dd',['country','domain','vat','vatNumber','vatCountry']],
]);
const secKeys = new Set(['limit', 'forcePaid', 'transaction_type', 'transactionType', 'form_type', 'formType']);
function secParams(ticker, options, maximum) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(k => !secKeys.has(k))) {
    throw new TypeError('Use only limit, formType and transactionType as SEC filters.');
  }
  const {limit = maximum === 8 ? 5 : 10, transaction_type, transactionType, form_type, formType} = options;
  const t = requiredText(ticker, 'ticker or CIK').toUpperCase();
  if (!/^[A-Z0-9]+(?:[.-][A-Z0-9]+)*$/.test(t) || t.length > 20 || /^\d{11,}$/.test(t)) {
    throw new TypeError('Provide a US ticker or CIK.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maximum) {
    throw new RangeError('Use an integer filing limit from 1 through ' + maximum + '.');
  }
  if ((transaction_type !== undefined && transactionType !== undefined) ||
      (form_type !== undefined && formType !== undefined)) {
    throw new TypeError('Supply each SEC filter once, using a single spelling.');
  }
  const params = { ticker: t, limit };
  if (formType !== undefined || form_type !== undefined) {
    const form = requiredText(formType ?? form_type, 'SEC form').toUpperCase();
    if (!['4', '4/A', '5', '5/A'].includes(form)) throw new TypeError('Use SEC form 4, 4/A, 5 or 5/A.');
    params.form_type = form;
  }
  if (transactionType !== undefined || transaction_type !== undefined) {
    const tx = requiredText(transactionType ?? transaction_type, 'transaction type').toLowerCase();
    if (!/^[a-z][a-z _-]{0,63}$/.test(tx)) throw new TypeError('Supply an SEC transaction code or label.');
    params.transaction_type = tx;
  }
  return params;
}

// Never copy a custom URL, VAT identifier, or free-form query into a quote.
function describeRequest(path, params) {
  const safe = {};
  const withheld = [];
  for (const [k,v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (['ticker','limit','form_type','transaction_type','address','chain','max_chars'].includes(k) ||
        (['country','vat_country'].includes(k) && /^(?:[A-Z]{2}|GLOBAL)$/.test(v))) safe[k] = v;
    else withheld.push(k);
  }
  return {method:'GET', path, params:safe, ...(withheld.length ? {withheld} : {})};
}

function safeSite(value) {
  let url;
  try { url = new URL(requiredText(value, 'website URL')); } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Provide an HTTP or HTTPS website URL without user information.');
  }
  return value.trim();
}

function guardedText(text, headers) {
  if (text && [headers['x-api-key'], headers['payment-signature']].some(v => v && text.includes(v))) {
    throw new Error('Gateway response withheld because it echoed authentication data.');
  }
  return text;
}

export class UltrathinkClient {
  #signatureUsed = false;

  constructor(options = {}) {
    const env = globalThis.process?.env || {};
    this.baseUrl = (options.baseUrl || env.ULTRATHINK_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    let origin;
    try { origin = new URL(this.baseUrl); } catch {}
    if (!origin || !['https:', 'http:'].includes(origin.protocol) ||
        origin.username || origin.password || origin.search || origin.hash) {
      throw new TypeError('Provide a valid HTTP or HTTPS gateway URL without credentials or query parameters.');
    }
    // Keep the public SDK properties accessible but out of client JSON and ordinary logs.
    Object.defineProperties(this, {
      apiKey: { writable: true, value: options.apiKey ?? env.ULTRATHINK_API_KEY ?? '' },
      paymentSignature: { writable: true, value: options.paymentSignature ?? env.X402_PAYMENT_SIGNATURE ?? '' },
    });
    this.userAgent = options.userAgent || 'ultrathink-decision-desk/1.5.0';
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 25000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0 || this.timeoutMs > 2147483647) {
      throw new RangeError('timeoutMs must be a positive integer up to 2147483647.');
    }
  }

  _headers(extra = {}, direct = false) {
    const h = {
      accept: 'application/json',
      'user-agent': this.userAgent,
      ...extra,
    };
    const signed = direct && this.paymentSignature;
    if (signed && this.apiKey) throw new Error('Choose either an API key or a payment signature.');
    if ((signed || this.apiKey) && new URL(this.baseUrl).protocol !== 'https:') {
      throw new Error('Configure an HTTPS gateway before sending authorization.');
    }
    if (this.apiKey) h['x-api-key'] = this.apiKey;
    if (signed) {
      if (this.#signatureUsed) throw new Error('Payment authorization already attempted. Check its status before creating another.');
      this.#signatureUsed = true;
      h['payment-signature'] = this.paymentSignature;
    }
    return h;
  }

  async _get(path, params = {}, extraHeaders = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const url = `${this.baseUrl}${path}${qs.toString() ? `?${qs.toString()}` : ''}`;
    const headers = this._headers(extraHeaders, path.startsWith('/v1/x402/'));
    const signature = headers['payment-signature'];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const t0 = performance.now();
    try {
      let res, text;
      try {
        res = await this.fetchImpl(url, { headers, redirect: 'error', signal: controller.signal });
        text = guardedText(await res.text(), headers);
      } catch {
        throw new Error('Gateway request failed or timed out.');
      }
      const latencyMs = Math.round(performance.now() - t0);
      let body;
      try {
        body = res.ok ? parseResultJson(text) : JSON.parse(text);
      } catch (err) {
        if (err?.code === 'RESULT_INVALID') throw err;
        if (res.ok) throw new Error('Gateway returned a non-JSON success response.');
        body = { raw: text };
      }
      if (res.ok) validateSuccess(path, res, body);
      const receipt = res.ok ? await checkResponse(body, res, path, params) : undefined;
      const payment = signature ? paymentResult(res, body, signature)
        : res.status === 402 && !this.apiKey ? readQuote(body, res.headers, this.baseUrl + path) : null;
      // A signed call is successful only with a matching settlement receipt.
      // Do not return echoed provider details or unconfirmed data on a payment error.
      if (payment?.status === 'quote') payment.request = describeRequest(path, params);
      const failedPayment = signature && payment.status !== 'gateway_reported';
      if (failedPayment) body = { error: payment.message, code: payment.status === 'unknown' ? 'SETTLEMENT_UNKNOWN' : 'PAYMENT_FAILED' };
      const feedback = res.headers.get('x-feedback-code');
      return {
        ok: res.ok && !failedPayment,
        status: res.status,
        latencyMs,
        cache: guardedText(res.headers.get('x-ultrathink-cache'), headers) || null,
        serverTiming: guardedText(res.headers.get('server-timing'), headers) || null,
        version: guardedText(res.headers.get('x-ultrathink-version'), headers) || null,
        ...(payment ? { payment } : {}),
        ...(receipt && !failedPayment ? {receipt} : {}),
        ...(/^ut-[a-f0-9]{12}$/.test(feedback) ? { feedbackCode: feedback } : {}),
        data: body?.data?.[0] ?? body,
        raw: body,
      };
    } catch (err) {
      if (signature) throw Object.assign(new Error(unknownPayment().message), { code: 'SETTLEMENT_UNKNOWN' });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  listActors(query = '') {
    return listActors(this, query);
  }

  async quote(product, value, options = {}) {
    const allowed = quoteFields.get(product);
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
        Object.keys(options).some(k => allowed ? !allowed.includes(k) : !secKeys.has(k) || k === 'forcePaid')) {
      throw new TypeError('Unsupported quote option. Choose fields for the requested product.');
    }
    // A separate client keeps even ambient credentials off this request.
    const visitor = new UltrathinkClient({
      baseUrl: this.baseUrl, fetch: this.fetchImpl, timeoutMs: this.timeoutMs,
      apiKey: '', paymentSignature: '', userAgent: this.userAgent,
    });
    const full = { ...options, forcePaid: true };
    let reply;
    switch (product) {
      case 'equity-dd': reply = await visitor.equityDD(value, full); break;
      case 'insider-trades': reply = await visitor.insiderTrades(value, full); break;
      case 'prediction-edge': reply = await visitor.predictionEdge(value, full); break;
      case 'token-verdict': reply = await visitor.tokenVerdict(value, options.chain, full); break;
      case 'company-compliance-dd': reply = await visitor.companyComplianceDD(value, full); break;
      case 'web-extract': reply = await visitor.webExtract(value, full); break;
      default: throw new TypeError('Unknown quote product. Use a published x402 endpoint name.');
    }
    if (reply.status !== 402 || reply.payment?.status !== 'quote') {
      throw new Error('No valid x402 quote received (HTTP ' + reply.status + '). No payment was submitted.');
    }
    return { product, ...reply.payment };
  }

  _preferDemo(isAllowed) {
    return Boolean(isAllowed && !this.apiKey && !this.paymentSignature);
  }

  async equityDD(ticker, options = {}) {
    const params = secParams(ticker, options, 8);
    const path = !options.forcePaid && this._preferDemo(DEMO_ALLOWLISTS.tickers.has(params.ticker.replace(/-USD$/, '')))
      ? '/v1/demo/equity-dd'
      : '/v1/x402/equity-dd';
    return this._get(path, params);
  }

  async insiderTrades(ticker, options = {}) {
    return this._get('/v1/x402/insider-trades', secParams(ticker, options, 10));
  }

  async predictionEdge(query, { forcePaid = false } = {}) {
    const q = requiredText(query, 'market topic');
    const path = !forcePaid && this._preferDemo(DEMO_ALLOWLISTS.predictionQueries.has(q.toLowerCase()))
      ? '/v1/demo/prediction-edge'
      : '/v1/x402/prediction-edge';
    return this._get(path, { q });
  }

  async tokenVerdict(address, chain = '', { forcePaid = false } = {}) {
    const addr = requiredText(address, 'token address');
    const evm = addr.startsWith('0x');
    const resolvedChain = chain ? requiredText(chain, 'chain').toLowerCase() : (evm ? 'base' : 'solana');
    const chains = evm ? ['base','8453','ethereum','eth','1','arbitrum','42161','polygon','137','bsc','56'] : ['sol','solana'];
    if (!chains.includes(resolvedChain) || !(evm ? /^0x[a-f0-9]{40}$/i : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/).test(addr)) {
      throw new TypeError('Provide a token address and matching supported chain.');
    }
    const allowed = (!evm || ['base','8453'].includes(resolvedChain)) &&
      DEMO_ALLOWLISTS.tokenAddresses.has(evm ? addr.toLowerCase() : addr);
    const path = !forcePaid && this._preferDemo(allowed)
      ? '/v1/demo/token-verdict'
      : '/v1/x402/token-verdict';
    return this._get(path, { address: addr, chain: resolvedChain });
  }

  async companyComplianceDD(company, options = {}) {
    const { country = '', domain = '', forcePaid = false } = options;
    const c = String(company || '').trim();
    const cc = String(country || '').trim().toUpperCase();
    const vat = vatQuery(options, cc);
    const site = domain ? safeSite(domain) : '';
    if (!c && !site && !vat.vat_number) throw new TypeError('Provide a company, website or VAT number.');
    const allowed = !vat.vat_number && DEMO_ALLOWLISTS.companies.has(c.toLowerCase()) &&
      (!site || isDemoWebUrl(site, true));
    const path = !forcePaid && this._preferDemo(allowed)
      ? '/v1/demo/company-compliance-dd'
      : '/v1/x402/company-compliance-dd';
    return this._get(path, { company: c, country: cc, ...vat, domain: site });
  }

  async webExtract(url, { maxChars = 12000, forcePaid = false } = {}) {
    const u = safeSite(url);
    if (!Number.isInteger(maxChars) || maxChars < 500 || maxChars > 50000) {
      throw new RangeError('Use an integer maxChars from 500 through 50000.');
    }
    const path = !forcePaid && this._preferDemo(maxChars <= 12000 && isDemoWebUrl(u))
      ? '/v1/demo/web-extract'
      : '/v1/x402/web-extract';
    return this._get(path, { url: u, max_chars: maxChars });
  }

  async mcpRequest(payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = this._headers({ 'content-type': 'application/json' });
      let res, text;
      try {
        res = await this.fetchImpl(this.baseUrl + '/mcp', {
          method: 'POST', headers, redirect: 'error', body: JSON.stringify(payload), signal: controller.signal,
        });
        text = guardedText(await res.text(), headers);
      } catch { throw new Error('MCP request failed or timed out.'); }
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
    this._rpcSeq = (this._rpcSeq || 1) + 1;
    return this.mcpRequest({
      jsonrpc: '2.0',
      id: this._rpcSeq,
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
          properties: {
            ticker: { type: 'string', description: 'US public stock ticker or CIK' },
            limit: { type: 'integer', minimum: 1, maximum: 8, default: 5 },
            transaction_type: { type: 'string', description: 'Code P includes private purchases. Use a single code or label.' },
            form_type: { type: 'string', enum: ['4','4/A','5','5/A'] },
          },
          additionalProperties: false,
          required: ['ticker'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'insider_trades',
        description: 'SEC Form 4/5 insider transaction clusters and open-market/private buys for a US ticker or CIK.',
        parameters: {
          type: 'object',
          properties: {
            ticker: { type: 'string', description: 'US public stock ticker or CIK' },
            limit: { type: 'integer', minimum: 1, maximum: 10, default: 10 },
            transaction_type: { type: 'string', description: 'Code P includes private purchases. Use a single code or label.' },
            form_type: { type: 'string', enum: ['4','4/A','5','5/A'] },
          },
          additionalProperties: false,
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
            chain: { type: 'string', description: 'Chain name: solana, base, ethereum, arbitrum, polygon, bsc' },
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
          properties: {
            url: { type: 'string', description: 'Public https:// URL to extract' },
            max_chars: { type: 'integer', minimum: 500, maximum: 50000, default: 12000 },
          },
          required: ['url'],
        },
      },
    },
  ];

  async function execute(name, args = {}) {
    switch (name) {
      case 'equity_due_diligence': {
        const {ticker, ...filters} = args;
        return client.equityDD(ticker, filters);
      }
      case 'insider_trades': {
        const {ticker, ...filters} = args;
        return client.insiderTrades(ticker, filters);
      }
      case 'prediction_market_edge':
        return client.predictionEdge(args.query);
      case 'token_safety_verdict':
        return client.tokenVerdict(args.address, args.chain);
      case 'company_compliance_dd':
        return client.companyComplianceDD(args.company || '', {
          country: args.country, domain: args.domain, vatCountry: args.vat_country ?? args.vatCountry,
          vatNumber: args.vat_number ?? args.vatNumber, vat: args.vat,
        });
      case 'web_extract_markdown':
        return client.webExtract(args.url, { maxChars: args.max_chars ?? args.maxChars });
      default:
        throw new Error(`Unknown Ultrathink tool: ${name}`);
    }
  }

  return { tools: schemas, execute };
}
