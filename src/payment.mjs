/** Parse public x402 v2 & Tempo MPP offers and gateway receipts. Never return a raw payment header. */
const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const TEMPO = 'eip155:4217';
const TEMPO_CHAIN_ID = 4217;
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SOL_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TEMPO_USDC_E = '0x20c000000000000000000000b9537d11c60e8b50';
const warning = 'Payment outcome unknown. Check the transaction with your payment provider before retrying.';

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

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
const AUTH_PARAM_STICKY_RE = /([a-zA-Z][a-zA-Z0-9_-]*)="((?:\\["\\]|[^"\\])*)"/y;

function isValidIsoTimestamp(v) {
  if (typeof v !== 'string') return false;
  const m = ISO_UTC_RE.exec(v);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const hh = Number(m[4]), mm = Number(m[5]), ss = Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return false;
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) return false;
  return Number.isFinite(Date.parse(v));
}

function hasRepeatedJsonKeys(raw) {
  const stack = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '{') stack.push({ keys: new Set(), expectKey: true });
    else if (ch === '}') stack.pop();
    else if (ch === '[') stack.push({ keys: null, expectKey: false });
    else if (ch === ']') stack.pop();
    else if (ch === '"') {
      const start = i;
      for (i++; i < raw.length; i++) {
        if (raw[i] === '\\') i++;
        else if (raw[i] === '"') break;
      }
      const top = stack[stack.length - 1];
      if (top?.keys && top.expectKey) {
        let key;
        try { key = JSON.parse(raw.slice(start, i + 1)); } catch { return true; }
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.expectKey = false;
      }
    } else if (ch === ',' && stack[stack.length - 1]?.keys) {
      stack[stack.length - 1].expectKey = true;
    }
  }
  return false;
}

function decodeStrictJson(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 32768) return null;
  const raw = encoded.trim();
  if (!raw) return null;
  if (/[+/]/.test(raw) && /[-_]/.test(raw)) return null;
  const norm = raw.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(norm)) return null;
  if (norm.includes('=') && norm.length % 4 !== 0) return null;
  const rem = norm.length % 4;
  if (rem === 1) return null;
  const padded = rem ? norm + '='.repeat(4 - rem) : norm;
  try {
    const bin = atob(padded);
    if (btoa(bin) !== padded) return null;
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    const text = UTF8_FATAL.decode(bytes);
    const parsed = JSON.parse(text);
    if (hasRepeatedJsonKeys(text)) return null;
    return parsed;
  } catch { return null; }
}

