import { parseResultJson } from './result-json.mjs';
import { verifyResult } from './receipt.mjs';
import { prepareSecTable } from './sec-table.mjs';

const MAX_SAVED_BYTES = 8 * 1024 * 1024;

function invalid() {
  throw Object.assign(new Error('Supply one original gateway result or successful Desk JSON response.'), {code:'RESULT_INVALID'});
}

function sameJsonValue(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    const na = typeof a === 'number' && !Number.isFinite(a) ? null : a;
    const nb = typeof b === 'number' && !Number.isFinite(b) ? null : b;
    return na === nb;
  }
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const av = a[i] === undefined ? null : a[i];
      const bv = b[i] === undefined ? null : b[i];
      if (!sameJsonValue(av, bv)) return false;
    }
    return true;
  }
  if (typeof a.toJSON === 'function' || typeof b.toJSON === 'function') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  const aKeys = Object.keys(a).filter(k => a[k] !== undefined);
  const bKeys = Object.keys(b).filter(k => b[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    if (aKeys[i] !== bKeys[i]) return false;
    if (!sameJsonValue(a[aKeys[i]], b[bKeys[i]])) return false;
  }
  return true;
}

// Take a private snapshot before awaiting the checksum. Do not let the caller
// replace a row between verification and export.
export async function readSavedResult(saved) {
  try {
    if (typeof saved === 'string' && (saved.length > MAX_SAVED_BYTES || Buffer.byteLength(saved, 'utf8') > MAX_SAVED_BYTES)) {
      invalid();
    }
    const value = typeof saved === 'string' ? parseResultJson(saved.replace(/^\uFEFF/, '')) : structuredClone(saved);
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
    const envelope = Object.hasOwn(value, 'raw') ? value : null;
    const raw = envelope ? envelope.raw : value;
    const nested = Boolean(raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.data));
    if (nested && (raw.data.length !== 1 || raw.error || raw.ok === false || raw.success === false ||
        (raw.errors !== undefined && (!Array.isArray(raw.errors) || raw.errors.length > 0)) ||
        raw.receipt_sha256 !== undefined || raw.fields_guaranteed !== undefined || raw.provider === 'ultrathink-labs')) invalid();
    const record = nested ? raw.data[0] : raw;
    const receipt = await verifyResult(record);
    if (nested && (raw.partial || raw.truncated) && !receipt.partial) invalid();
    if (envelope) {
      const receiptKeys = Object.keys(receipt);
      const badReceipt = envelope.receipt !== undefined && (
        !envelope.receipt || typeof envelope.receipt !== 'object' || Array.isArray(envelope.receipt) ||
        Object.keys(envelope.receipt).length !== receiptKeys.length ||
        receiptKeys.some(k => !Object.hasOwn(envelope.receipt, k) || receipt[k] !== envelope.receipt[k])
      );
      if (envelope.ok !== true || envelope.status !== 200 ||
          !sameJsonValue(record, envelope.data) ||
          (envelope.feedbackCode !== undefined && envelope.feedbackCode !== receipt.feedbackCode) ||
          badReceipt ||
          (envelope.payment !== undefined && envelope.payment?.status !== 'gateway_reported') ||
          ((envelope.partial || raw.partial || raw.truncated) && !receipt.partial)) invalid();
    }
    return {record, receipt};
  } catch { invalid(); }
}

export async function tradesTable(saved) {
  const {record} = await readSavedResult(saved);
  const table = prepareSecTable(record);
  if (table.partial && !table.rows) {
    throw Object.assign(new Error('Partial filing coverage with no returned trades. Cannot export an empty partial result.'), {code:'SEC_TABLE_INVALID'});
  }
  return table;
}

export async function exportTradesCsv(saved) {
  return (await tradesTable(saved)).csv;
}
