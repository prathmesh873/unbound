/* UNBOUND Ops — the staff app. Same admin API as the web admin, built for a phone.
   Everything user-supplied goes through textContent (via UB.el), never innerHTML. */
(function () {
  'use strict';
  var el = UB.el, root = document.getElementById('root');
  var BUILD = '2026-12-27 04:45';   // shown in More, so it is obvious which build a phone is running
  var enc = encodeURIComponent;

  /* The token lives in localStorage, not sessionStorage: an installed app that forgets
     the token on every launch is useless at a door. Sign out clears it. */
  var TK = 'ub_ops_token';
  function token() { try { return localStorage.getItem(TK) || ''; } catch (e) { return ''; } }
  function setToken(t) { try { t ? localStorage.setItem(TK, t) : localStorage.removeItem(TK); } catch (e) {} UB.setToken(t || ''); }

  var S = { tab: 'today', sub: null, events: [], slug: '', attendees: [], stats: null,
            q: '', filter: 'all', picked: {}, bulk: false, scanned: 0,
            mode: 'entry', coffees: 0, coffee: null };

  function api(path, opts) {
    opts = opts || {}; opts.token = token();
    return UB.api(path, opts).then(function (r) {
      if (r.status === 401) { setToken(''); lock('Session expired. Enter the admin token again.'); throw new Error('401'); }
      return r;
    });
  }
  function post(path, body) { return api(path, { method: 'POST', body: body === undefined ? {} : body }); }
  function toast(msg, kind) {
    var t = el('div', { class: 'toast ' + (kind || ''), role: 'status', text: msg });
    document.body.appendChild(t); setTimeout(function () { t.remove(); }, 2800);
  }
  function buzz(p) { if (navigator.vibrate) try { navigator.vibrate(p); } catch (e) {} }
  function money(p) { return UB.rupees(p || 0); }
  function download(path, filename) {
    toast('Preparing\u2026');
    fetch(path, { headers: { Authorization: 'Bearer ' + token() } })
      .then(function (res) { if (!res.ok) throw new Error('x'); return res.blob(); })
      .then(function (blob) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = filename;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
        toast('Downloaded ' + filename, 'ok');
      }).catch(function () { toast('Could not download the file.', 'bad'); });
  }
  function fail(r, fallback) {
    var d = r && r.data || {};
    var fe = d.fields ? Object.keys(d.fields).map(function (k) { return d.fields[k]; }).join('. ') : '';
    return (d.error || fallback || 'That did not work.') + (fe ? ' ' + fe : '');
  }

  /* ───────── icons ───────── */
  function svg(d) {
    var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
    d.forEach(function (p) {
      var n = document.createElementNS('http://www.w3.org/2000/svg', p.c || 'path');
      Object.keys(p).forEach(function (k) { if (k !== 'c') n.setAttribute(k, p[k]); });
      s.appendChild(n);
    });
    return s;
  }
  var ICON = {
    today: function () { return svg([{ d: 'M3 12h4l3 8 4-16 3 8h4' }]); },
    scan: function () { return svg([{ d: 'M4 8V6a2 2 0 0 1 2-2h2' }, { d: 'M16 4h2a2 2 0 0 1 2 2v2' }, { d: 'M20 16v2a2 2 0 0 1-2 2h-2' }, { d: 'M8 20H6a2 2 0 0 1-2-2v-2' }, { d: 'M4 12h16' }]); },
    people: function () { return svg([{ c: 'circle', cx: 9, cy: 8, r: 3.2 }, { d: 'M3 20a6 6 0 0 1 12 0' }, { d: 'M16 5.5a3 3 0 0 1 0 5' }, { d: 'M18 20a5.5 5.5 0 0 0-2-4' }]); },
    more: function () { return svg([{ c: 'circle', cx: 5, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }, { c: 'circle', cx: 12, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }, { c: 'circle', cx: 19, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }]); },
    refresh: function () { return svg([{ d: 'M20 11a8 8 0 1 0-1.6 5.4' }, { d: 'M20 5v6h-6' }]); },
    back: function () { return svg([{ d: 'M15 19l-7-7 7-7' }]); }
  };

  /* ───────── lock ───────── */
  function lock(note) {
    stopCam();
    var f = el('input', { class: 'input', type: 'password', placeholder: 'Admin token', autocomplete: 'current-password', 'aria-label': 'Admin token' });
    var msg = el('p', { class: 'muted', style: 'font-size:13.5px;margin-top:14px', text: note || '' });
    var go = el('button', { class: 'btn', style: 'margin-top:16px', text: 'Unlock', onclick: function () {
      if (!f.value.trim()) return;
      go.disabled = true; go.textContent = 'Checking…';
      setToken(f.value.trim());
      UB.api('/api/admin/events', { token: token() }).then(function (r) {
        go.disabled = false; go.textContent = 'Unlock';
        if (!r.ok) { setToken(''); msg.textContent = 'That token did not work.'; buzz([90, 60, 90]); return; }
        S.events = r.data.events || []; pickDefaultRun(); shell();
      }).catch(function () { go.disabled = false; go.textContent = 'Unlock'; msg.textContent = 'Could not reach the server.'; });
    } });
    f.addEventListener('keydown', function (e) { if (e.key === 'Enter') go.click(); });
    root.textContent = '';
    root.appendChild(el('div', { class: 'lock' },
      el('img', { src: '/logo-v3.png', alt: 'UNBOUND' }),
      el('h2', { text: 'Ops' }),
      el('p', { class: 'muted', style: 'margin-bottom:26px', text: 'Runs, door check-in, attendees and sales for UNBOUND Run Club.' }),
      el('label', { class: 'lbl', text: 'Admin token' }), f, go, msg));
  }

  function pickDefaultRun() {
    if (!S.events.length) return;
    var now = Date.now() / 1000;
    var up = S.events.filter(function (e) { return e.starts_at > now; }).sort(function (a, b) { return a.starts_at - b.starts_at; });
    S.slug = (up[0] || S.events[0]).slug;
  }
  function currentRun() { for (var i = 0; i < S.events.length; i++) if (S.events[i].slug === S.slug) return S.events[i]; return null; }

  /* ───────── shell ───────── */
  function shell() {
    root.textContent = '';
    root.appendChild(el('header', { class: 'head', id: 'head' }));
    root.appendChild(el('main', { id: 'view' }));
    var tabs = el('nav', { class: 'tabs' });
    [['today', 'Today'], ['scan', 'Scan'], ['people', 'People'], ['more', 'More']].forEach(function (t) {
      tabs.appendChild(el('button', { class: 'tab' + (S.tab === t[0] ? ' on' : ''), 'data-t': t[0], 'aria-label': t[1],
        onclick: function () { go(t[0]); } }, ICON[t[0]](), el('span', { text: t[1] })));
    });
    root.appendChild(tabs);
    render();
  }
  function go(tab) {
    if (S.tab === tab && !S.sub) return;
    if (S.tab === 'scan') stopCam();
    S.tab = tab; S.sub = null; S.bulk = false; S.picked = {};
    [].forEach.call(document.querySelectorAll('.tab'), function (b) { b.classList.toggle('on', b.getAttribute('data-t') === tab); });
    render();
  }
  function openSub(name) { if (S.tab === 'scan') stopCam(); S.sub = name; render(); }
  function back() { S.sub = null; render(); }

  function header(title, kicker, action, showBack) {
    var h = document.getElementById('head');
    h.textContent = '';
    if (showBack) h.appendChild(el('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: back }, ICON.back()));
    h.appendChild(el('h1', null, kicker ? el('span', { class: 'sub', text: kicker }) : null, title));
    if (action) h.appendChild(action);
  }
  function view() { var v = document.getElementById('view'); v.textContent = ''; window.scrollTo(0, 0); return v; }
  function refreshBtn(fn) { return el('button', { class: 'icon-btn', 'aria-label': 'Refresh', onclick: fn }, ICON.refresh()); }

  var SUBS = {};
  function render() {
    if (S.sub && SUBS[S.sub]) return SUBS[S.sub]();
    if (S.tab === 'today') return viewToday();
    if (S.tab === 'scan') return viewScan();
    if (S.tab === 'people') return viewPeople();
    return viewMore();
  }

  function runPicker(onPick) {
    var p = el('div', { class: 'picker' });
    S.events.forEach(function (e) {
      p.appendChild(el('button', { class: 'chip' + (e.slug === S.slug ? ' on' : ''), text: e.title,
        onclick: function () { S.slug = e.slug; S.attendees = []; S.stats = null; S.picked = {}; onPick(); } }));
    });
    return p;
  }
  function loadEvents() {
    return api('/api/admin/events').then(function (r) { if (r.ok) S.events = r.data.events || []; if (!currentRun()) pickDefaultRun(); });
  }
  function loadAttendees(force) {
    if (!S.slug) return Promise.reject(new Error('no run'));
    if (!force && S.attendees.length && S.stats) return Promise.resolve();
    return api('/api/admin/events/' + enc(S.slug) + '/attendees').then(function (r) {
      if (!r.ok) throw new Error('load');
      S.attendees = r.data.attendees || []; S.stats = r.data.stats || null;
    });
  }
  function reload(then) { S.attendees = []; S.stats = null; loadAttendees().then(then || render).catch(function () {}); }

  /* ───────── Today ───────── */
  function viewToday() {
    var run = currentRun();
    header(run ? run.title : 'No runs', 'Today', refreshBtn(function () { S.attendees = []; S.stats = null; loadEvents().then(viewToday); }));
    var v = view();
    if (!S.events.length) {
      v.appendChild(el('div', { class: 'card' }, el('p', { class: 'muted', text: 'No runs yet.' }),
        el('button', { class: 'btn', style: 'margin-top:14px', text: 'Create a run', onclick: function () { S.editing = null; openSub('runEdit'); } })));
      return;
    }
    v.appendChild(runPicker(viewToday));
    var hero = el('div', { class: 'hero', style: 'margin-top:14px' });
    var body = el('div', { style: 'margin-top:14px' }, el('div', { class: 'skel', style: 'height:86px' }));
    v.appendChild(hero); v.appendChild(body);

    loadAttendees().then(function () {
      var st = S.stats || { tickets: 0, checked_in: 0, revenue: 0 };
      var pct = st.tickets ? Math.round(st.checked_in / st.tickets * 100) : 0;
      hero.textContent = '';
      hero.appendChild(el('div', { class: 'lbl', style: 'color:var(--lime)', text: 'Checked in' }));
      hero.appendChild(el('div', { class: 'row', style: 'align-items:baseline;gap:8px' },
        el('div', { class: 'big', text: String(st.checked_in) }), el('div', { class: 'of', text: 'of ' + st.tickets })));
      hero.appendChild(el('div', { class: 'bar' }, el('i', { style: 'width:' + pct + '%' })));
      hero.appendChild(el('div', { class: 'of', style: 'margin-top:10px', text: pct + '% through the door' }));

      body.textContent = '';
      body.appendChild(el('div', { class: 'grid2' },
        stat('Tickets', String(st.tickets)), stat('Revenue', money(st.revenue))));
      body.appendChild(el('div', { class: 'grid2', style: 'margin-top:12px' },
        stat('Still to come', String(S.attendees.filter(function (a) { return a.status === 'valid'; }).length)),
        stat('Cancelled', String(S.attendees.filter(function (a) { return a.status === 'void'; }).length))));
      body.appendChild(el('button', { class: 'btn', style: 'margin-top:18px', onclick: function () { go('scan'); } }, ICON.scan(), 'Open scanner'));
      stuckBadge(body);
    }).catch(function () { body.textContent = ''; body.appendChild(el('div', { class: 'card' }, el('p', { class: 'muted', text: 'Could not load this run.' }))); });
  }
  function stat(k, v) { return el('div', { class: 'stat' }, el('div', { class: 'k', text: k }), el('div', { class: 'v', text: v })); }
  function stuckBadge(box) {
    api('/api/admin/orders/stuck').then(function (r) {
      var n = (r.ok && r.data.orders && r.data.orders.length) || 0;
      if (!n) return;
      box.appendChild(el('button', { class: 'card', style: 'margin-top:14px;border-color:rgba(255,176,32,.35);width:100%;text-align:left',
        onclick: function () { openSub('stuck'); } },
        el('div', { class: 'row' }, el('div', { style: 'flex:1' },
          el('div', { style: 'font-weight:600', text: n + ' payment' + (n === 1 ? '' : 's') + ' to check' }),
          el('div', { class: 'muted', style: 'font-size:13px;margin-top:3px', text: 'Started paying, never confirmed.' })),
          el('span', { class: 'chev', text: '›' }))));
    }).catch(function () {});
  }

  /* ───────── Scan ───────── */
  var cam = { stream: null, raf: 0, video: null, canvas: null, ctx: null, last: '', at: 0, busy: false, audio: null };
  function stopCam() {
    cancelAnimationFrame(cam.raf);
    if (cam.stream) cam.stream.getTracks().forEach(function (t) { t.stop(); });
    cam.stream = null;
  }
  function beep(good) {
    try {
      if (!cam.audio) cam.audio = new (window.AudioContext || window.webkitAudioContext)();
      var c = cam.audio, o = c.createOscillator(), g = c.createGain();
      o.type = 'square'; o.frequency.value = good ? 880 : 220; g.gain.value = .07;
      o.connect(g); g.connect(c.destination); o.start(); o.stop(c.currentTime + (good ? .12 : .3));
    } catch (e) {}
  }
  /* The live count of coffees handed over, as the server knows it — not just this
     phone's tally, so two people scanning at two counters see the same number. */
  function paintCoffee() {
    var box = document.getElementById('cbar');
    if (!box) return;
    var c = S.coffee;
    box.textContent = '';
    if (!c) { box.appendChild(el('div', { class: 'of', text: 'Counting\u2026' })); return; }
    var pct = c.stock ? Math.min(100, Math.round(c.taken / c.stock * 100)) : 0;
    box.appendChild(el('div', { class: 'lbl', style: 'color:var(--lime)', text: 'Coffees given' }));
    box.appendChild(el('div', { class: 'row', style: 'align-items:baseline;gap:8px' },
      el('div', { class: 'big', text: String(c.taken) }),
      el('div', { class: 'of', text: c.stock ? 'of ' + c.stock : 'so far' })));
    if (c.stock) {
      box.appendChild(el('div', { class: 'bar' }, el('i', { style: 'width:' + pct + '%' })));
      box.appendChild(el('div', { class: 'of', style: 'margin-top:10px',
        text: c.left + (c.left === 1 ? ' coffee left' : ' coffees left') }));
    }
  }
  function loadCoffee() {
    return api('/api/admin/coffee?event_slug=' + encodeURIComponent(S.slug || ''))
      .then(function (r) { if (r.ok) { S.coffee = r.data; paintCoffee(); } })
      .catch(function () {});
  }
  function viewScan() {
    var run = currentRun();
    var coffee = S.mode === 'coffee';
    header(run ? run.title : 'Scan', coffee ? 'Free coffee' : 'Door check-in',
      el('div', { class: 'icon-btn', id: 'scount', style: 'width:auto;padding:0 13px;font-family:var(--head);font-weight:700;color:var(--lime)',
        text: coffee ? (S.coffee ? String(S.coffee.taken) : '\u2014') : String(S.scanned) }));
    var v = view();
    if (!S.events.length) { v.appendChild(el('div', { class: 'card' }, el('p', { class: 'muted', text: 'No runs to scan for.' }))); return; }

    // Same ticket QR, two independent jobs: letting someone in, and handing over their coffee.
    var seg = el('div', { class: 'seg' });
    [['entry', 'Entry'], ['coffee', 'Coffee']].forEach(function (m) {
      seg.appendChild(el('button', { class: S.mode === m[0] ? 'on' : '', text: m[1],
        onclick: function () { if (S.mode === m[0]) return; S.mode = m[0]; stopCam(); render(); } }));
    });
    v.appendChild(seg);

    v.appendChild(runPicker(viewScan));
    if (coffee) {
      v.appendChild(el('div', { class: 'hero', id: 'cbar', style: 'margin-top:14px' }));
      paintCoffee();
      loadCoffee();
    }
    var verdict = el('div', { class: 'verdict', style: 'margin-top:14px' },
      el('div', { class: 'muted', text: coffee ? 'Scan a ticket QR to hand over one coffee' : 'Point the camera at a ticket QR' }));
    var camBox = el('div', { class: 'cam', style: 'margin-top:14px' });
    var manual = el('input', { class: 'input', placeholder: 'Or type the code', autocapitalize: 'characters', autocomplete: 'off' });
    v.appendChild(verdict); v.appendChild(camBox);
    v.appendChild(el('div', { style: 'margin-top:16px' }, el('label', { class: 'lbl', text: 'Manual entry' }), manual,
      el('button', { class: 'btn ghost sm', style: 'margin-top:10px', text: 'Check this code',
        onclick: function () { if (manual.value.trim()) { send(manual.value.trim(), verdict, true); manual.value = ''; } } })));
    startCam(camBox, verdict);
  }
  function startCam(box, verdict) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      box.appendChild(el('div', { style: 'padding:24px;text-align:center' }, el('p', { class: 'muted', text: 'No camera here. Type the code below instead.' })));
      return;
    }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false })
      .then(function (stream) {
        if (S.tab !== 'scan' || S.sub) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
        cam.stream = stream;
        cam.video = el('video', { playsinline: 'playsinline', muted: 'muted', autoplay: 'autoplay' });
        cam.video.muted = true; cam.video.srcObject = stream;
        box.textContent = '';
        box.appendChild(cam.video); box.appendChild(el('div', { class: 'reticle' })); box.appendChild(el('div', { class: 'scanline' }));
        cam.canvas = document.createElement('canvas');
        cam.ctx = cam.canvas.getContext('2d', { willReadFrequently: true });
        cam.video.play().then(loop, loop);
        function loop() { cam.raf = requestAnimationFrame(function () { tickScan(verdict); }); }
      })
      .catch(function () {
        box.textContent = '';
        box.appendChild(el('div', { style: 'padding:24px;text-align:center' },
          el('p', { class: 'muted', text: 'Camera blocked. Allow it for this site, or type the code below.' })));
      });
  }
  function tickScan(verdict) {
    if (S.tab !== 'scan' || S.sub || !cam.stream) return;
    var v = cam.video;
    if (!cam.busy && v && v.readyState === v.HAVE_ENOUGH_DATA) {
      var w = Math.min(520, v.videoWidth), h = Math.round(v.videoHeight * (w / v.videoWidth));
      if (w > 0 && h > 0) {
        cam.canvas.width = w; cam.canvas.height = h;
        cam.ctx.drawImage(v, 0, 0, w, h);
        var found = window.jsQR(cam.ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
        if (found && found.data) send(found.data, verdict, false);
      }
    }
    cam.raf = requestAnimationFrame(function () { tickScan(verdict); });
  }
  function send(raw, verdict, manual) {
    var now = Date.now();
    if (!manual && raw === cam.last && now - cam.at < 1600) { cam.at = now; return; }
    cam.last = raw; cam.at = now; cam.busy = true;
    if (S.mode === 'coffee') return sendCoffee(raw, show);
    post('/api/admin/scan', { code: raw, event_slug: S.slug || undefined }).then(function (r) {
      if (!r.ok) return show('bad', 'ERROR', 'Could not check this ticket', '');
      var d = r.data, who = d.holder_name || '';
      var part = d.quantity > 1 ? 'Ticket ' + d.seq + ' of ' + d.quantity : '';
      if (d.result === 'ok') {
        S.scanned++; S.stats = null; S.attendees = [];
        var c = document.getElementById('scount'); if (c) c.textContent = String(S.scanned);
        show('ok', 'ALLOWED', who, [d.ticket_type, part, d.member ? 'MEMBER' : ''].filter(Boolean).join(' · '));
      } else if (d.result === 'already_used') show('bad', 'ALREADY USED', who, d.checked_in_at ? 'In at ' + UB.fmtTime(d.checked_in_at) : '');
      else if (d.result === 'wrong_event') show('warn', 'WRONG RUN', who, 'For: ' + (d.event_title || 'another run'));
      else if (d.result === 'void') show('bad', 'CANCELLED', who, 'This ticket was cancelled');
      else show('bad', 'INVALID', 'Not a valid ticket', '');
    }).catch(function (e) {
      if (String(e.message) !== '401') show('bad', 'NO SIGNAL', 'Could not reach the server', 'Check your connection');
    }).then(function () { setTimeout(function () { cam.busy = false; }, 900); });

    function show(kind, big, who, sub) {
      verdict.className = 'verdict ' + kind; verdict.textContent = '';
      verdict.appendChild(el('div', { class: 'vb', text: big }));
      if (who) verdict.appendChild(el('div', { style: 'font-weight:600;font-size:17px;margin-top:6px', text: who }));
      if (sub) verdict.appendChild(el('div', { class: 'muted', style: 'font-size:13.5px;margin-top:4px', text: sub }));
      beep(kind === 'ok'); buzz(kind === 'ok' ? 70 : [110, 70, 110]);
    }
  }
  /* One coffee per ticket. The server decides; a repeat scan comes back already_taken
     with the time it went, so staff can show the person when they took it. */
  function sendCoffee(raw, show) {
    post('/api/admin/coffee', { code: raw, event_slug: S.slug || undefined }).then(function (r) {
      if (!r.ok) return show('bad', 'ERROR', 'Could not check this ticket', '');
      var d = r.data, who = d.holder_name || '';
      var left = d.left === null || d.left === undefined ? '' : d.left + ' of ' + d.stock + ' left';
      if (typeof d.taken === 'number') {
        S.coffee = { taken: d.taken, stock: d.stock, left: d.left };
        paintCoffee();
        var c = document.getElementById('scount'); if (c) c.textContent = String(d.taken);
      }
      if (d.result === 'ok') {
        S.coffees++; S.stats = null;
        show('ok', 'COFFEE OK', who, left);
      } else if (d.result === 'already_taken') {
        show('bad', 'ALREADY TAKEN', who, d.coffee_at ? 'Coffee at ' + UB.fmtTime(d.coffee_at) : 'This ticket already had its coffee');
      } else if (d.result === 'not_eligible') {
        show('warn', 'NO COFFEE', who, 'Tagged ' + (d.tag || 'no coffee') + ' \u00B7 allow it on their row in People');
      } else if (d.result === 'sold_out') show('warn', 'NONE LEFT', 'All ' + d.stock + ' coffees are gone', who);
      else if (d.result === 'wrong_event') show('warn', 'WRONG RUN', who, 'For: ' + (d.event_title || 'another run'));
      else if (d.result === 'void') show('bad', 'CANCELLED', who, 'This ticket was cancelled');
      else show('bad', 'INVALID', 'Not a valid ticket', '');
    }).catch(function (e) {
      if (String(e.message) !== '401') show('bad', 'NO SIGNAL', 'Could not reach the server', 'Check your connection');
    }).then(function () { setTimeout(function () { cam.busy = false; }, 900); });
  }

  /* ───────── People ───────── */
  function viewPeople() {
    var run = currentRun();
    header(run ? run.title : 'People', 'Attendees', refreshBtn(function () { reload(viewPeople); }));
    var v = view();
    if (!S.events.length) { v.appendChild(el('div', { class: 'card' }, el('p', { class: 'muted', text: 'No runs yet.' }))); return; }
    v.appendChild(runPicker(viewPeople));

    var search = el('input', { class: 'input', style: 'margin-top:14px', placeholder: 'Search name, phone, email, code', value: S.q, autocomplete: 'off' });
    var seg = el('div', { class: 'seg' });
    [['all', 'All'], ['valid', 'Not in'], ['used', 'Checked in'], ['void', 'Cancelled']].forEach(function (f) {
      seg.appendChild(el('button', { class: S.filter === f[0] ? 'on' : '', text: f[1], onclick: function () { S.filter = f[0]; paint(); } }));
    });
    var list = el('div', { style: 'margin-top:14px' });
    var bar = el('div', { class: 'barbtn hide' });
    v.appendChild(search); v.appendChild(seg); v.appendChild(list); v.appendChild(bar);
    search.addEventListener('input', function () { S.q = search.value.toLowerCase().trim(); paint(); });

    for (var i = 0; i < 4; i++) list.appendChild(el('div', { class: 'skel', style: 'height:70px;margin-bottom:9px' }));
    loadAttendees().then(paint).catch(function () { list.textContent = ''; list.appendChild(el('p', { class: 'muted', text: 'Could not load attendees.' })); });

    function rows() {
      return S.attendees.filter(function (a) {
        if (S.filter !== 'all' && a.status !== S.filter) return false;
        if (!S.q) return true;
        return [a.holder_name, a.buyer_name, a.buyer_phone, a.buyer_email, a.code, a.tag].join(' ').toLowerCase().indexOf(S.q) !== -1;
      });
    }
    function paint() {
      [].forEach.call(seg.children, function (b, i) { b.classList.toggle('on', ['all', 'valid', 'used', 'void'][i] === S.filter); });
      var list2 = rows();
      list.textContent = '';
      var head = el('div', { class: 'row', style: 'justify-content:space-between;margin-bottom:10px' },
        el('div', { class: 'lbl', style: 'margin:0', text: list2.length + (list2.length === 1 ? ' person' : ' people') }),
        el('button', { class: 'lbl', style: 'margin:0;color:var(--lime)', text: S.bulk ? 'Done' : 'Select',
          onclick: function () { S.bulk = !S.bulk; S.picked = {}; paint(); } }));
      list.appendChild(head);
      if (!list2.length) { list.appendChild(el('p', { class: 'muted', style: 'text-align:center;padding:30px 0', text: 'Nobody here.' })); bar.className = 'barbtn hide'; return; }
      list2.forEach(function (a) {
        var inside = a.status === 'used';
        var bits = [a.type_name];
        if (a.member_free && a.seq === 1) bits.push('Member');
        if (inside && a.checked_in_at) bits.push('In at ' + UB.fmtTime(a.checked_in_at));
        var on = !!S.picked[a.code];
        list.appendChild(el('button', { class: 'person', onclick: function () {
            if (S.bulk) { if (on) delete S.picked[a.code]; else S.picked[a.code] = a; paint(); }
            else sheet(a);
          } },
          S.bulk ? el('div', { class: 'chk' + (on ? ' on' : ''), text: on ? '✓' : '' })
                 : el('div', { class: 'ava' + (inside ? ' in' : ''), text: (a.holder_name || '?').trim().charAt(0).toUpperCase() }),
          el('div', { style: 'flex:1;min-width:0;text-align:left' },
            el('div', { class: 'nm', text: a.holder_name || '(no name)' }),
            el('div', { class: 'mt', text: bits.filter(Boolean).join(' · ') })),
          a.tag && a.tag !== 'general' ? el('span', { class: 'pill tag', text: a.tag }) : null,
          a.status === 'void' ? el('span', { class: 'pill bad', text: 'void' })
            : inside ? el('span', { class: 'pill in', text: 'in' }) : el('span', { class: 'pill', text: 'out' })));
      });
      drawBar();
    }
    function picked() { return Object.keys(S.picked).map(function (k) { return S.picked[k]; }); }
    function drawBar() {
      var n = picked().length;
      bar.textContent = '';
      if (!S.bulk || !n) { bar.className = 'barbtn hide'; return; }
      bar.className = 'barbtn';
      bar.appendChild(el('button', { class: 'btn ghost', text: 'Message (' + n + ')', onclick: function () { S.msgTo = picked(); openSub('message'); } }));
      bar.appendChild(el('button', { class: 'btn ghost', text: 'Resend', onclick: bulkResend }));
      bar.appendChild(el('button', { class: 'btn bad', text: 'Cancel', onclick: bulkCancel }));
      bar.appendChild(el('button', { class: 'btn bad', text: 'Delete', onclick: bulkDelete }));
    }
    function bulkResend() {
      var ids = {}; picked().forEach(function (a) { ids[a.order_id] = 1; });
      var list3 = Object.keys(ids);
      if (!confirm('Resend the ticket email for ' + list3.length + ' booking(s)?')) return;
      toast('Sending…');
      post('/api/admin/orders/bulk-resend', { order_ids: list3 }).then(function (r) {
        toast(r.ok ? 'Sent ' + (r.data.sent || 0) + ', failed ' + (r.data.failed || 0) + '.' : fail(r), r.ok ? 'ok' : 'bad');
        S.picked = {}; paint();
      }).catch(function () {});
    }
    function bulkDelete() {
      var t = picked();
      if (!t.length) return;
      if (!confirm('Permanently DELETE ' + t.length + ' entr' + (t.length === 1 ? 'y' : 'ies') + '?\n\nThis removes them from the list, sales totals and insights. It cannot be undone.')) return;
      toast('Deleting\u2026');
      var done = 0, failed = 0;
      t.reduce(function (c, a) {
        return c.then(function () { return post('/api/admin/tickets/' + enc(a.code) + '/delete', {}).then(function (r) { r.ok ? done++ : failed++; }); });
      }, Promise.resolve()).then(function () {
        toast(done + ' deleted' + (failed ? ', ' + failed + ' failed' : '') + '.', failed ? 'bad' : 'ok');
        S.picked = {}; S.bulk = false; reload(viewPeople);
      });
    }
    function bulkCancel() {
      var t = picked().filter(function (a) { return a.status === 'valid'; });
      if (!t.length) return toast('Nothing cancellable selected.', 'bad');
      if (!confirm('Cancel ' + t.length + ' ticket(s)? Their QR codes stop working.')) return;
      var notify = confirm('Also email each buyer to tell them?');
      toast('Cancelling…');
      var done = 0, failed = 0;
      t.reduce(function (c, a) {
        return c.then(function () { return post('/api/admin/tickets/' + enc(a.code) + '/cancel', { reason: '', notify: notify }).then(function (r) { r.ok ? done++ : failed++; }); });
      }, Promise.resolve()).then(function () {
        toast(done + ' cancelled' + (failed ? ', ' + failed + ' failed' : '') + '.', failed ? 'bad' : 'ok');
        S.picked = {}; S.bulk = false; reload(viewPeople);
      });
    }
  }

  /* ───────── attendee sheet ───────── */
  function sheet(a) {
    var scrim = el('div', { class: 'scrim', onclick: close });
    var box = el('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Attendee actions' });
    document.body.appendChild(scrim); document.body.appendChild(box);
    function close() { scrim.remove(); box.remove(); }
    function done(label) { toast(label, 'ok'); buzz(60); close(); reload(render); }
    function act(action, label, body) {
      return function () {
        post('/api/admin/tickets/' + enc(a.code) + '/' + action, body || {}).then(function (r) {
          if (!r.ok) return toast(fail(r), 'bad');
          done(label);
        }).catch(function () {});
      };
    }
    var tags = [el('span', { class: 'pill' + (a.status === 'used' ? ' in' : a.status === 'void' ? ' bad' : ''), text: a.status === 'used' ? 'checked in' : a.status === 'void' ? 'cancelled' : 'not in yet' })];
    if (a.tag && a.tag !== 'general') tags.push(el('span', { class: 'pill tag', text: a.tag }));
    if (a.member_free && a.seq === 1) tags.push(el('span', { class: 'pill ok', text: 'member' }));
    if (a.source && a.source !== 'online') tags.push(el('span', { class: 'pill', text: a.source }));

    box.appendChild(el('div', { class: 'grab' }));
    box.appendChild(el('h2', { style: 'font-size:24px', text: a.holder_name || '(no name)' }));
    box.appendChild(el('div', { class: 'row', style: 'flex-wrap:wrap;gap:7px;margin:12px 0 16px' }, tags));
    box.appendChild(el('div', { class: 'card', style: 'padding:14px' },
      kv('Ticket', a.type_name), kv('Code', a.code), kv('Phone', a.buyer_phone), kv('Email', a.buyer_email),
      kv('Paid', a.amount ? money(a.amount) : 'Free'), kv('Email status', a.email_status), kv('Note', a.note)));

    if (a.buyer_phone) box.appendChild(el('div', { class: 'grid2', style: 'margin-top:14px' },
      el('a', { class: 'btn ghost sm', href: 'tel:+91' + a.buyer_phone, text: 'Call' }),
      el('a', { class: 'btn ghost sm', href: 'https://wa.me/91' + a.buyer_phone, target: '_blank', rel: 'noopener', text: 'WhatsApp' })));

    if (a.status === 'valid') box.appendChild(el('button', { class: 'btn', style: 'margin-top:12px', text: 'Check in', onclick: act('checkin', 'Checked in.') }));
    if (a.status === 'used') box.appendChild(el('button', { class: 'btn ghost', style: 'margin-top:12px', text: 'Undo check-in', onclick: act('undo-checkin', 'Check-in undone.') }));
    if (a.status === 'void') box.appendChild(el('button', { class: 'btn ghost', style: 'margin-top:12px', text: 'Restore ticket', onclick: act('restore', 'Ticket restored.') }));

    box.appendChild(el('div', { class: 'grid2', style: 'margin-top:12px' },
      el('button', { class: 'btn ghost sm', text: 'Edit name', onclick: function () {
        var n = prompt('Name on this ticket:', a.holder_name); if (n === null) return;
        n = n.trim().replace(/\s+/g, ' '); if (!n || n === a.holder_name) return;
        post('/api/admin/tickets/' + enc(a.code) + '/rename', { holder_name: n }).then(function (r) { r.ok ? done('Name updated.') : toast(fail(r), 'bad'); }).catch(function () {});
      } }),
      el('button', { class: 'btn ghost sm', text: 'Edit phone', onclick: function () {
        var p = prompt('Phone for this booking (changes the whole order):', a.buyer_phone); if (p === null) return;
        p = p.trim(); if (!p || p === a.buyer_phone) return;
        post('/api/admin/orders/' + enc(a.order_id) + '/update', { buyer_phone: p }).then(function (r) { r.ok ? done('Phone updated.') : toast(fail(r), 'bad'); }).catch(function () {});
      } })));
    box.appendChild(el('div', { class: 'grid2', style: 'margin-top:10px' },
      el('button', { class: 'btn ghost sm', text: 'Edit email', onclick: function () {
        var m = prompt('Email for this booking:', a.buyer_email); if (m === null) return;
        m = m.trim(); if (!m || m === a.buyer_email) return;
        post('/api/admin/orders/' + enc(a.order_id) + '/update', { buyer_email: m }).then(function (r) {
          if (!r.ok) return toast(fail(r), 'bad');
          if (confirm('Email updated. Send the ticket there now?')) post('/api/admin/orders/bulk-resend', { order_ids: [a.order_id] }).then(function () { done('Email updated and sent.'); });
          else done('Email updated.');
        }).catch(function () {});
      } }),
      el('button', { class: 'btn ghost sm', text: a.tag === 'influencer' ? 'Mark general' : 'Mark influencer', onclick: function () {
        var next = a.tag === 'influencer' ? 'general' : 'influencer';
        post('/api/admin/orders/' + enc(a.order_id) + '/update', { tag: next }).then(function (r) { r.ok ? done('Tagged ' + next + '.') : toast(fail(r), 'bad'); }).catch(function () {});
      } })));
    // Coffee for this one person, over whatever their tag says. Their QR never changes.
    var cState = a.coffee_at ? 'taken' : (a.coffee_ok === 1 ? 'yes' : a.coffee_ok === 0 ? 'no' : 'tag');
    box.appendChild(el('div', { class: 'kv', style: 'margin-top:10px' },
      el('span', { text: 'Coffee' }),
      el('span', { text: a.coffee_at ? 'Taken at ' + UB.fmtTime(a.coffee_at)
        : cState === 'yes' ? 'Allowed, whatever the tag'
        : cState === 'no' ? 'Refused, whatever the tag'
        : 'By tag (' + (a.tag || 'general') + ')' })));
    if (!a.coffee_at) {
      box.appendChild(el('div', { class: 'seg', style: 'margin-top:4px' },
        [['tag', 'By tag'], ['yes', 'Allow'], ['no', 'Refuse']].map(function (o) {
          return el('button', { class: cState === o[0] ? 'on' : '', text: o[1], onclick: function () {
            post('/api/admin/coffee/allow', { code: a.code, on: o[0] === 'tag' ? null : o[0] === 'yes' })
              .then(function (r) { r.ok ? done('Coffee: ' + o[1].toLowerCase() + '.') : toast(fail(r), 'bad'); }).catch(function () {});
          } });
        })));
    }
    box.appendChild(el('button', { class: 'btn ghost sm', style: 'margin-top:10px', text: 'Resend ticket email', onclick: function () {
      toast('Sending…');
      post('/api/admin/orders/bulk-resend', { order_ids: [a.order_id] }).then(function (r) { r.ok ? done('Ticket email sent.') : toast(fail(r), 'bad'); }).catch(function () {});
    } }));

    if (a.status !== 'void') box.appendChild(el('button', { class: 'btn bad', style: 'margin-top:12px', text: 'Cancel ticket', onclick: function () {
      if (!confirm('Cancel the ticket for ' + (a.holder_name || 'this person') + '? Their QR stops working and the seat is freed.')) return;
      var notify = a.buyer_email && confirm('Also email ' + a.buyer_email + ' to tell them?');
      act('cancel', 'Ticket cancelled.', { reason: '', notify: !!notify })();
    } }));
    box.appendChild(el('button', { class: 'btn bad', style: 'margin-top:10px', text: 'Delete permanently', onclick: function () {
      if (!confirm('Permanently DELETE ' + (a.holder_name || 'this entry') + '?\n\nThis removes them from the list, sales totals and insights. It cannot be undone.')) return;
      act('delete', 'Entry deleted.')();
    } }));
    box.appendChild(el('button', { class: 'btn ghost sm', style: 'margin-top:16px', text: 'Close', onclick: close }));

    function kv(k, v) { return v ? el('div', { class: 'kv' }, el('span', { text: k }), el('span', { style: 'text-align:right;overflow-wrap:anywhere', text: String(v) })) : null; }
  }

  /* ───────── More ───────── */
  function viewMore() {
    header('More', 'UNBOUND Ops');
    var v = view();
    var run = currentRun();
    function row(title, desc, fn, cls) {
      return el('button', { class: 'mrow' + (cls ? ' ' + cls : ''), onclick: fn },
        el('span', { class: 't' }, title, desc ? el('span', { class: 'd', text: desc }) : null),
        el('span', { class: 'chev', text: '›' }));
    }
    v.appendChild(el('div', { class: 'lbl', text: 'This run' }));
    v.appendChild(el('div', { class: 'menu' },
      row('Runs', 'Create and edit runs, prices, coupons', function () { openSub('runs'); }),
      row('Add a ticket by hand', 'Complimentary, cash or UPI', function () { openSub('addHand'); }),
      row('Import from Playo', 'Turn Playo buyers into UNBOUND tickets', function () { openSub('playo'); }),
      row('Message everyone', 'Email all buyers of this run', function () { S.msgTo = null; openSub('message'); }),
      row('Payments to check', 'Paid but no ticket', function () { openSub('stuck'); }),
      row('Export attendees (CSV)', 'This run, as a spreadsheet', function () {
        if (!run) return toast('Pick a run first.', 'bad');
        download('/api/admin/events/' + enc(run.slug) + '/attendees?format=csv', run.slug + '-attendees.csv');
      })));

    v.appendChild(el('div', { class: 'lbl', style: 'margin-top:20px', text: 'Business' }));
    v.appendChild(el('div', { class: 'menu' },
      row('Insights', 'Revenue, attendance, coupons', function () { openSub('insights'); }),
      row('Monthly members', 'Who is active', function () { openSub('members'); }),
      row('Activity log', 'What changed and when', function () { openSub('log'); }),
      row('Export members (CSV)', 'All monthly members', function () {
        download('/api/admin/members?format=csv&status=all', 'unbound-members.csv');
      }),
      row('Email me a summary', 'Today\u2019s numbers to your inbox', function () {
        toast('Sending…');
        post('/api/admin/summary').then(function (r) {
          var d = r.data || {};
          toast(r.ok && d.sent ? 'Summary sent to ' + d.to : (d.reason || d.error || 'Nothing sent.'), r.ok && d.sent ? 'ok' : 'bad');
        }).catch(function () {});
      })));

    v.appendChild(el('div', { class: 'lbl', style: 'margin-top:20px', text: 'Links' }));
    v.appendChild(el('div', { class: 'menu' },
      el('a', { class: 'mrow', href: run ? '/run?e=' + enc(run.slug) : '/run', target: '_blank', rel: 'noopener' },
        el('span', { class: 't' }, 'Booking page', el('span', { class: 'd', text: 'What runners see' })), el('span', { class: 'chev', text: '↗' })),
      el('a', { class: 'mrow', href: '/', target: '_blank', rel: 'noopener' },
        el('span', { class: 't' }, 'Main site', el('span', { class: 'd', text: 'unboundrunclub.in' })), el('span', { class: 'chev', text: '↗' }))));

    v.appendChild(el('div', { class: 'card', style: 'margin-top:20px' },
      el('div', { class: 'lbl', text: 'Install' }),
      el('p', { class: 'muted', style: 'font-size:13.5px', text: 'iPhone: Share \u2192 Add to Home Screen. Android: menu \u2192 Install app.' })));
    v.appendChild(el('button', { class: 'btn bad', style: 'margin-top:14px', text: 'Sign out',
      onclick: function () { if (confirm('Sign out of UNBOUND Ops on this phone?')) { setToken(''); S.events = []; S.attendees = []; lock(); } } }));
    v.appendChild(el('button', { class: 'muted', style: 'display:block;width:100%;text-align:center;font-size:12px;margin-top:18px',
      text: 'Build ' + BUILD + ' \u00B7 tap to force update',
      onclick: function () {
        toast('Updating\u2026');
        var done = function () { location.reload(true); };
        if ('serviceWorker' in navigator) {
          navigator.serviceWorker.getRegistrations().then(function (rs) {
            return Promise.all(rs.map(function (r) { return r.unregister(); }));
          }).then(function () {
            return caches && caches.keys ? caches.keys().then(function (k) { return Promise.all(k.map(function (n) { return caches.delete(n); })); }) : null;
          }).then(done, done);
        } else done();
      } }));
  }

  /* ───────── sub-screens ───────── */
  function field(label, node, hint) {
    return el('div', { class: 'fld' }, el('label', { class: 'lbl', text: label }), node,
      hint ? el('p', { class: 'muted', style: 'font-size:12.5px;margin-top:6px', text: hint }) : null);
  }

  SUBS.stuck = function () {
    header('Payments to check', 'Paid but no ticket', null, true);
    var v = view();
    v.appendChild(el('p', { class: 'muted', style: 'font-size:13.5px;margin-bottom:14px', text: 'These started paying but we never got confirmation. "Check payment" asks Razorpay and issues the ticket if the money arrived.' }));
    var box = el('div', null, el('div', { class: 'skel', style: 'height:80px' }));
    v.appendChild(box);
    api('/api/admin/orders/stuck').then(function (r) {
      var list = (r.ok && r.data.orders) || [];
      box.textContent = '';
      if (!list.length) return box.appendChild(el('div', { class: 'card' }, el('p', { class: 'muted', text: 'Nothing to check. All clear.' })));
      list.forEach(function (o) {
        box.appendChild(el('div', { class: 'card', style: 'margin-top:12px' },
          el('div', { style: 'font-weight:600;font-size:16px', text: o.buyer_name || '(no name)' }),
          el('div', { class: 'muted', style: 'font-size:13px;margin-top:4px', text: [o.title, o.buyer_phone, money(o.amount), UB.fmtWhen(o.created_at)].filter(Boolean).join(' · ') }),
          el('div', { class: 'grid2', style: 'margin-top:14px' },
            el('button', { class: 'btn sm', text: 'Check payment', onclick: function () {
              toast('Asking Razorpay…');
              post('/api/admin/orders/' + enc(o.id) + '/reconcile').then(function (r2) {
                var d = r2.data || {};
                if (!r2.ok) return toast(fail(r2), 'bad');
                if (d.paid) { toast(d.already ? 'Already confirmed.' : 'Paid. ' + d.tickets + ' ticket(s) issued.', 'ok'); SUBS.stuck(); }
                else toast('Razorpay has no successful payment for this order.', 'bad');
              }).catch(function () {});
            } }),
            el('button', { class: 'btn bad sm', text: 'Remove', onclick: function () {
              if (!confirm('Remove this unconfirmed attempt for ' + (o.buyer_name || 'this person') + '? Only do this for abandoned attempts.')) return;
              post('/api/admin/orders/' + enc(o.id) + '/delete').then(function (r3) {
                if (!r3.ok) return toast(fail(r3), 'bad');
                toast('Removed.', 'ok'); SUBS.stuck();
              }).catch(function () {});
            } }))));
      });
    }).catch(function () { box.textContent = ''; box.appendChild(el('p', { class: 'muted', text: 'Could not load.' })); });
  };

  SUBS.addHand = function () {
    var run = currentRun();
    header('Add by hand', run ? run.title : '', null, true);
    var v = view();
    if (!run) { v.appendChild(el('p', { class: 'muted', text: 'Pick a run first.' })); return; }
    var types = run.ticket_types && run.ticket_types.length ? run.ticket_types : [{ id: 'general', name: 'General' }];
    var f = {
      name: el('input', { class: 'input', autocomplete: 'name' }),
      phone: el('input', { class: 'input', type: 'tel', inputmode: 'numeric', placeholder: '98765 43210' }),
      email: el('input', { class: 'input', type: 'email', autocomplete: 'email' }),
      type: el('select', { class: 'input' }, types.map(function (t) { return el('option', { value: t.id, text: t.name }); })),
      qty: el('input', { class: 'input', type: 'number', min: '1', max: '10', value: '1' }),
      pay: el('select', { class: 'input' }, el('option', { value: 'comp', text: 'Complimentary (free)' }), el('option', { value: 'cash', text: 'Paid cash / UPI to you' })),
      // Every tag the coffee rule knows about, since the tag decides who gets one.
      tag: el('select', { class: 'input' }, [['general', 'General'], ['playo', 'Playo'], ['influencer', 'Influencer'],
        ['volunteer', 'Volunteer (no coffee)'], ['sponsor', 'Sponsor'], ['dj', 'DJ']].map(function (t) {
          return el('option', { value: t[0], text: t[1] });
        })),
      note: el('input', { class: 'input', placeholder: 'Why (optional)' })
    };
    var send = el('input', { type: 'checkbox', checked: 'checked', style: 'width:22px;height:22px;accent-color:var(--lime)' });
    var btn = el('button', { class: 'btn', style: 'margin-top:8px', text: 'Add ticket' });
    v.appendChild(field('Full name', f.name));
    v.appendChild(field('Mobile number', f.phone));
    v.appendChild(field('Email', f.email));
    v.appendChild(el('div', { class: 'grid2' }, field('Ticket', f.type), field('How many', f.qty)));
    v.appendChild(el('div', { class: 'grid2' }, field('Payment', f.pay), field('Tag', f.tag)));
    v.appendChild(field('Note', f.note));
    v.appendChild(el('label', { class: 'row', style: 'gap:12px;margin:4px 0 18px' }, send, el('span', { style: 'font-size:14.5px', text: 'Email them the ticket now' })));
    v.appendChild(btn);
    btn.addEventListener('click', function () {
      btn.disabled = true; btn.textContent = 'Adding…';
      post('/api/admin/events/' + enc(run.slug) + '/tickets', {
        name: f.name.value, phone: f.phone.value, email: f.email.value,
        items: [{ id: f.type.value, quantity: Number(f.qty.value) || 0 }],
        payment: f.pay.value, tag: f.tag.value, note: f.note.value, send_email: send.checked
      }).then(function (r) {
        btn.disabled = false; btn.textContent = 'Add ticket';
        if (!r.ok) return toast(fail(r), 'bad');
        toast('Ticket added for ' + f.name.value + '.', 'ok'); buzz(60);
        S.attendees = []; S.stats = null; back();
      }).catch(function () { btn.disabled = false; btn.textContent = 'Add ticket'; });
    });
  };

  SUBS.playo = function () {
    var run = currentRun();
    header('Import Playo', run ? run.title : '', null, true);
    var v = view();
    if (!run) { v.appendChild(el('p', { class: 'muted', text: 'Pick a run first.' })); return; }
    var tag = el('select', { class: 'input' }, el('option', { value: 'general', text: 'Tag: General' }), el('option', { value: 'influencer', text: 'Tag: Influencer' }));
    var area = el('textarea', { class: 'input', placeholder: 'Name, email, phone — one buyer per line' });
    v.appendChild(el('p', { class: 'muted', style: 'font-size:13.5px;margin-bottom:14px', text: 'Paste Playo buyers to issue UNBOUND QR tickets. Emails are held back so nothing goes out until you send them.' }));
    v.appendChild(field('Tag', tag));
    v.appendChild(field('Buyers', area, 'One per line: name, email, phone'));
    v.appendChild(el('button', { class: 'btn', text: 'Import (hold emails)', onclick: function () {
      var rows = area.value.split(/\n+/).map(function (l) {
        var p = l.split(/[,\t]/).map(function (x) { return x.trim(); });
        return p[0] ? { name: p[0], email: p[1] || '', phone: p[2] || '' } : null;
      }).filter(Boolean);
      if (!rows.length) return toast('Nothing to import.', 'bad');
      if (!confirm('Import ' + rows.length + ' buyer(s)? Emails are held.')) return;
      toast('Importing…');
      post('/api/admin/events/' + enc(run.slug) + '/playo-import', { buyers: rows, send: false, tag: tag.value }).then(function (r) {
        if (!r.ok) return toast(fail(r), 'bad');
        var d = r.data || {};
        toast('Imported ' + (d.added !== undefined ? d.added : rows.length) + '.', 'ok');
        area.value = ''; S.attendees = []; S.stats = null;
      }).catch(function () {});
    } }));
    v.appendChild(el('button', { class: 'btn ghost', style: 'margin-top:12px', text: 'Send held ticket emails', onclick: function () {
      if (!confirm('Email the UNBOUND QR ticket to every imported Playo buyer who has not got one yet?')) return;
      toast('Sending…');
      post('/api/admin/events/' + enc(run.slug) + '/playo-send').then(function (r) {
        var d = r.data || {};
        toast(r.ok ? 'Sent ' + (d.sent || 0) + (d.failed ? ', failed ' + d.failed : '') + '.' : fail(r), r.ok ? 'ok' : 'bad');
      }).catch(function () {});
    } }));
  };

  SUBS.message = function () {
    var run = currentRun();
    var to = S.msgTo;
    header(to ? 'Message ' + to.length : 'Message everyone', run ? run.title : '', null, true);
    var v = view();
    if (!run) { v.appendChild(el('p', { class: 'muted', text: 'Pick a run first.' })); return; }
    var subject = el('input', { class: 'input', placeholder: 'Subject' });
    var text = el('textarea', { class: 'input', placeholder: 'What do you want to tell them?' });
    v.appendChild(el('p', { class: 'muted', style: 'font-size:13.5px;margin-bottom:14px',
      text: to ? 'Goes to the ' + to.length + ' selected booking(s).' : 'Goes to everyone with a live ticket for this run.' }));
    v.appendChild(field('Subject', subject));
    v.appendChild(field('Message', text));
    v.appendChild(el('button', { class: 'btn', text: 'Send', onclick: function () {
      if (!subject.value.trim() || !text.value.trim()) return toast('Subject and message are both needed.', 'bad');
      var ids = null;
      if (to) { var m = {}; to.forEach(function (a) { m[a.order_id] = 1; }); ids = Object.keys(m); }
      if (!confirm('Send this to ' + (ids ? ids.length + ' booking(s)' : 'everyone on this run') + '?')) return;
      toast('Sending…');
      post('/api/admin/events/' + enc(run.slug) + '/message', { subject: subject.value, message: text.value, order_ids: ids || undefined }).then(function (r) {
        var d = r.data || {};
        if (!r.ok) return toast(fail(r), 'bad');
        toast('Sent to ' + (d.sent || 0) + (d.failed ? ', failed ' + d.failed : '') + '.', 'ok');
        S.msgTo = null; S.picked = {}; S.bulk = false; back();
      }).catch(function () {});
    } }));
  };

  SUBS.insights = function () {
    header('Insights', 'Business', null, true);
    var v = view();
    var box = el('div', null, el('div', { class: 'skel', style: 'height:110px' }));
    v.appendChild(box);
    api('/api/admin/insights').then(function (r) {
      if (!r.ok) { box.textContent = ''; box.appendChild(el('p', { class: 'muted', text: 'Could not load insights.' })); return; }
      var d = r.data, t = d.totals || {};
      box.textContent = '';
      box.appendChild(el('div', { class: 'hero' },
        el('div', { class: 'lbl', style: 'color:var(--lime)', text: 'Total revenue' }),
        el('div', { class: 'big', text: money(t.total_revenue) }),
        el('div', { class: 'of', style: 'margin-top:6px', text: 'Tickets + memberships' })));
      box.appendChild(el('div', { class: 'grid2', style: 'margin-top:12px' },
        stat('Tickets', money(t.ticket_revenue)), stat('Memberships', money(t.membership_revenue))));
      box.appendChild(el('div', { class: 'grid2', style: 'margin-top:12px' },
        stat('Bookings', String(t.bookings || 0)), stat('Tickets sold', String(t.tickets_sold || 0))));
      box.appendChild(el('div', { class: 'grid2', style: 'margin-top:12px' },
        stat('Attendance', (t.attendance_rate || 0) + '%'), stat('Coupon discount', money(t.coupon_discount))));
      box.appendChild(el('div', { class: 'grid2', style: 'margin-top:12px' },
        stat('Members', String(t.total_members || 0)), stat('Active members', String(t.active_members || 0))));

      if (d.runs && d.runs.length) {
        box.appendChild(el('div', { class: 'lbl', style: 'margin-top:22px', text: 'By run' }));
        var m = el('div', { class: 'menu' });
        d.runs.forEach(function (x) {
          m.appendChild(el('div', { class: 'mrow' }, el('span', { class: 't' }, x.title || x.event_slug,
            el('span', { class: 'd', text: (x.tickets_sold || 0) + ' sold · ' + money(x.revenue) }))));
        });
        box.appendChild(m);
      }
      if (d.coupons && d.coupons.length) {
        box.appendChild(el('div', { class: 'lbl', style: 'margin-top:22px', text: 'Coupons' }));
        var c = el('div', { class: 'menu' });
        d.coupons.forEach(function (x) {
          c.appendChild(el('div', { class: 'mrow' }, el('span', { class: 't' }, x.code,
            el('span', { class: 'd', text: (x.used_count || 0) + ' used' + (x.label ? ' · ' + x.label : '') }))));
        });
        box.appendChild(c);
      }
    }).catch(function () { box.textContent = ''; box.appendChild(el('p', { class: 'muted', text: 'Could not reach the server.' })); });
  };

  SUBS.members = function () {
    header('Members', 'Monthly', null, true);
    var v = view();
    var search = el('input', { class: 'input', placeholder: 'Search name, phone, email', autocomplete: 'off' });
    var box = el('div', { style: 'margin-top:14px' }, el('div', { class: 'skel', style: 'height:80px' }));
    v.appendChild(search); v.appendChild(box);
    api('/api/admin/members').then(function (r) {
      if (!r.ok) { box.textContent = ''; box.appendChild(el('p', { class: 'muted', text: 'Could not load members.' })); return; }
      var all = r.data.members || [], counts = r.data.counts || {};
      function paint() {
        var q = search.value.toLowerCase().trim();
        var list = all.filter(function (m) { return !q || [m.name, m.phone, m.email].join(' ').toLowerCase().indexOf(q) !== -1; });
        box.textContent = '';
        box.appendChild(el('div', { class: 'grid2' },
          stat('Active', String(counts.active || 0)), stat('Total ever', String(counts.total || all.length))));
        box.appendChild(el('div', { class: 'lbl', style: 'margin-top:18px', text: list.length + ' shown' }));
        list.forEach(function (m) {
          var active = m.active === true || m.active === 1 || (m.access_until && m.access_until * 1000 > Date.now());
          box.appendChild(el('div', { class: 'person' },
            el('div', { class: 'ava' + (active ? ' in' : ''), text: (m.name || '?').trim().charAt(0).toUpperCase() }),
            el('div', { style: 'flex:1;min-width:0' },
              el('div', { class: 'nm', text: m.name || '(no name)' }),
              el('div', { class: 'mt', text: [m.phone, m.email].filter(Boolean).join(' · ') })),
            el('span', { class: 'pill' + (active ? ' in' : ''), text: active ? 'active' : 'lapsed' })));
        });
      }
      search.addEventListener('input', paint);
      paint();
    }).catch(function () { box.textContent = ''; box.appendChild(el('p', { class: 'muted', text: 'Could not reach the server.' })); });
  };

  SUBS.log = function () {
    header('Activity log', 'What changed', null, true);
    var v = view();
    var box = el('div', null, el('div', { class: 'skel', style: 'height:80px' }));
    v.appendChild(box);
    api('/api/admin/log').then(function (r) {
      var items = (r.data && r.data.log) || [];
      box.textContent = '';
      if (!items.length) return box.appendChild(el('p', { class: 'muted', text: 'Nothing yet.' }));
      var card = el('div', { class: 'card' });
      items.forEach(function (i) {
        card.appendChild(el('div', { class: 'logline' },
          el('div', { style: 'font-weight:600;font-size:14.5px', text: i.action }),
          el('div', { class: 'muted', style: 'font-size:12.5px;margin-top:3px', text: [UB.fmtWhen(i.at), i.target, i.detail].filter(Boolean).join(' · ') })));
      });
      box.appendChild(card);
    }).catch(function () { box.textContent = ''; box.appendChild(el('p', { class: 'muted', text: 'Could not reach the server.' })); });
  };

  /* runs list + editor */
  SUBS.runs = function () {
    header('Runs', 'Manage', el('button', { class: 'icon-btn', 'aria-label': 'New run', style: 'font-size:22px;color:var(--lime)', text: '+',
      onclick: function () { S.editing = null; openSub('runEdit'); } }), true);
    var v = view();
    var m = el('div', { class: 'menu' });
    S.events.forEach(function (e) {
      m.appendChild(el('button', { class: 'mrow', onclick: function () { S.editing = e; openSub('runEdit'); } },
        el('span', { class: 't' }, e.title, el('span', { class: 'd', text: [UB.fmtWhen(e.starts_at), e.status, (e.stats ? e.stats.tickets + ' sold' : '')].filter(Boolean).join(' · ') })),
        el('span', { class: 'chev', text: '›' })));
    });
    v.appendChild(S.events.length ? m : el('p', { class: 'muted', text: 'No runs yet. Tap + to make one.' }));
  };

  SUBS.runEdit = function () {
    var e = S.editing, creating = !e;
    header(creating ? 'New run' : 'Edit run', creating ? '' : e.title, null, true);
    var v = view();
    function istLocal(ts) { // unix → "YYYY-MM-DDTHH:MM" in IST, for datetime-local
      if (!ts) return '';
      var d = new Date((ts + 19800) * 1000);
      return d.toISOString().slice(0, 16);
    }
    var F = {
      slug: el('input', { class: 'input', placeholder: 'sunday-5k' }),
      title: el('input', { class: 'input', value: e ? e.title : '' }),
      desc: el('textarea', { class: 'input' }),
      image: el('input', { class: 'input', placeholder: '/images/events/run.jpg', value: e ? (e.image_url || '') : '' }),
      locName: el('input', { class: 'input', value: e ? (e.location_name || '') : '' }),
      locAddr: el('input', { class: 'input', value: e ? (e.location_address || '') : '' }),
      map: el('input', { class: 'input', value: e ? (e.map_url || '') : '' }),
      starts: el('input', { class: 'input', type: 'datetime-local', value: e ? istLocal(e.starts_at) : '' }),
      cap: el('input', { class: 'input', type: 'number', min: '0', value: e ? String(e.capacity || 0) : '0' }),
      maxo: el('input', { class: 'input', type: 'number', min: '1', value: e ? String(e.max_per_order || 4) : '4' }),
      status: el('select', { class: 'input' },
        el('option', { value: 'published', text: 'Published (on sale, listed)' }),
        el('option', { value: 'unlisted', text: 'Unlisted (link only)' }),
        el('option', { value: 'draft', text: 'Draft (hidden)' }),
        el('option', { value: 'closed', text: 'Closed (no more sales)' }))
    };
    if (e) { F.desc.value = e.description || ''; F.status.value = e.status || 'published'; }

    var typeWrap = el('div');
    function typeRow(t) {
      var name = el('input', { class: 'input', placeholder: 'General admission', value: t ? t.name : '' });
      var pr = el('input', { class: 'input', type: 'number', min: '0', placeholder: '₹', value: t ? String(Math.round((t.price || 0) / 100)) : '' });
      var row = el('div', { class: 'grid2', style: 'margin-bottom:10px' }, name, pr);
      row._get = function () { return { name: name.value, price_rupees: pr.value }; };
      typeWrap.appendChild(row); return row;
    }
    ((e && e.ticket_types && e.ticket_types.length) ? e.ticket_types : [null]).forEach(typeRow);

    var couponWrap = el('div');
    function couponRow(c) {
      var code = el('input', { class: 'input', placeholder: 'RAVE50', value: c ? (c.code || '') : '', style: 'text-transform:uppercase' });
      var kind = el('select', { class: 'input' },
        el('option', { value: 'percent', text: '% off' }),
        el('option', { value: 'flat', text: '\u20B9 off' }));
      if (c && c.kind) kind.value = c.kind;
      var val = el('input', { class: 'input', type: 'number', min: '0', placeholder: 'Amount', value: c && c.value !== undefined ? String(c.value) : '' });
      var max = el('input', { class: 'input', type: 'number', min: '0', placeholder: 'Max uses (0 = any)', value: c && c.max_uses !== undefined ? String(c.max_uses) : '' });
      var label = el('input', { class: 'input', placeholder: 'Who it is for (optional)', value: c ? (c.label || '') : '' });
      var del = el('button', { class: 'btn ghost sm', text: 'Remove', onclick: function () { box.remove(); } });
      var box = el('div', { class: 'card', style: 'padding:14px;margin-bottom:10px' },
        code, el('div', { class: 'grid2', style: 'margin-top:10px' }, kind, val),
        el('div', { style: 'margin-top:10px' }, max),
        el('div', { style: 'margin-top:10px' }, label),
        el('div', { style: 'margin-top:10px' }, del));
      box._get = function () {
        return { code: code.value, kind: kind.value, value: val.value === '' ? '' : Number(val.value),
                 max_uses: max.value === '' ? 0 : Number(max.value), label: label.value };
      };
      couponWrap.appendChild(box); return box;
    }

    ((e && e.coupons && e.coupons.length) ? e.coupons : []).forEach(couponRow);

    if (creating) v.appendChild(field('Address (slug)', F.slug, 'Lowercase letters, numbers and dashes. Cannot change later.'));
    v.appendChild(field('Title', F.title));
    v.appendChild(field('Description', F.desc));
    v.appendChild(field('Poster image', F.image));
    v.appendChild(field('Area (public)', F.locName));
    v.appendChild(field('Exact address (private)', F.locAddr, 'Only in the ticket email.'));
    v.appendChild(field('Map link (private)', F.map));
    v.appendChild(field('Starts (IST)', F.starts));
    v.appendChild(el('div', { class: 'lbl', text: 'Ticket types' }));
    v.appendChild(typeWrap);
    v.appendChild(el('button', { class: 'btn ghost sm', style: 'margin-bottom:16px', text: '+ Add ticket type', onclick: function () { typeRow(null); } }));
    v.appendChild(el('div', { class: 'lbl', style: 'margin-top:8px', text: 'Discount coupons' }));
    v.appendChild(el('p', { class: 'muted', style: 'font-size:12.5px;margin:-4px 0 10px 2px', text: 'One per influencer or promo. Counted only when someone actually pays.' }));
    v.appendChild(couponWrap);
    v.appendChild(el('button', { class: 'btn ghost sm', style: 'margin-bottom:16px', text: '+ Add coupon', onclick: function () { couponRow(null); } }));
    v.appendChild(el('div', { class: 'grid2' }, field('Capacity (0 = no limit)', F.cap), field('Max per order', F.maxo)));
    v.appendChild(field('Status', F.status));

    var save = el('button', { class: 'btn', style: 'margin-top:8px', text: creating ? 'Create run' : 'Save changes' });
    v.appendChild(save);
    save.addEventListener('click', function () {
      var body = {
        title: F.title.value, description: F.desc.value, image_url: F.image.value,
        location_name: F.locName.value, location_address: F.locAddr.value, map_url: F.map.value,
        ticket_types: [].map.call(typeWrap.children, function (r) { return r._get(); }).filter(function (t) { return t.name; }),
        coupons: [].map.call(couponWrap.children, function (r) { return r._get(); }).filter(function (c) { return c.code; }),
        capacity: F.cap.value === '' ? 0 : Number(F.cap.value),
        max_per_order: F.maxo.value === '' ? 4 : Number(F.maxo.value),
        status: F.status.value,
        starts_at: F.starts.value ? F.starts.value + ':00+05:30' : ''
      };
      if (creating) body.slug = F.slug.value;
      save.disabled = true; save.textContent = 'Saving…';
      UB.api(creating ? '/api/admin/events' : '/api/admin/events/' + enc(e.slug),
        { method: creating ? 'POST' : 'PUT', token: token(), body: body }).then(function (r) {
        save.disabled = false; save.textContent = creating ? 'Create run' : 'Save changes';
        if (r.status === 401) { setToken(''); return lock('Session expired.'); }
        if (!r.ok) return toast(fail(r), 'bad');
        toast('Saved.', 'ok'); buzz(60);
        S.attendees = []; S.stats = null;
        loadEvents().then(function () { S.sub = 'runs'; render(); });
      }).catch(function () { save.disabled = false; save.textContent = creating ? 'Create run' : 'Save changes'; });
    });
  };

  /* ───────── boot ───────── */
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
  }
  if (!token()) lock();
  else {
    UB.setToken(token());
    root.appendChild(el('div', { class: 'lock' }, el('div', { class: 'skel', style: 'height:120px' })));
    loadEvents().then(shell).catch(function () { lock('Could not reach the server. Try again.'); });
  }
  window.addEventListener('pagehide', stopCam);
  document.addEventListener('visibilitychange', function () { if (document.hidden) stopCam(); else if (S.tab === 'scan' && !S.sub) render(); });
})();
