import { abortError, createAbortScope, fetchBoundedText, normalizeBaseUrl, raceWithSignal, validateAbortSignal } from './http.mjs';

const owner = 'ultrathink-labs';
function hasControlOrBidi(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x061c || c === 0x200e || c === 0x200f ||
        (c >= 0x2028 && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
  }
  return false;
}
const text = value => typeof value === 'string' && value.trim() && !hasControlOrBidi(value);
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

const SHORT_EXACT_RE = /^(sec|us|uk|eu|ai|fr)$/;

function buildIndex(doc) {
  return doc.actors.map(a => {
    // Match word prefixes so "VAT" cannot match "private". Preserve whole camelCase keys too.
    const fields = [a.id, a.title, a.category, a.summary, a.event, ...a.inputs, ...a.keywords,
      a.inputs.join(' ').replace(/([a-z])([A-Z])/g, '$1 $2')];
    const terms = tokens(fields.join(' '));
    return { actor: a, terms, termSet: new Set(terms) };
  });
}

function filterActors(doc, indexed, query, words, clone = false) {
  let matches;
  if (!words.length) {
    matches = query.trim() ? [] : doc.actors;
  } else {
    matches = [];
    for (let i = 0; i < indexed.length; i++) {
      const entry = indexed[i];
      if (words.every(word => SHORT_EXACT_RE.test(word) ? entry.termSet.has(word) : entry.terms.some(term => term.startsWith(word)))) {
        matches.push(entry.actor);
      }
    }
  }
  return { ...doc, count: matches.length, actors: clone ? matches.map(a => structuredClone(a)) : matches };
}

async function fetchDirectory(baseUrl, fetchImpl, timeoutMs, extSignal = null) {
  if (extSignal?.aborted) throw abortError('Actor directory request aborted.');
  const scope = createAbortScope(timeoutMs, extSignal);
  try {
    const url = new URL(normalizeBaseUrl(baseUrl) + '/actors.json');
    if (/(^|\.)apify\.com\.?$/i.test(url.hostname)) throw new Error();
    const { res, text: rawText } = await fetchBoundedText(fetchImpl, url.href, {
      method: 'GET', headers: { accept: 'application/json' }, signal: scope.signal,
    });
    if (res.status !== 200 || !res.ok ||
        res.headers.get('content-range') !== null ||
        !/^application\/json(?:;|$)/i.test(res.headers.get('content-type') || '')) throw new Error();
    const doc = JSON.parse(rawText);
    if (!validDirectory(doc)) throw new Error();
    return { doc, indexed: buildIndex(doc) };
  } catch {
    if (extSignal?.aborted) throw abortError('Actor directory request aborted.');
    throw new Error('Could not verify the Actor directory. Check your gateway and try again.');
  } finally {
    scope.cleanup();
  }
}

// Fetch only the publisher's complete index. No search data or Desk authorization
// belongs in this request. Links in the response are for inspection only.
export async function listActors({ baseUrl, fetchImpl, timeoutMs, actorsCacheTtlMs = 0 }, query, cacheState = null, options = {}) {
  if (typeof query !== 'string') throw new TypeError('Use text to search the Actor directory.');
  const opts = options ?? {};
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TypeError('Provide listActors options as an object.');
  }
  const extSignal = validateAbortSignal(opts.signal);
  if (extSignal?.aborted) throw abortError('Actor directory request aborted.');
  const words = tokens(query);
  let origin;
  try {
    origin = normalizeBaseUrl(baseUrl);
    if (/(^|\.)apify\.com\.?$/i.test(new URL(origin).hostname)) throw new Error();
  } catch {
    throw new Error('Could not verify the Actor directory. Check your gateway and try again.');
  }
  const ttl = Number.isInteger(actorsCacheTtlMs) && actorsCacheTtlMs > 0 ? actorsCacheTtlMs : 0;
  if (ttl > 0 && cacheState) {
    const now = Date.now();
    const hit = cacheState.entry;
    if (hit && hit.baseUrl === origin && hit.fetchImpl === fetchImpl && hit.expMs > now) {
      return filterActors(hit.doc, hit.indexed, query, words, true);
    }
    const pending = cacheState.inFlight;
    if (pending && pending.baseUrl === origin && pending.fetchImpl === fetchImpl) {
      const loaded = await raceWithSignal(pending.promise, extSignal, 'Actor directory request aborted.');
      return filterActors(loaded.doc, loaded.indexed, query, words, true);
    }
    if (extSignal) {
      const loaded = await fetchDirectory(origin, fetchImpl, timeoutMs, extSignal);
      cacheState.entry = { baseUrl: origin, fetchImpl, expMs: Date.now() + ttl, ...loaded };
      return filterActors(loaded.doc, loaded.indexed, query, words, true);
    }
    const task = { baseUrl: origin, fetchImpl, promise: fetchDirectory(origin, fetchImpl, timeoutMs, null) };
    cacheState.inFlight = task;
    try {
      const loaded = await task.promise;
      cacheState.entry = { baseUrl: origin, fetchImpl, expMs: Date.now() + ttl, ...loaded };
      return filterActors(loaded.doc, loaded.indexed, query, words, true);
    } finally {
      if (cacheState.inFlight === task) cacheState.inFlight = null;
    }
  }
  const loaded = await fetchDirectory(origin, fetchImpl, timeoutMs, extSignal);
  return filterActors(loaded.doc, loaded.indexed, query, words, false);
}
