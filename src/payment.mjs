/** Parse public x402 v2 offers and gateway receipts. Never return a raw payment header. */
const BASE = 'eip155:8453';
const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SOL_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const warning = 'Payment outcome unknown. Check the transaction with your payment provider before retrying.';

export function unknownPayment() {
  return { status: 'unknown', message: warning };
}

function decode(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 32768) return null;
  const raw = encoded.trim();
  if (!raw) return null;
  const norm = raw.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(norm)) return null;
  if (norm.includes('=') && norm.length % 4 !== 0) return null;
  const rem = norm.length % 4;
  if (rem === 1) return null;
  const padded = rem ? norm + '='.repeat(4 - rem) : norm;
  try {
    const bytes = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { return null; }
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

function offer(row) {
  if (!row || row.scheme !== 'exact' || typeof row.amount !== 'string' ||
      !/^[1-9]\d{0,17}$/.test(row.amount) || typeof row.payTo !== 'string') return null;
  const base = row.network === BASE && row.asset?.toLowerCase?.() === BASE_USDC &&
    /^0x[0-9a-f]{40}$/i.test(row.payTo);
  const sol = row.network === SOLANA && row.asset === SOL_USDC && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.payTo);
  if (!base && !sol) return null;
  const digits = row.amount.padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '').padEnd(2, '0');
  const extra = publicExtra(row.extra);
  return {
    network: row.network, asset: row.asset, payTo: row.payTo, amountAtomic: row.amount,
    amountUsdc: digits.slice(0, -6) + '.' + fraction,
    ...(extra ? { extra } : {}),
  };
}

function publicOffers(body, endpoint) {
  if (body?.x402Version !== 2 || body.resource?.url !== endpoint ||
      body.invalidReason != null || (body.error && body.error !== 'Payment Required') ||
      !Array.isArray(body.accepts) || !body.accepts.length || body.accepts.length > 2) return null;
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
    if (value !== null && JSON.stringify(publicOffers(decode(value), endpoint)) !== expected) return null;
  }
  return { status: 'quote', offers };
}

function atomic(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return (whole + fraction.padEnd(6, '0')).replace(/^0+/, '');
}

export function paymentResult(response, body, signature) {
  if (body?.code === 'SETTLEMENT_UNKNOWN' || body?.charged === null || body?.settled === null) return unknownPayment();
  if (!response.ok) {
    if (response.status === 402) {
      const message = typeof body?.error === 'string' ? body.error : '';
      const step = message.startsWith('Payment settlement failed') ? 'Settlement failed.'
        : message.startsWith('Payment verification rejected') ? 'Payment verification was rejected.'
        : message.startsWith('Invalid payment header') ? 'Invalid x402 payment authorization.'
        : 'The gateway did not accept this payment authorization.';
      return { status: 'rejected', message: step + ' Check the payment before authorizing another request.' };
    }
    if (body?.charged === false && body?.settled === false) {
      return { status: 'not_settled', message: 'The gateway reports that this request was not settled.' };
    }
    return unknownPayment();
  }
  const primary = response.headers.get('payment-response');
  const legacy = response.headers.get('x-payment-response');
  const receipt = decode(primary || legacy);
  const request = decode(signature);
  const accepted = offer(request?.accepted);
  const tx = receipt?.transaction;
  if (response.status !== 200 || body?.charged === false || body?.settled === false ||
      (primary && legacy && primary !== legacy) || request?.x402Version !== 2 || !accepted ||
      receipt?.success !== true || receipt.network !== accepted.network ||
      atomic(receipt.amount_usdc) !== accepted.amountAtomic || typeof tx !== 'string' ||
      !(accepted.network === BASE ? /^0x[0-9a-f]{64}$/i : /^[1-9A-HJ-NP-Za-km-z]{64,88}$/).test(tx)) {
    return unknownPayment();
  }
  return { status: 'gateway_reported', network: accepted.network, transaction: tx, amountUsdc: accepted.amountUsdc };
}
