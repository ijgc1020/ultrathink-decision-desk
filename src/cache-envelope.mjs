/** Blood content-addressed SHA-256 self-healing cache envelopes & bounded LRU store. */
import { createHash } from 'node:crypto';

export const CACHE_ENVELOPE_SCHEMA = 'blood-cache-v1';
export const DEFAULT_MAX_CACHE_ENTRIES = 16;
export const MAX_CACHE_ENTRIES_CAP = 64;
export const MAX_CACHE_TTL_MS = 86_400_000;
export const MAX_CACHE_ENVELOPE_BYTES = 8 * 1024 * 1024;

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function deriveCacheKey(namespace, keyMaterial) {
  if (typeof namespace !== 'string' || !namespace) {
    throw new TypeError('Cache namespace must be a nonempty string.');
  }
  if (typeof keyMaterial !== 'string') {
    throw new TypeError('Cache key material must be a string.');
  }
  return sha256Hex(namespace + '\0' + keyMaterial);
}

function envelopeDigest(schema, namespace, keySha256, payloadSha256, createdAtMs, expMs) {
  return sha256Hex(JSON.stringify([schema, namespace, keySha256, payloadSha256, createdAtMs, expMs]));
}

export function sealCacheEnvelope({ namespace, keyMaterial, payload, ttlMs, nowMs = Date.now() }) {
  if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_CACHE_TTL_MS) {
    throw new RangeError('Cache TTL must be a positive integer up to 86400000 ms.');
  }
  if (!Number.isFinite(nowMs)) {
    throw new RangeError('Cache timestamp must be finite.');
  }
  const keySha256 = deriveCacheKey(namespace, keyMaterial);
  const payloadJson = JSON.stringify(payload);
  if (typeof payloadJson !== 'string' || Buffer.byteLength(payloadJson, 'utf8') > MAX_CACHE_ENVELOPE_BYTES) {
    throw new RangeError('Cache payload is missing or exceeds maximum envelope size.');
  }
  const createdAtMs = Math.trunc(nowMs);
  const expMs = createdAtMs + ttlMs;
  const payloadSha256 = sha256Hex(payloadJson);
  const envelopeSha256 = envelopeDigest(CACHE_ENVELOPE_SCHEMA, namespace, keySha256, payloadSha256, createdAtMs, expMs);
  return {
    schema: CACHE_ENVELOPE_SCHEMA,
    namespace,
    keySha256,
    createdAtMs,
    expMs,
    payloadJson,
    payloadSha256,
    envelopeSha256,
  };
}

export function verifyCacheEnvelope(envelope, { namespace, keyMaterial, nowMs = Date.now(), validatePayload = null }) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, corrupt: true, reason: 'invalid_envelope_shape' };
  }
  if (envelope.schema !== CACHE_ENVELOPE_SCHEMA || envelope.namespace !== namespace) {
    return { ok: false, corrupt: true, reason: 'namespace_or_schema_mismatch' };
  }
  if (!Number.isFinite(nowMs) || !Number.isInteger(envelope.createdAtMs) || !Number.isInteger(envelope.expMs) ||
      envelope.expMs < envelope.createdAtMs || envelope.expMs - envelope.createdAtMs > MAX_CACHE_TTL_MS) {
    return { ok: false, corrupt: true, reason: 'invalid_timestamps' };
  }
  let expectedKey;
  try {
    expectedKey = deriveCacheKey(namespace, keyMaterial);
  } catch {
    return { ok: false, corrupt: true, reason: 'invalid_key_material' };
  }
  if (typeof envelope.keySha256 !== 'string' || envelope.keySha256 !== expectedKey) {
    return { ok: false, corrupt: true, reason: 'key_digest_mismatch' };
  }
  if (typeof envelope.payloadJson !== 'string' ||
      Buffer.byteLength(envelope.payloadJson, 'utf8') > MAX_CACHE_ENVELOPE_BYTES ||
      typeof envelope.payloadSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.payloadSha256) ||
      typeof envelope.envelopeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.envelopeSha256)) {
    return { ok: false, corrupt: true, reason: 'malformed_digest_or_payload' };
  }
  const actualPayloadSha = sha256Hex(envelope.payloadJson);
  if (actualPayloadSha !== envelope.payloadSha256) {
    return { ok: false, corrupt: true, reason: 'payload_digest_mismatch' };
  }
  const actualEnvelopeSha = envelopeDigest(
    envelope.schema,
    envelope.namespace,
    envelope.keySha256,
    envelope.payloadSha256,
    envelope.createdAtMs,
    envelope.expMs,
  );
  if (actualEnvelopeSha !== envelope.envelopeSha256) {
    return { ok: false, corrupt: true, reason: 'envelope_digest_mismatch' };
  }
  if (envelope.expMs <= nowMs) {
    return { ok: false, corrupt: false, reason: 'expired' };
  }
  let payload;
  try {
    payload = JSON.parse(envelope.payloadJson);
  } catch {
    return { ok: false, corrupt: true, reason: 'payload_json_parse_failed' };
  }
  if (typeof validatePayload === 'function' && !validatePayload(payload)) {
    return { ok: false, corrupt: true, reason: 'payload_validation_failed' };
  }
  return {
    ok: true,
    corrupt: false,
    payload,
    payloadSha256: actualPayloadSha,
    envelopeSha256: actualEnvelopeSha,
  };
}

