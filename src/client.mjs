import { readFileSync } from 'node:fs';
import { checkResponse } from './receipt.mjs';
import { parseResultJson } from './result-json.mjs';
import { isValidBase64UrlToken, paymentResult, readQuote, unknownPayment } from './payment.mjs';
import { listActors } from './actors.mjs';
import { BoundedSelfHealingCache, sha256Hex } from './cache-envelope.mjs';
import { abortError, createAbortScope, fetchBoundedText, fetchStrict, normalizeBaseUrl, raceWithSignal, readBoundedText, validateAbortSignal } from './http.mjs';

export const CLIENT_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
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

const REGISTRY_COUNTRIES = new Set(['FR', 'PL', 'CZ', 'NO', 'BR', 'GLOBAL']);
const VIES_COUNTRIES = new Set('AT BE BG CY CZ DE DK EE EL ES FI FR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK XI'.split(' '));
const vatCode = code => code === 'GR' ? 'EL' : code;
function hasControlChar(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}
const CONTROL_CHAR_RE = { test: (s) => hasControlChar(String(s ?? '')) };

function isDemoWebUrl(rawUrl, company = false) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password || u.port) return false;
    const host = u.hostname.toLowerCase();
    return DEMO_ALLOWLISTS.webHosts.has(host) || (company && ['mistral.ai', 'www.mistral.ai'].includes(host));
  } catch {
    return false;
  }
}

function isForbiddenIPv4(a, b, c, d) {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIPv6(raw) {
  if (!raw || raw.includes('%')) return null;
  let str = raw.toLowerCase();
  const lastColon = str.lastIndexOf(':');
  if (lastColon >= 0 && str.slice(lastColon + 1).includes('.')) {
    const v4Parts = str.slice(lastColon + 1).split('.');
    if (v4Parts.length !== 4 || !v4Parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
    const [a, b, c, d] = v4Parts.map(Number);
    str = str.slice(0, lastColon + 1) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const halves = str.split('::');
  if (halves.length > 2) return null;
  const parsePart = s => (s ? s.split(':') : []);
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const fill = halves.length === 2 ? Array.from({ length: 8 - left.length - right.length }, () => '0') : [];
  const groups = [...left, ...fill, ...right];
  if (groups.length !== 8) return null;
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

export function isForbiddenHost(hostname) {
  if (typeof hostname !== 'string' || !hostname) return true;
  const raw = hostname.toLowerCase();
  if (raw.includes('..')) return true;
  const h = raw.replace(/\.$/, '');
  if (!h) return true;
  if (h.startsWith('[') && h.endsWith(']')) {
    const g = parseIPv6(h.slice(1, -1));
    if (!g) return true;
    // Strict RFC 4291 / IANA 2000::/3 global-unicast allowlist minus IANA special-purpose blocks
    // (2001::/23, 2001:db8::/32, 2002::/16, 3fff::/20). Blocks all unallocated, reserved,
    // loopback, link-local, ULA, multicast, NAT64 (64:ff9b::), IPv4-mapped/translated, and SRv6 ranges.
    if ((g[0] & 0xe000) !== 0x2000) return true;
    if (g[0] === 0x2001 && ((g[1] & 0xfe00) === 0x0000 || g[1] === 0x0db8)) return true;
    if (g[0] === 0x2002) return true;
    if (g[0] === 0x3fff && (g[1] & 0xf000) === 0x0000) return true;
    return false;
  }
  if (h === 'localhost' || h === 'localdomain' || h === 'metadata.google.internal' || h === 'metadata.goog' || h === 'metadata.azure.com' ||
      h === 'localtest.me' || h === 'lvh.me' || h === 'vcap.me' ||
      h === 'traefik.me' || h === 'localho.st' || h === 'rbndr.us' ||
      h.endsWith('.localhost') || h.endsWith('.localdomain') || h.endsWith('.local') || h.endsWith('.lan') ||
      h.endsWith('.internal') || h.endsWith('.intranet') || h.endsWith('.corp') ||
      h.endsWith('.arpa') || h.endsWith('.metadata.goog') ||
      h.endsWith('.nip.io') || h.endsWith('.sslip.io') || h.endsWith('.xip.io') ||
      h.endsWith('.localtest.me') || h.endsWith('.lvh.me') || h.endsWith('.vcap.me') ||
      h.endsWith('.traefik.me') || h.endsWith('.localho.st') || h.endsWith('.rbndr.us') ||
      !h.includes('.')) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) {
    const [a, b, c, d] = h.split('.').map(Number);
    return isForbiddenIPv4(a, b, c, d);
  }
  const lastLabel = h.slice(h.lastIndexOf('.') + 1);
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(lastLabel)) return true;
  return false;
}

function normalizeCredential(value, label) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw new TypeError('Provide ' + label + ' as text.');
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new TypeError(label + ' must not contain control characters.');
  }
  return value.trim();
}

const MPP_AUTH_TOKEN_RE = /^[A-Za-z0-9_-]+={0,2}$/;

function normalizePaymentAuthorization(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw new TypeError('Provide payment authorization as text.');
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new TypeError('payment authorization must not contain control characters.');
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^Payment$/i.test(trimmed)) {
    throw new TypeError('Provide a valid MPP payment authorization token.');
  }
  const token = /^Payment\s+/i.test(trimmed) ? trimmed.replace(/^Payment\s+/i, '').trim() : trimmed;
  if (!token || !MPP_AUTH_TOKEN_RE.test(token) || !isValidBase64UrlToken(token, 32768)) {
    throw new TypeError('Provide a valid MPP payment authorization token.');
  }
  return token;
}

function normalizeOptionsObject(options, message) {
  const opts = options ?? {};
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TypeError(message);
  }
  return opts;
}

