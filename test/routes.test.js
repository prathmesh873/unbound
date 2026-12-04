import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { buildTicketEmail } from '../functions/_lib/email.js';

// Cloudflare Pages turns functions/api/**/file.js into a URL. These tests make sure every URL our
// pages and emails actually use has a file behind it (a unit test that calls a handler directly
// would never notice a wrong address).
const API = new URL('../functions/api', import.meta.url).pathname;

function routes(dir = API) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) { found.push(...routes(full)); continue; }
    if (!name.endsWith('.js')) continue;
    let template = '/api/' + relative(API, full).split(sep).join('/').replace(/\.js$/, '').replace(/(^|\/)index$/, '');
    template = template.replace(/\/$/, '');
    found.push({ template, re: new RegExp('^' + template.replace(/\[([^\]]+)\]/g, '[^/]+').replace(/\./g, '\\.') + '$') });
  }
  return found;
}
const exists = (path) => routes().some((r) => r.re.test(path));
// A page address that ends in "/" is the start of one built in pieces, e.g. '/api/events/' + slug + '/checkout'.
const startsSomeRoute = (prefix) => routes().some((r) => r.template.startsWith(prefix.replace(/\/$/, '')));

test('every API address the pages call has a route file behind it', () => {
  const pages = ['run.html', 'ticket.html', 'scan.html', 'admin.html', 'index.html'].map((f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
  const urls = new Set();
  for (const src of pages) for (const m of src.matchAll(/['"`](\/api\/[A-Za-z0-9_\-/.]+)/g)) urls.add(m[1]);
  assert.ok(urls.size > 8, 'expected to find the API calls');
  for (const u of urls) {
    const ok = u.endsWith('/') ? startsSomeRoute(u) : (exists(u) || startsSomeRoute(u));
    assert.ok(ok, `no route file serves ${u}`);
  }
});

test('the QR image address used in the ticket email is a real route', () => {
  const html = buildTicketEmail({
    event: { title: 'T', starts_at: 1800000000, location_name: 'A', location_address: 'B', map_url: null },
    order: { buyer_name: 'Asha Rao' },
    tickets: [{ code: 'UB-AAAAAAAAAAAAAAAA', seq: 1, holder_name: 'Asha Rao', type_name: 'Basic' }],
    siteUrl: 'https://example.com',
  }).html;
  const m = html.match(/src="https:\/\/example\.com(\/api\/[^"]+)"/);
  assert.ok(m, 'email has a QR image');
  assert.ok(exists(m[1]), `no route file serves the email QR address ${m[1]}`);
});

test('the QR address exists, and the old .png address is redirected to it', () => {
  assert.ok(exists('/api/tickets/UB-AAAAAAAAAAAAAAAA/qr'));
  assert.ok(!exists('/api/tickets/UB-AAAAAAAAAAAAAAAA/qr.png'), 'Cloudflare does not route qr.png.js; use a redirect instead');
  const redirects = readFileSync(new URL('../_redirects', import.meta.url), 'utf8');
  assert.match(redirects, /\/api\/tickets\/:code\/qr\.png\s+\/api\/tickets\/:code\/qr\s+302/);
});
