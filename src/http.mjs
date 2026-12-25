/** Shared privacy-safe, redirect-blocking, byte-bounded HTTP transport helpers. */

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export function normalizeBaseUrl(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError('Provide a valid HTTP or HTTPS gateway URL without credentials or query parameters.');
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

function redirectError() {
  return Object.assign(new Error('Gateway redirect blocked.'), { code: 'REDIRECT_BLOCKED' });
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
  const cl = res.headers?.get?.('content-length');
  if (cl !== null && cl !== undefined && /^\d+$/.test(cl.trim()) && Number(cl) > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    throw tooLargeError();
  }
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
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return UTF8_DEC.decode(merged);
  }
  const text = await res.text();
  if (byteLength(text) > maxBytes) throw tooLargeError();
  return text;
}

export async function fetchBoundedText(fetchImpl, url, init = {}, maxBytes = MAX_RESPONSE_BYTES) {
  const res = await fetchStrict(fetchImpl, url, init);
  const text = await readBoundedText(res, maxBytes);
  return { res, text };
}