export function parseMppChallenge(headerValue, endpoint, expectedAmountAtomic = null) {
  if (typeof headerValue !== 'string' || headerValue.length > 16384 || typeof endpoint !== 'string') return null;
  for (let i = 0; i < headerValue.length; i++) {
    const c = headerValue.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09) || c === 0x7f) return null;
  }
  const trimmed = headerValue.trim();
  if (!/^Payment\s+/i.test(trimmed)) return null;
  let expectedHost;
  try { expectedHost = new URL(endpoint).hostname.toLowerCase(); } catch { return null; }
  const params = Object.create(null);
  const rest = trimmed.replace(/^Payment\s+/i, '');
  const len = rest.length;
  let pos = 0;
  let count = 0;
  while (pos < len) {
    while (pos < len && (rest.charCodeAt(pos) === 32 || rest.charCodeAt(pos) === 9)) pos++;
    if (count > 0) {
      if (rest.charCodeAt(pos) !== 44) return null; // ','
      pos++;
      while (pos < len && (rest.charCodeAt(pos) === 32 || rest.charCodeAt(pos) === 9)) pos++;
    }
    AUTH_PARAM_STICKY_RE.lastIndex = pos;
    const m = AUTH_PARAM_STICKY_RE.exec(rest);
    if (!m) return null;
    const key = m[1].toLowerCase();
    if (key in params || key === '__proto__' || key === 'constructor' || key === 'prototype') return null;
    params[key] = m[2].replace(/\\([\\"])/g, '$1');
    pos = AUTH_PARAM_STICKY_RE.lastIndex;
    count++;
    if (count > 32) return null;
  }
  if (count === 0) return null;
  if (params.method !== 'tempo' || params.intent !== 'charge') return null;
  if (!params.realm || params.realm.toLowerCase() !== expectedHost) return null;
  if (!params.id || !/^[A-Za-z0-9_-]{16,128}$/.test(params.id)) return null;
  if (params.expires && !isValidIsoTimestamp(params.expires)) return null;
  const req = decodeStrictJson(params.request);
  if (!req || typeof req !== 'object' || Array.isArray(req)) return null;
  if (typeof req.amount !== 'string' || !/^[1-9]\d{0,17}$/.test(req.amount)) return null;
  if (expectedAmountAtomic && req.amount !== expectedAmountAtomic) return null;
  if (typeof req.currency !== 'string' || req.currency.toLowerCase() !== TEMPO_USDC_E) return null;
  if (typeof req.recipient !== 'string' || !/^0x[0-9a-f]{40}$/i.test(req.recipient)) return null;
  if (req.methodDetails?.chainId !== TEMPO_CHAIN_ID) return null;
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
    ...(params.description ? { description: params.description } : {}),
    ...(params.expires ? { expires: params.expires } : {}),
  };
}

function publicOffers(body, endpoint) {
  if (body?.x402Version !== 2 || body.resource?.url !== endpoint ||
      body.invalidReason != null || (body.error && body.error !== 'Payment Required') ||
      !Array.isArray(body.accepts) || !body.accepts.length || body.accepts.length > 8) return null;
  const offers = body.accepts.map(offer);
  if (offers.includes(null) || new Set(offers.map(o => o.network)).size !== offers.length ||
      new Set(offers.map(o => o.amountAtomic)).size !== 1) return null;
  return offers;
}

export function readQuote(body, headers, endpoint) {
  const offers = publicOffers(body, endpoint);
  // An offer without v2 payment terms in the response header cannot be used
  // by a standard x402 client. Do not present a body-only example as a quote.
  if (!offers || !headers.get('payment-required')) return null;
  const expected = JSON.stringify(offers);
  for (const name of ['payment-required', 'x-payment-required']) {
    const value = headers.get(name);
    if (value !== null && JSON.stringify(publicOffers(decodeStrictJson(value), endpoint)) !== expected) return null;
  }
  const mppOffer = parseMppChallenge(headers.get('www-authenticate'), endpoint, offers[0].amountAtomic);
  return mppOffer ? { status: 'quote', offers, mppOffers: [mppOffer] } : { status: 'quote', offers };
}

function atomic(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return (whole + fraction.padEnd(6, '0')).replace(/^0+/, '');
}

function decodeMppReceipt(response, credential) {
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
  if (receipt.challengeId !== undefined && typeof receipt.challengeId !== 'string') return unknownPayment();
  if (receipt.id !== undefined && typeof receipt.id !== 'string') return unknownPayment();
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
    if (receiptCid !== undefined) {
      if (typeof cred.challenge.id !== 'string' || cred.challenge.id !== receiptCid) {
        return unknownPayment();
      }
    }
    if (cred.challenge.request !== undefined) {
      if (typeof cred.challenge.request !== 'string') return unknownPayment();
      const req = decodeStrictJson(cred.challenge.request);
      if (!req || typeof req !== 'object' || Array.isArray(req) ||
          typeof req.amount !== 'string' || !/^[1-9]\d{0,17}$/.test(req.amount) ||
          typeof req.currency !== 'string' || req.currency.toLowerCase() !== TEMPO_USDC_E ||
          typeof req.recipient !== 'string' || !/^0x[0-9a-f]{40}$/i.test(req.recipient) ||
          req.methodDetails?.chainId !== TEMPO_CHAIN_ID) {
        return unknownPayment();
      }
      amountUsdc = formatAtomicUsdc(req.amount);
    }
    if (cred.payload !== undefined) {
      if (!cred.payload || typeof cred.payload !== 'object' || Array.isArray(cred.payload)) return unknownPayment();
      if (cred.payload.type === 'hash') {
        if (typeof cred.payload.hash !== 'string' || cred.payload.hash.toLowerCase() !== ref.toLowerCase()) {
          return unknownPayment();
        }
      } else if (cred.payload.type === 'transaction') {
        if (typeof cred.payload.signature !== 'string' || !cred.payload.signature.trim()) {
          return unknownPayment();
        }
      } else {
        return unknownPayment();
      }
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
  const receipt = decodeStrictJson(primary || legacy);
  const accepted = offer(request?.accepted);
  const tx = receipt?.transaction;
  if (mppHeader !== null || (primary && legacy && primary !== legacy) || !isX402Request || !accepted ||
      receipt?.success !== true || receipt.network !== accepted.network ||
      atomic(receipt.amount_usdc) !== accepted.amountAtomic || typeof tx !== 'string' ||
      !(accepted.network === BASE ? /^0x[0-9a-f]{64}$/i : /^[1-9A-HJ-NP-Za-km-z]{64,88}$/).test(tx)) {
    return unknownPayment();
  }
  const result = { status: 'gateway_reported', network: accepted.network, transaction: tx, amountUsdc: accepted.amountUsdc };
  Object.defineProperties(result, {
    protocol: { value: 'x402', enumerable: false },
    settled: { value: true, enumerable: false },
    txHash: { value: tx, enumerable: false },
    reference: { value: tx, enumerable: false },
  });
  return result;
}
