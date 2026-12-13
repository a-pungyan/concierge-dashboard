/* Weekly concierge report (Elm–Ledbury). Only shown to the accounts in REPORT_EMAILS.
   The draft (screenshots, counts, checkboxes, notes, the generated email) is saved in this
   browser's IndexedDB. Starred logs become Notable Topics. Claude drafts the email through
   the concierge-report Edge Function, which checks the account again on the server. */

const REPORT_EMAILS = ['andrearenaeten@icloud.com'];
const reportAllowed = () => !!currentUser && REPORT_EMAILS.includes(String(currentUser.email || '').toLowerCase());

const REPORT_STARS_KEY = STORAGE_KEY + ':report-stars';
const reportStars = () => {
  try { return new Set(JSON.parse(localStorage.getItem(REPORT_STARS_KEY) || '[]')); } catch (_) { return new Set(); }
};

/* Stars are also saved to Supabase (concierge_report_stars), so they survive cleared browser
   data and show on any computer. localStorage is only a fast local copy. The first time a
   star button is drawn, the server's stars are merged in and local-only ones are uploaded. */
const REPORT_STARS_TABLE = 'concierge_report_stars';
let reportStarsSync = null;
function syncReportStars() {
  if (reportStarsSync || !currentUser) return reportStarsSync;
  reportStarsSync = (async () => {
    const { data, error } = await sb.from(REPORT_STARS_TABLE).select('log_id');
    if (error) throw error;
    const server = new Set(data.map((r) => r.log_id));
    const local = reportStars();
    const known = new Set((state.logs || []).map((l) => l.id));
    // Upload local stars the server doesn't have (only for logs that still exist).
    const missing = [...local].filter((id) => !server.has(id) && known.has(id));
    if (missing.length) {
      const { error: upErr } = await sb.from(REPORT_STARS_TABLE).upsert(missing.map((log_id) => ({ log_id })), { onConflict: 'owner,log_id' });
      if (upErr) throw upErr;
    }
    const merged = new Set([...server, ...missing]);
    try { localStorage.setItem(REPORT_STARS_KEY, JSON.stringify([...merged])); } catch (_) { /* ignore */ }
    if (merged.size !== local.size || [...merged].some((id) => !local.has(id))) render();
  })().catch((err) => {
    console.error('Report stars:', err);
    reportStarsSync = null; // try again next time (e.g. before the SQL has been run)
  });
  return reportStarsSync;
}
function saveReportStar(id, on) {
  if (!currentUser) return;
  const q = on
    ? sb.from(REPORT_STARS_TABLE).upsert({ log_id: id }, { onConflict: 'owner,log_id' })
    : sb.from(REPORT_STARS_TABLE).delete().eq('log_id', id);
  q.then(({ error }) => {
    if (error) {
      console.error('Report star:', error);
      toast("The star is saved in this browser only. It couldn't be saved to the server.", 'error');
    }
  });
}

/* Called by logItem in app.js: a star toggle on each log card, for the report owner only. */
function reportStarButton(l) {
  if (!reportAllowed()) return '';
  if (!reportStarsSync) setTimeout(syncReportStars, 0);
  const on = reportStars().has(l.id);
  return `<button type="button" class="btn btn-sm btn-ghost report-star${on ? ' on' : ''}" data-report-star="${esc(l.id)}" aria-pressed="${on}" title="${on ? 'Remove from' : 'Add to'} the concierge report's Notable Topics">${on ? '★' : '☆'}</button>`;
}

/* Called by dashboard-menu.js when the menu opens. */
function reportMenuItem() {
  return reportAllowed() ? '<button type="button" data-report-open>Concierge report</button>' : '';
}

