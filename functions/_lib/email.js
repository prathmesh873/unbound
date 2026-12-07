import { escapeHtml as esc } from './util.js';

const DEFAULT_SITE = 'https://unboundrunclub.in';
const DEFAULT_FROM = 'UNBOUND Run Club <tickets@unboundrunclub.in>';

export function formatWhen(unixSeconds) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', dateStyle: 'full', timeStyle: 'short',
  }).format(new Date(unixSeconds * 1000));
}

const isHttps = (u) => typeof u === 'string' && /^https:\/\//i.test(u);

/** The email every buyer receives: where it is, when, and one QR per ticket. */
export function buildTicketEmail({ event, order, tickets, siteUrl = DEFAULT_SITE }) {
  const when = formatWhen(event.starts_at);
  const where = [event.location_name, event.location_address].filter(Boolean).join(', ');
  const n = tickets.length;

  const ticketBlocks = tickets.map((t) => `
    <tr><td style="padding:16px 0;border-top:1px solid #2a2a2a;text-align:center">
      <div style="color:#aaa;font-size:13px;margin-bottom:8px">Ticket ${t.seq} of ${n} &middot; ${esc(t.holder_name)}${t.type_name ? ` &middot; ${esc(t.type_name)}` : ''}</div>
      <img src="${esc(siteUrl)}/api/tickets/${esc(t.code)}/qr" width="220" height="220" alt="QR ticket ${esc(t.code)}" style="background:#fff;border-radius:8px;display:block;margin:0 auto">
      <div style="font-family:monospace;color:#CCFF00;font-size:15px;margin-top:8px;letter-spacing:1px">${esc(t.code)}</div>
      <a href="${esc(siteUrl)}/ticket.html?c=${esc(t.code)}" style="color:#aaa;font-size:12px">Open ticket in browser</a>
    </td></tr>`).join('');

  const mapButton = isHttps(event.map_url)
    ? `<p style="margin:16px 0"><a href="${esc(event.map_url)}" style="background:#CCFF00;color:#000;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:700;display:inline-block">Open location in Maps</a></p>`
    : '';

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#000;font-family:Arial,Helvetica,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#000"><tr><td align="center" style="padding:24px 12px">
   <table width="100%" style="max-width:520px;background:#0e0e0e;border:1px solid #2a2a2a;border-radius:16px;color:#fff" cellpadding="0" cellspacing="0"><tr><td style="padding:28px">
    <div style="color:#CCFF00;font-weight:700;letter-spacing:2px;font-size:12px">UNBOUND RUN CLUB</div>
    <h1 style="margin:8px 0 4px;font-size:26px">You're in, ${esc(order.buyer_name.split(' ')[0])}!</h1>
    <p style="color:#aaa;margin:0 0 20px">${n === 1 ? 'Your ticket is' : `Your ${n} tickets are`} below. Show the QR at the entry.</p>
    <div style="font-size:20px;font-weight:700">${esc(event.title)}</div>
    <p style="margin:12px 0 0;color:#ddd"><strong>When:</strong> ${esc(when)} (IST)</p>
    <p style="margin:6px 0 0;color:#ddd"><strong>Where:</strong> ${esc(where) || 'Location will be shared soon'}</p>
    ${mapButton}
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px">${ticketBlocks}</table>
    <p style="color:#777;font-size:12px;margin:20px 0 0">Each QR works once. Please don't share it. Questions? Message us on Instagram @unbound_runclub.</p>
   </td></tr></table>
  </td></tr></table></body></html>`;

  const text = [
    `You're in, ${order.buyer_name.split(' ')[0]}!`,
    event.title,
    `When: ${when} (IST)`,
    `Where: ${where || 'Location will be shared soon'}`,
    isHttps(event.map_url) ? `Map: ${event.map_url}` : '',
    '',
    ...tickets.map((t) => `Ticket ${t.seq}/${n} (${t.holder_name}${t.type_name ? `, ${t.type_name}` : ''}): ${t.code}\n${siteUrl}/ticket.html?c=${t.code}`),
    '',
    'Show the QR at the entry. Each QR works once.',
  ].filter((l) => l !== null).join('\n');

  return { subject: `Your ticket: ${event.title}`, html, text };
}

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

export function sendTicketEmail(env, fetchFn, { event, order, tickets }) {
  const siteUrl = (env.SITE_URL || DEFAULT_SITE).replace(/\/+$/, '');
  const { subject, html, text } = buildTicketEmail({ event, order, tickets, siteUrl });
  return deliver(env, fetchFn, { to: { email: order.buyer_email, name: order.buyer_name }, subject, html, text });
}

/** A plain branded message: used for "your ticket was cancelled" and for announcements to attendees. */
export function buildNoticeEmail({ heading, body, eventTitle, footer = 'Questions? Message us on Instagram @unbound_runclub.' }) {
  const paragraphs = String(body).split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px;color:#ddd;line-height:1.55">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#000;font-family:Arial,Helvetica,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#000"><tr><td align="center" style="padding:24px 12px">
   <table width="100%" style="max-width:520px;background:#0e0e0e;border:1px solid #2a2a2a;border-radius:16px;color:#fff" cellpadding="0" cellspacing="0"><tr><td style="padding:28px">
    <div style="color:#CCFF00;font-weight:700;letter-spacing:2px;font-size:12px">UNBOUND RUN CLUB</div>
    <h1 style="margin:8px 0 6px;font-size:24px">${esc(heading)}</h1>
    ${eventTitle ? `<div style="color:#aaa;margin-bottom:16px">${esc(eventTitle)}</div>` : ''}
    ${paragraphs}
    <p style="color:#777;font-size:12px;margin:18px 0 0">${esc(footer)}</p>
   </td></tr></table>
  </td></tr></table></body></html>`;
  const text = [heading, eventTitle || '', '', body].filter((l, i) => l || i > 1).join('\n');
  return { html, text };
}

export function sendNoticeEmail(env, fetchFn, { to, subject, heading, body, eventTitle }) {
  const { html, text } = buildNoticeEmail({ heading, body, eventTitle });
  return deliver(env, fetchFn, { to, subject, html, text });
}
