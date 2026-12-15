const owner = 'ultrathink-labs';
const text = value => typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(value);
const field = value => text(value) && /^[a-z][a-z0-9_]*$/i.test(value);
const slug = value => text(value) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
const price = value => Number.isFinite(value) && value >= 0 && value * 1e6 <= Number.MAX_SAFE_INTEGER;
const list = (items, check) => Array.isArray(items) && items.every(check) && new Set(items).size === items.length;
const positive = ['complete','isComplete','success','ok'];
const negative = ['partial','isPartial','truncated','isTruncated','incomplete','isIncomplete','has_more','hasMore','more'];
const complete = row => row && typeof row === 'object' && !Array.isArray(row) &&
  positive.every(k => !(k in row) || row[k] === true) &&
  negative.every(k => !(k in row) || row[k] === false) && row.error == null &&
  row.next_cursor == null && row.nextCursor == null &&
  (row.status == null || row.status === 'ok') &&
  (row.errors == null || (Array.isArray(row.errors) && !row.errors.length));

function validActor(row) {
  if (!complete(row) || !slug(row.slug)) return false;
  const id = owner + '/' + row.slug;
  return row.id === id && row.store === 'https://apify.com/' + id &&
    row.openapi === 'https://api.apify.com/v2/acts/' + owner + '~' + row.slug + '/builds/default/openapi.json' &&
    row.mcp_server === 'https://mcp.apify.com?tools=' + id &&
    [row.title, row.summary, row.category].every(text) && text(row.build) && /^\d+\.\d+\.\d+$/.test(row.build) &&
    list(row.inputs, field) && list(row.required, field) && row.required.every(k => row.inputs.includes(k)) &&
    list(row.keywords, text) && row.keywords.length > 0 && slug(row.event) &&
    (row.start_usd === null || price(row.start_usd)) && price(row.event_usd) && ['FREE', 'flat'].includes(row.rate_basis);
}

function validDirectory(doc) {
  return complete(doc) && doc.schema_version === 1 && doc.publisher === owner &&
    doc.directory === 'https://eurocompliancestudio.com/actors' &&
    doc.self === 'https://api.eurocompliancestudio.com/actors.json' &&
    text(doc.pricing) && text(doc.as_of) && /^\d{4}-\d{2}-\d{2}$/.test(doc.as_of) &&
    new Date(doc.as_of).toISOString().slice(0, 10) === doc.as_of &&
    Array.isArray(doc.actors) && doc.actors.length > 0 && doc.actors.every(validActor) &&
    doc.count === doc.actors.length &&
    new Set(doc.actors.map(a => a.slug)).size === doc.actors.length;
}

// Keep word boundaries consistent with the public directory (e.g. Form4 and Form 4).
const tokens = value => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/([a-z])([0-9])/g, '$1 $2').match(/[\p{L}\p{N}]+/gu) || [];

// Fetch only the publisher's complete index. No search data or Desk authorization
// belongs in this request. Links in the response are for inspection only.
export async function listActors({ baseUrl, fetchImpl, timeoutMs }, query) {
  if (typeof query !== 'string') throw new TypeError('Use text to search the Actor directory.');
  const words = tokens(query);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let doc;
  try {
    const url = new URL(baseUrl + '/actors.json');
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        /(^|\.)apify\.com\.?$/i.test(url.hostname)) throw new Error();
    const res = await fetchImpl(url.href, {
      method: 'GET', headers: { accept: 'application/json' }, signal: controller.signal,
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    if (res.status !== 200 || !res.ok || res.redirected || (res.url && res.url !== url.href) ||
        res.headers.get('content-range') !== null ||
        !/^application\/json(?:;|$)/i.test(res.headers.get('content-type') || '')) throw new Error();
    doc = JSON.parse(await res.text());
    if (!validDirectory(doc)) throw new Error();
  } catch {
    throw new Error('Could not verify the Actor directory. Check your gateway and try again.');
  } finally {
    clearTimeout(timeout);
  }
  const actors = doc.actors.filter(a => {
    if (!words.length) return !query.trim();
    // Match word prefixes so "VAT" cannot match "private". Preserve whole camelCase keys too.
    const fields = [a.id, a.title, a.category, a.summary, a.event, ...a.inputs, ...a.keywords,
      a.inputs.join(' ').replace(/([a-z])([A-Z])/g, '$1 $2')];
    const terms = tokens(fields.join(' '));
    return words.every(word => /^(sec|us|uk|eu|ai|fr)$/.test(word) ? terms.includes(word) : terms.some(term => term.startsWith(word)));
  });
  return { ...doc, count: actors.length, actors };
}