const ConciergeReport = (() => {
  const CAMERAS_DEFAULT = 'All concerns noted in the BOND Camera Audit.';
  const SLOTS = [
    { id: 'temp_suites', label: 'Temporary Suites tracker', hint: 'Tracker rows with resident suite, name, temporary suite and dates.' },
    { id: 'events', label: 'Events', hint: 'Past and upcoming events list or calendar.' },
    { id: 'luxer_elm', label: 'Luxer One – Elm', hint: 'Total Deliveries in the Last 30 Days.' },
    { id: 'luxer_ledbury', label: 'Luxer One – Ledbury', hint: 'Total Deliveries in the Last 30 Days.' },
    { id: 'rise_activity', label: 'RISE – Total Count per Category', hint: 'Activity chart, with its date range visible.' },
    { id: 'rise_health', label: 'RISE – System Health Check', hint: 'Optional if you confirm no offline components below.' },
    { id: 'salto_users', label: 'SALTO – Users (Key Status: Key expired)', hint: 'Include the footer Total.' },
    { id: 'salto_doors', label: 'SALTO – Doors (Battery: Low)', hint: 'Include the footer Total.' },
    { id: 'platform_usage', label: 'Platform Usage', hint: 'The three headline percentages.' },
  ];
  const MAX_PER_SLOT = 4;
  const MAX_EDGE = 2000; // longest side of a stored screenshot, in pixels

  /* ----- Draft storage (IndexedDB: screenshots are too big for localStorage) ----- */
  const idb = () => new Promise((resolve, reject) => {
    const req = indexedDB.open('concierge-report', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('drafts');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  async function idbDo(mode, fn) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('drafts', mode);
      const req = fn(tx.objectStore('drafts'));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
    });
  }
  const draftKey = () => currentUser?.id || 'me';
  const historyKey = () => `history:${draftKey()}`;
  const HISTORY_DAYS = 35; // past reports are kept about five weeks, for comparisons
  const periodLabel = (p) => `${fmtDate(p.start, { month: 'long', day: 'numeric' })} – ${fmtDate(p.end, { month: 'long', day: 'numeric', year: 'numeric' })}`;
  let history = []; // [{ id, period, html, review, savedAt }], newest period first

  function blankDraft() {
    return {
      period: { start: dayOffset(-7), end: dayOffset(-1) },
      uploads: {},
      inputs: {
        staleElm: '', staleLedbury: '',
        remindersElm: false, remindersLedbury: false, reenabledElm: false, reenabledLedbury: false,
        noOfflineConfirmed: false, incidentReports: '', lowBatteryWorkOrders: '', cameras: CAMERAS_DEFAULT,
      },
      topics: [], // { id, logId?, text, enabled, edited, pinned? }
      dismissed: [], // starred log ids removed from this draft (they stay starred)
      output: null, // { html, review, generatedAt }
      compareWith: 'latest', // a past report's id, 'latest' (the most recent earlier one) or '' (no comparison)
    };
  }

  let draft = blankDraft();
  let saveTimer;
  /* The drafted report is also filed under its reporting period, replacing an earlier draft
     of the same period. Reports older than HISTORY_DAYS are dropped. */
  function fileReport() {
    if (draft.output) {
      const id = `${draft.period.start}|${draft.period.end}`;
      history = history.filter((h) => h.id !== id);
      history.push({ id, period: { ...draft.period }, html: draft.output.html, review: draft.output.review || [], savedAt: new Date().toISOString() });
    }
    const cutoff = dayOffset(-HISTORY_DAYS);
    history = history.filter((h) => h.period.end >= cutoff).sort((a, b) => b.period.end.localeCompare(a.period.end));
  }
  /* Past reports live in Supabase (concierge_reports, readable only by their owner) so they
     follow you to any computer. This browser keeps a copy to use when the server can't be reached. */
  const REPORTS = 'concierge_reports';
  let serverOk = true;
  const synced = new Map(); // report id -> html last saved to the server
  const saveHistoryLocal = () => idbDo('readwrite', (s) => s.put(history, historyKey()));
  const toRow = (h) => ({ owner: currentUser.id, period_start: h.period.start, period_end: h.period.end, html: h.html, review: h.review || [], saved_at: h.savedAt });
  const fromRow = (r) => ({ id: `${r.period_start}|${r.period_end}`, period: { start: r.period_start, end: r.period_end }, html: r.html, review: r.review || [], savedAt: r.saved_at });

  async function uploadReports(list) {
    const rows = list.filter((h) => synced.get(h.id) !== h.html);
    if (!rows.length || !sb || !currentUser) return;
    const { error } = await sb.from(REPORTS).upsert(rows.map(toRow), { onConflict: 'owner,period_start,period_end' });
    if (error) throw error;
    rows.forEach((h) => synced.set(h.id, h.html));
  }
  let uploadTimer;
  const queueUpload = () => {
    clearTimeout(uploadTimer);
    uploadTimer = setTimeout(() => uploadReports(history).then(() => setServerOk(true)).catch((err) => {
      console.error('Report history upload:', err);
      setServerOk(false);
    }), 1500);
  };

  /* Server copy first; anything only this browser has (made offline, or before reports were
     saved to the server) is uploaded. Falls back to the browser copy if the server fails. */
  async function loadHistory() {
    const local = (await idbDo('readonly', (s) => s.get(historyKey())).catch(() => null)) || [];
    try {
      const cutoff = dayOffset(-HISTORY_DAYS);
      await sb.from(REPORTS).delete().lt('period_end', cutoff);
      const { data, error } = await sb.from(REPORTS).select('period_start, period_end, html, review, saved_at')
        .gte('period_end', cutoff).order('period_end', { ascending: false });
      if (error) throw error;
      const server = data.map(fromRow);
      server.forEach((h) => synced.set(h.id, h.html));
      const onlyLocal = local.filter((h) => !server.some((x) => x.id === h.id));
      history = [...server, ...onlyLocal];
      fileReport();
      await uploadReports(history);
      serverOk = true;
    } catch (err) {
      console.error('Report history:', err);
      history = local;
      fileReport();
      serverOk = false;
    }
    saveHistoryLocal().catch(() => {});
  }
  function setServerOk(ok) {
    if (serverOk === ok) return;
    serverOk = ok;
    renderHistory();
  }

  /* Each reporting period keeps its own draft (screenshots, counts, topics, report), so
     choosing new dates starts clean and choosing old dates brings that week back. The
     plain user key holds whichever draft was open last. */
  const periodDraftKey = (p) => `draft:${draftKey()}:${p.start}|${p.end}`;
  const withDefaults = (saved) => {
    const base = blankDraft();
    return { ...base, ...saved, inputs: { ...base.inputs, ...saved.inputs } };
  };
  function freshDraft(period, from) {
    const d = blankDraft();
    if (period) d.period = { ...period };
    // Keep a cameras note that was changed on purpose; it's usually the same each week.
    const cameras = from?.inputs?.cameras;
    if (cameras && cameras !== CAMERAS_DEFAULT) d.inputs.cameras = cameras;
    return d;
  }
  const putDraft = (d) => idbDo('readwrite', (s) => { s.put(d, periodDraftKey(d.period)); return s.put(d, draftKey()); });
  const getPeriodDraft = async (period) => {
    try {
      const saved = await idbDo('readonly', (s) => s.get(periodDraftKey(period)));
      return saved ? withDefaults(saved) : null;
    } catch (_) { return null; }
  };
  async function pruneDrafts() {
    const cutoff = dayOffset(-HISTORY_DAYS);
    const prefix = `draft:${draftKey()}:`;
    try {
      const keys = await idbDo('readonly', (s) => s.getAllKeys());
      const old = (keys || []).filter((k) => typeof k === 'string' && k.startsWith(prefix) && k.split('|')[1] < cutoff);
      if (old.length) await idbDo('readwrite', (s) => { old.forEach((k) => s.delete(k)); });
    } catch (_) { /* ignore */ }
  }
  const clearedKey = () => `cleared:${draftKey()}`;
  let lastCleared = null;
  async function loadCleared() {
    try { lastCleared = (await idbDo('readonly', (s) => s.get(clearedKey()))) || null; } catch (_) { lastCleared = null; }
  }
  /* Opens a past report for editing: switches to its dates (bringing back that week's draft
     if this browser has it) and puts the saved report in the editable preview. Edits are
     saved back to Past reports as you type. */
  async function editPast(id) {
    const h = history.find((x) => x.id === id);
    if (!h) return;
    if (h.period.start !== draft.period.start || h.period.end !== draft.period.end) await switchPeriod(h.period);
    if (draft.period.start !== h.period.start || draft.period.end !== h.period.end) return;
    if (!draft.output || draft.output.html !== h.html) {
      draft.output = { html: h.html, review: h.review || [], generatedAt: h.savedAt, edited: true };
      renderOutput();
      renderVisual();
      save();
    }
    const el = $r('#report-preview');
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.focus({ preventScroll: true });
    toast(`Editing the ${periodLabel(h.period)} report. Changes save as you type.`);
  }
  let switchSeq = 0;
  async function switchPeriod(period) {
    const mine = ++switchSeq;
    clearTimeout(saveTimer);
    const prev = draft;
    try { await putDraft(prev); } catch (_) { /* ignore */ }
    const saved = await getPeriodDraft(period);
    if (mine !== switchSeq) return;
    draft = saved || freshDraft(period, prev);
    syncStarredTopics();
    renderAll();
    save();
  }

  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => putDraft(draft).then(() => {
      if (!draft.output) return;
      fileReport();
      renderHistory();
      queueUpload();
      return saveHistoryLocal();
    }).catch((err) => {
      console.error('Report draft:', err);
      toast("The report draft couldn't be saved in this browser.", 'error');
    }), 300);
  };
  async function load() {
    try {
      const saved = await idbDo('readonly', (s) => s.get(draftKey()));
      const current = blankDraft().period;
      // A draft for a week that has already passed is set aside, and the dialog opens on
      // the latest week (its own saved draft if there is one, otherwise a clean one).
      if (saved && saved.period?.end >= current.start) draft = withDefaults(saved);
      else draft = (await getPeriodDraft(current)) || freshDraft(current, saved);
    } catch (err) {
      console.error('Report draft:', err);
      draft = blankDraft();
    }
  }

  /* ----- Notable topics: starred logs from the period, plus manual ones ----- */
  const logTopicText = (l) => {
    const who = String(l.unit || '').replace(/\s+—\s+/, ' ').trim();
    const body = [l.description, l.actionTaken].filter(Boolean).join(' ');
    const pending = l.pendingAction ? ` Pending: ${l.pendingAction}` : '';
    return `${who ? `${who}: ` : ''}${body}${pending}`.trim();
  };
  function syncStarredTopics() {
    const stars = reportStars();
    const { start, end } = draft.period;
    const dismissed = new Set(draft.dismissed || []);
    const inPeriod = state.logs.filter((l) => stars.has(l.id) && !dismissed.has(l.id) && l.date >= start && l.date <= end);
    const ids = new Set(inPeriod.map((l) => l.id));
    // Drop unstarred or out-of-period logs unless staff already rewrote them.
    // Logs added on purpose from outside the dates (pinned) stay while they're starred.
    draft.topics = draft.topics.filter((t) => !t.logId || ids.has(t.logId) || t.edited || (t.pinned && stars.has(t.logId)));
    inPeriod.forEach((l) => {
      if (!draft.topics.some((t) => t.logId === l.id)) {
        draft.topics.push({ id: `log-${l.id}`, logId: l.id, text: logTopicText(l), enabled: true, edited: false });
      }
    });
  }

  /* Splits a pasted summary into topics: one per bullet or numbered item, with wrapped lines
     joined back on. Markdown bold is dropped. With no bullets at all, each paragraph is a topic. */
  function parseTopicList(text) {
    const clean = (t) => t.replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim();
    const lines = String(text || '').replace(/\r/g, '').split('\n');
    const bullet = /^\s*(?:[-*•▪◦–]|\d+[.)])\s+(.*)$/;
    const items = [];
    let current = null;
    lines.forEach((line) => {
      const m = line.match(bullet);
      if (m) { current = [m[1]]; items.push(current); }
      else if (!line.trim()) current = null;
      else if (current && /^\s+/.test(line)) current.push(line.trim()); // wrapped bullet text
      else current = null;
    });
    if (items.length) return items.map((parts) => clean(parts.join(' '))).filter(Boolean);
    return String(text || '').split(/\n\s*\n/).map(clean).filter(Boolean);
  }

  /* ----- Screenshots ----- */
  async function shrink(file) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    return canvas.toDataURL('image/jpeg', 0.9);
  }
  async function addFiles(slotId, files) {
    const images = [...files].filter((f) => f.type.startsWith('image/'));
    if (!images.length) return toast('Choose an image file.', 'error');
    const list = draft.uploads[slotId] || (draft.uploads[slotId] = []);
    const room = MAX_PER_SLOT - list.length;
    if (room <= 0) return toast(`Up to ${MAX_PER_SLOT} screenshots per upload.`, 'error');
    for (const f of images.slice(0, room)) {
      try { list.push({ name: f.name || 'Pasted screenshot', dataUrl: await shrink(f) }); } catch (err) {
        console.error('Screenshot:', err);
        toast(`Couldn't read ${f.name || 'that image'}.`, 'error');
      }
    }
    if (images.length > room) toast(`Only ${MAX_PER_SLOT} screenshots fit in one upload.`, 'error');
    save();
    renderSlots();
  }

  /* ----- Output: keep only simple formatting tags, then add Outlook-friendly styles ----- */
  const ALLOWED_TAGS = new Set(['P', 'BR', 'B', 'STRONG', 'U', 'I', 'EM', 'UL', 'OL', 'LI', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD']);
  const STYLE = {
    P: 'margin:0', LI: 'margin:0',
    TABLE: 'border-collapse:collapse;margin:0', TH: 'border:1px solid #808080;padding:2px 10px;text-align:left;font-weight:bold;background:#F2F2F2', TD: 'border:1px solid #808080;padding:2px 10px',
  };
  const blankP = () => Object.assign(document.createElement('p'), { innerHTML: '&nbsp;' });
  /* Keeps simple formatting only, then lays the email out like the shift note: disc / circle /
     square bullets by depth, a blank line between top-level bullets, before each section
     heading, and around tables and lists. Inline styles so Outlook keeps them. */
  function cleanHtml(html) {
    const t = document.createElement('template');
    t.innerHTML = String(html || '');
    const walk = (node, depth) => {
      [...node.children].forEach((el) => {
        const isList = el.tagName === 'UL' || el.tagName === 'OL';
        walk(el, depth + (isList ? 1 : 0));
        if (!ALLOWED_TAGS.has(el.tagName)) {
          if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT'].includes(el.tagName)) el.remove();
          else el.replaceWith(...el.childNodes);
          return;
        }
        [...el.attributes].forEach((a) => el.removeAttribute(a.name));
        if (isList) el.setAttribute('style', `margin-top:0;margin-bottom:0;padding-left:0.3in;list-style-type:${NOTE_BULLETS[Math.min(depth, 2)]}`);
        else if (STYLE[el.tagName]) el.setAttribute('style', STYLE[el.tagName]);
      });
    };
    walk(t.content, 0);
    const root = t.content;
    // Top-level bullets are spaced apart (a blank paragraph inside the item, as Outlook ignores list margins).
    [...root.children].filter((el) => el.tagName === 'UL' || el.tagName === 'OL').forEach((list) => {
      const items = [...list.children].filter((li) => li.tagName === 'LI');
      items.slice(0, -1).forEach((li) => li.appendChild(Object.assign(blankP(), { style: 'margin:0' })));
    });
    const text = (el) => (el?.textContent || '').trim();
    const isHeading = (el) => el?.tagName === 'P' && /^(B|STRONG)$/.test(el.firstElementChild?.tagName || '') && el.firstElementChild.firstElementChild?.tagName === 'U';
    const blank = () => Object.assign(blankP(), { style: 'margin:0' });
    [...root.children].forEach((el) => {
      const next = el.nextElementSibling;
      if (isHeading(el) && el.previousElementSibling) el.before(blank());
      else if (el.tagName === 'P' && /^Have a great/i.test(text(el)) && el.previousElementSibling) el.before(blank());
      if (!next || isHeading(next)) return;
      if (['TABLE', 'UL', 'OL'].includes(el.tagName) || (el.tagName === 'P' && /^Hello/i.test(text(el)))) el.after(blank());
    });
    // Never two blank lines in a row.
    [...root.children].forEach((el) => {
      const isBlank = (x) => x?.tagName === 'P' && x.innerHTML === '&nbsp;';
      if (isBlank(el) && isBlank(el.previousElementSibling)) el.remove();
    });
    return `<div style="${NOTE_FONT}">${t.innerHTML}</div>`;
  }

  /* ----- Dialog ----- */
  const dialog = document.createElement('dialog');
  dialog.id = 'report-dialog';
  dialog.className = 'wide report-dialog';
  dialog.setAttribute('aria-labelledby', 'report-title');
  dialog.innerHTML = `
    <div class="dialog-body">
      <header class="report-head">
        <div><h2 id="report-title">Concierge report</h2><p class="muted small">Elm–Ledbury weekly report. Each reporting period keeps its own draft in this browser. New dates start a clean one.</p></div>
        <div class="report-head-actions">
          <button type="button" class="btn btn-ghost" data-report-undo-clear hidden>Undo clear</button>
          <button type="button" class="btn btn-ghost" data-report-new>Clear this draft</button>
          <button type="button" class="btn btn-ghost" data-report-close>Close</button>
        </div>
      </header>

      <div class="grid-2">
        <label>Reporting period start<input type="date" data-report-period="start"></label>
        <label>Reporting period end<input type="date" data-report-period="end"></label>
      </div>

      <section class="report-section">
        <h3>Notable topics</h3>
        <p class="muted small">Star (☆) a shift log to add it here. Untick a topic to leave it out, or Remove it from this report (the log stays starred). Anything you rewrite is kept word for word.</p>
        <div id="report-topics" class="stack"></div>
        <p id="report-stars-elsewhere" class="report-stars-elsewhere small" hidden></p>
        <div class="report-topic-actions">
          <button type="button" class="btn btn-sm" data-report-add-topic>+ Add topic</button>
          <button type="button" class="btn btn-sm" data-report-paste-toggle aria-expanded="false" aria-controls="report-paste">Paste a list</button>
        </div>
        <div id="report-paste" class="stack" hidden>
          <label>Paste a summary or list<textarea rows="6" id="report-paste-text" placeholder="- W2108 Jesse Chown wants to end the tenancy early…&#10;- Ledbury kiosk at the main entrance froze…"></textarea></label>
          <p class="muted small">Each bullet becomes its own topic. Headings and other text around the bullets are left out.</p>
          <div><button type="button" class="btn btn-sm btn-primary" data-report-paste-add>Add as topics</button></div>
        </div>
      </section>

      <section class="report-section">
        <h3>Screenshots</h3>
        <p class="muted small">Choose, drop or paste (⌘V while a box is selected) a screenshot into each box. Up to ${MAX_PER_SLOT} per box.</p>
        <div id="report-slots" class="report-slots"></div>
      </section>

      <section class="report-section">
        <h3>Luxer One</h3>
        <div class="grid-2">
          <label>Stale packages – Elm<input type="number" min="0" inputmode="numeric" data-report-input="staleElm"></label>
          <label>Stale packages – Ledbury<input type="number" min="0" inputmode="numeric" data-report-input="staleLedbury"></label>
        </div>
        <div class="report-checks">
          <label class="check"><input type="checkbox" data-report-input="remindersElm">Reminders sent – Elm</label>
          <label class="check"><input type="checkbox" data-report-input="remindersLedbury">Reminders sent – Ledbury</label>
          <label class="check"><input type="checkbox" data-report-input="reenabledElm">Empty lockers re-enabled – Elm</label>
          <label class="check"><input type="checkbox" data-report-input="reenabledLedbury">Empty lockers re-enabled – Ledbury</label>
        </div>
      </section>

      <section class="report-section">
        <h3>RISE and SALTO</h3>
        <label class="check"><input type="checkbox" data-report-input="noOfflineConfirmed">Confirmed: no offline components in the RISE health check</label>
        <div class="grid-2">
          <label>RISE incident reports<input type="number" min="0" inputmode="numeric" data-report-input="incidentReports"></label>
          <label>Low-battery work orders created this week<input type="number" min="0" inputmode="numeric" data-report-input="lowBatteryWorkOrders"></label>
        </div>
        <label>Cameras<textarea rows="2" data-report-input="cameras"></textarea></label>
      </section>

      <div class="dialog-actions">
        <span class="spacer"></span>
        <label class="report-compare">Compare with<select data-report-compare></select></label>
        <button type="button" class="btn btn-primary" data-report-generate>Draft report with Claude</button>
      </div>
      <p id="report-status" class="report-status" role="status" aria-live="polite" hidden></p>

      <section id="report-output" class="report-section" hidden>
        <h3>Report</h3>
        <p class="muted small" id="report-output-meta"></p>
        <div id="report-preview" class="note-preview" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Generated report"></div>
        <div id="report-review" class="report-review" hidden>
          <h4>Review needed</h4>
          <ul></ul>
        </div>
        <div class="dialog-actions">
          <span class="spacer"></span>
          <button type="button" class="btn btn-primary" data-report-copy>Copy to clipboard</button>
        </div>
      </section>

      <section class="report-section">
        <h3>Visual report (PDF)</h3>
        <p class="muted small">A three-page designed version of the report. Edit the content below first if you like: it's the source for every figure, chart and table.</p>
        <label>Report content<textarea rows="10" id="report-visual-text" placeholder="Paste the report content, or use the drafted report."></textarea></label>
        <div class="dialog-actions">
          <button type="button" class="btn btn-sm" data-visual-fill>Use the drafted report</button>
          <span class="spacer"></span>
          <button type="button" class="btn btn-primary" data-visual-make>Create visual report</button>
        </div>
        <p id="report-visual-status" class="report-status" role="status" aria-live="polite" hidden></p>
        <div id="report-visual-preview" class="report-visual" hidden>
          <iframe title="Visual report preview" id="report-visual-frame"></iframe>
          <div class="dialog-actions">
            <span class="muted small">In the print window, choose <strong>Save as PDF</strong>, and turn off the browser's own headers and footers.</span>
            <span class="spacer"></span>
            <button type="button" class="btn btn-primary" data-visual-print>Save as PDF</button>
          </div>
        </div>
      </section>

      <section class="report-section">
        <h3>Past reports</h3>
        <p class="muted small" id="report-history-note"></p>
        <div id="report-history" class="stack"></div>
      </section>
    </div>`;
  document.body.appendChild(dialog);
  const $r = (sel) => dialog.querySelector(sel);

  function renderTopics() {
    $r('#report-topics').innerHTML = draft.topics.length ? draft.topics.map((t, i) => `
      <div class="report-topic">
        <input type="checkbox" data-topic-enabled="${i}"${t.enabled ? ' checked' : ''} aria-label="Include this topic">
        <textarea rows="2" data-topic-text="${i}" aria-label="Topic">${esc(t.text)}</textarea>
        <button type="button" class="btn btn-sm btn-ghost" data-topic-remove="${i}" aria-label="Remove topic">Remove</button>
      </div>`).join('') : '<p class="empty">No topics yet. Star a log from this period or add one.</p>';
    const others = starredElsewhere();
    const note = $r('#report-stars-elsewhere');
    note.hidden = !others.length;
    note.innerHTML = others.length ? `${others.length} starred log${others.length === 1 ? ' is' : 's are'} outside these dates. <button type="button" class="btn btn-sm" data-report-add-stars>Add ${others.length === 1 ? 'it' : 'them'}</button>` : '';
  }
  /* Starred logs from the last few weeks that aren't topics here because of their date. */
  function starredElsewhere() {
    const stars = reportStars();
    const cutoff = dayOffset(-HISTORY_DAYS);
    const have = new Set([...draft.topics.map((t) => t.logId).filter(Boolean), ...(draft.dismissed || [])]);
    return state.logs.filter((l) => stars.has(l.id) && !have.has(l.id) && l.date >= cutoff)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  function renderSlots() {
    $r('#report-slots').innerHTML = SLOTS.map((s) => {
      const list = draft.uploads[s.id] || [];
      return `
        <div class="report-slot${list.length ? ' filled' : ''}" data-slot="${s.id}" tabindex="0" aria-label="${esc(s.label)} screenshots">
          <div class="report-slot-head"><strong>${esc(s.label)}</strong><span class="muted small">${esc(s.hint)}</span></div>
          <div class="report-thumbs">${list.map((img, i) => `
            <figure><img src="${img.dataUrl}" alt="${esc(s.label)} screenshot ${i + 1}"><button type="button" class="btn btn-sm btn-ghost" data-slot-remove="${s.id}:${i}" aria-label="Remove screenshot ${i + 1}">×</button></figure>`).join('')}
          </div>
          <label class="btn btn-sm report-file">Choose screenshot<input type="file" accept="image/*" multiple data-slot-file="${s.id}" hidden></label>
        </div>`;
    }).join('');
  }

  function renderOutput() {
    const out = draft.output;
    $r('#report-output').hidden = !out;
    if (!out) return;
    $r('#report-preview').innerHTML = out.html;
    // Same as the shift note: thicken bold on screen when this computer lacks Calibri Bold.
    const fakeBold = typeof calibriBoldAvailable === 'function' && !calibriBoldAvailable();
    $r('#report-preview').classList.toggle('fake-bold', fakeBold);
    $r('#report-output-meta').textContent = `Drafted ${new Date(out.generatedAt).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })}${out.edited ? ' · edited' : ''}. Your edits are saved.`;
    const review = $r('#report-review');
    review.hidden = !out.review?.length;
    review.querySelector('ul').innerHTML = (out.review || []).map((r) => `<li>${esc(r)}</li>`).join('');
  }

  /* Past reports other than the one for the period being drafted. */
  const pastReports = () => history.filter((h) => h.id !== `${draft.period.start}|${draft.period.end}`);
  function compareTarget() {
    const past = pastReports();
    if (draft.compareWith === 'latest') return past.find((h) => h.period.end < draft.period.start) || past[0] || null;
    return past.find((h) => h.id === draft.compareWith) || null;
  }

  function renderHistory() {
    const past = pastReports();
    const sel = $r('[data-report-compare]');
    const latest = past.find((h) => h.period.end < draft.period.start) || past[0];
    sel.innerHTML = `<option value="">Don't compare</option>${latest ? `<option value="latest">Most recent (${esc(periodLabel(latest.period))})</option>` : ''}` +
      past.map((h) => `<option value="${esc(h.id)}">${esc(periodLabel(h.period))}</option>`).join('');
    sel.value = [...sel.options].some((o) => o.value === draft.compareWith) ? draft.compareWith : '';
    sel.closest('label').hidden = !past.length;
    $r('#report-history-note').textContent = serverOk
      ? 'Reports are saved to your account for about five weeks, so you can open them on any computer and compare new ones with them.'
      : "Couldn't reach the server, so these are the reports saved in this browser. They'll be uploaded when the server is back.";
    $r('#report-history').innerHTML = history.length ? history.map((h) => `
      <details class="report-past">
        <summary><strong>${esc(periodLabel(h.period))}</strong> <span class="muted small">saved ${esc(new Date(h.savedAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' }))}</span></summary>
        <div class="note-preview${typeof calibriBoldAvailable === 'function' && !calibriBoldAvailable() ? ' fake-bold' : ''}" data-past-preview="${esc(h.id)}">${h.html}</div>
        <div class="dialog-actions">
          <button type="button" class="btn btn-sm btn-ghost" data-past-delete="${esc(h.id)}">Delete</button>
          <span class="spacer"></span>
          <button type="button" class="btn btn-sm" data-past-edit="${esc(h.id)}">Edit</button>
          <button type="button" class="btn btn-sm" data-past-copy="${esc(h.id)}">Copy to clipboard</button>
        </div>
      </details>`).join('') : '<p class="empty">No saved reports yet. Each report you draft is saved here.</p>';
  }

  /* ----- Visual report ----- */
  const reportText = () => {
    const el = $r('#report-preview');
    return draft.output && el ? el.innerText.trim() : '';
  };
  function renderVisual() {
    $r('#report-visual-text').value = draft.visual?.text ?? '';
    const ready = !!draft.visual?.data && draft.visual.dataFor === draft.visual.text;
    $r('#report-visual-preview').hidden = !ready;
    if (ready) $r('#report-visual-frame').srcdoc = ReportVisual.documentHtml(draft.visual.data);
  }

  async function makeVisual(btn) {
    const text = $r('#report-visual-text').value.trim();
    if (!text) return toast('Add the report content first, or use the drafted report.', 'error');
    draft.visual = { ...(draft.visual || {}), text };
    const status = $r('#report-visual-status');
    // Same content as last time: reuse the sorted fields instead of asking Claude again.
    if (draft.visual.data && draft.visual.dataFor === text) { status.hidden = true; return renderVisual(); }
    setBusy(btn, true, 'Creating…');
    status.className = 'report-status';
    status.innerHTML = '<span class="report-spinner" aria-hidden="true"></span> Claude is sorting the report into the layout…';
    status.hidden = false;
    try {
      const { data, error } = await sb.functions.invoke('concierge-report', { body: { mode: 'visual', text } });
      if (error) {
        if (error.name === 'FunctionsFetchError') throw new Error("couldn't reach the report service. It may not be deployed yet, or you may be offline.");
        let msg = '';
        try { msg = (await error.context?.json?.())?.error || ''; } catch (_) { /* ignore */ }
        throw new Error(msg || error.message);
      }
      if (!data?.luxer) throw new Error('Claude returned an unusable layout.');
      draft.visual = { text, data, dataFor: text };
      save();
      status.hidden = true;
      renderVisual();
      $r('#report-visual-preview').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      console.error('Visual report:', err);
      status.className = 'report-status error';
      status.textContent = `Couldn't create the visual report: ${err.message}`;
    } finally {
      setBusy(btn, false);
    }
  }

  function renderAll() {
    $r('[data-report-undo-clear]').hidden = !lastCleared;
    $r('[data-report-period="start"]').value = draft.period.start;
    $r('[data-report-period="end"]').value = draft.period.end;
    dialog.querySelectorAll('[data-report-input]').forEach((el) => {
      const v = draft.inputs[el.dataset.reportInput];
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v ?? '';
    });
    renderTopics();
    renderSlots();
    renderOutput();
    renderHistory();
    renderVisual();
  }

  async function open() {
    if (!reportAllowed()) return;
    await Promise.all([load(), loadHistory(), pruneDrafts(), loadCleared(), syncReportStars()]);
    syncStarredTopics();
    renderAll();
    save();
    dialog.showModal();
  }

  /* ----- Events ----- */
  dialog.addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset.reportPeriod) {
      const period = { ...draft.period, [el.dataset.reportPeriod]: el.value };
      // Wait until both dates make a real period before switching drafts.
      if (!period.start || !period.end || period.end < period.start) return;
      if (period.start === draft.period.start && period.end === draft.period.end) return;
      return switchPeriod(period);
    } else if (el.dataset.reportInput) {
      draft.inputs[el.dataset.reportInput] = el.type === 'checkbox' ? el.checked : el.value;
    } else if (el.dataset.topicText != null) {
      const t = draft.topics[+el.dataset.topicText];
      t.text = el.value;
      t.edited = true;
    } else if (el.dataset.topicEnabled != null) {
      draft.topics[+el.dataset.topicEnabled].enabled = el.checked;
    } else if (el.id === 'report-visual-text') {
      draft.visual = { ...(draft.visual || {}), text: el.value };
    } else if (el.id === 'report-preview') {
      draft.output.html = el.innerHTML;
      draft.output.edited = true;
    } else return;
    save();
  });

  dialog.addEventListener('change', (e) => {
    if (e.target.matches('[data-report-compare]')) { draft.compareWith = e.target.value; return save(); }
    const slot = e.target.dataset.slotFile;
    if (slot) { addFiles(slot, e.target.files); e.target.value = ''; }
  });

  dialog.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.matches('[data-report-close]')) return dialog.close();
    if (t.matches('[data-report-add-topic]')) {
      draft.topics.push({ id: `manual-${Date.now()}`, text: '', enabled: true, edited: false });
      renderTopics();
      save();
      return dialog.querySelector(`[data-topic-text="${draft.topics.length - 1}"]`)?.focus();
    }
    if (t.matches('[data-report-add-stars]')) {
      starredElsewhere().forEach((l) => draft.topics.push({ id: `log-${l.id}`, logId: l.id, text: logTopicText(l), enabled: true, edited: false, pinned: true }));
      renderTopics();
      return save();
    }
    if (t.matches('[data-report-paste-toggle]')) {
      const box = $r('#report-paste');
      box.hidden = !box.hidden;
      t.setAttribute('aria-expanded', String(!box.hidden));
      if (!box.hidden) $r('#report-paste-text').focus();
      return;
    }
    if (t.matches('[data-report-paste-add]')) {
      const area = $r('#report-paste-text');
      const have = new Set(draft.topics.map((x) => x.text.trim().toLowerCase()));
      const fresh = parseTopicList(area.value).filter((x) => !have.has(x.toLowerCase()));
      if (!fresh.length) return toast('No new topics found. Put each topic on its own line starting with - or •.', 'error');
      fresh.forEach((text, n) => draft.topics.push({ id: `paste-${Date.now()}-${n}`, text, enabled: true, edited: false }));
      area.value = '';
      $r('#report-paste').hidden = true;
      $r('[data-report-paste-toggle]').setAttribute('aria-expanded', 'false');
      renderTopics();
      save();
      return toast(`Added ${fresh.length} topic${fresh.length === 1 ? '' : 's'}. Untick any you don't want in the report.`);
    }
    if (t.dataset.topicRemove != null) {
      const [topic] = draft.topics.splice(+t.dataset.topicRemove, 1);
      // A starred log stays starred; it's only left out of this period's draft.
      if (topic?.logId) draft.dismissed = [...new Set([...(draft.dismissed || []), topic.logId])];
      renderTopics();
      return save();
    }
    if (t.dataset.slotRemove) {
      const [slot, i] = t.dataset.slotRemove.split(':');
      draft.uploads[slot]?.splice(+i, 1);
      renderSlots();
      return save();
    }
    if (t.matches('[data-report-new]')) {
      if (!confirm('Clear the draft for these dates? This removes its screenshots, counts, topics and drafted report. Starred logs stay starred, and saved past reports are kept. You can undo this.')) return;
      // The cleared draft is kept (one per user) so Undo clear can bring it back.
      lastCleared = draft;
      idbDo('readwrite', (s) => s.put(lastCleared, clearedKey())).catch(() => {});
      draft = freshDraft(draft.period, draft);
      syncStarredTopics();
      renderAll();
      return save();
    }
    if (t.matches('[data-report-undo-clear]')) {
      if (!lastCleared) return;
      clearTimeout(saveTimer);
      draft = withDefaults(lastCleared);
      lastCleared = null;
      idbDo('readwrite', (s) => s.delete(clearedKey())).catch(() => {});
      syncStarredTopics();
      renderAll();
      save();
      return toast('Draft restored.');
    }
    if (t.matches('[data-report-generate]')) return generate(t);
    if (t.matches('[data-report-copy]')) return copy($r('#report-preview'));
    if (t.matches('[data-visual-fill]')) {
      const text = reportText();
      if (!text) return toast('Draft the report first, or paste the content.', 'error');
      if ($r('#report-visual-text').value.trim() && !confirm('Replace the content in the box with the drafted report?')) return;
      $r('#report-visual-text').value = text;
      draft.visual = { ...(draft.visual || {}), text };
      return save();
    }
    if (t.matches('[data-visual-make]')) return makeVisual(t);
    if (t.matches('[data-visual-print]')) {
      const win = $r('#report-visual-frame').contentWindow;
      win.focus();
      return win.print();
    }
    if (t.dataset.pastEdit) return editPast(t.dataset.pastEdit);
    if (t.dataset.pastCopy) return copy(dialog.querySelector(`[data-past-preview="${CSS.escape(t.dataset.pastCopy)}"]`));
    if (t.dataset.pastDelete) {
      if (!confirm('Delete this saved report? It can no longer be used for comparisons.')) return;
      const gone = history.find((h) => h.id === t.dataset.pastDelete);
      history = history.filter((h) => h !== gone);
      synced.delete(gone?.id);
      renderHistory();
      saveHistoryLocal().catch(() => {});
      if (!gone) return;
      return sb.from(REPORTS).delete().eq('period_start', gone.period.start).eq('period_end', gone.period.end).then(({ error }) => {
        if (error) { console.error('Report delete:', error); toast("Deleted here, but the server copy couldn't be deleted. Try again later.", 'error'); }
      });
    }
  });

  // Drag and drop, and paste into a focused box.
  dialog.addEventListener('dragover', (e) => {
    const slot = e.target.closest('[data-slot]');
    if (!slot) return;
    e.preventDefault();
    slot.classList.add('drag');
  });
  dialog.addEventListener('dragleave', (e) => e.target.closest('[data-slot]')?.classList.remove('drag'));
  dialog.addEventListener('drop', (e) => {
    const slot = e.target.closest('[data-slot]');
    if (!slot) return;
    e.preventDefault();
    slot.classList.remove('drag');
    addFiles(slot.dataset.slot, e.dataTransfer.files);
  });
  dialog.addEventListener('paste', (e) => {
    const slot = document.activeElement?.closest?.('[data-slot]');
    const files = [...(e.clipboardData?.files || [])];
    if (!slot || !files.length) return;
    e.preventDefault();
    addFiles(slot.dataset.slot, files);
  });

  async function generate(btn) {
    const { start, end } = draft.period;
    if ($r('[data-report-period="start"]').value !== start || $r('[data-report-period="end"]').value !== end) {
      return toast('Choose a reporting period that ends after it starts.', 'error');
    }
    if (!start || !end || end < start) return toast('Choose a reporting period that ends after it starts.', 'error');
    if (draft.output?.edited && !confirm('Draft the report again? Your edits to the current report will be replaced.')) return;
    const uploads = SLOTS.filter((s) => draft.uploads[s.id]?.length).map((s) => ({
      slot: s.id, label: s.label, images: draft.uploads[s.id].map((img) => img.dataUrl.split(',')[1]),
    }));
    const missing = SLOTS.filter((s) => !draft.uploads[s.id]?.length).map((s) => s.label);
    const num = (v) => (v === '' || v == null ? 'not entered' : Number(v));
    const i = draft.inputs;
    const payload = {
      period: { start, end, label: periodLabel({ start, end }) },
      uploads,
      missing,
      inputs: {
        luxer_stale_packages: { Elm: num(i.staleElm), Ledbury: num(i.staleLedbury) },
        luxer_reminders_sent: { Elm: i.remindersElm, Ledbury: i.remindersLedbury },
        luxer_empty_lockers_reenabled: { Elm: i.reenabledElm, Ledbury: i.reenabledLedbury },
        rise_no_offline_components_confirmed: i.noOfflineConfirmed,
        rise_incident_reports: num(i.incidentReports),
        salto_low_battery_work_orders_created: num(i.lowBatteryWorkOrders),
        cameras_note: i.cameras?.trim() || CAMERAS_DEFAULT,
      },
      topics: draft.topics.filter((t) => t.enabled && t.text.trim()).map((t) => ({
        text: t.text.trim(), edited: !!t.edited, source: t.logId ? 'starred log' : 'added manually',
      })),
    };
    const previous = compareTarget();
    if (previous) payload.previous_report = { period: periodLabel(previous.period), html: previous.html };
    setBusy(btn, true, 'Drafting…');
    const status = $r('#report-status');
    const started = Date.now();
    const tick = () => {
      const secs = Math.round((Date.now() - started) / 1000);
      status.innerHTML = `<span class="report-spinner" aria-hidden="true"></span> Claude is reading ${uploads.reduce((n, u) => n + u.images.length, 0)} screenshot(s) and drafting the report… ${secs}s <span class="muted">(usually about a minute — keep this window open)</span>`;
    };
    status.className = 'report-status';
    status.hidden = false;
    tick();
    const timer = setInterval(tick, 1000);
    try {
      const timeout = new Promise((_, reject) => { setTimeout(() => reject(new Error('Timed out')), 240000); });
      const { data, error } = await Promise.race([sb.functions.invoke('concierge-report', { body: payload }), timeout]);
      if (error) {
        // No response at all (not deployed, offline, or blocked) vs. an error message from the function.
        if (error.name === 'FunctionsFetchError') throw new Error("couldn't reach the report service. It may not be deployed yet, or you may be offline.");
        let msg = '';
        try { msg = (await error.context?.json?.())?.error || ''; } catch (_) { /* ignore */ }
        throw new Error(msg || error.message);
      }
      if (!data?.email_html) throw new Error('Claude returned an empty report.');
      draft.output = { html: cleanHtml(data.email_html), review: data.review_needed || [], generatedAt: new Date().toISOString(), edited: false };
      save();
      renderOutput();
      status.hidden = true;
      $r('#report-output').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      console.error('Concierge report:', err);
      // Shown inside the dialog: toasts sit behind an open dialog.
      status.className = 'report-status error';
      status.textContent = `Couldn't draft the report: ${err.message} Your screenshots and inputs are still saved.`;
    } finally {
      clearInterval(timer);
      setBusy(btn, false);
    }
  }

  async function copy(preview) {
    if (!preview) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([preview.innerHTML], { type: 'text/html' }),
        'text/plain': new Blob([preview.innerText], { type: 'text/plain' }),
      })]);
    } catch (_) {
      const range = document.createRange();
      range.selectNodeContents(preview);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('copy');
      sel.removeAllRanges();
    }
    toast('Report copied. Paste it into Outlook.');
  }

  function toggleStar(id, on) {
    const stars = reportStars();
    const was = stars.has(id);
    if (on ?? !was) stars.add(id); else stars.delete(id);
    try { localStorage.setItem(REPORT_STARS_KEY, JSON.stringify([...stars])); } catch (_) { /* ignore */ }
    if (stars.has(id) !== was) saveReportStar(id, stars.has(id));
    return stars.has(id);
  }

  // Stars on log cards and the menu/overview button live outside the dialog.
  document.addEventListener('click', (e) => {
    const star = e.target.closest('[data-report-star]');
    if (star) {
      const on = toggleStar(star.dataset.reportStar);
      toast(on ? 'Added to Notable Topics in the concierge report.' : 'Removed from the concierge report.');
      return render();
    }
    if (e.target.closest('[data-report-open]')) open();
  });

  return { open, allowed: reportAllowed };
})();
