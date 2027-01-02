/** Parse public x402 v2 & Tempo MPP offers and gateway receipts. Never return a raw payment header. */
import { hasRepeatedJsonKeys } from './result-json.mjs';

const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const TEMPO = 'eip155:4217';
const TEMPO_CHAIN_ID = 4217;
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SOL_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TEMPO_USDC_E = '0x20c000000000000000000000b9537d11c60e8b50';
const warning = 'Payment outcome unknown. Check the transaction with your payment provider before retrying.';

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function unknownPayment() {
  return { status: 'unknown', message: warning };
}

function publicExtra(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const clean = {};
  for (const k of Object.keys(raw).sort()) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const v = raw[k];
    if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') {
      clean[k] = v;
    }
  }
  return Object.keys(clean).length ? clean : undefined;
}

function formatAtomicUsdc(amount) {
  const digits = amount.padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '').padEnd(2, '0');
  return digits.slice(0, -6) + '.' + fraction;
}

function offer(row) {
  if (!row || row.scheme !== 'exact' || typeof row.amount !== 'string' ||
      !/^[1-9]\d{0,17}$/.test(row.amount) || typeof row.payTo !== 'string') return null;
  const base = row.network === BASE && row.asset?.toLowerCase?.() === BASE_USDC &&
    /^0x[0-9a-f]{40}$/i.test(row.payTo);
  const sol = row.network === SOLANA && row.asset === SOL_USDC && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.payTo);
  if (!base && !sol) return null;
  const extra = publicExtra(row.extra);
  return {
    network: row.network, asset: row.asset, payTo: row.payTo, amountAtomic: row.amount,
    amountUsdc: formatAtomicUsdc(row.amount),
    ...(extra ? { extra } : {}),
  };
}

const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const PAYMENT_PARAM_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const CHALLENGE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const MAX_MPP_OPAQUE_LEN = 4096;
const MAX_MPP_REQUEST_LEN = 8192;

function b64uSextet(code) {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 45) return 62;
  if (code === 95) return 63;
  return -1;
}

/** Validate strict canonical RFC 4648 §5 base64url (aligned padding, len%4 !== 1, zero trailing bits). */
export function isValidBase64UrlToken(v, maxLen = MAX_MPP_OPAQUE_LEN) {
  if (typeof v !== 'string' || !v || v.length > maxLen) return false;
  if (!BASE64URL_RE.test(v)) return false;
  const pad = v.endsWith('==') ? 2 : (v.endsWith('=') ? 1 : 0);
  if (pad > 0 && v.length % 4 !== 0) return false;
  const dataLen = v.length - pad;
  const rem = dataLen % 4;
  if (rem === 1) return false;
  if (rem === 0) return true;
  const last = b64uSextet(v.charCodeAt(dataLen - 1));
  return rem === 2 ? (last & 0x0f) === 0 : (last & 0x03) === 0;
}

function hasOnlySafeValues(value, depth = 0) {
  if (depth > 8) return false;
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!hasOnlySafeValues(value[i], depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const k of Object.keys(value)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') return false;
    if (!hasOnlySafeValues(value[k], depth + 1)) return false;
  }
  return true;
}

function isSafePlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && hasOnlySafeValues(value, 0);
}

