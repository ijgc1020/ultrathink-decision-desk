import { abortError, createAbortScope, fetchBoundedText, normalizeBaseUrl, raceWithSignal, validateAbortSignal } from './http.mjs';
import { sealCacheEnvelope, sha256Hex, verifyCacheEnvelope } from './cache-envelope.mjs';

const owner = 'ultrathink-labs';
const MAX_ACTORS_COUNT = 2000;
const MAX_ACTOR_QUERY_LENGTH = 4096;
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
    Array.isArray(doc.actors) && doc.actors.length > 0 && doc.actors.length <= MAX_ACTORS_COUNT && doc.actors.every(validActor) &&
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

function isIntactActorsCacheEntry(hit, origin, fetchImpl, nowMs) {
  if (!hit || typeof hit !== 'object' || hit.baseUrl !== origin || hit.fetchImpl !== fetchImpl) {
    return { status: 'miss' };
  }
  const ver = verifyCacheEnvelope(hit.envelope, {
    namespace: 'actors-directory',
    keyMaterial: origin,
    nowMs,
    validatePayload: validDirectory,
  });
  if (!ver.ok) {
    return { status: ver.corrupt ? 'corrupt' : 'expired', reason: ver.reason };
  }
  try {
    const liveDocSha = sha256Hex(JSON.stringify(hit.doc));
    if (liveDocSha !== ver.payloadSha256) {
      return { status: 'corrupt', reason: 'live_doc_digest_drift' };
    }
    if (!Array.isArray(hit.indexed) || hit.indexed.length !== hit.doc.actors.length ||
        hit.indexed.some((entry, idx) => !entry || entry.actor !== hit.doc.actors[idx] ||
          !Array.isArray(entry.terms) || !(entry.termSet instanceof Set))) {
      return { status: 'corrupt', reason: 'live_index_drift' };
    }
  } catch {
    return { status: 'corrupt', reason: 'live_doc_unserializable' };
  }
  return { status: 'hit' };
}

function sealActorsCacheEntry(origin, fetchImpl, loaded, ttl) {
  const docSnapshot = structuredClone(loaded.doc);
  const envelope = sealCacheEnvelope({
    namespace: 'actors-directory',
    keyMaterial: origin,
    payload: docSnapshot,
    ttlMs: ttl,
  });
  return {
    baseUrl: origin,
    fetchImpl,
    expMs: envelope.expMs,
    envelope,
    doc: docSnapshot,
    indexed: buildIndex(docSnapshot),
  };
}

// Fetch only the publisher's complete index. No search data or Desk authorization
// belongs in this request. Links in the response are for inspection only.
export async function listActors({ baseUrl, fetchImpl, timeoutMs, actorsCacheTtlMs = 0 }, query, cacheState = null, options = {}) {
  if (typeof query !== 'string') throw new TypeError('Use text to search the Actor directory.');
  if (query.length > MAX_ACTOR_QUERY_LENGTH) {
    throw new RangeError(`Actor search query must be at most ${MAX_ACTOR_QUERY_LENGTH} characters.`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new RangeError('timeoutMs must be a positive integer up to 2147483647.');
  }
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
  const ttl = Number.isInteger(actorsCacheTtlMs) && actorsCacheTtlMs > 0 ? Math.min(actorsCacheTtlMs, 86_400_000) : 0;
  if (ttl > 0 && cacheState) {
    const now = Date.now();
    const hit = cacheState.entry;
    if (hit) {
      const check = isIntactActorsCacheEntry(hit, origin, fetchImpl, now);
      if (check.status === 'hit') {
        cacheState.hits = (cacheState.hits || 0) + 1;
        return filterActors(hit.doc, hit.indexed, query, words, true);
      }
      if (check.status === 'corrupt') {
        // Blood deterministic self-healing: evict corrupted/drifted entry and refetch fresh verified catalog.
        cacheState.entry = null;
        cacheState.heals = (cacheState.heals || 0) + 1;
      } else if (check.status === 'expired') {
        cacheState.entry = null;
      }
    }
    const pending = cacheState.inFlight;
    if (pending && pending.baseUrl === origin && pending.fetchImpl === fetchImpl) {
      const loaded = await raceWithSignal(pending.promise, extSignal, 'Actor directory request aborted.');
      return filterActors(loaded.doc, loaded.indexed, query, words, true);
    }
    if (extSignal) {
      const loaded = await fetchDirectory(origin, fetchImpl, timeoutMs, extSignal);
      const sealed = sealActorsCacheEntry(origin, fetchImpl, loaded, ttl);
      cacheState.entry = sealed;
      return filterActors(sealed.doc, sealed.indexed, query, words, true);
    }
    const task = { baseUrl: origin, fetchImpl, promise: fetchDirectory(origin, fetchImpl, timeoutMs, null) };
    cacheState.inFlight = task;
    try {
      const loaded = await task.promise;
      const sealed = sealActorsCacheEntry(origin, fetchImpl, loaded, ttl);
      cacheState.entry = sealed;
      return filterActors(sealed.doc, sealed.indexed, query, words, true);
    } finally {
      if (cacheState.inFlight === task) cacheState.inFlight = null;
    }
  }
  const loaded = await fetchDirectory(origin, fetchImpl, timeoutMs, extSignal);
  return filterActors(loaded.doc, loaded.indexed, query, words, false);
}
