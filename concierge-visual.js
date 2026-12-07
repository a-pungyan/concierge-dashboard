/* Lays out the weekly concierge report as a three-page US Letter document (printed to PDF
   from the browser). Claude only sorts the report text into fields (see the "visual" mode of
   the concierge-report Edge Function); every total, bar and duration is worked out here from
   those fields, so the charts always match the source figures. */
const ReportVisual = (() => {
  const NAVY = '#102441';
  const TINT = '#F7F9FC';
  const e = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const has = (v) => String(v ?? '').trim() !== '';
  // "1,234" -> 1234. Anything that isn't a plain number (e.g. "Pending") is not a number.
  const num = (v) => {
    const t = String(v ?? '').replace(/,/g, '').trim();
    return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
  };
  const pct = (v) => {
    const m = String(v ?? '').match(/(-?\d+(?:\.\d+)?)\s*%/);
    return m ? Number(m[1]) : null;
  };
  const fmt = (n) => n.toLocaleString('en-US');
  const daysBetween = (a, b) => Math.round((new Date(`${b}T12:00:00`) - new Date(`${a}T12:00:00`)) / 86400000);

  /* Fire alarm bypass duration: exact duration when times were given; otherwise an inclusive
     count of calendar days, or "1 reported day" when only one date was reported. */
  function bypassDuration(b) {
    if (has(b.exact_duration)) return b.exact_duration;
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (iso.test(b.start_date) && iso.test(b.end_date) && b.end_date >= b.start_date) {
      const n = daysBetween(b.start_date, b.end_date) + 1;
      return n === 1 ? '1 calendar day' : `${n} calendar days`;
    }
    if (iso.test(b.start_date) || iso.test(b.end_date)) return '1 reported day';
    return '';
  }

  /* Up to four headline cards, from the figures supplied this week. */
  function headlineCards(d) {
    const cards = [];
    const add = (label, value, note = '') => { if (value != null && cards.length < 4) cards.push({ label, value, note }); };
    if (d.temp_suites_supplied) add('Current temporary suites', fmt(d.temp_suites_current.length));
    const elm = num(d.luxer.deliveries_elm), led = num(d.luxer.deliveries_ledbury);
    if (elm != null && led != null) add('Total deliveries', fmt(elm + led), d.luxer.deliveries_range || 'Elm and Ledbury');
    if (num(d.rise.work_orders) != null) add('Work orders', d.rise.work_orders, d.rise.range);
    if (num(d.salto.low_battery_doors) != null) add('Low-battery doors', d.salto.low_battery_doors, 'Point-in-time count');
    if (num(d.salto.expired_keys) != null) add('Expired keys', d.salto.expired_keys, 'Point-in-time count');
    if (num(d.rise.visitors) != null) add('Visitors', d.rise.visitors, d.rise.range);
    if (num(d.rise.incident_reports) != null) add('Incident reports', d.rise.incident_reports);
    return cards;
  }

  const rows = (pairs) => pairs.filter(([, v]) => has(v))
    .map(([label, v]) => `<div class="kv"><span>${e(label)}</span><strong>${e(v)}</strong></div>`).join('');
  const range = (text) => (has(text) ? `<p class="range">${e(text)}</p>` : '');
  const panel = (title, body) => (body.trim() ? `<section class="panel"><h3>${e(title)}</h3>${body}</section>` : '');

  function hbars(items) {
    const max = Math.max(...items.map((i) => i.n), 1);
    return `<div class="bars">${items.map((i) => `
      <div class="bar-row"><span class="bar-label">${e(i.label)}</span>
        <span class="bar-track"><span class="bar" style="width:${(i.n / max) * 100}%"></span></span>
        <strong class="bar-value">${e(i.value)}</strong></div>`).join('')}</div>`;
  }

  function pctBars(items) {
    return `<div class="pbars">${items.map((i) => {
      const p = pct(i.percent);
      return `<div class="pbar"><div class="pbar-head"><span>${e(i.label)}</span><strong>${e(i.percent)}</strong></div>
        ${p == null ? '' : `<span class="bar-track"><span class="bar" style="width:${Math.max(0, Math.min(100, p))}%"></span></span>`}</div>`;
    }).join('')}</div>`;
  }

  function page1(d) {
    const cards = headlineCards(d);
    const L = d.luxer, R = d.rise, S = d.salto;
    const elm = num(L.deliveries_elm), led = num(L.deliveries_ledbury);
    const deliveries = elm != null && led != null
      ? `<h4>Deliveries by building</h4>${hbars([{ label: 'Elm', n: elm, value: L.deliveries_elm }, { label: 'Ledbury', n: led, value: L.deliveries_ledbury }])}`
      : rows([['Deliveries – Elm', L.deliveries_elm], ['Deliveries – Ledbury', L.deliveries_ledbury]]);
    const luxer = (has(L.deliveries_elm) || has(L.deliveries_ledbury) ? range(L.deliveries_range) + deliveries : '')
      + rows([['Stale packages – Elm', L.stale_elm], ['Stale packages – Ledbury', L.stale_ledbury]])
      + (has(L.follow_up) ? `<p class="note">${e(L.follow_up)}</p>` : '');
    const riseCounts = rows([['Visitors', R.visitors], ['Work orders', R.work_orders], ['Reservations', R.reservations], ['Marketplace posts', R.marketplace_posts], ['Management posts', R.management_posts]]);
    const rise = (riseCounts ? range(R.range) + riseCounts : '')
      + rows([['Incident reports', R.incident_reports]])
      + (has(R.health) ? `<div class="kv health"><span>System health</span><strong>${e(R.health)}</strong></div>` : '');
    const salto = rows([['Expired keys', S.expired_keys], ['Low-battery doors', S.low_battery_doors], ['Low-battery work orders created', S.low_battery_work_orders]])
      + (has(S.cameras) ? `<div class="kv health"><span>Cameras</span><strong>${e(S.cameras)}</strong></div>` : '');
    const usage = d.platform_usage.filter((p) => has(p.percent));
    const platform = usage.length ? range(d.platform_usage_range) + pctBars(usage) : '';
    const panels = [panel('LuxerOne', luxer), panel('RISE', rise), panel('SALTO', salto), panel('Platform usage', platform)].filter(Boolean);
    return `
      <section class="page">
        <h1>Weekly Concierge Report</h1>
        <p class="subtitle">${e(d.property)}${has(d.property) && has(d.period_label) ? '<br>' : ''}${e(d.period_label)}</p>
        ${cards.length ? `<div class="cards cards-${cards.length}">${cards.map((c) => `
          <div class="card"><span class="card-label">${e(c.label)}</span><strong class="card-value">${e(c.value)}</strong>${has(c.note) ? `<span class="card-note">${e(c.note)}</span>` : ''}</div>`).join('')}</div>` : ''}
        <div class="panels">${panels.join('')}</div>
      </section>`;
  }

  const table = (head, body) => `<table><thead><tr>${head.map((h) => `<th>${e(h)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${e(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

  function page2(d) {
    const groups = d.follow_up_groups.filter((g) => g.items.length);
    if (!groups.length) return '';
    // Priority groups first; otherwise the supplied order.
    const ordered = [...groups.filter((g) => g.priority), ...groups.filter((g) => !g.priority)];
    return `
      <section class="page">
        <h1>Resident Follow-ups</h1>
        ${ordered.map((g) => `<h2>${e(g.heading)}</h2>${table(['Suite / resident or area', 'Update or next action'], g.items.map((i) => [i.who, i.update]))}`).join('')}
      </section>`;
  }

  function page3(d) {
    const parts = [];
    if (d.operations.length) parts.push(`<h2>Building operations</h2>${table(['Topic', 'Update'], d.operations.map((o) => [o.topic, o.update]))}`);
    const bypasses = d.fire_alarm_bypasses.filter((b) => has(b.building) || has(b.reason));
    if (bypasses.length) parts.push(`<h2>Fire alarm bypasses</h2>${table(['Building', 'Duration', 'Reason'], bypasses.map((b) => [b.building, bypassDuration(b), b.reason]))}`);
    if (d.temp_suites_current.length) {
      parts.push(`<h2>Current temporary suites <span class="count">(${fmt(d.temp_suites_current.length)})</span></h2>${table(['Resident suite', 'Resident name', 'Temporary suite'], d.temp_suites_current.map((t) => [t.resident_suite, t.resident_name, t.temporary_suite]))}`);
    }
    if (d.temp_suites_past.length) {
      parts.push(`<p class="note">Past placements: ${d.temp_suites_past.map((t) => `${e(t.resident_suite)} ${e(t.resident_name)}${has(t.temporary_suite) ? ` (${e(t.temporary_suite)})` : ''}`).join('; ')}.</p>`);
    }
    if (d.event_follow_ups.length) parts.push(`<h2>Event follow-ups</h2>${table(['Event', 'Follow-up'], d.event_follow_ups.map((ev) => [ev.event, ev.follow_up]))}`);
    if (!parts.length) return '';
    return `<section class="page"><h1>Building Operations</h1>${parts.join('')}</section>`;
  }

  function css(footer) {
    // CSS string for the page-number footer: quotes and backslashes escaped.
    const f = footer.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `
      @page { size: letter portrait; margin: 0.75in 0.75in 0.85in; @bottom-left { content: ""; } @bottom-right { content: "${f}  ·  Page " counter(page); font: 9pt "Helvetica Neue", Arial, sans-serif; color: #000; } }
      * { box-sizing: border-box; }
      html, body { margin: 0; background: #fff; color: #000; }
      body { font: 10.5pt/1.4 "Helvetica Neue", Helvetica, Arial, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .page { break-after: page; }
      .page:last-child { break-after: auto; }
      h1 { color: ${NAVY}; font-size: 24pt; font-weight: 800; margin: 0 0 4pt; letter-spacing: -0.01em; }
      h2 { color: ${NAVY}; font-size: 13pt; font-weight: 800; margin: 18pt 0 6pt; break-after: avoid; }
      h2 .count { color: #000; font-weight: 700; }
      h3 { color: ${NAVY}; font-size: 12pt; font-weight: 800; margin: 0 0 8pt; }
      h4 { font-size: 9.5pt; font-weight: 700; margin: 6pt 0 4pt; }
      .subtitle { font-size: 11.5pt; margin: 0 0 18pt; }
      .cards { display: grid; gap: 10pt; margin-bottom: 18pt; }
      .cards-1 { grid-template-columns: 1fr; } .cards-2 { grid-template-columns: repeat(2, 1fr); }
      .cards-3 { grid-template-columns: repeat(3, 1fr); } .cards-4 { grid-template-columns: repeat(4, 1fr); }
      .card { border: 1.5pt solid ${NAVY}; border-radius: 0; padding: 10pt 12pt; display: flex; flex-direction: column; gap: 2pt; break-inside: avoid; }
      .card-label { font-size: 9pt; font-weight: 700; }
      .card-value { font-size: 26pt; font-weight: 800; line-height: 1.1; }
      .card-note { font-size: 8pt; }
      .panels { display: grid; grid-template-columns: 1fr 1fr; gap: 12pt; }
      .panel { border: 1pt solid #c9d2e0; border-radius: 0; padding: 12pt; break-inside: avoid; }
      .range { font-size: 8.5pt; margin: -4pt 0 6pt; }
      .kv { display: flex; justify-content: space-between; gap: 10pt; padding: 3pt 0; border-bottom: 0.5pt solid #e3e8f0; }
      .kv:last-child { border-bottom: 0; }
      .kv strong { font-size: 11.5pt; font-weight: 800; text-align: right; }
      .kv.health strong { font-size: 9.5pt; font-weight: 600; max-width: 60%; }
      .note { font-size: 9.5pt; margin: 8pt 0 0; }
      .bars { display: flex; flex-direction: column; gap: 5pt; margin-bottom: 6pt; }
      .bar-row { display: grid; grid-template-columns: 52pt 1fr auto; align-items: center; gap: 8pt; }
      .bar-label { font-size: 9.5pt; }
      .bar-track { display: block; height: 12pt; background: ${TINT}; border-radius: 0; }
      .bar { display: block; height: 100%; background: ${NAVY}; border-radius: 0; }
      .bar-value { font-size: 11.5pt; font-weight: 800; min-width: 36pt; text-align: right; }
      .pbars { display: flex; flex-direction: column; gap: 8pt; }
      .pbar-head { display: flex; justify-content: space-between; gap: 8pt; font-size: 9pt; margin-bottom: 2pt; }
      .pbar-head strong { font-size: 11.5pt; font-weight: 800; }
      table { width: 100%; border-collapse: collapse; margin-bottom: 4pt; }
      thead { display: table-header-group; }
      tr { break-inside: avoid; }
      th { background: ${NAVY}; color: #fff; font-weight: 700; text-align: left; padding: 6pt 8pt; font-size: 9.5pt; }
      td { padding: 6pt 8pt; vertical-align: top; font-size: 9.5pt; }
      tbody tr:nth-child(even) td { background: ${TINT}; }
      td:first-child { font-weight: 700; width: 32%; }
      @media screen {
        body { background: #e9ecf1; padding: 16px 0; }
        .page { width: 8.5in; min-height: 11in; margin: 0 auto 16px; padding: 0.75in; background: #fff; box-shadow: 0 2px 10px rgba(0,0,0,.15); position: relative; }
        .page::after { content: attr(data-footer); position: absolute; right: 0.75in; bottom: 0.4in; font-size: 9pt; }
      }`;
  }

  function documentHtml(d) {
    const footer = d.period_label || '';
    const pages = [page1(d), page2(d), page3(d)].filter(Boolean)
      .map((html, i) => html.replace('<section class="page">', `<section class="page" data-footer="${e(footer)}  ·  Page ${i + 1}">`));
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${e(`Weekly Concierge Report – ${footer}`)}</title><style>${css(footer)}</style></head><body>${pages.join('')}</body></html>`;
  }

  return { documentHtml, bypassDuration, headlineCards };
})();