function isValidMppChargeRequest(req, allowTopLevelChainId = false) {
  if (!isSafePlainObject(req)) return false;
  if (!Object.hasOwn(req, 'amount') || typeof req.amount !== 'string' || !/^[1-9]\d{0,17}$/.test(req.amount)) return false;
  if (!Object.hasOwn(req, 'currency') || typeof req.currency !== 'string' || req.currency.toLowerCase() !== TEMPO_USDC_E) return false;
  if (!Object.hasOwn(req, 'recipient') || typeof req.recipient !== 'string' || !/^0x[0-9a-f]{40}$/i.test(req.recipient)) return false;
  const hasMethodDetails = Object.hasOwn(req, 'methodDetails') && req.methodDetails !== undefined;
  const hasTopChainId = Object.hasOwn(req, 'chainId') && req.chainId !== undefined;
  if (hasMethodDetails) {
    if (!isSafePlainObject(req.methodDetails) || !Object.hasOwn(req.methodDetails, 'chainId') || req.methodDetails.chainId !== TEMPO_CHAIN_ID) {
      return false;
    }
    if (hasTopChainId && req.chainId !== TEMPO_CHAIN_ID) return false;
    return true;
  }
  return allowTopLevelChainId && hasTopChainId && req.chainId === TEMPO_CHAIN_ID;
}

function parseValidIsoMs(v) {
  if (typeof v !== 'string') return NaN;
  const m = ISO_UTC_RE.exec(v);
  if (!m) return NaN;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const hh = Number(m[4]), mm = Number(m[5]), ss = Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return NaN;
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) return NaN;
  return Date.parse(v);
}

function isValidIsoTimestamp(v) {
  return Number.isFinite(parseValidIsoMs(v));
}

function decodeStrictJson(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 32768) return null;
  const raw = encoded.trim();
  if (!raw) return null;
  const hasStd = raw.includes('+') || raw.includes('/');
  const hasUrl = raw.includes('-') || raw.includes('_');
  if (hasStd && hasUrl) return null;
  const norm = hasUrl ? raw.replace(/-/g, '+').replace(/_/g, '/') : raw;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(norm)) return null;
  if (norm.includes('=') && norm.length % 4 !== 0) return null;
  const rem = norm.length % 4;
  if (rem === 1) return null;
  const padded = rem ? norm + '='.repeat(4 - rem) : norm;
  try {
    const bin = atob(padded);
    if (btoa(bin) !== padded) return null;
    const len = bin.length;
    let hasNonAscii = false;
    for (let i = 0; i < len; i++) {
      if (bin.charCodeAt(i) > 0x7f) { hasNonAscii = true; break; }
    }
    let text = bin;
    if (hasNonAscii) {
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
      text = UTF8_FATAL.decode(bytes);
    }
    const parsed = JSON.parse(text);
    if (hasRepeatedJsonKeys(text)) return null;
    return parsed;
  } catch { return null; }
}

function isOws(c) {
  return c === 32 || c === 9;
}

function isTchar(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) ||
    c === 33 || c === 35 || c === 36 || c === 37 || c === 38 || c === 39 ||
    c === 42 || c === 43 || c === 45 || c === 46 || c === 94 || c === 95 ||
    c === 96 || c === 124 || c === 126;
}

function isToken68Base(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) ||
    c === 45 || c === 46 || c === 95 || c === 126 || c === 43 || c === 47;
}

/**
 * Single-pass O(n) RFC 9110 §11.6.1 multi-challenge WWW-Authenticate parser.
 * Locates the unique Payment challenge cleanly while rejecting duplicate Payment challenges,
 * malformed syntax, invalid quoted-pairs, and unbounded parameter counts.
 */