const MCP_PROTOCOL_VERSION = '2025-11-25';
const TOOLSET_TOKEN_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function normalizeToolset(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw new TypeError('Provide toolset as text (e.g. desk, sec, markets, crypto, eu, web, all, or comma-separated names).');
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new TypeError('toolset must not contain control characters.');
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parts = trimmed.split(',').map(part => part.trim().toLowerCase());
  if (parts.some(part => !part || !TOOLSET_TOKEN_RE.test(part))) {
    throw new TypeError('Use valid toolset names such as desk, sec, markets, crypto, eu, web, or all.');
  }
  const unique = [...new Set(parts)];
  if (unique.includes('all')) {
    if (unique.length > 1) {
      throw new TypeError("Use 'all' alone or list specific toolsets.");
    }
    return 'all';
  }
  return unique.join(',');
}

function mcpEndpointUrl(baseUrl, rawToolset) {
  const toolset = normalizeToolset(rawToolset);
  if (!toolset || toolset === 'all') return baseUrl + '/mcp';
  if (!toolset.includes(',')) return baseUrl + '/mcp/' + toolset;
  return baseUrl + '/mcp?toolset=' + toolset;
}

export function isJsonRpcResponseFrame(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  if (msg.jsonrpc !== '2.0' || Object.hasOwn(msg, 'method')) return false;
  const hasResult = Object.hasOwn(msg, 'result');
  const hasError = Object.hasOwn(msg, 'error');
  if (hasResult === hasError) return false;
  if (hasError && (!msg.error || typeof msg.error !== 'object' || Array.isArray(msg.error) ||
      !Number.isInteger(msg.error.code) || typeof msg.error.message !== 'string')) {
    return false;
  }
  return typeof msg.id === 'string' || Number.isSafeInteger(msg.id) || (hasError && msg.id === null);
}

const MAX_SSE_EVENTS = 4096;

function parseSseJsonRpc(text, expectedId) {
  const blocks = text.split(/\r\n\r\n|\n\n|\r\r/);
  if (blocks.length > MAX_SSE_EVENTS) {
    throw new Error('MCP gateway returned too many SSE events.');
  }
  const messages = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines = [];
    for (const rawLine of block.split(/\r\n|\n|\r/)) {
      if (rawLine.startsWith('data:')) {
        const rest = rawLine.slice(5);
        dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
      }
    }
    if (!dataLines.length) continue;
    const payloadText = dataLines.join('\n').trim();
    if (!payloadText) continue;
    let parsed;
    try { parsed = JSON.parse(payloadText); }
    catch { throw new Error('MCP gateway returned an empty or invalid JSON response.'); }
    messages.push(parsed);
  }
  if (expectedId === undefined) return null;
  const matching = messages.filter(m => m && typeof m === 'object' && !Array.isArray(m) && Object.hasOwn(m, 'id') && m.id === expectedId);
  if (matching.length === 1) return matching[0];
  if (matching.length > 1 || messages.some(m => m && typeof m === 'object' && !Array.isArray(m) && Object.hasOwn(m, 'id'))) {
    throw new Error('MCP gateway returned an invalid or mismatched response.');
  }
  throw new Error('MCP gateway returned an empty or invalid JSON response.');
}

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
  if (CONTROL_CHAR_RE.test(number) || (vatCountry !== undefined && CONTROL_CHAR_RE.test(vatCountry))) {
    throw new TypeError('Supply a VAT number and matching VIES country code.');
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
  if (typeof value !== 'string' || !value.trim() || hasControlChar(value)) {
    throw new TypeError('Provide a nonempty ' + label + '.');
  }
  return value.trim();
}

const quoteFields = new Map([
  ['prediction-edge', ['slug', 'marketId', 'market_id']],
  ['web-extract', ['maxChars']],
  ['token-verdict', ['chain']],
  ['company-compliance-dd', ['country', 'domain', 'vat', 'vatNumber', 'vatCountry']],
]);
const secKeys = new Set(['limit', 'forcePaid', 'transaction_type', 'transactionType', 'form_type', 'formType']);
function secParams(ticker, options, maximum) {
  const opts = normalizeOptionsObject(options, 'Use only limit, formType and transactionType as SEC filters.');
  if (Object.keys(opts).some(k => !secKeys.has(k))) {
    throw new TypeError('Use only limit, formType and transactionType as SEC filters.');
  }
  const {limit = maximum === 8 ? 5 : 10, transaction_type, transactionType, form_type, formType} = opts;
  const t = requiredText(ticker, 'ticker or CIK').toUpperCase();
  if (!/^[A-Z0-9]+(?:[.-][A-Z0-9]+)*$/.test(t) || t.length > 20 || /^\d{11,}$/.test(t) || /^(?:0+)(?:-USD)?$/.test(t)) {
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
    if (['ticker','limit','form_type','transaction_type','address','chain','max_chars','slug','market_id'].includes(k) ||
        (['country','vat_country'].includes(k) && /^(?:[A-Z]{2}|GLOBAL)$/.test(v))) safe[k] = v;
    else withheld.push(k);
  }
  return {method:'GET', path, params:safe, ...(withheld.length ? {withheld} : {})};
}

export function safeSite(value) {
  const raw = requiredText(value, 'website URL');
  if (raw.includes('\\')) {
    throw new TypeError('Provide a public HTTP or HTTPS website URL without user information or private hosts.');
  }
  let url;
  try { url = new URL(raw); } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.port || isForbiddenHost(url.hostname)) {
    throw new TypeError('Provide a public HTTP or HTTPS website URL without user information or private hosts.');
  }
  return url.pathname === '/' && !url.search && !url.hash && !raw.endsWith('/') ? url.origin : url.href;
}

function guardedText(text, headers) {
  const auth = headers['authorization'];
  const authToken = auth ? auth.replace(/^Payment\s+/i, '') : '';
  const secrets = [headers['x-api-key'], headers['payment-signature'], auth];
  if (authToken.length >= 8) secrets.push(authToken);
  if (text && secrets.some(v => v && text.includes(v))) {
    throw new Error('Gateway response withheld because it echoed authentication data.');
  }
  return text;
}

const MAX_RETRY_AFTER_MS = 10_000;
const MAX_BACKOFF_MS = 2000;
const MAX_RETRY_BUDGET_MS = 15_000;
const MAX_RETRIES_CAP = 3;
const MAX_TOOLS_COUNT = 1024;
const validToolsList = tools => Array.isArray(tools) && tools.length <= MAX_TOOLS_COUNT &&
  tools.every(tool => tool && typeof tool === 'object' && typeof tool.name === 'string' && tool.name.trim());
