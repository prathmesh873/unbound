import { escapeHtml as esc } from '../shared/util.js';

export const DEFAULT_SITE = 'https://unboundrunclub.in';

// What our emails look like.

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
    <div style="border-top:1px solid #2a2a2a;margin-top:22px;padding-top:20px">
      <div style="color:#CCFF00;font-weight:700;letter-spacing:1.5px;font-size:11px">BRING WITH YOU</div>
      <ul style="color:#ddd;margin:10px 0 0;padding-left:20px;line-height:1.75">
        <li>This QR — on your phone is fine</li>
        <li><strong>A towel and a change of clothes</strong> if you're getting in the ice bath</li>
        <li>A water bottle, and legs that have had some sleep</li>
      </ul>
      <p style="color:#888;font-size:12px;margin:14px 0 0">Ice bath is optional and costs &#8377;100, paid on the day — it is not part of your &#8377;250. <a href="${esc(siteUrl)}/final-rave#terms" style="color:#888">Terms &amp; conditions</a></p>
    </div>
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
    'BRING WITH YOU',
    '- This QR, on your phone is fine',
    "- A towel and a change of clothes if you're getting in the ice bath",
    '- A water bottle, and legs that have had some sleep',
    '',
    `Ice bath is optional and costs INR 100, paid on the day - not part of your INR 250. Terms: ${siteUrl}/final-rave#terms`,
    '',
    'Show the QR at the entry. Each QR works once.',
  ].filter((l) => l !== null).join('\n');

  return { subject: `Your ticket: ${event.title}`, html, text };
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

/** The welcome a new monthly member gets right after their first payment. Loud on purpose. */
export function buildWelcomeEmail({ name, siteUrl = DEFAULT_SITE }) {
  const first = String(name || 'runner').trim().split(/\s+/)[0];
  const perks = [
    ['🏃', 'Every Sunday run, covered', 'All 4 runs this month. No ticket to buy, ever.'],
    ['🎟️', 'Your free ticket, every run', 'Book it in 10 seconds at ' + siteUrl.replace(/^https?:\/\//, '') + '/run with the phone number you just used.'],
    ['⚡', 'Free electrolytes at the finish', 'Because you earned it.'],
    ['🔥', 'You are part of the crew now', 'Come alone, leave with a crew.'],
  ];
  const rows = perks.map(([i, h, d]) => `<tr><td style="padding:10px 0;vertical-align:top;font-size:22px;width:38px">${i}</td><td style="padding:10px 0"><div style="font-weight:700;color:#fff">${esc(h)}</div><div style="color:#aaa;font-size:14px;line-height:1.5">${esc(d)}</div></td></tr>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#000;font-family:Arial,Helvetica,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#000"><tr><td align="center" style="padding:24px 12px">
   <table width="100%" style="max-width:520px;background:#0e0e0e;border:1px solid #2a2a2a;border-radius:16px;color:#fff" cellpadding="0" cellspacing="0"><tr><td style="padding:30px 28px">
    <div style="color:#CCFF00;font-weight:700;letter-spacing:2px;font-size:12px">UNBOUND RUN CLUB</div>
    <h1 style="margin:10px 0 6px;font-size:32px;line-height:1.1">YOU'RE IN, ${esc(first.toUpperCase())}. 🔥</h1>
    <p style="margin:0 0 18px;color:#CCFF00;font-size:18px;font-weight:700">Welcome to the crew. Running just became the excuse.</p>
    <p style="margin:0 0 14px;color:#ddd;line-height:1.55">Your membership is <b style="color:#fff">active</b>. From today you run every Sunday with people who actually show up, no pace pressure, no judging, just vibes and chai after.</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 18px;border-top:1px solid #222;border-bottom:1px solid #222">${rows}</table>
    <p style="text-align:center;margin:22px 0"><a href="${esc(siteUrl)}/run" style="display:inline-block;background:#CCFF00;color:#000;font-weight:800;text-decoration:none;padding:14px 26px;border-radius:10px;letter-spacing:1px">GRAB YOUR FREE SPOT →</a></p>
    <p style="margin:0 0 6px;color:#ddd;line-height:1.55">Bring a friend. The crew gets better with every new face.</p>
    <p style="color:#777;font-size:12px;margin:18px 0 0">Your membership renews monthly. Questions? Message us on Instagram @unbound_runclub.</p>
   </td></tr></table>
  </td></tr></table></body></html>`;
  const text = [`YOU'RE IN, ${first.toUpperCase()}!`, 'Welcome to the UNBOUND crew. Your membership is active.', '',
    ...perks.map(([, h, d]) => `- ${h}: ${d}`), '', `Grab your free spot: ${siteUrl}/run`, '', 'Questions? Message us on Instagram @unbound_runclub.'].join('\n');
  return { subject: `You're in, ${first}! Welcome to UNBOUND 🔥`, html, text };
}
