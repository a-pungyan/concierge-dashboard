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

/* Called by logItem in app.js: a star toggle on each log card, for the report owner only. */
function reportStarButton(l) {
  if (!reportAllowed()) return '';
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

  function blankDraft() {
    return {
      period: { start: dayOffset(-7), end: dayOffset(-1) },
      uploads: {},
      inputs: {
        staleElm: '', staleLedbury: '',
        remindersElm: false, remindersLedbury: false, reenabledElm: false, reenabledLedbury: false,
        noOfflineConfirmed: false, incidentReports: '', lowBatteryWorkOrders: '', cameras: CAMERAS_DEFAULT,
      },
      topics: [], // { id, logId?, text, enabled, edited }
      output: null, // { html, review, generatedAt }
    };
  }

  let draft = blankDraft();
  let saveTimer;
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => idbDo('readwrite', (s) => s.put(draft, draftKey())).catch((err) => {
      console.error('Report draft:', err);
      toast("The report draft couldn't be saved in this browser.", 'error');
    }), 300);
  };
  async function load() {
    try {
      const saved = await idbDo('readonly', (s) => s.get(draftKey()));
      const base = blankDraft();
      draft = saved ? { ...base, ...saved, inputs: { ...base.inputs, ...saved.inputs } } : base;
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
    const inPeriod = state.logs.filter((l) => stars.has(l.id) && l.date >= start && l.date <= end);
    const ids = new Set(inPeriod.map((l) => l.id));
    // Drop unstarred or out-of-period logs unless staff already rewrote them.
    draft.topics = draft.topics.filter((t) => !t.logId || ids.has(t.logId) || t.edited);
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
    P: 'margin:0', UL: 'margin-top:0;margin-bottom:0;padding-left:0.3in', OL: 'margin-top:0;margin-bottom:0;padding-left:0.3in', LI: 'margin:0',
    TABLE: 'border-collapse:collapse;margin:4px 0', TH: 'border:1px solid #808080;padding:2px 8px;text-align:left;font-weight:bold', TD: 'border:1px solid #808080;padding:2px 8px',
  };
  function cleanHtml(html) {
    const t = document.createElement('template');
    t.innerHTML = String(html || '');
    const walk = (node) => {
      [...node.children].forEach((el) => {
        walk(el);
        if (!ALLOWED_TAGS.has(el.tagName)) {
          if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT'].includes(el.tagName)) el.remove();
          else el.replaceWith(...el.childNodes);
          return;
        }
        [...el.attributes].forEach((a) => el.removeAttribute(a.name));
        if (STYLE[el.tagName]) el.setAttribute('style', STYLE[el.tagName]);
      });
    };
    walk(t.content);
    // A blank line before each section heading and after the greeting, as in the shift note.
    return `<div style="${NOTE_FONT}">${t.innerHTML.replace(/(<p style="margin:0"><(?:b|strong)><u>)/g, '<p style="margin:0">&nbsp;</p>$1')}</div>`;
  }

  /* ----- Dialog ----- */
  const dialog = document.createElement('dialog');
  dialog.id = 'report-dialog';
  dialog.className = 'wide report-dialog';
  dialog.setAttribute('aria-labelledby', 'report-title');
  dialog.innerHTML = `
    <div class="dialog-body">
      <header class="report-head">
        <div><h2 id="report-title">Concierge report</h2><p class="muted small">Elm–Ledbury weekly report. The draft is saved in this browser as you go.</p></div>
        <button type="button" class="btn btn-ghost" data-report-close>Close</button>
      </header>

      <div class="grid-2">
        <label>Reporting period start<input type="date" data-report-period="start"></label>
        <label>Reporting period end<input type="date" data-report-period="end"></label>
      </div>

      <section class="report-section">
        <h3>Notable topics</h3>
        <p class="muted small">Star (☆) a shift log to add it here. Untick a topic to leave it out. Anything you rewrite is kept word for word.</p>
        <div id="report-topics" class="stack"></div>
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
        <button type="button" class="btn btn-ghost" data-report-new>Start a new week</button>
        <span class="spacer"></span>
        <button type="button" class="btn btn-primary" data-report-generate>Draft report with Claude</button>
      </div>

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
    $r('#report-output-meta').textContent = `Drafted ${new Date(out.generatedAt).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })}${out.edited ? ' · edited' : ''}. Your edits are saved.`;
    const review = $r('#report-review');
    review.hidden = !out.review?.length;
    review.querySelector('ul').innerHTML = (out.review || []).map((r) => `<li>${esc(r)}</li>`).join('');
  }

  function renderAll() {
    $r('[data-report-period="start"]').value = draft.period.start;
    $r('[data-report-period="end"]').value = draft.period.end;
    dialog.querySelectorAll('[data-report-input]').forEach((el) => {
      const v = draft.inputs[el.dataset.reportInput];
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v ?? '';
    });
    renderTopics();
    renderSlots();
    renderOutput();
  }

  async function open() {
    if (!reportAllowed()) return;
    await load();
    syncStarredTopics();
    renderAll();
    save();
    dialog.showModal();
  }

  /* ----- Events ----- */
  dialog.addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset.reportPeriod) {
      draft.period[el.dataset.reportPeriod] = el.value;
      syncStarredTopics();
      renderTopics();
    } else if (el.dataset.reportInput) {
      draft.inputs[el.dataset.reportInput] = el.type === 'checkbox' ? el.checked : el.value;
    } else if (el.dataset.topicText != null) {
      const t = draft.topics[+el.dataset.topicText];
      t.text = el.value;
      t.edited = true;
    } else if (el.dataset.topicEnabled != null) {
      draft.topics[+el.dataset.topicEnabled].enabled = el.checked;
    } else if (el.id === 'report-preview') {
      draft.output.html = el.innerHTML;
      draft.output.edited = true;
    } else return;
    save();
  });

  dialog.addEventListener('change', (e) => {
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
      // Removing a starred topic also removes its star, so it doesn't come back.
      if (topic?.logId) { toggleStar(topic.logId, false); render(); }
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
      if (!confirm('Start a new week? This clears the screenshots, counts, topics and the drafted report. Starred logs stay starred.')) return;
      const cameras = draft.inputs.cameras;
      draft = blankDraft();
      // Keep a cameras note that was changed on purpose; it's usually the same each week.
      if (cameras && cameras !== CAMERAS_DEFAULT) draft.inputs.cameras = cameras;
      syncStarredTopics();
      renderAll();
      return save();
    }
    if (t.matches('[data-report-generate]')) return generate(t);
    if (t.matches('[data-report-copy]')) return copy();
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
    if (!start || !end || end < start) return toast('Choose a reporting period that ends after it starts.', 'error');
    if (draft.output?.edited && !confirm('Draft the report again? Your edits to the current report will be replaced.')) return;
    const uploads = SLOTS.filter((s) => draft.uploads[s.id]?.length).map((s) => ({
      slot: s.id, label: s.label, images: draft.uploads[s.id].map((img) => img.dataUrl.split(',')[1]),
    }));
    const missing = SLOTS.filter((s) => !draft.uploads[s.id]?.length).map((s) => s.label);
    const num = (v) => (v === '' || v == null ? 'not entered' : Number(v));
    const i = draft.inputs;
    const payload = {
      period: { start, end, label: `${fmtDate(start, { month: 'long', day: 'numeric' })} – ${fmtDate(end, { month: 'long', day: 'numeric', year: 'numeric' })}` },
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
    setBusy(btn, true, 'Drafting… (about a minute)');
    try {
      const timeout = new Promise((_, reject) => { setTimeout(() => reject(new Error('Timed out')), 240000); });
      const { data, error } = await Promise.race([sb.functions.invoke('concierge-report', { body: payload }), timeout]);
      if (error) {
        let msg = '';
        try { msg = (await error.context?.json?.())?.error || ''; } catch (_) { /* ignore */ }
        throw new Error(msg || error.message);
      }
      if (!data?.email_html) throw new Error('Claude returned an empty report.');
      draft.output = { html: cleanHtml(data.email_html), review: data.review_needed || [], generatedAt: new Date().toISOString(), edited: false };
      save();
      renderOutput();
      $r('#report-output').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      console.error('Concierge report:', err);
      toast(`Couldn't draft the report: ${err.message}`, 'error');
    } finally {
      setBusy(btn, false);
    }
  }

  async function copy() {
    const preview = $r('#report-preview');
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
    if (on ?? !stars.has(id)) stars.add(id); else stars.delete(id);
    try { localStorage.setItem(REPORT_STARS_KEY, JSON.stringify([...stars])); } catch (_) { /* ignore */ }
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