function parseWwwAuthenticatePaymentParams(headerValue) {
  const len = headerValue.length;
  let pos = 0;

  function skipOws() {
    while (pos < len && isOws(headerValue.charCodeAt(pos))) pos++;
  }

  function readToken() {
    const start = pos;
    while (pos < len && isTchar(headerValue.charCodeAt(pos))) pos++;
    return headerValue.slice(start, pos);
  }

  function readQuotedString(strictPaymentEscapes) {
    if (pos >= len || headerValue.charCodeAt(pos) !== 34) return null;
    pos++;
    let out = '';
    let segStart = pos;
    while (pos < len) {
      const c = headerValue.charCodeAt(pos);
      if (c === 34) {
        const val = segStart === pos ? out : out + headerValue.slice(segStart, pos);
        pos++;
        return val;
      }
      if (c === 92) {
        if (pos + 1 >= len) return null;
        const next = headerValue.charCodeAt(pos + 1);
        if (strictPaymentEscapes && next !== 34 && next !== 92) return null;
        out += headerValue.slice(segStart, pos) + String.fromCharCode(next);
        pos += 2;
        segStart = pos;
        continue;
      }
      pos++;
    }
    return null;
  }

  function tryReadToken68() {
    let i = pos;
    while (i < len && isToken68Base(headerValue.charCodeAt(i))) i++;
    if (i === pos) return false;
    while (i < len && headerValue.charCodeAt(i) === 61) i++;
    let j = i;
    while (j < len && isOws(headerValue.charCodeAt(j))) j++;
    if (j === len || headerValue.charCodeAt(j) === 44) {
      pos = i;
      return true;
    }
    return false;
  }

  let paymentParams = null;
  let paymentCount = 0;
  let challengeCount = 0;
  let totalParams = 0;

  skipOws();
  if (pos >= len) return null;

  let currentScheme = null;
  let currentPaymentParamCount = 0;
  let expectNewChallenge = true;

  function parseAuthParam(name, hadWsBeforeEq) {
    if (currentScheme === 'payment') {
      if (hadWsBeforeEq || !PAYMENT_PARAM_NAME_RE.test(name)) return false;
      pos++; // '='
      if (pos >= len || headerValue.charCodeAt(pos) !== 34) return false;
      const val = readQuotedString(true);
      if (val === null) return false;
      const key = name.toLowerCase();
      if (key in paymentParams || key === '__proto__' || key === 'constructor' || key === 'prototype') return false;
      paymentParams[key] = val;
      currentPaymentParamCount++;
      if (currentPaymentParamCount > 32) return false;
    } else {
      pos++; // '='
      skipOws();
      if (pos >= len) return false;
      if (headerValue.charCodeAt(pos) === 34) {
        if (readQuotedString(false) === null) return false;
      } else {
        if (!readToken()) return false;
      }
      totalParams++;
      if (totalParams > 128) return false;
    }
    return true;
  }

  function startChallenge(scheme, hadWsAfterScheme) {
    challengeCount++;
    if (challengeCount > 16) return false;
    currentScheme = scheme.toLowerCase();
    if (currentScheme === 'payment') {
      paymentCount++;
      if (paymentCount > 1) return false;
      paymentParams = Object.create(null);
      currentPaymentParamCount = 0;
    }
    if (pos >= len) {
      expectNewChallenge = true;
      return true;
    }
    if (headerValue.charCodeAt(pos) === 44) {
      pos++;
      skipOws();
      if (pos >= len) return false;
      expectNewChallenge = true;
      return true;
    }
    if (!hadWsAfterScheme) return false;
    if (currentScheme !== 'payment' && tryReadToken68()) {
      skipOws();
      if (pos >= len) {
        expectNewChallenge = true;
        return true;
      }
      if (headerValue.charCodeAt(pos) !== 44) return false;
      pos++;
      skipOws();
      if (pos >= len) return false;
      expectNewChallenge = true;
      return true;
    }
    const paramName = readToken();
    if (!paramName) return false;
    const afterName = pos;
    skipOws();
    if (pos >= len || headerValue.charCodeAt(pos) !== 61) return false;
    if (!parseAuthParam(paramName, pos > afterName)) return false;
    skipOws();
    if (pos >= len) {
      expectNewChallenge = false;
      return true;
    }
    if (headerValue.charCodeAt(pos) !== 44) return false;
    pos++;
    skipOws();
    if (pos >= len) return false;
    expectNewChallenge = false;
    return true;
  }

  while (pos < len) {
    const tok = readToken();
    if (!tok) return null;
    const afterTok = pos;
    skipOws();
    const hadWs = pos > afterTok;

    if (expectNewChallenge) {
      if (!startChallenge(tok, hadWs)) return null;
      continue;
    }

    if (pos < len && headerValue.charCodeAt(pos) === 61) {
      if (!parseAuthParam(tok, hadWs)) return null;
      skipOws();
      if (pos >= len) break;
      if (headerValue.charCodeAt(pos) !== 44) return null;
      pos++;
      skipOws();
      if (pos >= len) return null;
    } else {
      if (!startChallenge(tok, hadWs)) return null;
    }
  }

  if (paymentCount !== 1 || currentPaymentParamCount === 0) return null;
  return paymentParams;
}

