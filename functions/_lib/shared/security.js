import { json, SECURITY_HEADERS } from './http.js';

// Security primitives shared by every endpoint.

/** Compare two strings without bailing out at the first difference. */
export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/** Who is calling: Cloudflare puts the real visitor address in this header. */
export function clientKey(request) {
  return request?.headers?.get('cf-connecting-ip')
    || (request?.headers?.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'unknown';
}

/**
 * Count one request from this visitor for `name` and say whether it is still within `limit`
 * per `windowSeconds`. If the counter itself breaks, we let the request through: a database
 * hiccup must never stop a real customer from buying a ticket.
 */
export async function rateLimit(DB, name, request, limit, windowSeconds, now) {
  try {
    const window = Math.floor(now / windowSeconds);
    const bucket = `${name}:${clientKey(request)}:${window}`;
    const row = await DB.prepare(
      `INSERT INTO rate_limits (bucket, count, expires_at) VALUES (?1, 1, ?2)
       ON CONFLICT(bucket) DO UPDATE SET count = count + 1 RETURNING count`,
    ).bind(bucket, (window + 2) * windowSeconds).first();
    if (row.count === 1 && window % 5 === 0) await DB.prepare('DELETE FROM rate_limits WHERE expires_at < ?1').bind(now).run(); // tidy up now and then
    return { allowed: row.count <= limit, retryAfter: (window + 1) * windowSeconds - now };
  } catch {
    return { allowed: true, retryAfter: 0 };
  }
}

export const tooMany = (retryAfter = 60) =>
  json({ error: 'Too many requests. Please wait a moment and try again.' }, 429, { 'retry-after': String(Math.max(1, retryAfter)) });

/** True only for the admin code. A short or missing code disables admin entirely rather than guarding it weakly. */
export function isAdmin(request, env) {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 16) return false;
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return timingSafeEqual(token, env.ADMIN_TOKEN);
}

/**
 * The gate in front of every admin endpoint. Returns null to let the request in, or the response to send.
 * Wrong guesses are counted per visitor and slowed after 10 in 15 minutes; the real admin (right code)
 * is never counted, so an attacker cannot lock the owner out.
 */
export async function requireAdmin(request, env, now = Math.floor(Date.now() / 1000)) {
  if (isAdmin(request, env)) return null;
  if (env.DB) {
    const r = await rateLimit(env.DB, 'adminfail', request, 10, 900, now);
    if (!r.allowed) return tooMany(r.retryAfter);
  }
  return json({ error: 'Unauthorized' }, 401);
}

export { SECURITY_HEADERS };
