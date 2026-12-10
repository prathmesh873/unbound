// Hands one email to the configured free provider (Brevo if its key is set, else Resend).

const DEFAULT_FROM = 'UNBOUND Run Club <tickets@unboundrunclub.in>';

/** "Name <a@b.com>" or "a@b.com" -> { name, email } */
function parseSender(from) {
  const m = String(from).match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].replace(/^"|"$/g, ''), email: m[2] } : { name: 'UNBOUND Run Club', email: String(from).trim() };
}

async function viaResend(env, fetchFn, { to, subject, html, text }) {
  return fetchFn('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM || DEFAULT_FROM, to: [to.email], subject, html, text }),
  });
}

async function viaBrevo(env, fetchFn, { to, subject, html, text }) {
  return fetchFn('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: parseSender(env.EMAIL_FROM || DEFAULT_FROM), to: [to], subject, htmlContent: html, textContent: text }),
  });
}

/**
 * Hand one email to whichever free provider is configured (Brevo if its key is set, else Resend).
 * Returns {status, error?}; never throws, because a failed email must not undo a payment or an admin action.
 */
export async function deliver(env, fetchFn, { to, subject, html, text }) {
  if (!env.BREVO_API_KEY && !env.RESEND_API_KEY) return { status: 'skipped', error: 'No email key is set (BREVO_API_KEY or RESEND_API_KEY)' };
  try {
    const send = env.BREVO_API_KEY ? viaBrevo : viaResend;
    const res = await send(env, fetchFn, { to, subject, html, text });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return { status: 'failed', error: String(body?.message || `Email provider error ${res.status}`).slice(0, 300) };
    }
    return { status: 'sent' };
  } catch (err) {
    return { status: 'failed', error: String(err.message).slice(0, 300) };
  }
}