export class BoundedSelfHealingCache {
  #entries = new Map();
  #namespace;
  #maxEntries;
  #validatePayload;
  #hits = 0;
  #misses = 0;
  #heals = 0;
  #evictions = 0;

  constructor({ namespace, maxEntries = DEFAULT_MAX_CACHE_ENTRIES, validatePayload = null }) {
    if (typeof namespace !== 'string' || !namespace) {
      throw new TypeError('BoundedSelfHealingCache requires a nonempty namespace.');
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_CACHE_ENTRIES_CAP) {
      throw new RangeError(`maxEntries must be an integer between 1 and ${MAX_CACHE_ENTRIES_CAP}.`);
    }
    this.#namespace = namespace;
    this.#maxEntries = maxEntries;
    this.#validatePayload = validatePayload;
  }

  get size() {
    return this.#entries.size;
  }

  get maxEntries() {
    return this.#maxEntries;
  }

  stats() {
    return {
      size: this.#entries.size,
      maxEntries: this.#maxEntries,
      hits: this.#hits,
      misses: this.#misses,
      heals: this.#heals,
      evictions: this.#evictions,
    };
  }

  set(keyMaterial, payload, ttlMs, { nowMs = Date.now(), meta = null } = {}) {
    const envelope = sealCacheEnvelope({
      namespace: this.#namespace,
      keyMaterial,
      payload,
      ttlMs,
      nowMs,
    });
    const key = envelope.keySha256;
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    }
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
      this.#evictions++;
    }
    this.#entries.set(key, { envelope, meta });
    return envelope;
  }

  get(keyMaterial, { nowMs = Date.now(), matchMeta = null } = {}) {
    const key = deriveCacheKey(this.#namespace, keyMaterial);
    const record = this.#entries.get(key);
    if (!record) {
      this.#misses++;
      return { hit: false, healed: false, reason: 'miss' };
    }
    if (typeof matchMeta === 'function' && !matchMeta(record.meta)) {
      this.#misses++;
      return { hit: false, healed: false, reason: 'meta_mismatch' };
    }
    const ver = verifyCacheEnvelope(record.envelope, {
      namespace: this.#namespace,
      keyMaterial,
      nowMs,
      validatePayload: this.#validatePayload,
    });
    if (!ver.ok) {
      this.#entries.delete(key);
      if (ver.corrupt) {
        this.#heals++;
        return { hit: false, healed: true, reason: ver.reason };
      }
      this.#misses++;
      return { hit: false, healed: false, reason: ver.reason };
    }
    // Refresh LRU order on valid verified hit.
    this.#entries.delete(key);
    this.#entries.set(key, record);
    this.#hits++;
    return { hit: true, healed: false, payload: ver.payload, envelope: record.envelope };
  }

  /** Internal helper for deterministic self-healing verification & diagnostics. */
  inspectRaw(keyMaterial) {
    const key = deriveCacheKey(this.#namespace, keyMaterial);
    return this.#entries.get(key) ?? null;
  }

  clear() {
    this.#entries.clear();
  }
}
