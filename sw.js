/* UNBOUND Ops service worker.
   Deliberately narrow: it owns the ops app shell and nothing else.
   - /api/* is never touched, so payments, scans and admin calls are always live.
   - /admin, /scan, /ticket and the public site are never cached (no-store by policy).
   - ub.js and ub.css are shared with /run (payments), so they are left to the network:
     the app can never hand the booking page a stale copy of shared code.
   - Only code assets are cached. No user data, no API responses, ever. */
var VERSION = 'ops-v1';
var SHELL = ['/app', '/app.js', '/vendor/jsqr.js', '/logo-v3.png', '/images/app/icon-192.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) {
    // addAll would fail the whole install if one asset 404s; tolerate that instead.
    return Promise.all(SHELL.map(function (u) { return c.add(u).catch(function () {}); }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.map(function (k) { return k === VERSION ? null : caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function ownsPath(p) {
  return p === '/app' || p === '/app.html' || p === '/app.js' ||
         p === '/vendor/jsqr.js' || p.indexOf('/images/app/') === 0;
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;                     // never interfere with POSTs
  var url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;      // fonts, Razorpay, anything third-party
  if (url.pathname.indexOf('/api/') === 0) return;      // the API is always live
  if (!ownsPath(url.pathname)) return;                  // the rest of the site behaves normally

  // App shell: fast from cache, refreshed in the background so a deploy lands next launch.
  e.respondWith(
    caches.open(VERSION).then(function (cache) {
      return cache.match(req).then(function (hit) {
        var net = fetch(req).then(function (res) {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        }).catch(function () { return hit; });
        return hit || net;
      });
    })
  );
});
