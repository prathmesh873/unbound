import { json } from '../shared/http.js';
import { nowSeconds, cleanEnv } from '../shared/util.js';
import { requireAdmin, timingSafeEqual } from '../shared/security.js';
import { sendSummary } from './summary.js';
import { buildInsights } from './insights.js';
import * as ev from '../events/db.js';

const mask = (email) => String(email || '').replace(/^(.).*(@.*)$/, '$1***$2');

/** Called by the daily timer (a small Cloudflare Worker). Proves who it is with a shared secret kept in the database. */
export async function handleDailySummary({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'cron_secret'").first();
  if (!row?.value) return json({ error: 'Daily summary is not set up' }, 503);
  if (!timingSafeEqual(request.headers.get('x-cron-secret') || '', row.value)) return json({ error: 'Unauthorized' }, 401);

  const r = await sendSummary(env, fetchFn, now);
  await ev.logAdmin(env.DB, 'summary.daily', null, r.sent ? `sent to ${mask(r.to)}` : (r.reason || r.error || 'not sent'), now);
  return json({ ok: true, ...r, to: r.to ? mask(r.to) : undefined });
}

/** The admin Insights view: all-time and recent numbers, per-run and per-coupon. Read-only. */
export async function handleInsights({ request, env, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  return json(await buildInsights(env.DB, now));
}

/** The "Email me today's summary" button in the admin. */
export async function handleAdminSummaryNow({ request, env, fetchFn = fetch, now = nowSeconds() }) {
  env = cleanEnv(env);
  const denied = await requireAdmin(request, env);
  if (denied) return denied;
  const r = await sendSummary(env, fetchFn, now);
  if (!r.sent && !r.status) return json({ ok: false, ...r }, 409);
  return json({ ok: r.sent, ...r, to: r.to ? mask(r.to) : undefined });
}
