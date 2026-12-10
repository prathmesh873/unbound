// Small general-purpose helpers.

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

/** Pull a ticket code out of whatever was scanned or typed (a bare code or a full link). */
export function cleanTicketCode(raw) {
  const m = String(raw ?? '').toUpperCase().match(TICKET_CODE_PATTERN);
  return m ? m[0] : null;
}
