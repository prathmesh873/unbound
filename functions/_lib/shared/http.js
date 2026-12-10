// Small helpers for every JSON endpoint.

/** Headers every response carries: no sniffing, no referrer leaks, never cached. */
export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'no-store',
};

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extraHeaders },
  });
}

/**
 * Parse a small JSON object body. Throws on anything else.
 * Requiring "application/json" matters: a web page on another site can send a plain form or
 * text/plain POST to us without asking permission, but not application/json (the browser asks first).
 */
export async function readJson(request, maxChars = 8192) {
  const type = request.headers.get('content-type') || '';
  if (!/^application\/json\b/i.test(type)) throw new Error('content-type must be application/json');
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > maxChars * 4) throw new Error('body too large');
  const text = await request.text();
  if (text.length > maxChars) throw new Error('body too large');
  const value = JSON.parse(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('body must be a JSON object');
  }
  return value;
}