export function parseMppChallenge(headerValue, endpoint, expectedAmountAtomic = null, nowMs = Date.now()) {
  if (typeof headerValue !== 'string' || headerValue.length > 16384 || typeof endpoint !== 'string') return null;
  for (let i = 0; i < headerValue.length; i++) {
    const c = headerValue.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09) || c === 0x7f) return null;
  }
  let expectedHost;
  try { expectedHost = new URL(endpoint).hostname.toLowerCase(); } catch { return null; }
  const params = parseWwwAuthenticatePaymentParams(headerValue);
  if (!params) return null;
  if (params.method !== 'tempo' || params.intent !== 'charge') return null;
  if (!params.realm || params.realm.toLowerCase() !== expectedHost) return null;
  if (!params.id || !CHALLENGE_ID_RE.test(params.id)) return null;
  if (params.expires !== undefined) {
    const expiresMs = parseValidIsoMs(params.expires);
    if (!Number.isFinite(expiresMs) || !Number.isFinite(nowMs) || expiresMs <= nowMs) return null;
  }
  // Enforce explicit bounded canonical base64url on opaque (<= 4096) and request (<= 8192).
  if (params.opaque !== undefined && !isValidBase64UrlToken(params.opaque, MAX_MPP_OPAQUE_LEN)) return null;
  if (!isValidBase64UrlToken(params.request, MAX_MPP_REQUEST_LEN)) return null;
  const req = decodeStrictJson(params.request);
  if (!isValidMppChargeRequest(req, false)) return null;
  if (expectedAmountAtomic && req.amount !== expectedAmountAtomic) return null;
  return {
    protocol: 'mpp',
    method: 'tempo',
    intent: 'charge',
    chainId: TEMPO_CHAIN_ID,
    network: TEMPO,
    asset: req.currency,
    payTo: req.recipient,
    amountAtomic: req.amount,
    amountUsdc: formatAtomicUsdc(req.amount),
    realm: params.realm,
    challengeId: params.id,
    request: params.request,
    ...(params.opaque ? { opaque: params.opaque } : {}),
    ...(params.description ? { description: params.description } : {}),
    ...(params.expires ? { expires: params.expires } : {}),
  };
}

function extraEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (k !== kb[i] || a[k] !== b[k]) return false;
  }
  return true;
}

function offersEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x.network !== y.network || x.asset !== y.asset || x.payTo !== y.payTo ||
        x.amountAtomic !== y.amountAtomic || !extraEqual(x.extra, y.extra)) {
      return false;
    }
  }
  return true;
}

function publicOffers(body, endpoint) {
  if (body?.x402Version !== 2 || body.resource?.url !== endpoint ||
      body.invalidReason != null || (body.error && body.error !== 'Payment Required') ||
      !Array.isArray(body.accepts) || !body.accepts.length || body.accepts.length > 8) return null;
  const accepts = body.accepts;
  const n = accepts.length;
  const offers = [];
  let firstAmount = null;
  for (let i = 0; i < n; i++) {
    const o = offer(accepts[i]);
    if (!o) return null;
    if (i === 0) firstAmount = o.amountAtomic;
    else if (o.amountAtomic !== firstAmount) return null;
    for (let j = 0; j < i; j++) {
      if (offers[j].network === o.network) return null;
    }
    offers.push(o);
  }
  return offers;
}

