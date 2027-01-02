/** Shared privacy-safe, redirect-blocking, byte-bounded HTTP transport helpers. */

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export function normalizeBaseUrl(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError('Provide a valid HTTP or HTTPS gateway URL without credentials or query parameters.');
  }
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f || c === 0x5c) {
      throw new TypeError('Provide a valid HTTP or HTTPS gateway URL without credentials or query parameters.');
    }
  }
  let origin;
  try { origin = new URL(raw.trim()); } catch {}
  if (!origin || !['https:', 'http:'].includes(origin.protocol) ||
      origin.username || origin.password || origin.search || origin.hash) {
    throw new TypeError('Provide a valid HTTP or HTTPS gateway URL without credentials or query parameters.');
  }
  return (origin.origin + origin.pathname).replace(/\/+$/, '');
}

function byteLength(text) {
  return typeof Buffer !== 'undefined'
    ? Buffer.byteLength(text, 'utf8')
    : new TextEncoder().encode(text).byteLength;
}

function tooLargeError() {
  return Object.assign(new Error('Gateway response exceeded maximum size limit.'), { code: 'RESPONSE_TOO_LARGE' });
}

function invalidContentLengthError() {
  return Object.assign(new Error('Gateway response had an invalid or mismatched Content-Length header.'), {
    code: 'INVALID_CONTENT_LENGTH',
  });
}

function redirectError() {
  return Object.assign(new Error('Gateway redirect blocked.'), { code: 'REDIRECT_BLOCKED' });
}

const STRICT_DECIMAL_CL_RE = /^[ \t]*([0-9]+)[ \t]*$/;

/** Strict RFC 9110 §8.6 ASCII-decimal Content-Length parser rejecting hex, non-ASCII, and conflicting comma-joined duplicates. */
export function parseStrictContentLength(headers) {
  const raw = headers?.get?.('content-length');
  if (raw === null || raw === undefined) return { present: false, valid: true, value: null };
  if (typeof raw !== 'string') return { present: true, valid: false, value: null };
  const parts = raw.split(',');
  let parsed = null;
  for (let i = 0; i < parts.length; i++) {
    const m = STRICT_DECIMAL_CL_RE.exec(parts[i]);
    if (!m) return { present: true, valid: false, value: null };
    const n = Number(m[1]);
    if (!Number.isSafeInteger(n) || n < 0) return { present: true, valid: false, value: null };
    if (parsed === null) parsed = n;
    else if (parsed !== n) return { present: true, valid: false, value: null };
  }
  return { present: true, valid: true, value: parsed };
}

function isUncompressed(headers) {
  const ce = headers?.get?.('content-encoding');
  if (ce === null || ce === undefined) return true;
  const trimmed = String(ce).trim().toLowerCase();
  return trimmed === '' || trimmed === 'identity';
}

const UTF8_DEC = new TextDecoder('utf-8');

export async function fetchStrict(fetchImpl, url, init = {}) {
  const targetUrl = new URL(url).href;
  const res = await fetchImpl(targetUrl, {
    ...init,
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  });
  if (!res || res.redirected || (res.status >= 300 && res.status < 400) || (res.url && res.url !== targetUrl)) {
    await res?.body?.cancel?.().catch(() => {});
    throw redirectError();
  }
  return res;
}

export async function readBoundedText(res, maxBytes = MAX_RESPONSE_BYTES) {
  const cl = parseStrictContentLength(res?.headers);
  if (cl.present) {
    if (!cl.valid) {
      await res?.body?.cancel?.().catch(() => {});
      throw invalidContentLengthError();
    }
    if (cl.value > maxBytes) {
      await res?.body?.cancel?.().catch(() => {});
      throw tooLargeError();
    }
  }
  const verifyLength = cl.present && isUncompressed(res?.headers);
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    let completed = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) { completed = true; break; }
        if (!value) continue;
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += bytes.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw tooLargeError();
        }
        chunks.push(bytes);
      }
    } finally {
      if (!completed) await reader.cancel().catch(() => {});
      reader.releaseLock?.();
    }
    if (verifyLength && total !== cl.value) throw invalidContentLengthError();
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return UTF8_DEC.decode(merged);
  }
  const text = await res.text();
  const actualBytes = byteLength(text);
  if (actualBytes > maxBytes) throw tooLargeError();
  if (verifyLength && actualBytes !== cl.value) throw invalidContentLengthError();
  return text;
}

export function abortError(message = 'Request aborted.') {
  return Object.assign(new Error(message), { name: 'AbortError', code: 'ABORT_ERR' });
}

export function validateAbortSignal(signal) {
  if (signal === undefined) return null;
  if (!signal || typeof signal !== 'object' || typeof signal.aborted !== 'boolean') {
    throw new TypeError('Provide signal as an AbortSignal.');
  }
  return signal;
}

export function createAbortScope(timeoutMs, extSignal = null) {
  const controller = new AbortController();
  const onExtAbort = () => controller.abort(extSignal.reason);
  if (extSignal) {
    if (extSignal.aborted) {
      controller.abort(extSignal.reason);
    } else if (typeof extSignal.addEventListener === 'function') {
      extSignal.addEventListener('abort', onExtAbort, { once: true });
    }
  }
  const timer = controller.signal.aborted
    ? null
    : setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    extSignal,
    cleanup() {
      if (timer !== null) clearTimeout(timer);
      if (extSignal && typeof extSignal.removeEventListener === 'function') {
        extSignal.removeEventListener('abort', onExtAbort);
      }
    },
  };
}

export function raceWithSignal(promise, extSignal, message = 'Request aborted.') {
  if (!extSignal) return promise;
  if (extSignal.aborted) return Promise.reject(abortError(message));
  if (typeof extSignal.addEventListener !== 'function') return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(message));
    extSignal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => { extSignal.removeEventListener?.('abort', onAbort); resolve(val); },
      (err) => { extSignal.removeEventListener?.('abort', onAbort); reject(err); },
    );
  });
}

export async function fetchBoundedText(fetchImpl, url, init = {}, maxBytes = MAX_RESPONSE_BYTES) {
  const res = await fetchStrict(fetchImpl, url, init);
  const text = await readBoundedText(res, maxBytes);
  return { res, text };
}
