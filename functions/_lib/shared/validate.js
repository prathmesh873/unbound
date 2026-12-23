// Input validation for people (phone, name, email).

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

  // Strip wrapping junk a paste can leave around an address, e.g. "(a@b.com)", "<a@b.com>", "a@b.com,".
  const email = (typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '')
    .replace(/^[^a-z0-9!#$%&'*+/=?^_`{|}~.-]+/, '')
    .replace(/[^a-z0-9]+$/, '');
  if (email.length > 120 || !/^[^\s@()<>[\]{},;:"]+@[^\s@()<>[\]{},;:"]+\.[^\s@()<>[\]{},;:"]{2,}$/.test(email)) {
    errors.email = 'Enter a valid email address';
  }

  const phone = normalizePhone(body?.phone);
  if (!phone) errors.phone = 'Enter a valid 10-digit Indian mobile number';

  return Object.keys(errors).length
    ? { ok: false, errors }
    : { ok: true, value: { name, email, phone } };
}
