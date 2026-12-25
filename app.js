/* UNBOUND Ops — the staff app. Talks to the same admin API the web admin uses.
   Everything user-supplied goes through textContent (via UB.el), never innerHTML. */
(function () {
  'use strict';
  var el = UB.el, root = document.getElementById('root');

  /* The token lives in localStorage, not sessionStorage: an installed app that forgets
     the token on every launch is useless at a door. Sign out clears it. */
  var TK = 'ub_ops_token';
  function token() { try { return localStorage.getItem(TK) || ''; } catch (e) { return ''; } }
  function setToken(t) { try { t ? localStorage.setItem(TK, t) : localStorage.removeItem(TK); } catch (e) {} UB.setToken(t || ''); }

  var S = { tab: 'today', events: [], slug: '', attendees: [], stats: null, q: '', loading: false, scanned: 0 };

  function api(path, opts) {
    opts = opts || {}; opts.token = token();
    return UB.api(path, opts).then(function (r) {
      if (r.status === 401) { setToken(''); lock('Session expired. Enter the admin token again.'); throw new Error('401'); }
      return r;
    });
  }
  function toast(msg, kind) {
    var t = el('div', { class: 'toast ' + (kind || ''), role: 'status', text: msg });
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 2600);
  }
  function buzz(pattern) { if (navigator.vibrate) try { navigator.vibrate(pattern); } catch (e) {} }

  /* ───────────────────────── icons ───────────────────────── */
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
    refresh: function () { return svg([{ d: 'M20 11a8 8 0 1 0-1.6 5.4' }, { d: 'M20 5v6h-6' }]); }
  };

  /* ───────────────────────── lock screen ───────────────────────── */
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
      el('p', { class: 'muted', style: 'margin-bottom:26px', text: 'Door check-in, attendees and sales for UNBOUND Run Club.' }),
      el('label', { class: 'lbl', text: 'Admin token' }), f, go, msg));
  }

  function pickDefaultRun() {
    if (!S.events.length) return;
    var now = Date.now() / 1000;
    // the next run that has not started, else the most recent one
    var upcoming = S.events.filter(function (e) { return e.starts_at > now; }).sort(function (a, b) { return a.starts_at - b.starts_at; });
    S.slug = (upcoming[0] || S.events[0]).slug;
  }
  function currentRun() { for (var i = 0; i < S.events.length; i++) if (S.events[i].slug === S.slug) return S.events[i]; return null; }

  /* ───────────────────────── shell ───────────────────────── */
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
    if (S.tab === tab) return;
    if (S.tab === 'scan') stopCam();
    S.tab = tab;
    [].forEach.call(document.querySelectorAll('.tab'), function (b) { b.classList.toggle('on', b.getAttribute('data-t') === tab); });
    render();
  }
  function header(title, kicker, action) {
    var h = document.getElementById('head');
    h.textContent = '';
    h.appendChild(el('h1', null, kicker ? el('span', { class: 'sub', text: kicker }) : null, title));
    if (action) h.appendChild(action);
  }
  function view() { var v = document.getElementById('view'); v.textContent = ''; return v; }

  function render() {
    if (S.tab === 'today') return viewToday();
    if (S.tab === 'scan') return viewScan();
    if (S.tab === 'people') return viewPeople();
    return viewMore();
  }

  /* ───────────────────────── run picker ───────────────────────── */
  function runPicker(onPick) {
    var p = el('div', { class: 'picker' });
    S.events.forEach(function (e) {
      p.appendChild(el('button', { class: 'chip' + (e.slug === S.slug ? ' on' : ''), text: e.title,
        onclick: function () { S.slug = e.slug; S.attendees = []; S.stats = null; onPick(); } }));
    });
    return p;
  }

  /* ───────────────────────── Today ───────────────────────── */
  function viewToday() {
    var run = currentRun();
    header(run ? run.title : 'No runs', 'Today', el('button', { class: 'icon-btn', 'aria-label': 'Refresh',
      onclick: function () { S.attendees = []; S.stats = null; loadEvents().then(viewToday); } }, ICON.refresh()));
    var v = view();
    if (!S.events.length) { v.appendChild(el('div', { class: 'card' }, el('p', { class: 'muted', text: 'No runs yet. Create one in the full admin.' }))); return; }
    v.appendChild(runPicker(viewToday));

    var hero = el('div', { class: 'hero', style: 'margin-top:14px' });
    var body = el('div', { style: 'margin-top:14px' });
    v.appendChild(hero); v.appendChild(body);
    body.appendChild(el('div', { class: 'skel', style: 'height:86px' }));

    loadAttendees().then(function () {
      var st = S.stats || { tickets: 0, checked_in: 0, revenue: 0 };
      var pct = st.tickets ? Math.round(st.checked_in / st.tickets * 100) : 0;
      hero.textContent = '';
      hero.appendChild(el('div', { class: 'lbl', style: 'color:var(--lime)', text: 'Checked in' }));
      hero.appendChild(el('div', { class: 'row', style: 'align-items:baseline;gap:8px' },
        el('div', { class: 'big', text: String(st.checked_in) }),
        el('div', { class: 'of', text: 'of ' + st.tickets })));
      hero.appendChild(el('div', { class: 'bar' }, el('i', { style: 'width:' + pct + '%' })));
      hero.appendChild(el('div', { class: 'of', style: 'margin-top:10px', text: pct + '% through the door' }));

      body.textContent = '';
      body.appendChild(el('div', { class: 'grid2' },
        el('div', { class: 'stat' }, el('div', { class: 'k', text: 'Tickets' }), el('div', { class: 'v', text: String(st.tickets) })),
        el('div', { class: 'stat' }, el('div', { class: 'k', text: 'Revenue' }), el('div', { class: 'v', text: UB.rupees(st.revenue) }))));

      var yet = S.attendees.filter(function (a) { return a.status === 'valid'; }).length;
      body.appendChild(el('div', { class: 'grid2', style: 'margin-top:12px' },
        el('div', { class: 'stat' }, el('div', { class: 'k', text: 'Still to come' }), el('div', { class: 'v', text: String(yet) })),
        el('div', { class: 'stat' }, el('div', { class: 'k', text: 'Cancelled' }), el('div', { class: 'v', text: String(S.attendees.filter(function (a) { return a.status === 'void'; }).length) }))));

      body.appendChild(el('button', { class: 'btn', style: 'margin-top:18px', onclick: function () { go('scan'); } }, ICON.scan(), 'Open scanner'));
      loadStuck(body);
    }).catch(function () { body.textContent = ''; body.appendChild(el('div', { class: 'card' }, el('p', { class: 'muted', text: 'Could not load this run.' }))); });
  }

  function loadStuck(box) {
    api('/api/admin/orders/stuck').then(function (r) {
      var n = (r.ok && r.data.orders && r.data.orders.length) || 0;
      if (!n) return;
      box.appendChild(el('div', { class: 'card', style: 'margin-top:14px;border-color:rgba(255,176,32,.35)' },
        el('div', { class: 'row' },
          el('div', { style: 'flex:1' },
            el('div', { style: 'font-weight:600', text: n + ' payment' + (n === 1 ? '' : 's') + ' to check' }),
            el('div', { class: 'muted', style: 'font-size:13px;margin-top:3px', text: 'Started paying, never confirmed.' })),
          el('a', { class: 'btn sm ghost', style: 'width:auto;padding:0 14px', href: '/admin', text: 'Open' }))));
    }).catch(function () {});
  }

  function loadEvents() {
    return api('/api/admin/events').then(function (r) { if (r.ok) S.events = r.data.events || []; if (!currentRun()) pickDefaultRun(); });
  }
  function loadAttendees() {
    if (!S.slug) return Promise.reject(new Error('no run'));
    if (S.attendees.length && S.stats) return Promise.resolve();
    return api('/api/admin/events/' + encodeURIComponent(S.slug) + '/attendees').then(function (r) {
      if (!r.ok) throw new Error('load');
      S.attendees = r.data.attendees || []; S.stats = r.data.stats || null;
    });
  }

  /* ───────────────────────── Scan ───────────────────────── */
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

  function viewScan() {
    var run = currentRun();
    header(run ? run.title : 'Scan', 'Door check-in',
      el('div', { class: 'icon-btn', style: 'width:auto;padding:0 13px;font-family:var(--head);font-weight:700;color:var(--lime)', text: String(S.scanned) }));
    var v = view();
    if (!S.events.length) { v.appendChild(el('div', { class: 'card' }, el('p', { class: 'muted', text: 'No runs to scan for.' }))); return; }
    v.appendChild(runPicker(viewScan));

    var verdict = el('div', { class: 'verdict', style: 'margin-top:14px' }, el('div', { class: 'muted', text: 'Point the camera at a ticket QR' }));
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
        if (S.tab !== 'scan') { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
        cam.stream = stream;
        cam.video = el('video', { playsinline: 'playsinline', muted: 'muted', autoplay: 'autoplay' });
        cam.video.muted = true; cam.video.srcObject = stream;
        box.textContent = '';
        box.appendChild(cam.video);
        box.appendChild(el('div', { class: 'reticle' }));
        box.appendChild(el('div', { class: 'scanline' }));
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
    if (S.tab !== 'scan' || !cam.stream) return;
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
    api('/api/admin/scan', { method: 'POST', body: { code: raw, event_slug: S.slug || undefined } }).then(function (r) {
      if (!r.ok) return show('bad', 'ERROR', 'Could not check this ticket', '');
      var d = r.data, who = d.holder_name || '';
      var part = d.quantity > 1 ? 'Ticket ' + d.seq + ' of ' + d.quantity : '';
      if (d.result === 'ok') {
        S.scanned++; S.stats = null; S.attendees = [];
        var head = document.querySelector('.head .icon-btn'); if (head) head.textContent = String(S.scanned);
        show('ok', 'ALLOWED', who, [d.ticket_type, part, d.member ? 'MEMBER' : ''].filter(Boolean).join(' · '));
      } else if (d.result === 'already_used') show('bad', 'ALREADY USED', who, d.checked_in_at ? 'In at ' + UB.fmtTime(d.checked_in_at) : '');
      else if (d.result === 'wrong_event') show('warn', 'WRONG RUN', who, 'For: ' + (d.event_title || 'another run'));
      else if (d.result === 'void') show('bad', 'CANCELLED', who, 'This ticket was cancelled');
      else show('bad', 'INVALID', 'Not a valid ticket', '');
    }).catch(function (e) {
      if (String(e.message) !== '401') show('bad', 'NO SIGNAL', 'Could not reach the server', 'Check your connection');
    }).then(function () { setTimeout(function () { cam.busy = false; }, 900); });

    function show(kind, big, who, sub) {
      verdict.className = 'verdict ' + kind;
      verdict.textContent = '';
      verdict.appendChild(el('div', { class: 'vb', text: big }));
      if (who) verdict.appendChild(el('div', { style: 'font-weight:600;font-size:17px;margin-top:6px', text: who }));
      if (sub) verdict.appendChild(el('div', { class: 'muted', style: 'font-size:13.5px;margin-top:4px', text: sub }));
      beep(kind === 'ok'); buzz(kind === 'ok' ? 70 : [110, 70, 110]);
    }
  }

  /* ───────────────────────── People ───────────────────────── */
  function viewPeople() {
    var run = currentRun();
    header(run ? run.title : 'People', 'Attendees', el('button', { class: 'icon-btn', 'aria-label': 'Refresh',
      onclick: function () { S.attendees = []; S.stats = null; viewPeople(); } }, ICON.refresh()));
    var v = view();
    if (!S.events.length) { v.appendChild(el('div', { class: 'card' }, el('p', { class: 'muted', text: 'No runs yet.' }))); return; }
    v.appendChild(runPicker(viewPeople));

    var search = el('input', { class: 'input', style: 'margin-top:14px', placeholder: 'Search name, phone, code', value: S.q, autocomplete: 'off' });
    var list = el('div', { style: 'margin-top:14px' });
    v.appendChild(search); v.appendChild(list);
    search.addEventListener('input', function () { S.q = search.value.toLowerCase().trim(); paint(); });

    for (var i = 0; i < 4; i++) list.appendChild(el('div', { class: 'skel', style: 'height:70px;margin-bottom:9px' }));
    loadAttendees().then(paint).catch(function () { list.textContent = ''; list.appendChild(el('p', { class: 'muted', text: 'Could not load attendees.' })); });

    function paint() {
      var rows = S.attendees.filter(function (a) {
        if (!S.q) return true;
        return [a.holder_name, a.buyer_name, a.buyer_phone, a.buyer_email, a.code, a.tag].join(' ').toLowerCase().indexOf(S.q) !== -1;
      });
      list.textContent = '';
      if (!rows.length) { list.appendChild(el('p', { class: 'muted', style: 'text-align:center;padding:30px 0', text: 'Nobody matches that.' })); return; }
      list.appendChild(el('div', { class: 'lbl', text: rows.length + (rows.length === 1 ? ' person' : ' people') }));
      rows.forEach(function (a) {
        var inside = a.status === 'used';
        var bits = [a.type_name];
        if (a.member_free && a.seq === 1) bits.push('Member');
        if (inside && a.checked_in_at) bits.push('In at ' + UB.fmtTime(a.checked_in_at));
        list.appendChild(el('button', { class: 'person', onclick: function () { sheet(a); } },
          el('div', { class: 'ava' + (inside ? ' in' : ''), text: (a.holder_name || '?').trim().charAt(0).toUpperCase() }),
          el('div', { style: 'flex:1;min-width:0;text-align:left' },
            el('div', { class: 'nm', text: a.holder_name || '(no name)' }),
            el('div', { class: 'mt', text: bits.filter(Boolean).join(' · ') })),
          a.status === 'void' ? el('span', { class: 'pill bad', text: 'void' })
            : inside ? el('span', { class: 'pill in', text: 'in' }) : el('span', { class: 'pill', text: 'out' })));
      });
    }
  }

  /* ───────────────────────── action sheet ───────────────────────── */
  function sheet(a) {
    var scrim = el('div', { class: 'scrim', onclick: close });
    var box = el('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Attendee actions' });
    document.body.appendChild(scrim); document.body.appendChild(box);
    function close() { scrim.remove(); box.remove(); }
    function act(action, label, body) {
      return function () {
        api('/api/admin/tickets/' + encodeURIComponent(a.code) + '/' + action, { method: 'POST', body: body || {} }).then(function (r) {
          if (!r.ok) return toast((r.data && r.data.error) || 'That did not work.', 'bad');
          toast(label, 'ok'); buzz(60);
          S.attendees = []; S.stats = null; close();
          if (S.tab === 'people') viewPeople(); else viewToday();
        }).catch(function () {});
      };
    }
    var tags = [el('span', { class: 'pill' + (a.status === 'used' ? ' in' : a.status === 'void' ? ' bad' : ''), text: a.status === 'used' ? 'checked in' : a.status === 'void' ? 'cancelled' : 'not in yet' })];
    if (a.tag && a.tag !== 'general') tags.push(el('span', { class: 'pill tag', text: a.tag }));
    if (a.member_free && a.seq === 1) tags.push(el('span', { class: 'pill ok', text: 'member' }));

    box.appendChild(el('div', { class: 'grab' }));
    box.appendChild(el('h2', { style: 'font-size:24px', text: a.holder_name || '(no name)' }));
    box.appendChild(el('div', { class: 'row', style: 'flex-wrap:wrap;gap:7px;margin:12px 0 16px' }, tags));
    box.appendChild(el('div', { class: 'card', style: 'padding:14px' },
      line('Ticket', a.type_name), line('Code', a.code),
      line('Phone', a.buyer_phone), line('Email', a.buyer_email),
      line('Paid', a.amount ? UB.rupees(a.amount) : 'Free')));

    if (a.buyer_phone) {
      box.appendChild(el('div', { class: 'grid2', style: 'margin-top:14px' },
        el('a', { class: 'btn ghost sm', href: 'tel:+91' + a.buyer_phone, text: 'Call' }),
        el('a', { class: 'btn ghost sm', href: 'https://wa.me/91' + a.buyer_phone, target: '_blank', rel: 'noopener', text: 'WhatsApp' })));
    }
    if (a.status === 'valid') box.appendChild(el('button', { class: 'btn', style: 'margin-top:12px', text: 'Check in', onclick: act('checkin', 'Checked in.') }));
    if (a.status === 'used') box.appendChild(el('button', { class: 'btn ghost', style: 'margin-top:12px', text: 'Undo check-in', onclick: act('undo-checkin', 'Check-in undone.') }));
    if (a.status === 'void') box.appendChild(el('button', { class: 'btn ghost', style: 'margin-top:12px', text: 'Restore ticket', onclick: act('restore', 'Ticket restored.') }));
    if (a.status !== 'void') box.appendChild(el('button', { class: 'btn bad', style: 'margin-top:12px', text: 'Cancel ticket',
      onclick: function () { if (confirm('Cancel the ticket for ' + (a.holder_name || 'this person') + '? Their QR stops working.')) act('cancel', 'Ticket cancelled.', { notify: false })(); } }));
    box.appendChild(el('button', { class: 'btn ghost sm', style: 'margin-top:16px', text: 'Close', onclick: close }));

    function line(k, v) {
      if (!v) return null;
      return el('div', { class: 'row', style: 'justify-content:space-between;gap:14px;padding:7px 0' },
        el('span', { class: 'muted', style: 'font-size:13.5px', text: k }),
        el('span', { style: 'font-size:14px;font-weight:500;text-align:right;overflow-wrap:anywhere', text: String(v) }));
    }
  }

  /* ───────────────────────── More ───────────────────────── */
  function viewMore() {
    header('More', 'UNBOUND Ops');
    var v = view();
    var run = currentRun();
    v.appendChild(el('div', { class: 'card' },
      el('div', { class: 'lbl', text: 'Full admin' }),
      el('p', { class: 'muted', style: 'font-size:13.5px;margin-bottom:14px', text: 'Create runs, coupons, imports, emails and the activity log.' }),
      el('a', { class: 'btn ghost', href: '/admin', text: 'Open full admin' })));

    v.appendChild(el('div', { class: 'card' },
      el('div', { class: 'lbl', text: 'This run' }),
      el('a', { class: 'btn ghost sm', style: 'margin-bottom:10px', href: run ? '/run?e=' + encodeURIComponent(run.slug) : '/run', text: 'Open booking page' }),
      el('button', { class: 'btn ghost sm', text: 'Email me today\u2019s summary', onclick: function () {
        toast('Sending…');
        api('/api/admin/summary', { method: 'POST', body: {} }).then(function (r) {
          toast(r.ok && r.data.sent ? 'Summary sent to ' + r.data.to : ((r.data && (r.data.reason || r.data.error)) || 'Nothing sent.'), r.ok && r.data.sent ? 'ok' : 'bad');
        }).catch(function () {});
      } })));

    v.appendChild(el('div', { class: 'card' },
      el('div', { class: 'lbl', text: 'Install' }),
      el('p', { class: 'muted', style: 'font-size:13.5px', text: 'iPhone: Share \u2192 Add to Home Screen. Android: menu \u2192 Install app. It then opens full screen like any app.' })));

    v.appendChild(el('button', { class: 'btn bad', style: 'margin-top:14px', text: 'Sign out',
      onclick: function () { if (confirm('Sign out of UNBOUND Ops on this phone?')) { setToken(''); S.events = []; S.attendees = []; lock(); } } }));
    v.appendChild(el('p', { class: 'muted', style: 'text-align:center;font-size:12px;margin-top:18px', text: 'UNBOUND Ops' }));
  }

  /* ───────────────────────── boot ───────────────────────── */
  if (!token()) lock();
  else {
    UB.setToken(token());
    root.appendChild(el('div', { class: 'lock' }, el('div', { class: 'skel', style: 'height:120px' })));
    loadEvents().then(shell).catch(function () { lock('Could not reach the server. Try again.'); });
  }
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
  }
  window.addEventListener('pagehide', stopCam);
  document.addEventListener('visibilitychange', function () { if (document.hidden) stopCam(); else if (S.tab === 'scan') render(); });
})();