export function readQuote(body, headers, endpoint, nowMs = Date.now()) {
  const offers = publicOffers(body, endpoint);
  // An offer without v2 payment terms in the response header cannot be used
  // by a standard x402 client. Do not present a body-only example as a quote.
  if (!offers) return null;
  const primary = headers.get('payment-required');
  if (!primary) return null;
  if (!offersEqual(publicOffers(decodeStrictJson(primary), endpoint), offers)) return null;
  const legacy = headers.get('x-payment-required');
  if (legacy !== null && legacy !== primary &&
      !offersEqual(publicOffers(decodeStrictJson(legacy), endpoint), offers)) {
    return null;
  }
  const mppOffer = parseMppChallenge(headers.get('www-authenticate'), endpoint, offers[0].amountAtomic, nowMs);
  return mppOffer ? { status: 'quote', offers, mppOffers: [mppOffer] } : { status: 'quote', offers };
}

function atomic(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return (whole + fraction.padEnd(6, '0')).replace(/^0+/, '');
}

function decodeMppReceipt(response, credential) {
  if (!response || typeof response !== 'object' || typeof response.headers?.get !== 'function') return unknownPayment();
  const mppHeader = response.headers.get('payment-receipt');
  if (typeof mppHeader !== 'string' || !mppHeader.trim()) return unknownPayment();
  if (response.headers.get('payment-response') !== null || response.headers.get('x-payment-response') !== null) {
    return unknownPayment();
  }
  const receipt = decodeStrictJson(mppHeader);
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return unknownPayment();
  if (receipt.status !== 'success' || receipt.method !== 'tempo') return unknownPayment();
  const ref = receipt.reference;
  if (typeof ref !== 'string' || !/^0x[0-9a-f]{64}$/i.test(ref)) return unknownPayment();
  if (receipt.timestamp !== undefined && !isValidIsoTimestamp(receipt.timestamp)) {
    return unknownPayment();
  }
  if (receipt.challengeId !== undefined && (typeof receipt.challengeId !== 'string' || !CHALLENGE_ID_RE.test(receipt.challengeId))) return unknownPayment();
  if (receipt.id !== undefined && (typeof receipt.id !== 'string' || !CHALLENGE_ID_RE.test(receipt.id))) return unknownPayment();
  if (receipt.challengeId !== undefined && receipt.id !== undefined && receipt.challengeId !== receipt.id) {
    return unknownPayment();
  }
  const receiptCid = receipt.challengeId ?? receipt.id;
  let amountUsdc;
  if (typeof credential === 'string' && credential.trim()) {
    const rawToken = credential.trim().replace(/^Payment\s+/i, '');
    const cred = decodeStrictJson(rawToken);
    if (!cred || typeof cred !== 'object' || Array.isArray(cred)) return unknownPayment();
    if (!cred.challenge || typeof cred.challenge !== 'object' || Array.isArray(cred.challenge)) return unknownPayment();
    if (cred.challenge.method !== 'tempo' || cred.challenge.intent !== 'charge') return unknownPayment();
    if (typeof cred.challenge.id !== 'string' || !CHALLENGE_ID_RE.test(cred.challenge.id)) return unknownPayment();
    if (receiptCid !== undefined && cred.challenge.id !== receiptCid) {
      return unknownPayment();
    }
    if (cred.challenge.request !== undefined) {
      const rawReq = cred.challenge.request;
      let req;
      if (typeof rawReq === 'string') {
        if (!isValidBase64UrlToken(rawReq, MAX_MPP_REQUEST_LEN)) return unknownPayment();
        req = decodeStrictJson(rawReq);
      } else if (isSafePlainObject(rawReq)) {
        req = rawReq;
      } else {
        return unknownPayment();
      }
      if (!isValidMppChargeRequest(req, true)) {
        return unknownPayment();
      }
      amountUsdc = formatAtomicUsdc(req.amount);
    }
    if (!cred.payload || typeof cred.payload !== 'object' || Array.isArray(cred.payload)) return unknownPayment();
    if (cred.payload.type === 'hash') {
      if (typeof cred.payload.hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(cred.payload.hash) ||
          cred.payload.hash.toLowerCase() !== ref.toLowerCase()) {
        return unknownPayment();
      }
    } else if (cred.payload.type === 'transaction') {
      if (typeof cred.payload.signature !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(cred.payload.signature)) {
        return unknownPayment();
      }
    } else {
      return unknownPayment();
    }
  }
  return {
    status: 'gateway_reported',
    protocol: 'mpp',
    method: 'tempo',
    settled: true,
    network: TEMPO,
    reference: ref,
    txHash: ref,
    transaction: ref,
    ...(amountUsdc ? { amountUsdc } : {}),
    ...(receipt.timestamp ? { timestamp: receipt.timestamp } : {}),
  };
}

