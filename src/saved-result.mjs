import { parseResultJson } from './result-json.mjs';
import { verifyResult } from './receipt.mjs';
import { prepareSecTable } from './sec-table.mjs';

function invalid() {
  throw Object.assign(new Error('Supply one original gateway result or successful Desk JSON response.'), {code:'RESULT_INVALID'});
}

// Take a private snapshot before awaiting the checksum. Do not let the caller
// replace a row between verification and export.
export async function readSavedResult(saved) {
  try {
    const value = typeof saved === 'string' ? parseResultJson(saved.replace(/^\uFEFF/, '')) : structuredClone(saved);
    const envelope = value && Object.hasOwn(value, 'raw') ? value : null;
    const raw = envelope ? envelope.raw : value;
    const nested = envelope && Array.isArray(raw?.data);
    if (nested && (raw.data.length !== 1 || raw.error || raw.ok === false || raw.success === false ||
        raw.receipt_sha256 !== undefined || raw.fields_guaranteed !== undefined || raw.provider === 'ultrathink-labs')) invalid();
    const record = nested ? raw.data[0] : raw;
    const receipt = await verifyResult(record);
    if (envelope) {
      if (envelope.ok !== true || envelope.status !== 200 ||
          JSON.stringify(record) !== JSON.stringify(envelope.data) ||
          (envelope.feedbackCode !== undefined && envelope.feedbackCode !== receipt.feedbackCode) ||
          (envelope.receipt !== undefined && Object.keys(receipt).some(k => receipt[k] !== envelope.receipt?.[k])) ||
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
