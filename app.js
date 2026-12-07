/* Call Queue — cold-calling tracker PWA. All data stays on this device (localStorage). */
(() => {
'use strict';

const STORE = 'cq.v1';
const OFFSETS = [3, 5, 7]; // follow-up days after the first call
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- date-only helpers (local calendar days, no time component) ---------- */
const pad = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => isoDate(new Date());
const parts = (s) => s.split('-').map(Number);
const addDays = (s, n) => { const [y, m, d] = parts(s); return isoDate(new Date(y, m - 1, d + n)); };
const daysBetween = (a, b) => { const [y1, m1, d1] = parts(a); const [y2, m2, d2] = parts(b); return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 864e5); };
const fmtDate = (s) => { const [y, m, d] = parts(s); return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const stamp = (iso) => { const d = new Date(iso); return `${isoDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/* ---------- outcomes & statuses ---------- */
const OUTCOMES = {
  noanswer: 'No Answer', voicemail: 'Voicemail Left', followup: 'Follow Up', wrong: 'Wrong Number / Doesn’t Exist', haswebsite: 'Already Has Website', notint: 'Not Interested',
  interested: 'Interested', booked: 'Booked Meeting', won: 'Won',
};
const LEGACY = { voicemail: 'Left voicemail', talked: 'Talked – follow up', callback: 'Call back', badnum: 'Bad number' };
const label = (k) => OUTCOMES[k] || LEGACY[k] || k;
const SEQUENCE = new Set(['noanswer', 'voicemail', 'followup', 'interested']); // get day 3 / 5 / 7 follow-ups
const REMOVE = new Set(['wrong', 'haswebsite', 'notint']); // leave the call list for good
const STATUS_LABEL = { new: 'To call', active: 'Follow-up', interested: 'Interested', dead: 'Dead', removed: 'Removed', booked: 'Booked', won: 'Won' };
const lastLog = (l) => (l.log || [])[(l.log || []).length - 1];
const lastOut = (l) => lastLog(l)?.outcome;
const title = (l) => l.company || l.name || l.phone || 'Lead';
const scoreNum = (l) => (typeof l.score === 'number' && isFinite(l.score) ? l.score : -Infinity);
const stepText = (l) => (l.status === 'active' ? `Follow-up ${(l.seqStep || 0) + 1} of 3` : STATUS_LABEL[l.status] || '');

/* ---------- state ---------- */
let state = load();
let lastDeleted = null;
let pendingCallId = null;
let ui = { tab: queryDueFollowUps(state.leads, today()).length ? 'followups' : 'tocall', dayFilter: 'all', calledFilter: 'all', search: '', openId: null };

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE));
    if (s && Array.isArray(s.leads)) {
      const st = Object.assign({ leads: [], settings: {} }, s);
      if (st.v !== 2) { st.leads.forEach(migrateLegacy); st.v = 2; localStorage.setItem(STORE, JSON.stringify(st)); }
      return st;
    }
  } catch (e) {}
  return { v: 2, leads: [], settings: {} };
}
function save() {
  try { localStorage.setItem(STORE, JSON.stringify(state)); } catch (e) { toast('Could not save — storage full or blocked'); }
}
const byId = (id) => state.leads.find((l) => l.id === id);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// Leads saved by the earlier Day 1/3/5/7 version → this version's statuses.
function migrateLegacy(l) {
  l.log = (l.log || []).map((x) => (x.outcome === 'badnum' ? { ...x, outcome: 'wrong' } : x));
  const called = l.log.length > 0;
  if (l.status === 'active' && l.seqDay === 1 && !called) l.status = 'new';
  if (l.status === 'active') {
    l.firstCall = l.firstCall || (called ? isoDate(new Date(l.log[0].at)) : l.seqStart || today());
    l.seqStep = l.seqStep ?? Math.max(0, OFFSETS.indexOf(l.seqDay));
  } else if (l.status === 'done') l.status = 'dead';
  else if (l.status === 'won') l.status = 'booked'; // old "won" was set by Booked meeting
  else if (l.status === 'lost') l.status = 'removed';
  if (l.status !== 'active') l.nextDate = null;
  if (l.notes && !l.sheetNotes) l.sheetNotes = l.notes;
  delete l.notes; delete l.seqDay; delete l.seqStart; delete l.extra;
}

/* =====================================================================
   LAYER 1 — QUERY: which leads are due a follow-up? (data only)
   In sequence AND next follow-up date on or before today (date-only).
   ===================================================================== */
function queryDueFollowUps(leads, asOf) {
  return leads.filter((l) => l.status === 'active' && l.nextDate && l.nextDate <= asOf);
}

/* =====================================================================
   LAYER 2 — PRESENTATION: bucket by follow-up step, overdue first.
   Due today = on time. Due before today = overdue.
   ===================================================================== */
function buildFollowUpView(dueLeads, asOf) {
  const groups = OFFSETS.map((day, i) => ({ step: i + 1, day, rows: [] }));
  for (const lead of dueLeads) {
    const g = groups[Math.min(lead.seqStep || 0, groups.length - 1)];
    const daysLate = daysBetween(lead.nextDate, asOf);
    g.rows.push({ lead, daysLate, overdue: daysLate > 0 });
  }
  for (const g of groups) {
    g.rows.sort((a, b) => b.daysLate - a.daysLate || scoreNum(b.lead) - scoreNum(a.lead));
    g.overdue = g.rows.filter((r) => r.overdue).length;
  }
  return groups;
}

/* ---------- lead actions ---------- */
function logOutcome(lead, outcome, note) {
  const now = new Date(); const t = isoDate(now);
  const isFollowUp = lead.status === 'active';
  lead.log = lead.log || [];
  lead.log.push({ at: now.toISOString(), step: isFollowUp ? (lead.seqStep || 0) + 1 : 0, outcome, note: note || '' });
  lead.draft = '';
  if (SEQUENCE.has(outcome)) {
    if (isFollowUp) lead.seqStep = (lead.seqStep || 0) + 1;
    else Object.assign(lead, { status: 'active', firstCall: t, seqStep: 0 });
    if (lead.seqStep >= OFFSETS.length) { lead.status = outcome === 'interested' || outcome === 'followup' ? 'interested' : 'dead'; lead.nextDate = null; }
    else { const due = addDays(lead.firstCall, OFFSETS[lead.seqStep]); lead.nextDate = due > t ? due : addDays(t, 1); }
  } else if (REMOVE.has(outcome)) { lead.status = 'removed'; lead.nextDate = null; }
  else { lead.status = outcome; lead.nextDate = null; } // booked / won
}
function snapshot(l) { const json = JSON.stringify(l); return () => { const i = state.leads.indexOf(byId(l.id)); if (i > -1) state.leads[i] = JSON.parse(json); save(); render(); }; }
function deleteLead(id) {
  const i = state.leads.findIndex((l) => l.id === id);
  if (i < 0) return;
  lastDeleted = { lead: state.leads[i], index: i };
  state.leads.splice(i, 1);
  const key = leadKey(lastDeleted.lead); state.deleted = state.deleted || [];
  if (!state.deleted.includes(key)) state.deleted.push(key); // so the sheet sync doesn't add it back
  save(); render();
  toast(`Deleted ${title(lastDeleted.lead)}`, 'Undo', () => {
    if (!lastDeleted) return;
    state.leads.splice(lastDeleted.index, 0, lastDeleted.lead);
    state.deleted = (state.deleted || []).filter((k) => k !== leadKey(lastDeleted.lead));
    lastDeleted = null; save(); render();
  });
}

/* ---------- CSV ---------- */
function parseCSV(text) {
  const rows = []; let row = []; let f = ''; let q = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}
// Header names → lead fields. Matches the "New Business Leads" sheet first; other columns are ignored.
const FIELDS = {
  name: ['owner name', 'owner', 'name', 'full name', 'contact', 'contact name', 'lead name'],
  first: ['first name', 'first', 'firstname'],
  last: ['last name', 'last', 'lastname', 'surname'],
  company: ['business name', 'company', 'business', 'company name', 'organization', 'account'],
  phone: ['phone', 'phone number', 'mobile', 'cell', 'number', 'tel', 'telephone', 'mobile phone', 'work phone'],
  email: ['email', 'email address', 'e mail'],
  website: ['website url', 'website', 'url', 'site', 'web', 'domain'],
  address: ['address', 'street', 'street address'],
  city: ['city', 'location', 'area'],
  zip: ['zip', 'zip code', 'zipcode', 'postal code'],
  industry: ['business type', 'industry', 'niche', 'category', 'type'],
  description: ['description', 'about'],
  dateFiled: ['date filed', 'filed', 'date'],
  hasWebsite: ['has website'],
  googleProfile: ['google profile', 'google business profile', 'google maps', 'gmb'],
  score: ['lead score', 'score'],
  sheetStatus: ['status'],
  sheetNotes: ['notes', 'note', 'comments'],
  // columns written by Export CSV, so an export re-imports with progress intact
  appStatus: ['app status'], seqStep: ['sequence step'], firstCall: ['first call'], nextFollowUp: ['next follow up'], callLog: ['call log'],
  // export format of the earlier version
  seqDay: ['seqday'], nextDate: ['nextdate'], lastOutcome: ['lastoutcome'], lastNote: ['lastnote'], lastCalled: ['lastcalled'],
};
const SHEET_FIELDS = ['name', 'company', 'phone', 'email', 'website', 'address', 'city', 'zip', 'industry', 'description', 'dateFiled', 'hasWebsite', 'googleProfile', 'score', 'sheetStatus', 'sheetNotes'];
const normHead = (h) => h.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const labelKey = (s) => Object.keys(OUTCOMES).find((k) => OUTCOMES[k] === s) || Object.keys(LEGACY).find((k) => LEGACY[k] === s);
const V1_LABELS = { 'No answer': 'noanswer', 'Left voicemail': 'voicemail', 'Talked – follow up': 'talked', 'Call back on date': 'callback', 'Booked meeting': 'booked', 'Not interested': 'notint', 'Bad number': 'badnum' };

function rowsToLeads(rows) {
  if (rows.length < 2) return [];
  const heads = rows[0].map(normHead);
  const col = {};
  for (const [k, names] of Object.entries(FIELDS)) {
    const i = heads.findIndex((h) => names.includes(h));
    if (i > -1) col[k] = i;
  }
  if (col.phone === undefined) { const i = heads.findIndex((h) => /phone|mobile|cell/.test(h)); if (i > -1) col.phone = i; }
  return rows.slice(1).map((r) => {
    const g = (k) => (col[k] !== undefined ? (r[col[k]] || '').trim() : '');
    const lead = {};
    for (const k of SHEET_FIELDS) lead[k] = g(k);
    if (!lead.name) lead.name = [g('first'), g('last')].filter(Boolean).join(' ');
    if (lead.company === lead.name) lead.company = '';
    const n = parseFloat(lead.score.replace(/[^\d.-]/g, ''));
    lead.score = isFinite(n) ? n : null;
    const STATUS_KEY = Object.fromEntries(Object.entries(STATUS_LABEL).map(([k, v]) => [v, k]));
    if (col.appStatus !== undefined && STATUS_KEY[g('appStatus')]) {
      const step = (g('seqStep').match(/^(\d) of 3/) || [])[1];
      const log = g('callLog').split('\n').map((line) => {
        const m = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · (.+?)(?: · (.*))?$/);
        const outcome = m && labelKey(m[3]);
        return outcome ? { at: new Date(`${m[1]}T${m[2]}:00`).toISOString(), outcome, note: m[4] || '' } : null;
      }).filter(Boolean);
      lead.restore = { status: STATUS_KEY[g('appStatus')], seqStep: step ? Number(step) - 1 : 0, firstCall: isDate(g('firstCall')) ? g('firstCall') : null, nextDate: isDate(g('nextFollowUp')) ? g('nextFollowUp') : null, log };
    } else if (col.seqDay !== undefined && ['new', 'active', 'done', 'won', 'lost'].includes(lead.sheetStatus)) {
      lead.restore = { legacy: true, status: lead.sheetStatus, seqDay: Number(g('seqDay')) || null, nextDate: isDate(g('nextDate')) ? g('nextDate') : null, outcome: V1_LABELS[g('lastOutcome')], note: g('lastNote'), called: g('lastCalled') };
      lead.sheetStatus = '';
    }
    return lead;
  }).filter((l) => l.name || l.company || l.phone);
}
const leadKey = (l) => { const d = (l.phone || '').replace(/\D/g, '').slice(-10); return d.length >= 7 ? 'p' + d : 'n' + (l.name + '|' + l.company).toLowerCase(); };
function mergeLeads(incoming, source) {
  const map = new Map(state.leads.map((l) => [leadKey(l), l]));
  const deleted = new Set(source === 'sheet' ? state.deleted || [] : []);
  let added = 0, updated = 0;
  for (const { restore, ...n } of incoming) {
    const ex = map.get(leadKey(n));
    if (!ex && deleted.has(leadKey(n))) continue;
    if (ex) {
      let changed = false;
      for (const k of SHEET_FIELDS) if (n[k] !== '' && n[k] !== null && ex[k] !== n[k]) { ex[k] = n[k]; changed = true; }
      if (changed || restore) updated++;
    } else { const l = Object.assign({ id: uid(), status: 'new', seqStep: 0, firstCall: null, nextDate: null, log: [], source, createdAt: today() }, n); state.leads.push(l); map.set(leadKey(l), l); added++; }
    if (restore) applyRestore(map.get(leadKey(n)), restore);
  }
  if (added || updated) { save(); render(); }
  return { added, updated };
}
function applyRestore(l, r) {
  const hadLog = (l.log || []).length > 0;
  if (r.legacy) {
    Object.assign(l, { status: r.status, seqDay: r.seqDay, nextDate: r.nextDate });
    if (r.outcome && !hadLog) l.log = [{ at: isDate(r.called) ? new Date(r.called + 'T12:00:00').toISOString() : new Date().toISOString(), outcome: r.outcome, note: r.note || '' }];
    migrateLegacy(l);
    return;
  }
  Object.assign(l, { status: r.status, seqStep: r.seqStep, firstCall: r.firstCall, nextDate: r.status === 'active' ? r.nextDate || today() : null });
  if (r.log.length && !hadLog) l.log = r.log;
}
function sheetCsvUrl(url) {
  if (/output=csv|tqx=out:csv|format=csv/.test(url)) return url;
  const id = (url.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/) || [])[1];
  if (!id) return null;
  const gid = (url.match(/[#&?]gid=(\d+)/) || [])[1];
  return `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:csv${gid ? '&gid=' + gid : ''}`;
}
async function syncSheet(url) {
  const csvUrl = sheetCsvUrl(url);
  if (!csvUrl) throw new Error('That does not look like a Google Sheets link.');
  let res, text;
  try {
    // our own server fetches the sheet (avoids Safari blocking Google from the page)
    res = await fetch('/api/sheet?url=' + encodeURIComponent(url), { cache: 'no-store' });
    text = await res.text();
    if (res.status === 404 && /^\s*</.test(text)) throw new Error('no server'); // local preview: fall back to direct
  } catch (e) {
    try { res = await fetch(csvUrl, { cache: 'no-store' }); text = await res.text(); }
    catch (e2) { throw new Error('Could not reach your Google Sheet. Check your connection, and make sure the sheet is shared as "Anyone with the link → Viewer".'); }
  }
  if (!res.ok) throw new Error(text && text.length < 300 && !/^\s*</.test(text) ? text : 'Could not read the sheet. In Google Sheets: Share → General access → "Anyone with the link" → Viewer.');
  if (/^\s*<(!doctype|html)/i.test(text)) throw new Error('Could not read the sheet. In Google Sheets: Share → General access → "Anyone with the link" → Viewer.');
  return mergeLeads(rowsToLeads(parseCSV(text)), 'sheet');
}
const EXPORT_COLS = [
  ['Business Name', (l) => l.company], ['Owner Name', (l) => l.name], ['Phone', (l) => l.phone], ['Email', (l) => l.email],
  ['Address', (l) => l.address], ['City', (l) => l.city], ['Zip', (l) => l.zip], ['Business Type', (l) => l.industry],
  ['Website URL', (l) => l.website], ['Has Website', (l) => l.hasWebsite], ['Google Profile', (l) => l.googleProfile],
  ['Lead Score', (l) => l.score], ['Date Filed', (l) => l.dateFiled], ['Description', (l) => l.description],
  ['Status', (l) => l.sheetStatus], ['Notes', (l) => l.sheetNotes],
  ['App Status', (l) => STATUS_LABEL[l.status]], ['Outcome', (l) => (lastOut(l) ? label(lastOut(l)) : '')],
  ['Sequence Step', (l) => (l.status === 'active' ? `${(l.seqStep || 0) + 1} of 3` : l.firstCall ? 'Done' : '')],
  ['First Call', (l) => l.firstCall], ['Last Call', (l) => (lastLog(l) ? stamp(lastLog(l).at) : '')], ['Next Follow-Up', (l) => l.nextDate],
  ['Call Count', (l) => (l.log || []).length], ['Call Dates', (l) => (l.log || []).map((x) => stamp(x.at)).join(', ')],
  ['Call Log', (l) => (l.log || []).map((x) => `${stamp(x.at)} · ${label(x.outcome)}${x.note ? ' · ' + x.note.replace(/\s*\n\s*/g, ' ') : ''}`).join('\n')],
  ['Latest Note', (l) => lastLog(l)?.note],
];
// Copy the leads still left To Call (same order as the list) using the sheet's own column names,
// so the CSV can be checked elsewhere and uploaded again: matching rows update by phone number.
const COPY_COLS = [
  ['Business Name', 'company'], ['Owner Name', 'name'], ['Business Type', 'industry'], ['Address', 'address'], ['City', 'city'], ['Zip', 'zip'],
  ['Phone', 'phone'], ['Email', 'email'], ['Has Website', 'hasWebsite'], ['Website URL', 'website'], ['Google Profile', 'googleProfile'], ['Lead Score', 'score'],
];
async function copyToCallCSV() {
  const q = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
  const rows = toCallList();
  const text = [COPY_COLS.map(([h]) => h).join(',')].concat(rows.map((l) => COPY_COLS.map(([, k]) => q(l[k])).join(','))).join('\n');
  try { await navigator.clipboard.writeText(text); }
  catch (e) { // older iOS / blocked clipboard: fall back to a hidden textarea
    const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy'); ta.remove();
    if (!ok) { toast('Could not copy — use Import → Export CSV instead'); return; }
  }
  toast(`Copied ${rows.length} lead${rows.length === 1 ? '' : 's'} as CSV`);
}
function exportCSV() {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [EXPORT_COLS.map(([h]) => q(h)).join(',')].concat(state.leads.map((l) => EXPORT_COLS.map(([, f]) => q(f(l))).join(',')));
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `call-queue-${today()}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- suggestions ---------- */
const me = () => state.settings.myName || '[your name]';
const RULES = [
  { re: /not interested|no thanks|not looking|don'?t want|remove me|stop calling/, t: 'Not interested', s: ['"Totally fair — most owners say that before they hear the numbers. Can I ask one question and then let you go?"', '"If I could show you 10–20 more booked jobs a month without more ad spend, worth 15 minutes, or still a no?"'], tip: 'Don’t argue. Ask one question. If still no → mark Not Interested.' },
  { re: /email|send (me )?(some )?(info|details|something)|send it over|website/, t: 'Send me info', s: ['"Happy to. So I send the right thing — is your bigger gap getting new leads, or following up with the ones you already get?"', '"I’ll send it now and hold 10 minutes to walk you through it — Tuesday or Thursday better?"'], tip: '"Send info" is a soft brush-off. Tie the email to a calendar slot.' },
  { re: /expensive|cost|price|pricing|budget|afford|money|how much/, t: 'Price', s: ['"Makes sense. What’s one new customer worth to you, roughly?"', '"So if this books 2 extra jobs a month it pays for itself. Let me show you the math in 15 min — fair?"'], tip: 'Never quote price on a cold call. Anchor on value of one customer.' },
  { re: /already (have|got|use|work)|agency|(a|my) guy|someone (who )?(does|handles)|in.?house|marketing (company|person)/, t: 'Already have someone', s: ['"Good — means you value it. Quick one: who answers when someone calls at 8pm or on a Sunday?"', '"We don’t replace them — we plug the leak. Worth seeing side by side?"'], tip: 'Position as add-on (missed calls, speed-to-lead), not replacement.' },
  { re: /busy|bad time|call (me )?back|in a meeting|driving|on a job|later/, t: 'Busy / call back', s: ['"Totally — 20 seconds and you tell me if it’s worth a call back?"', '"When’s better — tomorrow 8am or 4pm?"'], tip: 'Lock an exact time and put it in your notes.' },
  { re: /how did you get|where did you get|who gave you|how'?d you get/, t: 'How’d you get my number', s: ['"It’s on your Google listing — I was looking at businesses in your area and noticed something on your site. That’s why I called."'], tip: 'Be specific about what you noticed. Builds trust instantly.' },
  { re: /enough (work|business|leads|clients|customers)|busy enough|fully booked|don'?t need (more|any)/, t: 'We’re busy enough', s: ['"Love that. Then it’s about margin, not volume — are you catching every call?"', '"Our voice AI books the overflow so you can raise prices or pick better jobs. Worth 15 min?"'], tip: 'Shift from more leads → better leads / less admin / higher prices.' },
  { re: /partner|owner|wife|husband|boss|manager|decision|talk to my/, t: 'Need to ask someone', s: ['"Makes sense. Who else weighs in on this?"', '"Let’s get 15 min with both of you so you don’t have to relay it — Thursday work?"'], tip: 'Get the decision maker on the booked call.' },
  { re: /tried (that|it|this|before)|didn'?t work|burned|scam|bad experience|waste of money/, t: 'Got burned before', s: ['"That’s common — what went wrong last time?"', '"That’s exactly why we start month-to-month with clear numbers. Fair to take a look?"'], tip: 'Let them vent. Then contrast with your risk reversal.' },
  { re: /\bai\b|robot|\bbot\b|automated|sounds fake/, t: 'Skeptical of AI', s: ['"Fair. Most callers can’t tell — I can have it call you right now so you hear it."'], tip: 'Live demo beats explaining. Send a 60-sec recording after.' },
  { re: /who is this|what is this|what do you (do|want|sell)|what('?s| is) this about|what company/, t: 'What’s this about', s: [`"I’m ${me()} — we help local businesses answer every call and follow up automatically with AI, so no lead slips. Who handles that for you now?"`], tip: '15-second pitch, then hand it back with a question.' },
  { re: /sounds (good|interesting|cool)|tell me more|how does (it|that) work|what would (it|that)|interested|let'?s do it|sure/, not: /not interested/, t: 'Buying signal 🔥', s: ['"Easiest next step is a quick 15-min walkthrough — I’ve got Tuesday 10am or Wednesday 2pm."'], tip: 'Stop pitching. Book the meeting now.' },
];
function suggest(text) {
  const t = (text || '').toLowerCase();
  if (!t.trim()) return [];
  return RULES.filter((r) => r.re.test(t) && !(r.not && r.not.test(t)));
}
async function askAI(lead, said) {
  const key = state.settings.apiKey;
  if (!key) throw new Error('Add your Claude API key in Import → AI coach.');
  const history = (lead.log || []).slice(-3).map((x) => `${stamp(x.at)}: ${label(x.outcome)}${x.note ? ' — ' + x.note : ''}`).join('\n');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
    body: JSON.stringify({
      model: state.settings.model || 'claude-haiku-5-5',
      max_tokens: 400,
      system: `You are a live cold-call coach for ${me()}, who runs an AI automation agency (websites, AI automations, voice AI receptionists, lead generation) selling to local business owners. The goal of every call is to book a 15-minute meeting. Reply in under 90 words: 2-3 exact lines to say next (in quotes), then one short tip. Plain text, no markdown headers.`,
      messages: [{ role: 'user', content: `Lead: ${lead.name || 'owner unknown'}${lead.company ? ' at ' + lead.company : ''}${lead.industry ? ' (' + lead.industry + ')' : ''}${lead.city ? ', ' + lead.city : ''}${lead.hasWebsite ? '\nHas website: ' + lead.hasWebsite : ''}${lead.description ? '\nAbout: ' + lead.description : ''}\nStage: ${lead.status === 'new' ? 'first call' : stepText(lead)}\nPrevious calls:\n${history || 'none'}\n\nWhat the prospect / I just said:\n${said || '(nothing yet — give me an opener)'}` }],
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `API error ${res.status}`);
  return (data.content || []).map((c) => c.text || '').join('').trim();
}

/* ---------- rendering ---------- */
const main = $('#main');
const TITLES = { tocall: 'To Call', called: 'Called', followups: 'Follow-Ups', setup: 'Import & Settings' };
function render() {
  const t = today();
  const due = queryDueFollowUps(state.leads, t);
  const n = due.length;
  for (const el of [$('#dueBadge'), $('#tabBadge')]) { el.textContent = n; el.classList.toggle('zero', n === 0); }
  $('#tabBadge').style.display = n ? '' : 'none';
  $('#dueBadge').style.display = ui.tab === 'followups' ? '' : 'none';
  try { if (navigator.setAppBadge) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {}); } catch (e) {}
  const calledToday = state.leads.reduce((s, l) => s + (l.log || []).filter((x) => isoDate(new Date(x.at)) === t).length, 0);
  const stats = [
    ['Called today', calledToday],
    ['Interested', state.leads.filter((l) => lastOut(l) === 'interested' && (l.status === 'active' || l.status === 'interested')).length],
    ['Booked', state.leads.filter((l) => l.status === 'booked').length],
    ['Won', state.leads.filter((l) => l.status === 'won').length],
  ];
  $('#stats').innerHTML = stats.map(([k, v]) => `<div><b>${v}</b><span>${k}</span></div>`).join('');
  $('#title').firstChild.nodeValue = TITLES[ui.tab] + ' ';
  document.querySelectorAll('nav.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === ui.tab));
  if (ui.tab === 'tocall') renderToCall();
  else if (ui.tab === 'called') renderCalled(t);
  else if (ui.tab === 'followups') renderFollowUps(due, t);
  else renderSetup();
  if (ui.openId) renderSheet();
}

function rowHTML(lead, meta, swipeR) {
  const phone = (lead.phone || '').replace(/[^\d+]/g, '');
  const sub = [lead.company ? lead.name : '', lead.industry, lead.city].filter(Boolean).join(' · ') || lead.phone || '';
  return `<li class="swipe" data-id="${lead.id}">
    <div class="bg"><span class="l">${swipeR}</span><span class="r">Delete ✕</span></div>
    <div class="row ${meta.overdue ? 'overdue' : ''}">
      <div class="info">
        <div class="name">${esc(title(lead))}</div>
        <div class="sub">${meta.tags}${esc(sub)}</div>
      </div>
      ${phone && lead.status !== 'removed' ? `<a class="callbtn" href="tel:${esc(phone)}" data-call="${lead.id}" aria-label="Call">✆</a>` : ''}
    </div></li>`;
}
const searchBox = () => `<input class="search" type="search" placeholder="Search business, owner, phone, city" value="${esc(ui.search)}" id="search">`;
const matches = (l) => { const q = ui.search.toLowerCase(); return !q || [l.company, l.name, l.phone, l.city, l.industry].join(' ').toLowerCase().includes(q); };
const scoreTag = (l) => (scoreNum(l) > -Infinity ? `<span class="tag score">★ ${l.score}</span>` : '');
const emptyHTML = (icon, head, body, btn) => `<div class="empty"><div class="big">${icon}</div><h2>${head}</h2><div>${body}</div>${btn ? `<div class="btnrow" style="justify-content:center">${btn}</div>` : ''}</div>`;

// Same order as the imported file (leads are stored in the order they were imported).
const toCallList = () => state.leads.filter((l) => l.status === 'new' && matches(l));
function renderToCall() {
  const all = state.leads.filter((l) => l.status === 'new');
  const list = toCallList();
  $('#subhead').innerHTML = searchBox() + (list.length ? `<div class="btnrow"><button class="btn primary" data-act="startcalling">Start calling · ${list.length} →</button><button class="btn" data-act="copycsv" style="flex:0 0 auto">⧉ Copy CSV</button></div>` : '');
  if (!list.length) {
    main.innerHTML = !state.leads.length
      ? emptyHTML('📥', 'No leads yet', 'Upload your New Business Leads CSV to start.', '<button class="btn primary" data-go="setup">Import leads</button>')
      : all.length ? emptyHTML('🔍', 'No matches', 'Try a different search.')
        : emptyHTML('🎉', 'Everyone’s been called', 'Work your follow-ups or import more leads.', '<button class="btn primary" data-go="followups">Follow-ups due →</button>');
    return;
  }
  main.innerHTML = `<ul class="list">${list.slice(0, 500).map((l) => rowHTML(l, { tags: scoreTag(l) }, 'No Answer →')).join('')}</ul>
    <p class="hint">Same order as your file · Tap = open lead · Swipe right = No Answer · Swipe left = delete</p>`;
}

const CALLED_FILTERS = [
  ['all', 'All', () => true], ['noanswer', 'No Answer', (l) => ['noanswer', 'voicemail'].includes(lastOut(l))], ['followup', 'Follow Up', (l) => lastOut(l) === 'followup'],
  ['bad', 'Bad Number', (l) => ['wrong', 'badnum'].includes(lastOut(l))], ['noneed', 'No Need', (l) => ['haswebsite', 'notint'].includes(lastOut(l))],
  ['interested', 'Interested', (l) => lastOut(l) === 'interested'], ['booked', 'Booked', (l) => l.status === 'booked'], ['won', 'Won', (l) => l.status === 'won'],
];
function renderCalled(t) {
  const called = state.leads.filter((l) => (l.log || []).length);
  const fil = CALLED_FILTERS.find((f) => f[0] === ui.calledFilter) || CALLED_FILTERS[0];
  $('#subhead').innerHTML = `<div class="chips">${CALLED_FILTERS.map(([k, l, f]) => `<button class="chip ${fil[0] === k ? 'on' : ''}" data-cfilter="${k}">${l}<span class="n">${called.filter(f).length}</span></button>`).join('')}</div>${searchBox()}`;
  const list = called.filter(fil[2]).filter(matches).sort((a, b) => lastLog(b).at.localeCompare(lastLog(a).at));
  if (!list.length) { main.innerHTML = emptyHTML('📞', called.length ? 'Nothing here' : 'No calls yet', called.length ? 'Try another filter.' : 'Leads show up here once you log an outcome.'); return; }
  main.innerHTML = `<ul class="list">${list.slice(0, 500).map((l) => {
    const st = l.status === 'active' ? `<span class="tag ${l.nextDate < t ? 'od' : ''}">${(l.seqStep || 0) + 1} of 3 · ${l.nextDate <= t ? (l.nextDate < t ? 'overdue' : 'due today') : fmtDate(l.nextDate)}</span>`
      : l.status === 'removed' ? '' : `<span class="tag ${l.status === 'booked' || l.status === 'won' ? 'today' : ''}">${STATUS_LABEL[l.status]}</span>`;
    return rowHTML(l, { tags: `<span class="tag">${esc(label(lastOut(l)))} · ${fmtTime(lastLog(l).at)}</span>${st}` }, '');
  }).join('')}</ul><p class="hint">Tap = open lead · Swipe left = delete</p>`;
}

function renderFollowUps(due, t) {
  const groups = buildFollowUpView(due, t);
  $('#subhead').innerHTML = `<div class="chips">${[{ k: 'all', l: 'All', n: due.length }].concat(groups.map((g) => ({ k: String(g.day), l: `Day ${g.day}`, n: g.rows.length })))
    .map((c) => `<button class="chip ${ui.dayFilter === c.k ? 'on' : ''}" data-filter="${c.k}">${c.l}<span class="n">${c.n}</span></button>`).join('')}</div>`;
  if (!due.length) {
    const upcoming = state.leads.filter((l) => l.status === 'active' && l.nextDate > t).sort((a, b) => a.nextDate.localeCompare(b.nextDate));
    const fresh = state.leads.filter((l) => l.status === 'new').length;
    main.innerHTML = emptyHTML('✅', 'You’re all caught up',
      upcoming.length ? `Next up: ${upcoming.length} follow-up${upcoming.length > 1 ? 's' : ''} — first due ${fmtDate(upcoming[0].nextDate)}.` : 'No follow-ups scheduled.',
      fresh ? `<button class="btn primary" data-go="tocall">Call ${fresh} new lead${fresh > 1 ? 's' : ''} →</button>` : '');
    return;
  }
  const shown = groups.filter((g) => g.rows.length && (ui.dayFilter === 'all' || String(g.day) === ui.dayFilter));
  if (!shown.length) {
    main.innerHTML = emptyHTML('✅', `Day ${ui.dayFilter} is clear`, `${due.length} still due on other days.`, '<button class="btn" data-filter="all">Show all</button>');
    return;
  }
  main.innerHTML = shown.map((g) => `<div class="group-h"><span>Day ${g.day} · Follow-up ${g.step} of 3 · ${g.rows.length}</span>${g.overdue ? `<span class="od">${g.overdue} overdue</span>` : ''}</div>
    <ul class="list">${g.rows.map((r) => rowHTML(r.lead, { overdue: r.overdue, tags: (r.overdue ? `<span class="tag od">${r.daysLate}d overdue</span>` : '<span class="tag today">Today</span>') + (lastOut(r.lead) === 'interested' ? '<span class="tag score">Interested</span>' : '') }, 'No Answer →')).join('')}</ul>`).join('')
    + '<p class="hint">Tap = open lead · Swipe right = No Answer · Swipe left = delete</p>';
}

function renderSetup() {
  $('#subhead').innerHTML = '';
  const s = state.settings;
  main.innerHTML = `
  <div class="card"><h3>Upload CSV</h3><p>Columns from your New Business Leads sheet are detected automatically (Business Name, Owner Name, Phone, Lead Score…). Extra columns are ignored. Duplicates (same phone) are merged and call history is kept.</p>
    <label class="btn primary block">Choose CSV file<input type="file" accept=".csv,text/csv" id="csvFile" hidden></label></div>
  <div class="card"><h3>Google Sheet</h3><p>Share the sheet as <b>Anyone with the link → Viewer</b>, paste the link and tap Sync <b>once</b>. After that the app checks your sheet by itself every time you open it and every 5 minutes: new rows go to the end of To Call, and your call progress is never overwritten.</p>
    <input type="url" id="sheetUrl" placeholder="https://docs.google.com/spreadsheets/d/…" value="${esc(s.sheetUrl || '')}">
    <div class="btnrow"><button class="btn primary" id="syncBtn">Sync sheet</button></div>
    ${s.lastSync ? `<p style="margin:8px 0 0">${s.sheetUrl ? 'Auto-sync on · ' : ''}Last sync: ${esc(s.lastSync)}</p>` : ''}</div>
  <div class="card"><h3>AI coach (optional)</h3><p>Instant objection suggestions work offline. For AI suggestions on any reply, add a Claude API key (stored only on this phone).</p>
    <input type="text" id="myName" placeholder="Your name (used in scripts)" value="${esc(s.myName || '')}">
    <div style="height:8px"></div>
    <input type="password" id="apiKey" placeholder="sk-ant-…" value="${esc(s.apiKey || '')}" autocomplete="off">
    <div style="height:8px"></div>
    <select id="model">${[['claude-haiku-5-5', 'Fast (Haiku)'], ['claude-sonnet-5-5', 'Smarter (Sonnet)']].map(([v, l]) => `<option value="${v}" ${(s.model || 'claude-haiku-5-5') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <div class="btnrow"><button class="btn primary" id="saveSettings">Save</button></div></div>
  <div class="card"><h3>Data</h3><p>${state.leads.length} leads saved on this device at this web address. Export a backup weekly: the CSV has every lead with outcome, call dates, sequence step and notes, and re-imports with progress intact.</p>
    <div class="btnrow"><button class="btn" id="exportBtn">Export CSV</button><button class="btn" id="sampleBtn">Load sample</button></div>
    <div class="btnrow"><button class="btn bad" id="clearBtn">Delete all leads</button></div></div>
  <div class="card"><h3>Add to iPhone home screen</h3><p>Open this page in Safari → Share → <b>Add to Home Screen</b>.</p></div>`;
}

// New lead → Day 3; already in follow-ups → the next follow-up day (Day 5, then Day 7).
const followUpLabel = (l) => (l.status !== 'active' ? 'Follow Up → Day 3' : (l.seqStep || 0) < OFFSETS.length - 1 ? `Follow Up → Day ${OFFSETS[(l.seqStep || 0) + 1]}` : 'Follow Up');
const OUT_BTNS = [['noanswer', ''], ['wrong', ''], ['haswebsite', ''], ['notint', ''], ['voicemail', ''], ['followup', ''], ['interested', 'primary'], ['booked', 'ok']];
const link = (v) => (/^https?:\/\//i.test(v) ? v : 'https://' + v);
function renderSheet() {
  const l = byId(ui.openId);
  if (!l) { closeSheet(); return; }
  const phone = (l.phone || '').replace(/[^\d+]/g, '');
  const t = today();
  const status = l.status === 'active'
    ? `${stepText(l)} · Day ${OFFSETS[Math.min(l.seqStep || 0, 2)]} · ${l.nextDate < t ? `<b style="color:var(--bad)">${daysBetween(l.nextDate, t)}d overdue</b>` : l.nextDate === t ? 'due today' : 'due ' + fmtDate(l.nextDate)}`
    : l.status === 'new' ? 'Never called' : `${STATUS_LABEL[l.status]}${lastLog(l) ? ' · last call ' + fmtTime(lastLog(l).at) : ''}`;
  const facts = [scoreTag(l), l.hasWebsite ? `<span class="tag">Website: ${esc(l.hasWebsite)}</span>` : '', l.dateFiled ? `<span class="tag">Filed ${esc(l.dateFiled)}</span>` : ''].join('');
  const sheet = $('#sheet');
  const draft = (sheet.dataset.id === l.id ? $('#said', sheet)?.value : null) ?? l.draft ?? '';
  sheet.dataset.id = l.id;
  sheet.innerHTML = `<div class="grab"></div>
    <h2>${esc(title(l))}</h2>
    <div class="kv">${esc([l.company ? l.name : '', l.industry, l.city].filter(Boolean).join(' · '))}</div>
    <div class="kv">${status}</div>
    ${facts ? `<div style="margin-top:6px">${facts}</div>` : ''}
    ${l.address || l.zip ? `<div class="kv">${esc([l.address, l.city, l.zip].filter(Boolean).join(', '))}</div>` : ''}
    ${l.email ? `<div class="kv"><a href="mailto:${esc(l.email)}">${esc(l.email)}</a></div>` : ''}
    ${l.website ? `<div class="kv"><a href="${esc(link(l.website))}" target="_blank" rel="noopener">${esc(l.website)}</a></div>` : ''}
    ${l.googleProfile ? `<div class="kv">${/^https?:\/\//i.test(l.googleProfile) ? `<a href="${esc(l.googleProfile)}" target="_blank" rel="noopener">Google profile ↗</a>` : 'Google profile: ' + esc(l.googleProfile)}</div>` : ''}
    ${l.sheetNotes ? `<div class="kv">Sheet notes: ${esc(l.sheetNotes)}</div>` : ''}
    ${l.status === 'removed' ? `<div class="sug"><b>Closed · ${esc(label(lastOut(l)))}</b>Bad number / no need leads are off the call list for good — no calls or follow-ups.</div>` : `<div class="btnrow">
      ${phone ? `<a class="btn ok" href="tel:${esc(phone)}" data-call="${l.id}">✆ Call ${esc(l.phone)}</a><a class="btn" href="sms:${esc(phone)}">Text</a>` : '<span class="kv">No phone number</span>'}
    </div>

    <div class="bizcard"><div class="bizname">${esc(title(l))}</div>${l.description || l.industry ? `<div class="bizdesc">${esc(l.description || l.industry)}</div>` : ''}</div>

    <div class="label">Notes</div>
    <textarea id="said">${esc(draft)}</textarea>
    <div id="sugs"></div>

    <div class="label">Outcome</div>
    <div class="grid2 outs">${OUT_BTNS.map(([k, cls]) => `<button class="btn ${cls}" data-out="${k}">${k === 'followup' ? followUpLabel(l) : label(k)}</button>`).join('')}</div>
`}

    ${(l.log || []).length ? `<div class="label">History</div>${l.log.slice().reverse().map((x) => `<div class="log">${fmtTime(x.at)} · ${x.step ? `Follow-up ${x.step} of 3` : x.day ? `Day ${x.day}` : 'First call'} · ${esc(label(x.outcome))}${x.note ? ' — ' + esc(x.note) : ''}</div>`).join('')}` : ''}
    <div class="btnrow"><button class="btn" data-act="close">Close</button></div>`;
  showSuggestions(draft);
}
function showSuggestions(text) {
  const box = $('#sugs'); if (!box) return;
  box.innerHTML = suggest(text).map((r) => `<div class="sug"><b>${esc(r.t)}</b>${r.s.map(esc).join('<br>')}<div class="kv" style="margin-top:4px">💡 ${esc(r.tip)}</div></div>`).join('');
}
// "& next" flow: remember list order before the action, then open the following lead still on screen.
const listOrder = () => [...main.querySelectorAll('li.swipe')].map((li) => li.dataset.id);
function openNext(ids, id) {
  const i = ids.indexOf(id);
  const visible = new Set(listOrder());
  const next = ids.slice(i + 1).concat(ids.slice(0, Math.max(i, 0))).find((x) => x !== id && visible.has(x));
  if (next) openSheet(next); else closeSheet();
}
function openSheet(id) { ui.openId = id; $('#sheet').innerHTML = ''; delete $('#sheet').dataset.id; renderSheet(); $('#sheetWrap').classList.add('open'); $('#sheet').scrollTop = 0; }
function closeSheet() { ui.openId = null; $('#sheetWrap').classList.remove('open'); }

/* ---------- toast ---------- */
let toastTimer;
function toast(msg, btn, fn) {
  $('#toastMsg').textContent = msg;
  const b = $('#toastBtn'); b.style.display = btn ? '' : 'none'; b.textContent = btn || ''; b.onclick = () => { fn && fn(); hideToast(); };
  $('#toast').classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(hideToast, 5000);
}
function hideToast() { $('#toast').classList.remove('show'); }

/* ---------- swipe (pointer events; vertical scroll stays native via touch-action: pan-y) ---------- */
let sw = null; let suppressClick = false;
main.addEventListener('pointerdown', (e) => {
  const row = e.target.closest('.row'); if (!row || e.target.closest('a,button')) return;
  sw = { row, li: row.parentElement, x: e.clientX, y: e.clientY, dx: 0, lock: null, id: e.pointerId };
});
main.addEventListener('pointermove', (e) => {
  if (!sw || e.pointerId !== sw.id) return;
  let dx = e.clientX - sw.x; const dy = e.clientY - sw.y;
  if (!sw.lock && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
    sw.lock = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if (sw.lock === 'x') { try { sw.row.setPointerCapture(e.pointerId); } catch (_) {} sw.row.style.transition = 'none'; }
  }
  if (sw.lock !== 'x') return;
  if (ui.tab === 'called' && dx > 0) dx = 0; // Called tab: swipe left (delete) only
  sw.dx = dx;
  sw.li.dataset.dir = dx > 0 ? 'right' : 'left';
  sw.row.style.transform = `translateX(${dx}px)`;
});
const endSwipe = (e) => {
  if (!sw || e.pointerId !== sw.id) return;
  const s = sw; sw = null;
  if (s.lock !== 'x') return;
  suppressClick = true; setTimeout(() => (suppressClick = false), 50);
  const w = s.li.offsetWidth;
  s.row.style.transition = 'transform .2s ease';
  if (Math.abs(s.dx) > w * 0.3 && e.type !== 'pointercancel') {
    s.row.style.transform = `translateX(${s.dx > 0 ? w : -w}px)`;
    setTimeout(() => onSwipe(s.li.dataset.id, s.dx > 0 ? 'right' : 'left'), 180);
  } else s.row.style.transform = '';
};
main.addEventListener('pointerup', endSwipe);
main.addEventListener('pointercancel', endSwipe);

function onSwipe(id, dir) {
  const l = byId(id); if (!l) return;
  if (dir === 'left') return deleteLead(id);
  if (l.status === 'removed') return render();
  const undo = snapshot(l);
  logOutcome(l, 'noanswer', '');
  save(); render();
  toast(l.status === 'dead' ? `${title(l)}: no answer after day 7 — marked Dead` : `${title(l)}: No Answer · ${stepText(l)} on ${fmtDate(l.nextDate)}`, 'Undo', undo);
}

/* ---------- events ---------- */
document.addEventListener('click', (e) => {
  if (suppressClick) { e.preventDefault(); return; }
  const tab = e.target.closest('nav.tabs button');
  if (tab) { ui.tab = tab.dataset.tab; ui.search = ''; closeSheet(); render(); window.scrollTo(0, 0); return; }
  const go = e.target.closest('[data-go]');
  if (go) { ui.tab = go.dataset.go; ui.search = ''; render(); return; }
  const f = e.target.closest('[data-filter]');
  if (f) { ui.dayFilter = f.dataset.filter; render(); return; }
  const cf = e.target.closest('[data-cfilter]');
  if (cf) { ui.calledFilter = cf.dataset.cfilter; render(); return; }
  const call = e.target.closest('[data-call]');
  if (call) { pendingCallId = call.dataset.call; return; } // let tel: link proceed
  const out = e.target.closest('[data-out]');
  if (out) {
    const l = byId(ui.openId); if (!l || l.status === 'removed') return;
    const undo = snapshot(l);
    const ids = listOrder();
    logOutcome(l, out.dataset.out, $('#said')?.value.trim());
    save(); render(); openNext(ids, l.id);
    const after = l.status === 'active' ? ` · ${stepText(l)} on ${fmtDate(l.nextDate)}` : l.status === 'dead' ? ' · marked Dead' : l.status === 'removed' ? ' · removed from call list' : '';
    toast(`${title(l)}: ${label(out.dataset.out)}${after}`, 'Undo', undo);
    return;
  }
  const act = e.target.closest('[data-act]');
  if (act) {
    if (act.dataset.act === 'close') closeSheet();
    else if (act.dataset.act === 'startcalling') { const ids = listOrder(); if (ids[0]) openSheet(ids[0]); }
    else if (act.dataset.act === 'copycsv') copyToCallCSV();
    return;
  }
  if (e.target.id === 'aiBtn') { runAI(); return; }
  if (e.target.id === 'sheetWrap') { closeSheet(); return; }
  const row = e.target.closest('.row');
  if (row) openSheet(row.parentElement.dataset.id);
});
async function runAI() {
  const l = byId(ui.openId); const out = $('#aiOut'); const btn = $('#aiBtn');
  if (!l || !out) return;
  btn.disabled = true; btn.textContent = 'Thinking…';
  try { out.innerHTML = `<div class="sug ai"><b>AI coach</b>${esc(await askAI(l, $('#said').value.trim()))}</div>`; }
  catch (err) { out.innerHTML = `<div class="sug ai"><b>AI coach</b>${esc(err.message)}</div>`; }
  btn.disabled = false; btn.textContent = '✨ Ask AI coach';
}
let sugTimer, draftTimer;
document.addEventListener('input', (e) => {
  if (e.target.id === 'said') {
    clearTimeout(sugTimer); sugTimer = setTimeout(() => showSuggestions(e.target.value), 150);
    const l = byId(ui.openId); if (l) { l.draft = e.target.value; clearTimeout(draftTimer); draftTimer = setTimeout(save, 400); } // unsent notes survive a refresh
  }
  if (e.target.id === 'search') { ui.search = e.target.value; const pos = e.target.selectionStart; render(); const s = $('#search'); s.focus(); s.setSelectionRange(pos, pos); }
});
document.addEventListener('change', async (e) => {
  if (e.target.id === 'csvFile' && e.target.files[0]) {
    const text = await e.target.files[0].text();
    const r = mergeLeads(rowsToLeads(parseCSV(text)), 'csv');
    toast(`Imported: ${r.added} new, ${r.updated} updated`);
    e.target.value = '';
  }
});
document.addEventListener('click', async (e) => {
  const id = e.target.id; const s = state.settings;
  if (id === 'syncBtn') {
    const url = $('#sheetUrl').value.trim(); s.sheetUrl = url; save();
    e.target.disabled = true; e.target.textContent = 'Syncing…';
    try { const r = await syncSheet(url); s.lastSync = new Date().toLocaleString(); save(); render(); toast(`Synced: ${r.added} new, ${r.updated} updated`); }
    catch (err) { toast(err.message); e.target.disabled = false; e.target.textContent = 'Sync sheet'; }
  }
  if (id === 'saveSettings') { s.apiKey = $('#apiKey').value.trim(); s.myName = $('#myName').value.trim(); s.model = $('#model').value; save(); toast('Saved'); }
  if (id === 'exportBtn') exportCSV();
  if (id === 'clearBtn' && confirm('Delete ALL leads and history from this phone?')) { state.leads = []; save(); render(); toast('All leads deleted'); }
  if (id === 'sampleBtn') loadSample();
});

// Google Sheet auto-sync: on open, when coming back to the app, and every 5 minutes. Quiet unless new leads arrive.
let syncing = false;
async function autoSync() {
  const url = state.settings.sheetUrl;
  if (!url || syncing || navigator.onLine === false) return;
  syncing = true;
  try {
    const r = await syncSheet(url);
    state.settings.lastSync = new Date().toLocaleString(); save();
    if (r.added) toast(`${r.added} new lead${r.added === 1 ? '' : 's'} from your Google Sheet`);
  } catch (e) { /* offline or sheet not shared: try again next time */ }
  finally { syncing = false; }
}
setInterval(() => { if (document.visibilityState === 'visible') autoSync(); }, 5 * 60000);

// After a tel: call, coming back to the app opens the lead so you can log the outcome.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  autoSync();
  render(); // also refreshes "today" if the date rolled over
  if (pendingCallId && byId(pendingCallId)) { const id = pendingCallId; pendingCallId = null; setTimeout(() => openSheet(id), 300); }
});
let lastDay = today();
setInterval(() => { if (today() !== lastDay) { lastDay = today(); render(); } }, 60000);

function loadSample() {
  const t = today();
  const mk = (company, name, phone, city, industry, score, firstCallAgo, seqStep, nextOffset, outcome) => {
    const l = { id: uid(), company, name, phone, email: '', website: '', address: '', city, zip: '', industry, description: '', dateFiled: addDays(t, -20), hasWebsite: 'No', googleProfile: '', score, sheetStatus: '', sheetNotes: '', log: [], source: 'sample', createdAt: t, status: 'new', seqStep: 0, firstCall: null, nextDate: null };
    if (firstCallAgo !== null) {
      const fc = addDays(t, -firstCallAgo);
      Object.assign(l, { status: 'active', firstCall: fc, seqStep, nextDate: addDays(t, nextOffset) });
      l.log = [{ at: new Date(fc + 'T10:00:00').toISOString(), step: 0, outcome: outcome || 'noanswer', note: '' }];
    }
    return l;
  };
  state.leads.push(
    mk('Alvarez Plumbing', 'Mike Alvarez', '(555) 201-4410', 'Phoenix', 'Plumbing', 92, null),
    mk('Bright Smile Dental', 'Sara Chen', '(555) 201-4411', 'Tempe', 'Dental', 78, null),
    mk('Glow Med Spa', 'Priya Patel', '(555) 201-4413', 'Scottsdale', 'Med spa', 85, null),
    mk('Lee Electric', 'Chris Lee', '(555) 201-4418', 'Mesa', 'Electrical', 61, null),
    mk('Ortiz Roofing', 'James Ortiz', '(555) 201-4412', 'Mesa', 'Roofing', 88, 3, 0, 0),
    mk('Becker HVAC', 'Tom Becker', '(555) 201-4414', 'Chandler', 'HVAC', 70, 5, 0, -2, 'interested'),
    mk('Ruiz Law Group', 'Lena Ruiz', '(555) 201-4415', 'Phoenix', 'Law', 66, 7, 2, 0),
    mk('Wells Auto', 'Dan Wells', '(555) 201-4416', 'Gilbert', 'Auto repair', 74, 1, 0, 2),
  );
  save(); ui.tab = 'followups'; render(); toast('Sample leads loaded');
}

try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
render();
autoSync();

// exposed for quick testing in the console
window.CQ = { queryDueFollowUps, buildFollowUpView, logOutcome, parseCSV, rowsToLeads, suggest, sheetCsvUrl, migrateLegacy };
})();