const HTTP_MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const IMF_FIXDATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: (\d)|(\d{2})) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function parseStrictUtcCalendar(year, monthIdx, day, hh, mm, ss) {
  if (hh > 23 || mm > 59 || ss > 59 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, monthIdx, day, hh, mm, ss);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== monthIdx || d.getUTCDate() !== day) return null;
  return ms;
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) ? Math.min(MAX_RETRY_AFTER_MS, sec * 1000) : MAX_RETRY_AFTER_MS;
  }
  if (!Number.isFinite(nowMs)) return null;
  let at = null;
  let m;
  if ((m = IMF_FIXDATE_RE.exec(trimmed))) {
    at = parseStrictUtcCalendar(Number(m[3]), HTTP_MONTHS[m[2]], Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
  } else if ((m = RFC850_DATE_RE.exec(trimmed))) {
    // RFC 9110 §5.6.7: interpret 2-digit year as past if timestamp would be > 50 years in the future.
    const nowDate = new Date(nowMs);
    const nowYear = nowDate.getUTCFullYear();
    const century = Math.floor(nowYear / 100) * 100;
    let year = century + Number(m[3]);
    const monthIdx = HTTP_MONTHS[m[2]];
    const day = Number(m[1]), hh = Number(m[4]), mm = Number(m[5]), ss = Number(m[6]);
    const cmpTuple = (a, b) => {
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
      return 0;
    };
    const nowTail = [nowDate.getUTCMonth(), nowDate.getUTCDate(), nowDate.getUTCHours(), nowDate.getUTCMinutes(), nowDate.getUTCSeconds()];
    if (cmpTuple([year, monthIdx, day, hh, mm, ss], [nowYear + 50, ...nowTail]) > 0) year -= 100;
    else if (cmpTuple([year, monthIdx, day, hh, mm, ss], [nowYear - 50, ...nowTail]) <= 0) year += 100;
    at = parseStrictUtcCalendar(year, monthIdx, day, hh, mm, ss);
  } else if ((m = ASCTIME_DATE_RE.exec(trimmed))) {
    at = parseStrictUtcCalendar(Number(m[7]), HTTP_MONTHS[m[1]], Number(m[2] ?? m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  if (at === null) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, at - nowMs));
}

export function jitteredBackoffMs(attempt, randomFn = Math.random) {
  const safeAttempt = Number.isInteger(attempt) && attempt >= 0 ? Math.min(attempt, 10) : 0;
  const cap = Math.min(MAX_BACKOFF_MS, 150 * (2 ** safeAttempt));
  const raw = typeof randomFn === 'function' ? Number(randomFn()) : Math.random();
  const unit = Number.isFinite(raw) ? Math.min(1 - Number.EPSILON, Math.max(0, raw)) : 0;
  return Math.floor(unit * cap);
}

function validateTimeoutMs(value) {
  if (!Number.isInteger(value) || value <= 0 || value > 2147483647) {
    throw new RangeError('timeoutMs must be a positive integer up to 2147483647.');
  }
  return value;
}

function validateMaxRetries(value) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_RETRIES_CAP) {
    throw new RangeError('maxRetries must be an integer between 0 and 3.');
  }
  return value;
}

function validateCacheTtlMs(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 86_400_000) {
    throw new RangeError(`${label} must be an integer between 0 and 86400000.`);
  }
  return value;
}

