/** Verify the gateway's result checksum. This is separate from a payment receipt. */
import { createHash } from 'node:crypto';

const demoIssuers = new Map([
  ['NVDA','0001045810'], ['AAPL','0000320193'], ['MSFT','0000789019'],
  ['GOOGL','0001652044'], ['TSLA','0001318605'],
]);
const chains = new Map(Object.entries({
  8453:'base', 1:'ethereum', eth:'ethereum', 42161:'arbitrum', 137:'polygon', 56:'bsc', sol:'solana',
}));
const engines = new Set([
  'demo-equity-dd', 'x402-equity-dd', 'x402-insider-trades', 'x402-prediction-edge',
  'x402-token-verdict', 'x402-company-compliance-dd', 'x402-web-extract',
]);
const invalid = () => {
  throw Object.assign(new Error('Gateway result failed the receipt check. Use the original response.'), { code: 'RESULT_INVALID' });
};

export async function verifyResult(record) {
  try {
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        record.provider !== 'ultrathink-labs' || !engines.has(record.engine) ||
        record.schema_version !== '1.0.0' || record.fields_guaranteed !== true ||
        typeof record.timestamp_utc !== 'string' || new Date(record.timestamp_utc).toISOString() !== record.timestamp_utc ||
        record.error || record.__httpError || record.ok === false || record.success === false ||
        (record.partial !== undefined && typeof record.partial !== 'boolean') ||
        typeof record.receipt_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.receipt_sha256)) invalid();
    // The Worker hashes compact JSON in insertion order, before adding this one key.
    const {receipt_sha256: sha256, ...payload} = record;
    if (createHash('sha256').update(JSON.stringify(payload)).digest('hex') !== sha256) invalid();
    const partial = record.partial === true || record.cluster_summary?.filings_unavailable > 0;
    return { status: 'verified', sha256, feedbackCode: 'ut-' + sha256.slice(0, 12),
      engine: record.engine, timestampUtc: record.timestamp_utc, partial };
  } catch { invalid(); }
}

export async function checkResponse(body, response, path, params) {
  // Alternate gateways may return unstamped legacy envelopes. Never claim those
  // were checked. A marked record cannot opt out by omitting its checksum.
  const native = response.url && /^https:\/\/(?:api\.)?eurocompliancestudio\.com\//i.test(response.url);
  const marked = value => value && (Object.hasOwn(value, 'receipt_sha256') ||
    value.provider === 'ultrathink-labs' || value.fields_guaranteed !== undefined);
  const nested = Array.isArray(body.data) && body.data.some(marked);
  if (!native && !marked(body) && !nested && !response.headers.get('x-ultrathink-version')) return;
  const isNested = nested && !marked(body) && body.data.length === 1;
  const record = isNested ? body.data[0] : body;
  const receipt = await verifyResult(record);
  if (isNested && (body.partial || body.truncated) && !receipt.partial) invalid();
  const feedback = response.headers.get('x-feedback-code');
  const product = path.split('/').pop();
  const demo = path.startsWith('/v1/demo/');
  const expected = (demo && product === 'equity-dd' ? 'demo-' : 'x402-') + product;
  if (receipt.engine !== expected || demo !== (record.tier === 'free_sandbox_demo') ||
      (feedback !== null && feedback !== receipt.feedbackCode)) invalid();
  if (product === 'equity-dd' || product === 'insider-trades') {
    const ticker = params.ticker.replace(/-USD$/, '');
    const company = record.company;
    if (!/^\d{1,10}$/.test(String(company?.cik)) || !/^\d*[1-9]\d*$/.test(String(company.cik))) invalid();
    const cik = String(company.cik).padStart(10, '0');
    if (demoIssuers.has(ticker) && demoIssuers.get(ticker) !== cik) invalid();
    if (/^\d+$/.test(ticker)) {
      if (cik !== ticker.padStart(10, '0')) invalid();
    } else if (company?.ticker?.toUpperCase?.().replaceAll('.', '-') !== ticker.replaceAll('.', '-')) invalid();
  }
  if (product === 'token-verdict') {
    const same = params.address.startsWith('0x')
      ? record.address?.toLowerCase?.() === params.address.toLowerCase()
      : record.address === params.address;
    if (!same || record.chain !== (chains.get(params.chain) || params.chain)) invalid();
  }
  return receipt;
}
