import { deliver } from './send.js';
import { buildTicketEmail, buildNoticeEmail, buildWelcomeEmail, DEFAULT_SITE } from './templates.js';

// Ready-made emails: build the message, then hand it to the provider.

export function sendTicketEmail(env, fetchFn, { event, order, tickets }) {
  const siteUrl = (env.SITE_URL || DEFAULT_SITE).replace(/\/+$/, '');
  const { subject, html, text } = buildTicketEmail({ event, order, tickets, siteUrl });
  return deliver(env, fetchFn, { to: { email: order.buyer_email, name: order.buyer_name }, subject, html, text });
}

export function sendNoticeEmail(env, fetchFn, { to, subject, heading, body, eventTitle }) {
  const { html, text } = buildNoticeEmail({ heading, body, eventTitle });
  return deliver(env, fetchFn, { to, subject, html, text });
}

export function sendWelcomeEmail(env, fetchFn, { name, email }) {
  const siteUrl = (env.SITE_URL || DEFAULT_SITE).replace(/\/+$/, '');
  const { subject, html, text } = buildWelcomeEmail({ name, siteUrl });
  return deliver(env, fetchFn, { to: { email, name }, subject, html, text });
}
