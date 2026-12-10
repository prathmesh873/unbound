/* Small helpers shared by the ticket pages. Everything user-supplied goes through textContent, never innerHTML. */
(function () {
  'use strict';

  function el(tag, attrs) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else if (k === 'class') node.className = attrs[k];
      else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
    });
    function add(c) {
      if (c === null || c === undefined || c === false) return;
      if (Array.isArray(c)) { c.forEach(add); return; }
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    for (var i = 2; i < arguments.length; i++) add(arguments[i]);
    return node;
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.token) headers['Authorization'] = 'Bearer ' + opts.token;
    return fetch(path, { method: opts.method || 'GET', headers: headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
      });
  }

  function fmtWhen(ts) {
    return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(ts * 1000));
  }
  function fmtTime(ts) {
    return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(new Date(ts * 1000));
  }
  function rupees(paise) {
    var r = paise / 100;
    return '₹' + (r % 1 === 0 ? r : r.toFixed(2));
  }

  var memoryToken = '';
  function getToken() {
    try { return sessionStorage.getItem('ub_admin') || memoryToken; } catch (e) { return memoryToken; }
  }
  function setToken(t) {
    memoryToken = t || '';
    try { if (t) sessionStorage.setItem('ub_admin', t); else sessionStorage.removeItem('ub_admin'); } catch (e) { /* private mode: memory only */ }
  }

  var razorpayLoading = null;
  function loadRazorpay() {
    if (window.Razorpay) return Promise.resolve();
    if (razorpayLoading) return razorpayLoading;
    razorpayLoading = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.onload = resolve;
      s.onerror = function () { razorpayLoading = null; reject(new Error('load')); };
      document.head.appendChild(s);
    });
    return razorpayLoading;
  }

  function validDetails(name, phone, email) {
    var errs = {};
    if (String(name).trim().length < 2) errs.name = 'Enter your full name';
    var d = String(phone).replace(/\D/g, '');
    if (d.length === 12 && d.indexOf('91') === 0) d = d.slice(2);
    if (d.length === 11 && d.charAt(0) === '0') d = d.slice(1);
    if (!/^[6-9]\d{9}$/.test(d)) errs.phone = 'Enter a valid 10-digit mobile number';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email).trim())) errs.email = 'Enter a valid email address';
    return errs;
  }

  window.UB = { el: el, api: api, fmtWhen: fmtWhen, fmtTime: fmtTime, rupees: rupees, getToken: getToken, setToken: setToken, loadRazorpay: loadRazorpay, validDetails: validDetails };
})();

/* Give every table cell its column name, so phones can show tables as cards (see ub.css). */
(function () {
  function label() {
    var tables = document.querySelectorAll('table.tbl');
    for (var i = 0; i < tables.length; i++) {
      var heads = [].map.call(tables[i].querySelectorAll('thead th'), function (th) { return th.textContent; });
      var rows = tables[i].querySelectorAll('tbody tr');
      for (var r = 0; r < rows.length; r++) {
        var cells = rows[r].children;
        for (var c = 0; c < cells.length; c++) if (heads[c] !== undefined && !cells[c].hasAttribute('data-label')) cells[c].setAttribute('data-label', heads[c]);
      }
    }
  }
  var timer = null;
  function later() { clearTimeout(timer); timer = setTimeout(label, 30); }
  if (window.MutationObserver) new MutationObserver(later).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', later);
})();