export function paymentResult(response, body, signature, protocol = null) {
  if (!response || typeof response !== 'object') return unknownPayment();
  if (body?.code === 'SETTLEMENT_UNKNOWN' || body?.charged === null || body?.settled === null) return unknownPayment();
  if (!response.ok) {
    if (response.status === 402) {
      const message = typeof body?.error === 'string' ? body.error : '';
      const step = message.startsWith('Payment settlement failed') || message.startsWith('MPP settlement failed') ? 'Settlement failed.'
        : message.startsWith('Payment verification rejected') ? 'Payment verification was rejected.'
        : message.startsWith('Invalid payment header') ? 'Invalid x402 payment authorization.'
        : message.startsWith('Invalid MPP credential') ? 'Invalid MPP payment authorization.'
        : 'The gateway did not accept this payment authorization.';
      return { status: 'rejected', message: step + ' Check the payment before authorizing another request.' };
    }
    if (body?.charged === false && body?.settled === false) {
      return { status: 'not_settled', message: 'The gateway reports that this request was not settled.' };
    }
    return unknownPayment();
  }
  if (response.status !== 200 || body?.charged === false || body?.settled === false) {
    return unknownPayment();
  }
  if (typeof response.headers?.get !== 'function') return unknownPayment();
  if (protocol === 'mpp') {
    return decodeMppReceipt(response, signature);
  }
  if (protocol !== 'x402' && typeof signature === 'string' && /^\s*Payment\s+/i.test(signature)) {
    return decodeMppReceipt(response, signature);
  }
  const primary = response.headers.get('payment-response');
  const legacy = response.headers.get('x-payment-response');
  const mppHeader = response.headers.get('payment-receipt');
  const request = decodeStrictJson(signature);
  const isX402Request = request?.x402Version === 2;
  const looksLikeX402 = request !== null && typeof request === 'object' && !Array.isArray(request) &&
    (request.x402Version !== undefined || request.accepted !== undefined);
  if (protocol !== 'x402' && mppHeader !== null && primary === null && legacy === null && !looksLikeX402) {
    return decodeMppReceipt(response, signature);
  }
  const receipt = decodeStrictJson(primary ?? legacy);
  const accepted = offer(request?.accepted);
  const tx = receipt?.transaction;
  if (mppHeader !== null || (primary !== null && legacy !== null && primary !== legacy) || !isX402Request || !accepted ||
      receipt?.success !== true || receipt.network !== accepted.network ||
      atomic(receipt.amount_usdc) !== accepted.amountAtomic || typeof tx !== 'string' ||
      !(accepted.network === BASE ? /^0x[0-9a-f]{64}$/i : /^[1-9A-HJ-NP-Za-km-z]{64,88}$/).test(tx)) {
    return unknownPayment();
  }
  return {
    status: 'gateway_reported',
    protocol: 'x402',
    settled: true,
    network: accepted.network,
    transaction: tx,
    txHash: tx,
    reference: tx,
    amountUsdc: accepted.amountUsdc,
  };
}
