export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/** Parse a small JSON object body. Throws on anything else. */
export async function readJson(request, maxChars = 8192) {
  const text = await request.text();
  if (text.length > maxChars) throw new Error('body too large');
  const value = JSON.parse(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('body must be a JSON object');
  }
  return value;
}

/**
 * Canonical phone = 10-digit Indian mobile (starts 6-9).
 * Accepts "98765 43210", "+91 98765-43210", "09876543210", "919876543210".
 */
export function normalizePhone(input) {
  let digits = String(input ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

export function validateMember(body) {
  const errors = {};

  const rawName = typeof body?.name === 'string' ? body.name : '';
  const name = rawName.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80 || /[\u0000-\u001f]/.test(name)) {
    errors.name = 'Enter your full name';
  }

  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    errors.email = 'Enter a valid email address';
  }

  const phone = normalizePhone(body?.phone);
  if (!phone) errors.phone = 'Enter a valid 10-digit Indian mobile number';

  return Object.keys(errors).length
    ? { ok: false, errors }
    : { ok: true, value: { name, email, phone } };
}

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

export const nowSeconds = () => Math.floor(Date.now() / 1000);

const TRIMMED_SETTINGS = [
  'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_PLAN_ID',
  'RAZORPAY_WEBHOOK_SECRET', 'ADMIN_TOKEN', 'SUBSCRIPTION_TOTAL_COUNT',
  'RESEND_API_KEY', 'BREVO_API_KEY', 'EMAIL_FROM', 'SITE_URL', 'OWNER_EMAIL', 'OWNER_ALERTS',
];

/**
 * Pasting into a dashboard box often adds a trailing space or newline, which makes
 * a key silently wrong. Trim our settings once so that can never break payments.
 */
export function cleanEnv(env) {
  const out = Object.create(env);
  for (const name of TRIMMED_SETTINGS) {
    if (typeof env[name] === 'string') out[name] = env[name].trim();
  }
  return out;
}

// Spreadsheet apps run text starting with = + - @ as a formula; neutralise it.
export function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const TICKET_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 symbols, no lookalikes (0/O, 1/I)

/** UB-XXXXXXXXXXXXXXXX: 16 random symbols = 80 bits, so codes cannot be guessed. */
export function newTicketCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return 'UB-' + [...bytes].map((b) => TICKET_ALPHABET[b & 31]).join('');
}

export function randomId(prefix, length = 12) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return prefix + [...bytes].map((b) => TICKET_ALPHABET[b & 31]).join('').toLowerCase();
}

export const TICKET_CODE_PATTERN = /UB-[A-HJ-NP-Z2-9]{16}/;