function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export class UltrathinkClient {
  #signatureUsed = false;
  #paymentAuthUsed = false;
  #rpcSeq = 0;
  #actorsCache = { entry: null, inFlight: null, hits: 0, heals: 0 };
  #toolsCache = new BoundedSelfHealingCache({
    namespace: 'mcp-tools',
    maxEntries: 8,
    validatePayload: validToolsList,
  });
  #toolsInFlight = null;

  constructor(options = {}) {
    const opts = normalizeOptionsObject(options, 'Provide client options as an object.');
    const env = globalThis.process?.env || {};
    this.baseUrl = normalizeBaseUrl(opts.baseUrl || env.ULTRATHINK_BASE_URL || DEFAULT_BASE_URL);
    // Keep the public SDK properties accessible but out of client JSON and ordinary logs.
    Object.defineProperties(this, {
      apiKey: { writable: true, value: normalizeCredential(opts.apiKey ?? env.ULTRATHINK_API_KEY ?? '', 'API key') },
      paymentSignature: { writable: true, value: normalizeCredential(opts.paymentSignature ?? env.X402_PAYMENT_SIGNATURE ?? '', 'payment signature') },
      paymentAuthorization: { writable: true, value: normalizePaymentAuthorization(opts.paymentAuthorization ?? env.MPP_PAYMENT_AUTHORIZATION ?? '') },
    });
    const rawUserAgent = opts.userAgent || ('ultrathink-decision-desk/' + CLIENT_VERSION);
    this.userAgent = requiredText(rawUserAgent, 'userAgent');
    this.fetchImpl = opts.fetch || globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 25000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0 || this.timeoutMs > 2147483647) {
      throw new RangeError('timeoutMs must be a positive integer up to 2147483647.');
    }
    this.actorsCacheTtlMs = opts.actorsCacheTtlMs ?? 0;
    if (!Number.isInteger(this.actorsCacheTtlMs) || this.actorsCacheTtlMs < 0 || this.actorsCacheTtlMs > 86_400_000) {
      throw new RangeError('actorsCacheTtlMs must be an integer between 0 and 86400000.');
    }
    this.toolsCacheTtlMs = opts.toolsCacheTtlMs ?? 0;
    if (!Number.isInteger(this.toolsCacheTtlMs) || this.toolsCacheTtlMs < 0 || this.toolsCacheTtlMs > 86_400_000) {
      throw new RangeError('toolsCacheTtlMs must be an integer between 0 and 86400000.');
    }
    this.maxRetries = opts.maxRetries ?? 0;
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0 || this.maxRetries > 3) {
      throw new RangeError('maxRetries must be an integer between 0 and 3.');
    }
    this.toolset = normalizeToolset(opts.toolset ?? env.ULTRATHINK_TOOLSET ?? '');
  }

  _headers(extra = {}, direct = false, resolvedBaseUrl = null, callPaymentAuthorization = '') {
    const baseUrl = resolvedBaseUrl ?? normalizeBaseUrl(this.baseUrl);
    const apiKey = normalizeCredential(this.apiKey, 'API key');
    const paymentSignature = normalizeCredential(this.paymentSignature, 'payment signature');
    const instancePaymentAuth = normalizePaymentAuthorization(this.paymentAuthorization);
    const perCallPaymentAuth = normalizePaymentAuthorization(callPaymentAuthorization);
    const userAgent = requiredText(this.userAgent, 'userAgent');
    const h = {
      accept: 'application/json',
      'user-agent': userAgent,
      ...extra,
    };
    const signed = Boolean(direct && paymentSignature);
    const hasInstanceMpp = Boolean(direct && instancePaymentAuth);
    const hasPerCallMpp = Boolean(direct && perCallPaymentAuth);
    const mppAuth = hasPerCallMpp ? perCallPaymentAuth : hasInstanceMpp ? instancePaymentAuth : '';
    const activeAuths = Number(Boolean(apiKey)) + Number(signed) + Number(hasInstanceMpp) + Number(hasPerCallMpp);
    if (activeAuths > 1) throw new Error('Choose either an API key, a payment signature, or a payment authorization.');
    if (mppAuth && Object.keys(extra).some(k => k.toLowerCase() === 'authorization')) {
      throw new Error('Conflicting Authorization header.');
    }
    if ((signed || mppAuth || apiKey) && new URL(baseUrl).protocol !== 'https:') {
      throw new Error('Configure an HTTPS gateway before sending authorization.');
    }
    if (apiKey) h['x-api-key'] = apiKey;
    if (signed) {
      if (this.#signatureUsed) throw new Error('Payment authorization already attempted. Check its status before creating another.');
      this.#signatureUsed = true;
      h['payment-signature'] = paymentSignature;
    }
    if (mppAuth) {
      if (!perCallPaymentAuth) {
        if (this.#paymentAuthUsed) throw new Error('Payment authorization already attempted. Check its status before creating another.');
        this.#paymentAuthUsed = true;
      }
      h['authorization'] = 'Payment ' + mppAuth;
    }
    return h;
  }

  async _get(path, params = {}, extraHeaders = {}, requestOptions = {}) {
    const reqOpts = normalizeOptionsObject(requestOptions, 'Provide request options as an object.');
    const extSignal = validateAbortSignal(reqOpts.signal);
    const baseUrl = normalizeBaseUrl(this.baseUrl);
    if (extSignal?.aborted) throw abortError('Gateway request aborted.');
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params ?? {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const url = `${baseUrl}${path}${qs.toString() ? `?${qs.toString()}` : ''}`;
    const headers = this._headers(extraHeaders, path.startsWith('/v1/x402/'), baseUrl, reqOpts.paymentAuthorization ?? '');
    const signature = headers['payment-signature'];
    const paymentAuth = headers['authorization'];
    const paid = Boolean(signature || paymentAuth);
    const timeoutMs = validateTimeoutMs(this.timeoutMs);
    const maxRetries = validateMaxRetries(this.maxRetries);
    const scope = createAbortScope(timeoutMs, extSignal);
    const deadline = Date.now() + timeoutMs;
    const retries = paid ? 0 : maxRetries;
    let retryBudgetSpentMs = 0;
    const t0 = performance.now();
    try {
      let res, text;
      for (let attempt = 0; ; attempt++) {
        try {
          res = await fetchStrict(this.fetchImpl, url, { headers, signal: scope.signal });
          if (attempt < retries && (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504)) {
            const remaining = Math.max(0, deadline - Date.now());
            const budgetLeft = Math.max(0, MAX_RETRY_BUDGET_MS - retryBudgetSpentMs);
            const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
            const delay = retryAfterMs !== null ? retryAfterMs : jitteredBackoffMs(attempt);
            if (delay < remaining - 20 && delay <= budgetLeft) {
              await res.body?.cancel?.().catch(() => {});
              retryBudgetSpentMs += delay;
              await sleepAbortable(delay, scope.signal);
              if (scope.signal.aborted) {
                throw extSignal?.aborted ? abortError('Gateway request aborted.') : new Error('Gateway request timed out.');
              }
              continue;
            }
          }
          text = await readBoundedText(res);
          break;
        } catch (err) {
          if (err?.code === 'RESPONSE_TOO_LARGE' || err?.code === 'REDIRECT_BLOCKED' || err?.code === 'INVALID_CONTENT_LENGTH') throw err;
          if (extSignal?.aborted) throw abortError('Gateway request aborted.');
          const remaining = Math.max(0, deadline - Date.now());
          const budgetLeft = Math.max(0, MAX_RETRY_BUDGET_MS - retryBudgetSpentMs);
          if (attempt < retries && !scope.signal.aborted && remaining > 20 && budgetLeft > 0) {
            const waitMs = Math.min(jitteredBackoffMs(attempt), remaining - 20, budgetLeft);
            retryBudgetSpentMs += waitMs;
            await sleepAbortable(waitMs, scope.signal);
            if (extSignal?.aborted) throw abortError('Gateway request aborted.');
            if (!scope.signal.aborted) continue;
          }
          throw new Error('Gateway request failed or timed out.');
        }
      }
      text = guardedText(text, headers);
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
      const payment = signature ? paymentResult(res, body, signature, 'x402')
        : paymentAuth ? paymentResult(res, body, paymentAuth, 'mpp')
        : res.status === 402 && !headers['x-api-key'] ? readQuote(body, res.headers, baseUrl + path) : null;
      // A signed or authorized payment call is successful only with a matching settlement receipt.
      // Do not return echoed provider details or unconfirmed data on a payment error.
      if (payment?.status === 'quote') payment.request = describeRequest(path, params);
      const failedPayment = paid && payment.status !== 'gateway_reported';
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
      if (paid) throw Object.assign(new Error(unknownPayment().message), { code: 'SETTLEMENT_UNKNOWN' });
      throw err;
    } finally {
      scope.cleanup();
    }
  }

  listActors(query = '', options = {}) {
    return listActors(this, query, this.#actorsCache, options);
  }

  async quote(product, value, options = {}) {
    const opts = normalizeOptionsObject(options, 'Unsupported quote option. Choose fields for the requested product.');
    const { signal, ...productOpts } = opts;
    validateAbortSignal(signal);
    const allowed = quoteFields.get(product);
    if (Object.keys(productOpts).some(k => allowed ? !allowed.includes(k) : !secKeys.has(k) || k === 'forcePaid')) {
      throw new TypeError('Unsupported quote option. Choose fields for the requested product.');
    }
    const baseUrl = normalizeBaseUrl(this.baseUrl);
    // A separate client keeps even ambient credentials off this request.
    const visitor = new UltrathinkClient({
      baseUrl, fetch: this.fetchImpl, timeoutMs: this.timeoutMs,
      apiKey: '', paymentSignature: '', paymentAuthorization: '', userAgent: this.userAgent, maxRetries: 0,
    });
    const full = { ...productOpts, forcePaid: true, ...(signal !== undefined ? { signal } : {}) };
    let reply;
    switch (product) {
      case 'equity-dd': reply = await visitor.equityDD(value, full); break;
      case 'insider-trades': reply = await visitor.insiderTrades(value, full); break;
      case 'prediction-edge': reply = await visitor.predictionEdge(value, full); break;
      case 'token-verdict': reply = await visitor.tokenVerdict(value, productOpts.chain, full); break;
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
    return Boolean(
      isAllowed &&
      !String(this.apiKey || '').trim() &&
      !String(this.paymentSignature || '').trim() &&
      !String(this.paymentAuthorization || '').trim(),
    );
  }

  async equityDD(ticker, options = {}) {
    const opts = normalizeOptionsObject(options, 'Use only limit, formType and transactionType as SEC filters.');
    const { paymentAuthorization, signal, ...secOpts } = opts;
    validateAbortSignal(signal);
    const callAuth = normalizePaymentAuthorization(paymentAuthorization);
    const params = secParams(ticker, secOpts, 8);
    const path = !opts.forcePaid && !callAuth && this._preferDemo(DEMO_ALLOWLISTS.tickers.has(params.ticker.replace(/-USD$/, '')))
      ? '/v1/demo/equity-dd'
      : '/v1/x402/equity-dd';
    return this._get(path, params, {}, { paymentAuthorization: callAuth, signal });
  }

  async insiderTrades(ticker, options = {}) {
    const opts = normalizeOptionsObject(options, 'Use only limit, formType and transactionType as SEC filters.');
    const { paymentAuthorization, signal, ...secOpts } = opts;
    validateAbortSignal(signal);
    const callAuth = normalizePaymentAuthorization(paymentAuthorization);
    return this._get('/v1/x402/insider-trades', secParams(ticker, secOpts, 10), {}, { paymentAuthorization: callAuth, signal });
  }

  async predictionEdge(query = '', options = {}) {
    const opts = normalizeOptionsObject(options, 'Provide prediction options as an object.');
    const { slug, marketId, market_id, forcePaid = false, paymentAuthorization, signal } = opts;
    validateAbortSignal(signal);
    const callAuth = normalizePaymentAuthorization(paymentAuthorization);
    if (marketId !== undefined && market_id !== undefined) {
      throw new TypeError('Supply marketId once, using a single spelling.');
    }
    const rawMarketId = marketId ?? market_id;
    const cleanSlug = slug !== undefined && slug !== '' ? requiredText(slug, 'market slug') : '';
    const cleanMarketId = rawMarketId !== undefined && rawMarketId !== '' ? requiredText(rawMarketId, 'market ID') : '';
    if (cleanSlug && cleanMarketId) {
      throw new TypeError('Specify only one of slug or marketId.');
    }
    const hasQuery = query !== undefined && query !== null && query !== '';
    const q = hasQuery ? requiredText(query, 'market topic') : '';
    if (!q && !cleanSlug && !cleanMarketId) {
      throw new TypeError('Provide a nonempty market topic, slug or marketId.');
    }
    const allowed = !cleanSlug && !cleanMarketId && DEMO_ALLOWLISTS.predictionQueries.has(q.toLowerCase());
    const path = !forcePaid && !callAuth && this._preferDemo(allowed)
      ? '/v1/demo/prediction-edge'
      : '/v1/x402/prediction-edge';
    const params = {};
    if (q) params.q = q;
    if (cleanSlug) params.slug = cleanSlug;
    if (cleanMarketId) params.market_id = cleanMarketId;
    return this._get(path, params, {}, { paymentAuthorization: callAuth, signal });
  }

  async tokenVerdict(address, chain = '', options = {}) {
    const { forcePaid = false, paymentAuthorization, signal } = normalizeOptionsObject(options, 'Provide token options as an object.');
    validateAbortSignal(signal);
    const callAuth = normalizePaymentAuthorization(paymentAuthorization);
    const addr = requiredText(address, 'token address');
    const evm = addr.startsWith('0x');
    const resolvedChain = chain ? requiredText(chain, 'chain').toLowerCase() : (evm ? 'base' : 'solana');
    const chains = evm ? ['base','8453','ethereum','eth','1','arbitrum','42161','polygon','137','bsc','56'] : ['sol','solana'];
    if (!chains.includes(resolvedChain) || !(evm ? /^0x[a-f0-9]{40}$/i : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/).test(addr)) {
      throw new TypeError('Provide a token address and matching supported chain.');
    }
    const allowed = (!evm || ['base','8453'].includes(resolvedChain)) &&
      DEMO_ALLOWLISTS.tokenAddresses.has(evm ? addr.toLowerCase() : addr);
    const path = !forcePaid && !callAuth && this._preferDemo(allowed)
      ? '/v1/demo/token-verdict'
      : '/v1/x402/token-verdict';
    return this._get(path, { address: addr, chain: resolvedChain }, {}, { paymentAuthorization: callAuth, signal });
  }

  async companyComplianceDD(company, options = {}) {
    const opts = normalizeOptionsObject(options, 'Provide company lookup options as an object.');
    const { country = '', domain = '', forcePaid = false, paymentAuthorization, signal } = opts;
    validateAbortSignal(signal);
    const callAuth = normalizePaymentAuthorization(paymentAuthorization);
    if (company !== undefined && company !== null && typeof company !== 'string') {
      throw new TypeError('Provide the company name as text.');
    }
    if (company && CONTROL_CHAR_RE.test(company)) {
      throw new TypeError('Company name must not contain control characters.');
    }
    if (country !== undefined && country !== null && typeof country !== 'string') {
      throw new TypeError('Provide the country code as text.');
    }
    if (country && CONTROL_CHAR_RE.test(country)) {
      throw new TypeError('Country code must not contain control characters.');
    }
    const c = (company || '').trim();
    const cc = (country || '').trim().toUpperCase();
    const vat = vatQuery(opts, cc);
    if (cc && !vat.vat_number && !REGISTRY_COUNTRIES.has(cc)) {
      throw new TypeError('Use registry country FR, PL, CZ, NO, BR or GLOBAL.');
    }
    const site = domain !== undefined && domain !== null && domain !== '' ? safeSite(domain) : '';
    if (!c && !site && !vat.vat_number) throw new TypeError('Provide a company, website or VAT number.');
    const allowed = !vat.vat_number && DEMO_ALLOWLISTS.companies.has(c.toLowerCase()) &&
      (!site || isDemoWebUrl(site, true));
    const path = !forcePaid && !callAuth && this._preferDemo(allowed)
      ? '/v1/demo/company-compliance-dd'
      : '/v1/x402/company-compliance-dd';
    return this._get(path, { company: c, country: cc, ...vat, domain: site }, {}, { paymentAuthorization: callAuth, signal });
  }

  async webExtract(url, options = {}) {
    const { maxChars = 12000, forcePaid = false, paymentAuthorization, signal } = normalizeOptionsObject(options, 'Provide web extract options as an object.');
    validateAbortSignal(signal);
    const callAuth = normalizePaymentAuthorization(paymentAuthorization);
    const u = safeSite(url);
    if (!Number.isInteger(maxChars) || maxChars < 500 || maxChars > 50000) {
      throw new RangeError('Use an integer maxChars from 500 through 50000.');
    }
    const path = !forcePaid && !callAuth && this._preferDemo(maxChars <= 12000 && isDemoWebUrl(u))
      ? '/v1/demo/web-extract'
      : '/v1/x402/web-extract';
    return this._get(path, { url: u, max_chars: maxChars }, {}, { paymentAuthorization: callAuth, signal });
  }

  async serverCard(options = {}) {
    const opts = normalizeOptionsObject(options, 'Provide serverCard options as an object.');
    const extSignal = validateAbortSignal(opts.signal);
    const baseUrl = normalizeBaseUrl(this.baseUrl);
    const userAgent = requiredText(this.userAgent, 'userAgent');
    const timeoutMs = validateTimeoutMs(this.timeoutMs);
    if (extSignal?.aborted) throw abortError('MCP server card request aborted.');
    const scope = createAbortScope(timeoutMs, extSignal);
    try {
      let res, text;
      try {
        ({ res, text } = await fetchBoundedText(this.fetchImpl, baseUrl + '/.well-known/mcp/server-card.json', {
          method: 'GET',
          headers: { accept: 'application/json', 'user-agent': userAgent },
          signal: scope.signal,
        }));
      } catch (err) {
        if (err?.code === 'RESPONSE_TOO_LARGE') throw new Error('MCP server card exceeded maximum size limit.');
        if (err?.code === 'REDIRECT_BLOCKED') throw new Error('MCP server card redirect blocked.');
        if (err?.code === 'INVALID_CONTENT_LENGTH') throw err;
        if (extSignal?.aborted) throw abortError('MCP server card request aborted.');
        throw new Error('MCP server card request failed or timed out.');
      }
      if (!res.ok || res.status !== 200 || res.headers.get('content-range')) {
        throw new Error('MCP server card discovery failed with HTTP ' + res.status + '.');
      }
      let card;
      try { card = JSON.parse(text); }
      catch { throw new Error('MCP server card returned invalid JSON.'); }
      if (!validRecord(card)) {
        throw new Error('MCP server card returned an invalid payload.');
      }
      return card;
    } finally {
      scope.cleanup();
    }
  }

  async mcpRequest(payload, options = {}) {
    const opts = normalizeOptionsObject(options, 'Provide MCP request options as an object.');
    const extSignal = validateAbortSignal(opts.signal);
    const baseUrl = normalizeBaseUrl(this.baseUrl);
    const endpointUrl = mcpEndpointUrl(baseUrl, this.toolset);
    const timeoutMs = validateTimeoutMs(this.timeoutMs);
    if (extSignal?.aborted) throw abortError('MCP request aborted.');
    const scope = createAbortScope(timeoutMs, extSignal);
    try {
      const headers = this._headers({
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      }, false, baseUrl);
      let res, text;
      try {
        ({ res, text } = await fetchBoundedText(this.fetchImpl, endpointUrl, {
          method: 'POST', headers, body: JSON.stringify(payload), signal: scope.signal,
        }));
      } catch (err) {
        if (err?.code === 'RESPONSE_TOO_LARGE') throw new Error('MCP response exceeded maximum size limit.');
        if (err?.code === 'REDIRECT_BLOCKED') throw new Error('MCP redirect blocked.');
        if (err?.code === 'INVALID_CONTENT_LENGTH') throw err;
        if (extSignal?.aborted) throw abortError('MCP request aborted.');
        throw new Error('MCP request failed or timed out.');
      }
      text = guardedText(text, headers);
      if (!res.ok) throw new Error('MCP request failed with HTTP ' + res.status + '.');
      if (res.status === 206 || res.headers.get('content-range')) throw new Error('MCP response was incomplete.');
      const isClientResponse = isJsonRpcResponseFrame(payload);
      if (!text.trim() && (payload?.id === undefined || (res.status === 202 && isClientResponse))) return null;
      const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      let message;
      if (contentType === 'text/event-stream') {
        message = parseSseJsonRpc(text, payload?.id);
        if (message === null && payload?.id === undefined) return null;
      } else {
        try { message = JSON.parse(text); }
        catch { throw new Error('MCP gateway returned an empty or invalid JSON response.'); }
      }
      if (!message || message.jsonrpc !== '2.0' || (payload?.id !== undefined && message.id !== payload.id) ||
          Object.hasOwn(message, 'method') ||
          Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error') ||
          ('error' in message && (!Number.isInteger(message.error?.code) || typeof message.error?.message !== 'string'))) {
        throw new Error('MCP gateway returned an invalid or mismatched response.');
      }
      return message;
    } finally {
      scope.cleanup();
    }
  }

  async listTools(options = {}) {
    const opts = normalizeOptionsObject(options, 'Provide listTools options as an object.');
    const extSignal = validateAbortSignal(opts.signal);
    if (extSignal?.aborted) throw abortError('MCP request aborted.');
    const ttl = validateCacheTtlMs(this.toolsCacheTtlMs, 'toolsCacheTtlMs');
    if (ttl > 0) {
      const baseUrl = normalizeBaseUrl(this.baseUrl);
      const endpointUrl = mcpEndpointUrl(baseUrl, this.toolset);
      const apiKey = normalizeCredential(this.apiKey, 'API key');
      if (apiKey && new URL(baseUrl).protocol !== 'https:') {
        throw new Error('Configure an HTTPS gateway before sending authorization.');
      }
      // Hash credentials into key material so plaintext API keys never live inside cache entries.
      const keyMaterial = endpointUrl + '\0' + sha256Hex(apiKey);
      const cached = this.#toolsCache.get(keyMaterial, {
        matchMeta: (meta) => meta?.fetchImpl === this.fetchImpl,
      });
      if (cached.hit) {
        return structuredClone(cached.payload);
      }
      const pending = this.#toolsInFlight;
      if (pending && pending.keyMaterial === keyMaterial && pending.fetchImpl === this.fetchImpl) {
        return structuredClone(await raceWithSignal(pending.promise, extSignal, 'MCP request aborted.'));
      }
      const fetchTools = async (sig) => {
        const resp = await this.mcpRequest(
          { jsonrpc: '2.0', id: ++this.#rpcSeq, method: 'tools/list', params: {} },
          sig ? { signal: sig } : {},
        );
        if (!validToolsList(resp?.result?.tools)) {
          throw new Error('MCP tool discovery failed.');
        }
        return resp.result.tools;
      };
      if (extSignal) {
        const tools = await fetchTools(extSignal);
        this.#toolsCache.set(keyMaterial, tools, ttl, { meta: { fetchImpl: this.fetchImpl } });
        return structuredClone(tools);
      }
      const run = fetchTools(null);
      const task = { keyMaterial, fetchImpl: this.fetchImpl, promise: run };
      this.#toolsInFlight = task;
      try {
        const tools = await run;
        this.#toolsCache.set(keyMaterial, tools, ttl, { meta: { fetchImpl: this.fetchImpl } });
        return structuredClone(tools);
      } finally {
        if (this.#toolsInFlight === task) this.#toolsInFlight = null;
      }
    }
    const resp = await this.mcpRequest(
      { jsonrpc: '2.0', id: ++this.#rpcSeq, method: 'tools/list', params: {} },
      extSignal ? { signal: extSignal } : {},
    );
    if (!validToolsList(resp?.result?.tools)) {
      throw new Error('MCP tool discovery failed.');
    }
    return resp.result.tools;
  }

  async listResources(options = {}) {
    const opts = normalizeOptionsObject(options, 'Provide listResources options as an object.');
    const extSignal = validateAbortSignal(opts.signal);
    const resp = await this.mcpRequest(
      { jsonrpc: '2.0', id: ++this.#rpcSeq, method: 'resources/list', params: {} },
      extSignal ? { signal: extSignal } : {},
    );
    if (!Array.isArray(resp?.result?.resources) ||
        resp.result.resources.some(r => !r || typeof r !== 'object' || typeof r.uri !== 'string' || !r.uri.trim())) {
      throw new Error('MCP resource discovery failed.');
    }
    return resp.result.resources;
  }

  async readResource(uri, options = {}) {
    const target = requiredText(uri, 'MCP resource URI');
    const opts = normalizeOptionsObject(options, 'Provide readResource options as an object.');
    const extSignal = validateAbortSignal(opts.signal);
    const resp = await this.mcpRequest(
      { jsonrpc: '2.0', id: ++this.#rpcSeq, method: 'resources/read', params: { uri: target } },
      extSignal ? { signal: extSignal } : {},
    );
    if (!Array.isArray(resp?.result?.contents) ||
        resp.result.contents.some(c => !c || typeof c !== 'object' || typeof c.uri !== 'string' || !c.uri.trim() ||
          (typeof c.text !== 'string' && typeof c.blob !== 'string'))) {
      throw new Error('MCP resource read failed.');
    }
    return resp.result.contents;
  }

  async callTool(name, args = {}, options = {}) {
    const toolName = requiredText(name, 'MCP tool name');
    const toolArgs = normalizeOptionsObject(args, 'Provide MCP tool arguments as an object.');
    const opts = normalizeOptionsObject(options, 'Provide callTool options as an object.');
    const extSignal = validateAbortSignal(opts.signal);
    return this.mcpRequest({
      jsonrpc: '2.0',
      id: ++this.#rpcSeq,
      method: 'tools/call',
      params: { name: toolName, arguments: toolArgs },
    }, extSignal ? { signal: extSignal } : {});
  }
}

const TOOL_SPECS = [
  {
    name: 'equity_due_diligence',
    description: 'SEC financial facts and insider activity. Check the reported period, balance-sheet period_end dates, and XBRL staleness flags.',
    input_schema: {
      type: 'object',
      properties: {
        ticker: { type: 'string', description: 'US public stock ticker or CIK' },
        limit: { type: 'integer', minimum: 1, maximum: 8, default: 5 },
        transaction_type: { type: 'string', description: 'Code P includes private purchases. Use a single code or label.' },
        form_type: { type: 'string', enum: ['4', '4/A', '5', '5/A'] },
      },
      additionalProperties: false,
      required: ['ticker'],
    },
  },
  {
    name: 'insider_trades',
    description: 'SEC Form 4/5 insider transaction clusters and open-market/private buys for a US ticker or CIK.',
    input_schema: {
      type: 'object',
      properties: {
        ticker: { type: 'string', description: 'US public stock ticker or CIK' },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 10 },
        transaction_type: { type: 'string', description: 'Code P includes private purchases. Use a single code or label.' },
        form_type: { type: 'string', enum: ['4', '4/A', '5', '5/A'] },
      },
      additionalProperties: false,
      required: ['ticker'],
    },
  },
  {
    name: 'prediction_market_edge',
    description: 'One Polymarket market with order-book depth, slippage estimates and a possible indicative Kalshi comparison. Settlement terms are unverified.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Topic query (e.g. bitcoin, ethereum, fed, ai)' },
        slug: { type: 'string', description: 'Exact Polymarket market or event slug (do not combine with market_id).' },
        market_id: { type: 'string', description: 'Exact Polymarket Gamma market ID (do not combine with slug).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'token_safety_verdict',
    description: 'Token market and risk indicators from available sources. Review coverage and risk flags.',
    input_schema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Token mint or 0x contract address' },
        chain: { type: 'string', enum: ['solana', 'base', 'ethereum', 'arbitrum', 'polygon', 'bsc'], description: 'Chain name: solana, base, ethereum, arbitrum, polygon, bsc' },
      },
      additionalProperties: false,
      required: ['address'],
    },
  },
  {
    name: 'company_compliance_dd',
    description: 'Company registry search or EU VAT validation, with optional website checks. Review source coverage before using results.',
    input_schema: {
      type: 'object',
      properties: {
        company: { type: 'string', description: 'Company name (e.g. Mistral, SAP)' },
        country: { type: 'string', enum: ['FR', 'PL', 'CZ', 'NO', 'BR', 'GLOBAL'], description: 'Registry lookup in FR, PL, CZ, NO, BR or GLOBAL.' },
        vat_country: { type: 'string', description: 'Two-letter issuing country for VIES.' },
        vat_number: { type: 'string', description: 'VAT number for VIES lookup on the full route.' },
        domain: { type: 'string', description: 'Optional public website URL.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'web_extract_markdown',
    description: 'Fast clean HTML-to-Markdown extraction with OpenGraph metadata, H1-H3 outline, and token estimate.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public https:// URL to extract' },
        max_chars: { type: 'integer', minimum: 500, maximum: 50000, default: 12000 },
      },
      additionalProperties: false,
      required: ['url'],
    },
  },
];

function createToolExecutor(client) {
  return async function execute(name, args = {}) {
    const a = normalizeOptionsObject(args, 'Provide tool arguments as an object.');
    switch (name) {
      case 'equity_due_diligence': {
        const { ticker, forcePaid: _ignored, paymentAuthorization: _ignoredAuth, signal: _ignoredSignal, ...filters } = a;
        return client.equityDD(ticker, filters);
      }
      case 'insider_trades': {
        const { ticker, forcePaid: _ignored, paymentAuthorization: _ignoredAuth, signal: _ignoredSignal, ...filters } = a;
        return client.insiderTrades(ticker, filters);
      }
      case 'prediction_market_edge': {
        const opts = {};
        if (a.slug !== undefined) opts.slug = a.slug;
        if (a.marketId !== undefined) opts.marketId = a.marketId;
        if (a.market_id !== undefined) opts.market_id = a.market_id;
        return client.predictionEdge(a.query ?? '', opts);
      }
      case 'token_safety_verdict':
        return client.tokenVerdict(a.address, a.chain);
      case 'company_compliance_dd': {
        if (a.company !== undefined && a.q !== undefined && a.company !== a.q) {
          throw new TypeError('Supply a single company name using company or q.');
        }
        if (a.domain !== undefined && a.url !== undefined && a.domain !== a.url) {
          throw new TypeError('Supply a single website URL using domain or url.');
        }
        if (a.vat_country !== undefined && a.vatCountry !== undefined && a.vat_country !== a.vatCountry) {
          throw new TypeError('Supply a single VAT country using vat_country or vatCountry.');
        }
        if (a.vat_number !== undefined && a.vatNumber !== undefined && a.vat_number !== a.vatNumber) {
          throw new TypeError('Supply a single VAT number using vat_number or vatNumber.');
        }
        return client.companyComplianceDD(a.company ?? a.q ?? '', {
          country: a.country,
          domain: a.domain ?? a.url,
          vatCountry: a.vat_country ?? a.vatCountry,
          vatNumber: a.vat_number ?? a.vatNumber,
          vat: a.vat,
        });
      }
      case 'web_extract_markdown':
        if (a.max_chars !== undefined && a.maxChars !== undefined && a.max_chars !== a.maxChars) {
          throw new TypeError('Supply a single character limit using max_chars or maxChars.');
        }
        return client.webExtract(a.url, { maxChars: a.max_chars ?? a.maxChars });
      default:
        throw new Error(`Unknown Ultrathink tool: ${name}`);
    }
  };
}

export function createOpenAITools(client = new UltrathinkClient()) {
  const tools = TOOL_SPECS.map(({ name, description, input_schema }) => ({
    type: 'function',
    function: { name, description, parameters: structuredClone(input_schema) },
  }));
  return { tools, execute: createToolExecutor(client) };
}

export function createAnthropicTools(client = new UltrathinkClient()) {
  const tools = TOOL_SPECS.map(({ name, description, input_schema }) => ({
    name,
    description,
    input_schema: structuredClone(input_schema),
  }));
  return { tools, execute: createToolExecutor(client) };
}
