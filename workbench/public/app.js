// Jobs workbench browser client: a live view of the authoritative files.
// Events arrive over SSE; reconnects replay missed events or trigger a full resync.
// Unsaved edits are kept locally and never overwritten by incoming changes.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD", maximumFractionDigits: 0 });
const LEVELS = ["Senior", "Staff", "Principal", "Lead", "Manager / Director", "Mid-level", "Junior", "Graduate / Entry", "Distinguished", "Unspecified"];
const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

const S = {
  jobs: new Map(), jobState: new Map(), notes: new Map(), actions: new Map(), docs: new Map(), revisions: new Map(), proposals: new Map(),
  variants: new Map(), experiences: new Map(), presets: new Map(), usage: new Map(), exports: new Map(), letters: new Map(),
  settings: { contract_discount_percent: 30 }, problems: new Map(), statuses: [], libraryMeta: {},
  epoch: null, seq: 0, log: [],
};
const UI = {
  tab: lsGet("wb.tab", "jobs"), view: "browse", page: 0, open: new Set(), detail: new Map(),
  doc: lsGet("wb.doc", "master"), pending: new Map(), conflicts: new Map(), preview: null, previewFor: null,
};
const actor = () => ($("#actor").value.trim() || "me");

// ---------------- API ----------------
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { "content-type": "application/json", "x-actor": actor() }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({ ok: false, error: { message: "Bad response " + r.status } }));
  if (!j.ok) { const e = new Error(j.error?.message || "Request failed"); e.code = j.error?.code; e.details = j.error?.details; throw e; }
  return j.result;
}
function toast(msg, err) { const t = $("#toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : ""); t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), err ? 7000 : 3000); }
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, true); console.error(e); } };

// ---------------- state sync ----------------
/** Same rule as the dashboard: researched pay replaces missing pay, or exact listing pay found by research. */
function withPay(job) {
  job.listingPay = job.pay;
  const figure = job.researchPay;
  if (figure && (job.payEvidence === "Exact listing pay found" || job.pay.state === "Missing")) {
    const periods = { year: ["Annual", 1], day: ["Daily", 220], hour: ["Hourly", 1976] };
    const unit = periods[figure.period];
    const { low, high } = figure;
    if (unit && Number.isFinite(low) && Number.isFinite(high) && high >= low && low > 0) {
      const mid = (low + high) / 2;
      job.pay = { state: figure.currency === "AUD" ? "Ranked" : "Check pay", basis: unit[0], low, high, mid, annual: mid * unit[1], annual_low: low * unit[1], researched: true, estimated: job.payEvidence !== "Exact listing pay found", note: job.listingPay.note };
    }
  }
  return job;
}
const KIND = { job: "jobs", jobState: "jobState", note: "notes", action: "actions", doc: "docs", revision: "revisions", proposal: "proposals", variant: "variants", experience: "experiences", preset: "presets", usage: "usage", export: "exports", letter: "letters" };
function loadBootstrap(b) {
  for (const k of Object.values(KIND)) S[k].clear();
  for (const j of b.jobs) S.jobs.set(j.id, withPay(j));
  for (const x of b.jobState) S.jobState.set(x.id, x);
  for (const x of b.notes) S.notes.set(x.id, x);
  for (const x of b.actions) S.actions.set(x.id, x);
  for (const x of b.docs) S.docs.set(x.id, x);
  for (const x of b.revisions) S.revisions.set(x.id, x);
  for (const x of b.proposals || []) S.proposals.set(x.id, x);
  for (const x of b.variants) S.variants.set(x.id, x);
  for (const x of b.experiences) S.experiences.set(x.id, x);
  for (const x of b.presets) S.presets.set(x.id, x);
  for (const x of b.usage) S.usage.set(x.id, x);
  for (const x of b.exports) S.exports.set(x.id, x);
  for (const x of b.letters || []) S.letters.set(x.id, x);
  S.settings = b.settings; S.libraryMeta = b.libraryMeta; S.statuses = b.statuses;
  S.problems = new Map(b.problems.map(p => [p.path, p]));
  S.epoch = b.epoch; S.seq = b.seq;
}
function applyEvent(ev) {
  S.seq = Math.max(S.seq, ev.seq);
  S.log.unshift(ev); S.log.length = Math.min(S.log.length, 300);
  if (ev.op === "problem") { S.problems.set(ev.path, ev.problem); return; }
  if (ev.op === "problem-cleared") { S.problems.delete(ev.path); return; }
  if (ev.kind === "settings") { if (ev.op === "upsert") S.settings = ev.record; return; }
  if (ev.kind === "libraryMeta") return;
  const map = S[KIND[ev.kind]];
  if (!map) return;
  if (ev.op === "delete") map.delete(ev.id); else map.set(ev.id, ev.kind === "job" ? withPay(ev.record) : ev.record);
  if (ev.kind === "job" && UI.detail.has(ev.id)) UI.detail.delete(ev.id);
}
let es, renderQueued = false, kindsChanged = new Set();
function scheduleRender(kinds) { for (const k of kinds) kindsChanged.add(k); if (renderQueued) return; renderQueued = true; setTimeout(() => { renderQueued = false; const k = kindsChanged; kindsChanged = new Set(); renderAll(k); }, 16); }
async function resync(reason) {
  const b = await api("GET", "/api/bootstrap");
  loadBootstrap(b);
  UI.detail.clear();
  S.log.unshift({ op: "resync", at: new Date().toISOString(), reason });
  scheduleRender(["*"]);
}
function connect() {
  const url = S.epoch ? `/api/events?since=${encodeURIComponent(S.epoch + ":" + S.seq)}` : "/api/events";
  es = new EventSource(url);
  setConn("connecting…");
  es.addEventListener("hello", (e) => { const h = JSON.parse(e.data); setConn("live", true); if (S.epoch && h.epoch !== S.epoch) resync("server restarted").catch(() => {}); });
  es.addEventListener("resync", (e) => resync(JSON.parse(e.data).reason).catch(() => {}));
  es.addEventListener("change", (e) => {
    const ev = JSON.parse(e.data);
    if (ev.epoch !== S.epoch) return resync("epoch changed").catch(() => {});
    if (ev.seq <= S.seq) return;
    if (ev.seq !== S.seq + 1) return resync("missed events").catch(() => {});
    applyEvent(ev); scheduleRender([ev.kind, ev.op === "problem" || ev.op === "problem-cleared" ? "problem" : ""]);
  });
  es.onerror = () => {
    setConn("reconnecting…", false);
    // EventSource reconnects by itself and sends Last-Event-ID; if it gave up, reconnect manually.
    if (es.readyState === EventSource.CLOSED) setTimeout(connect, 1500);
  };
}
function setConn(text, ok) { const c = $("#conn"); c.textContent = (ok ? "● " : ok === false ? "○ " : "") + text + (S.seq ? ` · #${S.seq}` : ""); c.className = "conn" + (ok ? " ok" : ok === false ? " bad" : ""); }

function renderAll(kinds) {
  const all = kinds.has("*");
  setConn(es && es.readyState === 1 ? "live" : "reconnecting…", es && es.readyState === 1);
  renderProblems();
  if (UI.tab === "jobs" && (all || ["job", "jobState", "settings", "note", "doc", "action", "usage", "proposal"].some(k => kinds.has(k)))) renderJobs({ preserve: true });
  if (UI.tab === "resumes" && (all || ["doc", "revision", "note", "variant", "experience", "job", "usage", "export", "action", "proposal", "jobState", "preset"].some(k => kinds.has(k)))) renderResumes();
  if (UI.tab === "library" && (all || ["variant", "experience", "preset", "doc"].some(k => kinds.has(k)))) renderLibrary();
  if (UI.tab === "queue" && (all || kinds.has("action"))) renderQueue();
  if (UI.tab === "applications" && (all || ["job", "jobState", "doc", "revision", "note", "usage", "export", "proposal", "action", "variant", "experience", "preset", "letter"].some(k => kinds.has(k)))) renderApplications();
  if (UI.tab === "activity") renderActivity();
}
function renderProblems() {
  const b = $("#problems-banner");
  const list = [...S.problems.values()];
  b.hidden = !list.length;
  b.innerHTML = list.length ? `<b>${list.length} file${list.length > 1 ? "s" : ""} could not be read</b>, so the last good version is still shown: ` + list.map(p => `<code>${esc(p.path)}</code> (${esc(p.message)})`).join("; ") + ". Fix the file and the view updates automatically." : "";
}

// ---------------- focus / scroll preservation ----------------
function capture(root) {
  const a = document.activeElement;
  const key = a && root.contains(a) ? a.dataset.key : null;
  return { key, start: a?.selectionStart, end: a?.selectionEnd, scrollY: window.scrollY, inner: a && a.tagName === "TEXTAREA" ? a.scrollTop : 0 };
}
function restore(root, st) {
  if (st.key) {
    const el = root.querySelector(`[data-key="${CSS.escape(st.key)}"]`);
    if (el) { el.focus({ preventScroll: true }); try { if (st.start != null) el.setSelectionRange(st.start, st.end); } catch {} if (st.inner) el.scrollTop = st.inner; }
  }
  window.scrollTo(0, st.scrollY);
}

// ======================= JOBS =======================
const F = (id) => $("#" + id);
function jobState(id) { return S.jobState.get(id) || { shortlisted: false, hidden: false, status: "new" }; }
function payTier(job) { if (job.pay.state !== "Ranked") return 0; if (!job.pay.estimated) return 3; return job.payEvidence === "Market benchmark only" ? 1 : 2; }
function searchText(j) { return [j.id, j.title, j.employer, j.location, j.board, j.work, j.remotePolicy, j.round, j.payEvidence, ...j.regions, ...j.types, ...j.levels, j.role, ...j.tags, jobState(j.id).status].join(" ").toLowerCase(); }
const searchCache = new Map();
function reduction() { const v = F("job-contract-reduction").value; const n = v === "" ? 30 : Number(v); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 30; }
const reductionFor = (j) => (j.types.includes("Contract") ? reduction() : 0);
function rankValue(j, floor = F("job-sort").value === "floor") {
  const pay = j.pay;
  if (pay.state !== "Ranked") return pay.state === "Check pay" ? -1 : -2;
  if (floor && pay.bound === "up to") return -1;
  const useRate = ["Hourly", "Daily"].includes(F("job-basis").value);
  const amount = useRate ? (floor ? pay.low : pay.mid) : (floor ? pay.annual_low : pay.annual);
  return amount * (1 - reductionFor(j) / 100);
}
const selectedLevels = () => $$("#job-level-options input:checked").map(i => i.value);
function inView(j, section) { const st = jobState(j.id); if (section === "hidden") return st.hidden;
  if (section === "unreviewed") return !st.shortlisted && !st.stretch && !st.hidden;
  if (section === "stretch") return Boolean(st.stretch) && !st.hidden; return !st.hidden && (section !== "shortlist" || st.shortlisted); }
function selectedJobs() {
  const terms = F("job-query").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const lv = selectedLevels(), region = F("job-region").value, type = F("job-type").value, work = F("job-work").value, role = F("job-role").value,
    basis = F("job-basis").value, round = F("job-round").value, training = F("job-training").value, evidence = F("job-evidence").value, board = F("job-board").value, status = F("job-status").value, webGeo = F("job-web-geo").value, webDate = F("job-web-date").value;
  const m = [...S.jobs.values()].sort((a, b) => a.order - b.order).filter(j => {
    let hay = searchCache.get(j); if (!hay) { hay = searchText(j); searchCache.set(j, hay); }
    return inView(j, UI.view) && terms.every(t => hay.includes(t)) &&
      (!region || j.regions.includes(region)) && (!type || j.types.includes(type)) &&
      (!work || (work === "remote" ? j.work.startsWith("Remote") || j.remotePolicy === "Fully remote" : j.work === work || j.remotePolicy === work)) &&
      (!lv.length || lv.some(v => j.levels.includes(v))) &&
      (role === "exclude-fde" ? j.role !== "FDE" : role === "exclude-related" ? !j.role : !role || (role === "fde-all" ? Boolean(j.role) : j.role === role)) &&
      (!basis || j.pay.state === basis || j.pay.basis === basis) &&
      (!webGeo || j.geo === webGeo) && (!webDate || j.dateStatus === webDate) && (!round || j.round === round) &&
      (training === "skip" ? j.training !== "exclude" : training === "strict" ? !["exclude", "review"].includes(j.training) : training !== "vendor" || j.vendor) &&
      (evidence === "employer" ? Boolean(j.payEvidence) && j.payEvidence !== "Market benchmark only" : !evidence || j.payEvidence === evidence) &&
      (!board || j.board === board) && (!status || jobState(j.id).status === status);
  });
  if (F("job-sort").value === "title") return m.sort((a, b) => a.title.localeCompare(b.title));
  const order = { "Exact listing pay found": 3, "Employer pay evidence": 2, "Company pay history": 2, "Market benchmark only": 1 };
  return m.sort((a, b) => payTier(b) - payTier(a) || rankValue(b) - rankValue(a) || (rankValue(a) < 0 ? (order[b.payEvidence] || 0) - (order[a.payEvidence] || 0) : 0) || a.title.localeCompare(b.title));
}
const moneyValue = (n, basis) => money.format(n) + (basis === "Daily" ? "/day" : basis === "Hourly" ? "/hr" : "/yr");
function payHtml(j) {
  const pay = j.pay;
  if (pay.researched) {
    const f = j.researchPay;
    const nf = new Intl.NumberFormat("en-AU", { maximumFractionDigits: 2 });
    const range = nf.format(pay.low) + (pay.high === pay.low ? "" : "–" + nf.format(pay.high));
    const currency = f.currency === "AUD" ? "A$" : f.currency ? f.currency + " " : "$";
    const label = pay.estimated ? "Estimate · " + j.payEvidence : j.payEvidence;
    const scope = [label, f.level, f.basis, !f.currency && "Currency unconfirmed"].filter(Boolean).join(" · ");
    const comparison = pay.state === "Ranked" && (pay.basis !== "Annual" || reductionFor(j))
      ? "<small>Comparison: " + moneyValue((F("job-sort").value === "floor" ? pay.annual_low : pay.annual) * (1 - reductionFor(j) / 100), "Annual") + "</small>" : "";
    return `<div class="job-pay${pay.estimated ? " estimate" : ""}"><strong>${esc(currency + range + "/" + f.period)}</strong><small>${esc(scope)}</small>${comparison}</div>`;
  }
  if (pay.state === "Missing") return `<div class="job-pay unranked"><strong>Pay undisclosed</strong><small>${esc(j.payEvidence || "")}</small></div>`;
  if (pay.state === "Check pay") return `<div class="job-pay unranked review"><strong>Pay needs confirmation</strong><small>${esc(pay.raw)}</small></div>`;
  const basisValue = ["Daily", "Hourly"].includes(F("job-basis").value) ? F("job-basis").value : "Annual";
  const isEst = basisValue === "Annual" && pay.basis !== "Annual";
  const q = pay.bound === "up to" ? "Up to " : pay.bound === "from" ? "From " : isEst ? "≈ " : "";
  const amount = rankValue(j, F("job-sort").value === "floor" && pay.bound !== "up to");
  const d = reductionFor(j);
  return `<div class="job-pay"><strong>${q}${moneyValue(amount, basisValue)}${isEst ? " annualised" : ""}</strong><small>${esc(pay.raw + (d ? " · " + d + "% contract discount" : ""))}</small></div>`;
}
function tagsHtml(j) {
  const st = jobState(j.id);
  const tags = [...j.regions, ...j.types, j.work === "Unclear" ? "Work arrangement unclear" : j.work, ...(j.remotePolicy ? [j.remotePolicy] : []), ...j.levels.filter(v => v !== "Unspecified"), ...(j.role ? [j.role] : []), j.board, ...j.tags];
  if (j.round === "Lead / Staff follow-up") tags.push("Follow-up");
  const notes = [...S.notes.values()].filter(n => n.target?.type === "job" && n.target.id === j.id && !n.resolved).length;
  const assigned = st.assigned_doc ? S.docs.get(st.assigned_doc) : null;
  return tags.map(t => `<span class="tag${/^(Remote|Contract|FDE)/.test(t) ? " accent" : ""}">${esc(t)}</span>`).join("") +
    (st.status !== "new" ? `<span class="tag status">${esc(st.status)}</span>` : "") +
    (notes ? `<span class="tag">💬 ${notes}</span>` : "") +
    (assigned ? `<span class="tag accent" title="Explicitly assigned résumé">📄 ${esc(assigned.title)}</span>` : "");
}
function jobRow(j) {
  const st = jobState(j.id), open = UI.open.has(j.id);
  return `<article class="job-row${open ? " open" : ""}" data-job="${esc(j.id)}" aria-expanded="${open}">
    <div class="job-row-header"><div><h3><button type="button" class="job-title" data-toggle-job aria-expanded="${open}" aria-controls="detail-${esc(j.id)}" data-key="tt:${esc(j.id)}">${esc(j.title)}</button></h3>
    <p class="job-company">${esc(j.employer)} · ${esc(j.location)} · <a href="${esc(j.url)}" target="_blank" rel="noopener noreferrer" title="Open the original ad in a new tab">Original ad ↗</a> · <span class="meta">${esc(j.id)}</span></p></div>${payHtml(j)}</div>
    <div class="job-row-footer"><div class="tags">${tagsHtml(j)}</div>${j.posted ? `<span class="meta">${esc(j.posted)}</span>` : ""}
    <div class="job-actions"><label class="status-pick" title="Status">Status <select class="compact" data-key="st:${esc(j.id)}" data-job-status="${esc(j.id)}">${S.statuses.map(x => `<option${x === st.status ? " selected" : ""}>${x}</option>`).join("")}</select></label><button type="button" data-key="sl:${esc(j.id)}" data-act="shortlist" aria-pressed="${st.shortlisted}">${st.shortlisted ? "Shortlisted" : "Shortlist"}</button>
    <button type="button" data-key="sr:${esc(j.id)}" data-act="stretch" aria-pressed="${Boolean(st.stretch)}">Stretch</button>
    <button type="button" data-key="hd:${esc(j.id)}" data-act="hide">${st.hidden ? "Restore" : "Reject / hide"}</button></div></div>
    ${open ? `<div class="job-detail" id="detail-${esc(j.id)}" data-detail="${esc(j.id)}">${detailHtml(j)}</div>` : ""}</article>`;
}
function fact(label, v) { return v ? `<p><b>${esc(label)}</b>${esc(v)}</p>` : ""; }
function notesHtml(target, { title = "Notes", sectionLabel } = {}) {
  const list = [...S.notes.values()].filter(n => n.target?.type === target.type && n.target.id === target.id && (target.section === undefined || n.target.section === target.section)).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const tkey = `${target.type}:${target.id}:${target.section || ""}`;
  const draft = UI.pending.get("note:" + tkey) || "";
  const roots = list.filter(n => !n.parent || !list.some(m => m.id === n.parent));
  const one = (n, reply) => `<div class="note ${esc(n.kind)}${n.resolved ? " resolved" : ""}${reply ? " reply" : ""}">
      <div class="who">${esc(n.author)} · ${new Date(n.created_at).toLocaleString("en-AU")} · ${esc(n.kind)}${n.verdict ? " · " + esc(n.verdict) : ""}${n.target.section ? " · " + esc(n.target.section) : ""}${(n.edits || []).length ? " · edited" : ""} · <code>${esc(n.id)}</code></div>
      <pre>${esc(n.body)}</pre><div class="row note-actions"><button type="button" data-note-resolve="${esc(n.id)}" data-rev="${n.rev}">${n.resolved ? "Reopen" : "Resolve"}</button><button type="button" data-note-reply="${esc(n.id)}">Reply</button><button type="button" data-note-edit="${esc(n.id)}">Edit</button></div></div>`;
  const thread = (n) => one(n, false) + list.filter(m => m.parent === n.id).map(m => one(m, true)).join("");
  return `<div class="notes"><div class="box-head"><h4>${esc(title)}${sectionLabel ? " · " + esc(sectionLabel) : ""}</h4>${list.length ? `<span class="meta">${list.filter(n => !n.resolved).length} open</span>` : ""}</div>${roots.map(thread).join("")}
    <textarea rows="2" class="compact" data-key="note:${esc(tkey)}" data-note-draft="${esc(tkey)}" placeholder="Add a note or instruction…">${esc(draft)}</textarea>
    <div class="row nowrap"><select class="compact" data-note-kind="${esc(tkey)}" aria-label="Note type"><option value="note">Note</option><option value="instruction">Instruction for agents</option>${target.type === "revision" || target.type === "doc" ? '<option value="review:approve">Review: approve</option><option value="review:changes-requested">Review: changes requested</option>' : ""}</select>
    <span class="spacer"></span><button type="button" class="small" data-note-add="${esc(tkey)}" data-target='${esc(JSON.stringify(target))}'>Add</button></div></div>`;
}
function detailHtml(j) {
  const d = UI.detail.get(j.id);
  if (!d) { loadDetail(j.id); return '<p class="meta">Loading description…</p>'; }
  const st = jobState(j.id);
  const det = d.detail || {}, pr = det.pay_evidence || {};
  const links = (pr.links || []).map(l => `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.label)}</a>`).join(" · ");
  const resolved = d.resume;
  const assignedDoc = st.assigned_doc ? S.docs.get(st.assigned_doc) : null;
  const drafts = [...S.docs.values()].filter(x => (x.targets || []).includes(j.id));
  const usage = [...S.usage.values()].filter(u => u.job === j.id);
  const actions = [...S.actions.values()].filter(a => a.inputs?.job === j.id);
  const docOptions = [...S.docs.values()].filter(x => x.kind !== "master").map(x => `<option value="${esc(x.id)}">${esc(x.kind === "library" ? "Saved · " : "Draft · ")}${esc(x.title)}</option>`).join("");
  return `<div><div class="facts">${fact("Résumé fit", det.fit)}${fact("Role focus", det.role_note)}${fact("Pay notes", [j.pay.note, det.pay_note, det.pay_source].filter(Boolean).join("\n"))}
      ${fact(pr.label, pr.figure)}${fact("Industry benchmark", pr.market)}${fact("Comparison", pr.comparison)}${links ? `<p><b>Pay sources</b>${links}</p>` : ""}
      ${fact("Employment and duration", [det.employment, det.duration].filter(Boolean).join("\n"))}${fact("Posting-date evidence", det.date_evidence)}${fact("Work arrangement", det.work)}${fact("Eligibility", det.eligibility)}
      ${fact("Closing date", det.closing)}${fact("Application route", det.application)}${fact("Source", `${d.source?.file || d.source?.kind} · ${d.source?.round || ""}`)}${fact("Web search group", d.source?.group ? d.source.group.replace(/_/g, " ") + (d.raw?.geography ? " · " + d.raw.geography : "") : "")}${fact("Raw ad capture", d.source?.raw_ad_file || "")}${fact("Location qualifiers", d.raw?.location_uncertainty && d.raw.location_uncertainty !== "None" ? d.raw.location_uncertainty : "")}${fact("Description SHA-256", d.description_sha256?.slice(0, 16) + "…")}</div>
      <h4>Full job description</h4><div class="desc" tabindex="0">${esc(d.description)}</div>
      ${d.role_tags ? `<p class="meta">Role tag: ${esc(d.role_tags.record.disposition)} · ${esc((d.role_tags.record.tags || []).join(", "))} — ${esc(d.role_tags.record.reason)}</p>` : ""}</div>
    <div class="stack">
      <div class="side-box">
        <div class="box-head"><h4>Résumé</h4><span class="meta">${resolved.revision === null ? "No master yet" : resolved.implicit ? `Master by reference · <code>${esc(resolved.revision)}</code>` : `Assigned · <code>${esc(resolved.revision)}</code>`}</span></div>
        ${resolved.implicit ? "" : `<p class="assigned"><b>${esc(assignedDoc?.title || resolved.doc)}</b></p>`}
        <div class="row nowrap"><select class="compact grow" data-key="as:${esc(j.id)}" data-assign-select="${esc(j.id)}" aria-label="Saved résumé or draft to assign"><option value="">Assign a saved résumé or draft…</option>${docOptions}</select><button type="button" class="small" data-assign="${esc(j.id)}">Assign</button></div>
        <div class="row"><button type="button" class="primary small" data-start-draft="${esc(j.id)}">Start draft from master</button><button type="button" class="small" data-build-draft="${esc(j.id)}">Build from library</button>${st.assigned_doc ? `<button type="button" class="small" data-open-doc="${esc(st.assigned_doc)}">Open</button><button type="button" class="small" data-unassign="${esc(j.id)}" title="Back to the master by reference">Clear</button>` : ""}</div>
        ${drafts.length ? `<p class="meta">Drafts: ${drafts.map(x => `<a href="#" data-open-doc="${esc(x.id)}">${esc(x.title)}</a>`).join(", ")}</p>` : ""}
        <details class="mini"><summary>Request agent tailoring</summary>
          <textarea rows="2" class="compact" data-key="tr:${esc(j.id)}" data-tailor-text="${esc(j.id)}" placeholder="Instructions, e.g. emphasise API integration">${esc(UI.pending.get("tr:" + j.id) || "")}</textarea>
          <div class="row nowrap"><select class="compact grow" data-tailor-doc="${esc(j.id)}" aria-label="Draft to edit"><option value="">Agent starts a new draft from master</option>${drafts.map(x => `<option value="${esc(x.id)}">${esc(x.title)}</option>`).join("")}</select><button type="button" class="small" data-tailor="${esc(j.id)}">Queue</button></div>
          <p class="meta">Creates a queued action; the agent's changes come back as a proposal for you to review. No model is called from this page.</p></details>
        ${(() => { const pend = [...S.proposals.values()].filter(p => p.status === "pending" && drafts.some(x => x.id === p.doc)); return pend.length ? `<div class="meta stale">${pend.length} proposal(s) to review in ${pend.map(p => `<a href="#" data-open-doc="${esc(p.doc)}">${esc(S.docs.get(p.doc)?.title || p.doc)}</a>`).join(", ")}</div>` : ""; })()}
        ${actions.length ? `<div class="meta">${actions.map(a => `${esc(a.title)}: <b>${esc(a.state)}</b>${a.claim ? " by " + esc(a.claim.agent) : ""}`).join("<br>")}</div>` : ""}
        ${usage.length ? `<div class="meta">Used: ${usage.map(u => `<code>${esc(u.revision)}</code> (${esc(u.recorded_by)}, ${new Date(u.recorded_at).toLocaleDateString("en-AU")})`).join(", ")}</div>` : ""}
      </div>
      <div class="side-box">${notesHtml({ type: "job", id: j.id })}</div>
    </div>`;
}
const detailLoading = new Set();
async function loadDetail(id) {
  if (detailLoading.has(id)) return; detailLoading.add(id);
  try { UI.detail.set(id, await api("GET", "/api/jobs/" + encodeURIComponent(id))); } catch (e) { UI.detail.set(id, { description: "Could not load: " + e.message, detail: {}, resume: { implicit: true, revision: "?" } }); }
  detailLoading.delete(id);
  renderJobs({ preserve: true });
}
function renderViews() {
  const names = { browse: "Browse", unreviewed: "Unreviewed", shortlist: "Shortlist", stretch: "Stretch", hidden: "Hidden" };
  for (const b of $$("[data-job-view]")) { const s = b.dataset.jobView; b.textContent = `${names[s]} (${[...S.jobs.values()].filter(j => inView(j, s)).length})`; b.setAttribute("aria-pressed", String(UI.view === s)); }
}
function renderChart(jobs) {
  const basisValue = ["Hourly", "Daily"].includes(F("job-basis").value) ? F("job-basis").value : "Annual";
  $("#job-chart-units").textContent = basisValue === "Hourly" ? "AUD per hour" : basisValue === "Daily" ? "AUD per day" : "AUD per year equivalent";
  const top = jobs.filter(j => rankValue(j) >= 0).sort((a, b) => payTier(b) - payTier(a) || rankValue(b) - rankValue(a)).slice(0, 3);
  if (!top.length) { $("#job-chart").innerHTML = '<p class="meta">No comparable pay in these results.</p>'; return; }
  const max = Math.max(1, ...top.map(j => rankValue(j)));
  $("#job-chart").innerHTML = top.map(j => `<div><div class="chart-label"><span>${esc(j.title)} · ${esc(j.employer)}</span><b class="${j.pay.estimated ? "estimate" : ""}">${j.pay.estimated ? "Est. " : ""}${moneyValue(rankValue(j), basisValue)}</b></div><div class="chart-track"><div class="chart-bar" style="width:${(rankValue(j) / max * 100).toFixed(1)}%"></div></div></div>`).join("");
}
function renderJobs({ preserve } = {}) {
  const root = $("#view-jobs");
  const st = preserve ? capture(root) : null;
  // keep unsaved text typed into job detail boxes
  for (const t of $$("[data-note-draft],[data-tailor-text]", root)) UI.pending.set(t.dataset.key.startsWith("tr:") ? t.dataset.key : "note:" + t.dataset.noteDraft, t.value);
  searchCache.clear();
  const rounds = [...new Set([...S.jobs.values()].map(j => j.round))].sort();
  const rs = F("job-round"); if (rs.options.length - 1 !== rounds.length) { const v = rs.value; rs.innerHTML = '<option value="">All rounds</option>' + rounds.map(r => `<option>${esc(r)}</option>`).join(""); rs.value = v; }
  const ss = F("job-status"); if (ss.options.length - 1 !== S.statuses.length) { const v = ss.value; ss.innerHTML = '<option value="">All statuses</option>' + S.statuses.map(s => `<option>${s}</option>`).join(""); ss.value = v; }
  if (!$("#job-level-options").children.length && S.jobs.size) $("#job-level-options").innerHTML = LEVELS.filter(v => [...S.jobs.values()].some(j => j.levels.includes(v))).map(v => `<label><input type="checkbox" value="${v}">${v === "Unspecified" ? "Level unspecified" : v}</label>`).join("");
  if (UI.discountSynced !== S.settings.contract_discount_percent) { UI.discountSynced = S.settings.contract_discount_percent; F("job-contract-reduction").value = S.settings.contract_discount_percent; }
  const c = selectedLevels().length;
  $("#job-level-summary").textContent = c ? `${c} level${c === 1 ? "" : "s"} selected` : "All levels";
  renderViews();
  const jobs = selectedJobs();
  const last = Math.max(0, Math.ceil(jobs.length / 50) - 1);
  UI.page = Math.min(UI.page, last);
  const start = UI.page * 50, cur = jobs.slice(start, start + 50);
  $("#job-count").textContent = jobs.length.toLocaleString("en-AU") + (jobs.length === 1 ? " posting" : " postings");
  $("#job-paid").textContent = jobs.filter(j => j.pay.state === "Ranked").length + " with comparable pay";
  const pageText = jobs.length ? `${start + 1}–${start + cur.length} of ${jobs.length}` : "No results";
  $("#job-page").textContent = $("#job-page-top").textContent = pageText;
  $("#job-previous").disabled = $("#job-previous-top").disabled = UI.page === 0;
  $("#job-next").disabled = $("#job-next-top").disabled = UI.page === last;
  // preserve open <details> inside rows
  const openDetails = new Set($$("#job-list details[open]").map(d => d.closest("[data-job]")?.dataset.job + ":" + $$("details", d.closest("[data-job]")).indexOf(d)));
  $("#job-list").innerHTML = cur.length ? cur.map(jobRow).join("") : '<p class="meta">No jobs match these filters.</p>';
  for (const row of $$("#job-list [data-job]")) $$("details", row).forEach((d, i) => { if (openDetails.has(row.dataset.job + ":" + i)) d.open = true; });
  renderChart(jobs);
  if (st) restore(root, st);
}
function setupJobs() {
  $("#job-form").addEventListener("submit", e => e.preventDefault());
  $("#job-form").addEventListener("input", (e) => {
    if (e.target.id === "job-contract-reduction") return renderJobs({ preserve: true });
    UI.page = 0; renderJobs({ preserve: true });
  });
  F("job-contract-reduction").addEventListener("change", guard(async () => { await api("POST", "/api/settings", { contract_discount_percent: reduction() }); }));
  $("#job-views").addEventListener("click", (e) => { const b = e.target.closest("[data-job-view]"); if (!b) return; UI.view = b.dataset.jobView; UI.page = 0; renderJobs(); });
  const turn = (d, scroll) => { UI.page += d; renderJobs(); if (scroll) $("#job-results").scrollIntoView({ block: "start" }); };
  $("#job-previous").onclick = () => turn(-1, true); $("#job-next").onclick = () => turn(1, true);
  $("#job-previous-top").onclick = () => turn(-1); $("#job-next-top").onclick = () => turn(1);
  $("#job-export").onclick = guard(async () => {
    const payload = await api("GET", "/api/lists/export");
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: "job-search-lists.json" }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  $("#job-import-open").onclick = () => $("#import-dialog").showModal();
  $("#job-batch-open").onclick = guard(async () => {
    const v = await ask({ title: "Import jobs from JSON", text: "An array of postings or a board report ({board, jobs:[…]}). Each posting keeps its own id (board + listing id); identical content is skipped and nothing is merged.",
      fields: [{ name: "file", label: "File", type: "file", accept: ".json,application/json" }, { name: "board", label: "Board (if not in the file)", placeholder: "SEEK, LinkedIn, Indeed…" }, { name: "round", label: "Search round label", value: "Agent import" }], ok: "Import" });
    if (!v || !v.file) return;
    const payload = JSON.parse(await v.file.text());
    const r = await api("POST", "/api/jobs/batch", { payload, board: v.board || undefined, round: v.round || undefined });
    modal(`<h3>Imported ${r.total} posting(s)</h3><p>${r.created} new · ${r.updated} updated · ${r.unchanged} unchanged · ${r.errors.length} errors</p>${r.errors.map(e => `<p class="lint">#${e.index} ${esc(e.title || "")}: ${esc(e.message)}</p>`).join("")}${r.possible_duplicates.length ? `<p class="meta">Possible duplicates kept as separate postings: ${r.possible_duplicates.map(d => esc(d.id + " ~ " + d.of.join(", "))).join("; ")}</p>` : ""}`);
  });
  $("#import-go").onclick = guard(async (e) => {
    e.preventDefault();
    const f = $("#import-file").files[0];
    const text = f ? await f.text() : $("#import-text").value;
    if (!text.trim()) return toast("Choose a file or paste JSON", true);
    let payload; try { payload = JSON.parse(text); if (typeof payload === "string") payload = JSON.parse(payload); } catch { return toast("That is not valid JSON", true); }
    const r = await api("POST", "/api/lists/import", { payload, mode: $("#import-mode").value, force: $("#import-force").checked, source: f ? f.name : "pasted JSON" });
    $("#import-dialog").close();
    toast(r.skipped ? r.reason : `Imported: ${r.changed} jobs changed, ${r.shortlist} shortlisted, ${r.stretch} stretch, ${r.hidden} hidden${r.unknown_ids.length ? `, ${r.unknown_ids.length} unknown IDs: ${r.unknown_ids.join(", ")}` : ""}.`);
  });
  const list = $("#job-list");
  list.addEventListener("click", guard(async (e) => {
    const t = e.target;
    const row = t.closest("[data-job]"); if (!row) return;
    const id = row.dataset.job;
    const btn = t.closest("button,a,select,textarea,input,summary,details,.desc,.side-box,label");
    if (t.closest("[data-act]")) {
      const act = t.closest("[data-act]").dataset.act; const st = jobState(id);
      const changes = act === "shortlist" ? { shortlisted: !st.shortlisted } : act === "stretch" ? { stretch: !st.stretch } : { hidden: !st.hidden, ...(st.hidden ? {} : { status: "rejected" }), ...(st.hidden && st.status === "rejected" ? { status: "reviewing" } : {}) };
      const r = await api("POST", `/api/jobs/${encodeURIComponent(id)}/state`, { changes, expectRev: st.rev ?? 0 });
      S.jobState.set(id, r); renderJobs({ preserve: true });
      const target = $(`[data-key="${CSS.escape(({ shortlist: "sl:", stretch: "sr:", hide: "hd:" })[act] + id)}"]`) || $$("[data-act]", list)[0];
      target?.focus({ preventScroll: true });
      return;
    }
    if (t.closest("[data-note-add]")) return addNoteFrom(t.closest("[data-note-add]"));
    if (t.closest("[data-note-resolve],[data-note-reply],[data-note-edit]")) { await noteAction(t); return; }
    if (t.closest("[data-assign]")) { const doc = $(`[data-assign-select="${CSS.escape(id)}"]`).value; if (!doc) return toast("Choose a résumé first", true); await api("POST", `/api/jobs/${encodeURIComponent(id)}/assign`, { doc }); UI.detail.delete(id); renderJobs({ preserve: true }); return toast("Assigned"); }
    if (t.closest("[data-unassign]")) { await api("POST", `/api/jobs/${encodeURIComponent(id)}/assign`, { doc: null }); UI.detail.delete(id); renderJobs({ preserve: true }); return; }
    if (t.closest("[data-build-draft]")) {
      toast("Building from the evidence library and rendering with WordCraft?");
      const built = await api("POST", "/api/tailor", { job: id });
      const doc = await api("GET", "/api/docs/" + encodeURIComponent(built.doc));
      S.docs.set(doc.id, doc);
      UI.detail.delete(id);
      toast(built.skipped ? "Opened " + built.revision : "Built " + built.revision + (built.page_fit === "renderer-unavailable" ? " ? page fit unverified" : " locally"));
      return openDoc(doc.id);
    }
    if (t.closest("[data-start-draft]")) {
      const st = jobState(id);
      let assign = "if-unassigned";
      if (st.assigned_doc) {
        const cur = S.docs.get(st.assigned_doc);
        const v = await ask({ title: "Start another draft for this job", text: `This job is already assigned <b>${esc(cur?.title || st.assigned_doc)}</b>.`,
          fields: [{ name: "assign", label: "After creating the draft", type: "select", value: "none", options: [{ value: "none", label: "Keep the current assignment" }, { value: "replace", label: "Assign the new draft to this job instead" }] }], ok: "Create draft" });
        if (!v) return; assign = v.assign;
      }
      const d = await api("POST", "/api/docs", { from: "master", forJob: id, assign });
      S.docs.set(d.id, d); UI.detail.delete(id);
      toast(`Draft created from ${d.base.revision}. ` + ({ assigned: "Assigned to this job.", replaced: "Now assigned to this job (replaced " + d.assignment.previous + ").", kept: "Job assignment unchanged.", none: "" })[d.assignment?.action || "none"]);
      return openDoc(d.id);
    }
    if (t.closest("[data-open-doc]")) { e.preventDefault(); return openDoc(t.closest("[data-open-doc]").dataset.openDoc); }
    if (t.closest("[data-tailor]")) {
      const text = $(`[data-tailor-text="${CSS.escape(id)}"]`).value, doc = $(`[data-tailor-doc="${CSS.escape(id)}"]`).value;
      const a = await api("POST", "/api/tailoring-requests", { job: id, doc: doc || undefined, instructions: text });
      UI.pending.delete("tr:" + id); $(`[data-tailor-text="${CSS.escape(id)}"]`).value = "";
      return toast(`Queued ${a.id} (pending). Agents: node workbench/cli.ts actions claim ${a.id} --agent NAME`);
    }
    if (btn && !t.closest("[data-toggle-job]")) return;
    // only the row's top area (title, company, pay, tags) opens and closes it; clicks in the details never collapse it
    if (!t.closest("[data-toggle-job]") && !t.closest(".job-row-header, .job-row-footer")) return;
    // whole-row toggle
    if (UI.open.has(id)) UI.open.delete(id); else UI.open.add(id);
    renderJobs({ preserve: true });
  }));
  list.addEventListener("change", guard(async (e) => {
    const s = e.target.closest("[data-job-status]");
    if (s) { const id = s.dataset.jobStatus; const r = await api("POST", `/api/jobs/${encodeURIComponent(id)}/state`, { changes: { status: s.value }, expectRev: jobState(id).rev ?? 0 }); S.jobState.set(id, r); renderJobs({ preserve: true }); }
  }));
  list.addEventListener("input", (e) => {
    const t = e.target;
    if (t.dataset.noteDraft) UI.pending.set("note:" + t.dataset.noteDraft, t.value);
    if (t.dataset.tailorText) UI.pending.set("tr:" + t.dataset.tailorText, t.value);
  });
}
async function noteAction(t) {
  const r = t.closest("[data-note-reply]"), e = t.closest("[data-note-edit]"), z = t.closest("[data-note-resolve]");
  if (z) { const n = S.notes.get(z.dataset.noteResolve); const x = await api("POST", "/api/notes/" + n.id, { changes: { resolved: !n.resolved }, expectRev: n.rev }); S.notes.set(x.id, x); scheduleRender(["note"]); return true; }
  if (r) {
    const parent = S.notes.get(r.dataset.noteReply);
    const v = await ask({ title: "Reply", text: `To ${esc(parent.author)}: <q>${esc(parent.body.slice(0, 160))}</q>`, fields: [{ name: "body", label: "Reply", type: "textarea" }], ok: "Reply" });
    if (!v || !v.body.trim()) return true;
    const n = await api("POST", "/api/notes", { target: parent.target, kind: "note", body: v.body, parent: parent.id }); S.notes.set(n.id, n); scheduleRender(["note"]); return true;
  }
  if (e) {
    const n = S.notes.get(e.dataset.noteEdit);
    const v = await ask({ title: "Edit note", text: "The previous text is kept in the note's edit history.", fields: [{ name: "body", label: "Text", type: "textarea", value: n.body }], ok: "Save" });
    if (!v) return true;
    try { const x = await api("POST", "/api/notes/" + n.id, { changes: { body: v.body }, expectRev: n.rev }); S.notes.set(x.id, x); }
    catch (err) { if (err.code !== "conflict") throw err; toast("That note changed elsewhere; it has been reloaded. Edit again to apply your text.", true); }
    scheduleRender(["note"]); return true;
  }
  return false;
}
async function addNoteFrom(btn) {
  const key = btn.dataset.noteAdd;
  const box = btn.closest(".notes") || document;
  const ta = $(`[data-note-draft="${CSS.escape(key)}"]`, box);
  const body = ta.value.trim(); if (!body) return toast("Write the note first", true);
  const [kind, verdict] = $(`[data-note-kind="${CSS.escape(key)}"]`, box).value.split(":");
  const n = await api("POST", "/api/notes", { target: JSON.parse(btn.dataset.target), kind, verdict, body });
  S.notes.set(n.id, n); UI.pending.delete("note:" + key); ta.value = "";
  scheduleRender(["note"]);
}

// ======================= RÉSUMÉS =======================
function openDoc(id) { UI.doc = id; lsSet("wb.doc", id); UI.preview = null; switchTab("resumes"); }
const curDoc = () => (UI.tab === "applications" && appDoc()) || S.docs.get(UI.doc) || S.docs.get("master");
const fieldVal = (content, path) => path.reduce((o, k) => (o == null ? undefined : o[k]), content);
function findBullet(content, id) { for (const s of content.sections) for (const e of s.entries || []) { for (const b of e.bullets) if (b.id === id) return { b, e }; for (const r of e.roles || []) for (const b of r.bullets) if (b.id === id) return { b, e, r }; } return null; }

// Each editable field has a key and an op factory. Pending edits: key -> {value, expect, makeOp}
function fieldHtml(key, label, value, { multiline = true, rows = 2 } = {}) {
  const p = UI.pending.get(key), c = UI.conflicts.get(key);
  const v = p ? p.value : value;
  const input = multiline ? `<textarea rows="${rows}" data-key="${esc(key)}" data-field="${esc(key)}">${esc(v)}</textarea>` : `<input data-key="${esc(key)}" data-field="${esc(key)}" value="${esc(v)}">`;
  return `<label class="field${p ? " dirty" : ""}${c ? " conflict" : ""}">${esc(label)}${input}${c ? `<div class="conflict-box">Changed elsewhere by ${esc(c.by || "someone")} to: <q>${esc(c.theirs)}</q>
    <div class="row"><button type="button" data-conflict="theirs" data-ckey="${esc(key)}">Use theirs</button><button type="button" data-conflict="mine" data-ckey="${esc(key)}">Keep mine (reapply)</button><button type="button" data-conflict="compare" data-ckey="${esc(key)}">Compare</button></div></div>` : ""}</label>`;
}
const opFor = (key, value, expect) => {
  const [t, a, b] = key.split("|");
  if (t === "top") return { op: "set", field: a, value, expect };
  if (t === "entry") return { op: "setEntry", entry: a, field: b, value, expect };
  if (t === "role") return { op: "setRole", role: a, field: b, value, expect };
  if (t === "row") return { op: "setRow", row: a, field: b, value, expect };
  if (t === "bullet") return { op: "setBullet", bullet: a, text: value, expect };
  if (t === "contact") return { op: "setContact", index: Number(a), value, expect };
};
const valueFor = (content, key) => {
  const [t, a, b] = key.split("|");
  if (t === "top") return content[a];
  if (t === "contact") return content.contact[Number(a)]?.text;
  for (const s of content.sections) {
    for (const r of s.rows || []) if (t === "row" && r.id === a) return r[b];
    for (const e of s.entries || []) {
      if (t === "entry" && e.id === a) return e[b] ?? "";
      for (const r of e.roles || []) if (t === "role" && r.id === a) return r[b];
      if (t === "bullet") { const f = findBullet(content, a); if (f) return f.b.text; }
    }
  }
  return undefined;
};
let lintCache = { sha: null, issues: [] };
function bulletHtml(doc, b, parentId) {
  const key = `bullet|${b.id}`;
  const issues = lintCache.sha === doc.working.content_sha256 ? lintCache.issues.filter(i => i.key.endsWith("/" + b.id)) : [];
  const v = b.variant ? S.variants.get(b.variant) : null;
  return `<div class="bullet">${fieldHtml(key, "", b.text, { rows: 2 })}
    <div class="tools"><button type="button" title="Move up" data-move="${esc(b.id)}" data-delta="-1">↑</button><button type="button" title="Move down" data-move="${esc(b.id)}" data-delta="1">↓</button>
    <button type="button" data-swap="${esc(b.id)}" title="Swap with a library variant or historical wording">Library…</button>${UI.tab === "applications" ? `<button type="button" data-suggest-bullet="${esc(b.id)}" title="Ask the AI agent to rework this bullet">✨</button>` : ""}<button type="button" class="danger" data-del="${esc(b.id)}" title="Delete bullet">✕</button></div>
    <div class="bullet-meta">${b.achievement ? `evidence: <b>${esc(b.achievement)}</b>${b.achievement_basis ? ` (${esc(b.achievement_basis)})` : ""}` : "no linked evidence"}${v ? ` · variant <code>${esc(v.id)}</code>` : ""}${issues.map(i => `<div class="lint">⚠ ${esc(i.message)}</div>`).join("")}</div></div>`;
}
function editorHtml(doc, { compact = false } = {}) {
  const c = doc.working.content;
  const editable = true;
  const sec = (s) => {
    if (s.kind === "skills") return `<h3>${esc(s.title)}</h3>` + s.rows.map(r => `<div class="entry-head">${fieldHtml(`row|${r.id}|label`, "Label", r.label, { multiline: false })}<div style="grid-column: span 2">${fieldHtml(`row|${r.id}|text`, "Skills", r.text)}</div></div>`).join("");
    if (s.rows) return `<h3>${esc(s.title)}</h3>` + s.rows.map(r => `<div class="entry-head"><div style="grid-column: span 2">${fieldHtml(`row|${r.id}|text`, "Item", r.text, { multiline: false })}</div>${fieldHtml(`row|${r.id}|dates`, "Dates", r.dates, { multiline: false })}</div>`).join("");
    return `<h3>${esc(s.title)}</h3>` + s.entries.map((e, i) => `<div class="entry" id="entry-${esc(e.id)}">
      <div class="row-between"><b>${esc(e.org)}</b><span class="row"><button type="button" data-move-entry="${esc(e.id)}" data-delta="-1" ${i === 0 ? "disabled" : ""}>↑ entry</button><button type="button" data-move-entry="${esc(e.id)}" data-delta="1" ${i === s.entries.length - 1 ? "disabled" : ""}>↓ entry</button>
      <button type="button" data-section-notes="${esc(e.id)}">💬 ${[...S.notes.values()].filter(n => n.target?.type === "section" && n.target.id === doc.id && n.target.section === e.id && !n.resolved).length}</button></span></div>
      <div class="entry-head">${fieldHtml(`entry|${e.id}|org`, "Organisation / project", e.org, { multiline: false })}${fieldHtml(`entry|${e.id}|title`, "Title", e.title, { multiline: false })}${fieldHtml(`entry|${e.id}|dates`, "Dates", e.dates, { multiline: false })}</div>
      ${e.description !== undefined && (e.description || s.kind === "experience") ? fieldHtml(`entry|${e.id}|description`, "Description (italic line)", e.description || "") : ""}
      ${e.bullets.map(b => bulletHtml(doc, b, e.id)).join("")}<button type="button" data-add-bullet="${esc(e.id)}">+ Bullet</button>
      ${(e.roles || []).map(r => `<div class="role"><div class="entry-head">${fieldHtml(`role|${r.id}|title`, "Role subheading", r.title, { multiline: false })}<span></span>${fieldHtml(`role|${r.id}|dates`, "Dates", r.dates, { multiline: false })}</div>
        ${r.bullets.map(b => bulletHtml(doc, b, r.id)).join("")}<button type="button" data-add-bullet="${esc(r.id)}">+ Bullet</button></div>`).join("")}
      ${UI.sectionNotes === e.id ? `<div class="side-box">${notesHtml({ type: "section", id: doc.id, section: e.id }, { title: "Section notes", sectionLabel: e.org })}</div>` : ""}</div>`).join("");
  };
  if (compact) return `${fieldHtml("top|name", "Name", c.name, { multiline: false })}${fieldHtml("top|headline", "Headline / intro line", c.headline, { multiline: false })}
    <div class="row">${c.contact.map((x, i) => `<span style="flex:1;min-width:150px">${fieldHtml(`contact|${i}`, "Contact " + (i + 1), x.text, { multiline: false })}</span>`).join("")}</div>
    ${fieldHtml("top|summary", "Summary", c.summary, { rows: 3 })}${c.sections.map(sec).join("")}`;
  return `<div class="row-between"><h2>${esc(doc.title)}</h2><span class="meta">${esc(doc.kind)} · <code>${esc(doc.id)}</code> · file rev ${doc.rev}${doc.working.edited_by ? ` · last edit by ${esc(doc.working.edited_by)}` : ""}</span></div>
    ${doc.kind === "master" ? '<p class="banner warn">You are editing the one master résumé. Every job without an assigned résumé resolves to it. Commit creates a new master revision; earlier revisions stay immutable.</p>' : ""}
    ${doc.kind === "library" ? '<p class="meta">Saved résumé imported from the original files (unassigned). Edits stay in this document only; to tailor it for a job, assign it or branch a draft from it.</p>' : ""}
    <div class="row"><label class="meta">Title <input data-doc-title value="${esc(doc.title)}" size="40"></label><button type="button" data-save-title>Rename</button>
      <button type="button" data-branch-from="${esc(doc.id)}">Branch a new draft from this</button>${doc.kind !== "master" ? `<button type="button" data-archive>${doc.status === "archived" ? "Unarchive" : "Archive"}</button>` : ""}</div>
    ${doc.base?.doc === "master" && S.docs.get("master") && doc.base.revision !== S.docs.get("master").head_revision ? `<div class="banner warn">The master has changed since this draft was branched (<code>${esc(doc.base.revision)}</code> → <code>${esc(S.docs.get("master").head_revision)}</code>). Nothing is merged automatically.
      <div class="row"><button type="button" data-cmp-master="base">What changed in the master</button><button type="button" data-cmp-master="draft">Compare this draft with the new master</button></div></div>` : ""}
    ${fieldHtml("top|name", "Name", c.name, { multiline: false })}
    ${fieldHtml("top|headline", "Headline / intro line", c.headline, { multiline: false })}
    <div class="row">${c.contact.map((x, i) => `<span style="flex:1;min-width:150px">${fieldHtml(`contact|${i}`, "Contact " + (i + 1), x.text, { multiline: false })}</span>`).join("")}</div>
    ${fieldHtml("top|summary", "Summary", c.summary, { rows: 3 })}
    ${c.sections.map(sec).join("")}${editable ? "" : ""}`;
}
function docListHtml() {
  const docs = [...S.docs.values()];
  const mh = S.docs.get("master")?.head_revision;
  const pend = (d) => [...S.proposals.values()].filter(p => p.doc === d.id && p.status === "pending").length;
  const btn = (d) => `<button type="button" data-open-doc="${esc(d.id)}" aria-pressed="${d.id === UI.doc}">${esc(d.title)}<br><span class="meta">${esc(d.head_revision)}${d.working.content_sha256 !== d.head_sha256 ? " · uncommitted edits" : ""}${(d.targets || []).length ? " · " + d.targets.length + " job" : ""}${d.base?.doc === "master" && d.base.revision !== mh ? ' · <span class="stale">master changed</span>' : ""}${pend(d) ? ` · <span class="stale">${pend(d)} proposal(s)</span>` : ""}</span></button>`;
  const live = docs.filter(d => d.status !== "archived"), archived = docs.filter(d => d.status === "archived");
  const master = live.filter(d => d.kind === "master"), drafts = live.filter(d => d.kind === "draft"), lib = live.filter(d => d.kind === "library");
  return `<h4>Master (exactly one)</h4>${master.map(btn).join("")}
    <h4>Drafts (${drafts.length})</h4>${drafts.map(btn).join("") || '<p class="meta">None. Start one from a job or branch from any résumé.</p>'}
    <button type="button" data-new-draft>+ New draft from master</button>
    <h4>Saved library (${lib.length}, unassigned)</h4>${lib.map(btn).join("")}
    ${archived.length ? `<details><summary class="meta">Archived (${archived.length})</summary>${archived.map(btn).join("")}</details>` : ""}
    <h4>Reference</h4>${S.docs.get("master")?.origin?.reference?.file ? `<a href="/files/resumes/master/${esc(S.docs.get("master").origin.reference.file)}" target="_blank">Original reference PDF</a><br>` : ""}
    <a href="/files/context/BRIEFING.md" target="_blank">Tailoring brief</a> · <a href="/files/context/EVIDENCE.md" target="_blank">Evidence</a>`;
}
function previewHtml(doc) {
  const p = UI.preview && UI.previewFor === doc.id ? UI.preview : null;
  const stale = p && p.content_sha256 !== doc.working.content_sha256 && p.working;
  return `<div class="row-between"><h3>Rendered preview</h3><span class="meta">WordCraft</span></div>
    <div class="row"><button type="button" class="primary" data-render="${esc(doc.id)}@working">Render working copy</button><button type="button" data-render="${esc(doc.head_revision)}">Render ${esc(doc.head_revision)}</button></div>
    ${p ? `<p class="meta">${esc(p.label || p.ref)} · content <code>${esc(p.content_sha256.slice(0, 12))}</code> · ${p.page_count} page${p.page_count > 1 ? "s" : ""} ${p.one_page ? '<span class="pill ok">one page</span>' : '<span class="pill warn">over one page</span>'}${stale ? ' <span class="pill warn">working copy changed since this render</span>' : ""}</p>
      ${p.files.pages.map(pg => `<img class="preview-img" alt="Page ${pg.page}" src="/files/${esc(p.dir)}/${esc(pg.file)}">`).join("")}
      ${p.apply ? `<div class="row"><button type="button" class="primary" data-apply-preview>Apply this change</button><button type="button" data-discard-preview>Discard</button></div>` : ""}
      ${p.proposal ? `<div class="row"><button type="button" class="primary" data-prop="accept" data-id="${esc(p.proposal)}">Accept proposal</button><button type="button" data-prop="reject" data-id="${esc(p.proposal)}" class="danger">Reject</button><button type="button" data-discard-preview>Close preview</button></div>` : ""}
      ${p.lint?.length ? `<div class="lint">${p.lint.map(i => "⚠ " + esc(i.message)).join("<br>")}</div>` : ""}
      <p class="meta"><a href="/files/${esc(p.dir)}/resume.pdf" target="_blank">Open PDF</a> · <a href="/files/${esc(p.dir)}/resume.docx?download=preview.docx">DOCX</a></p>` : '<p class="meta">Render to see the actual page as exported.</p>'}`;
}
function revisionsHtml(doc) {
  const revs = [...S.revisions.values()].filter(r => r.doc === doc.id).sort((a, b) => b.n - a.n);
  const dirty = doc.working.content_sha256 !== doc.head_sha256;
  const jobs = [...new Set([...(doc.targets || []), ...[...S.jobState.values()].filter(s => s.assigned_doc === doc.id).map(s => s.id)])];
  const exportsFor = [...S.exports.values()].filter(x => x.doc === doc.id);
  const uses = [...S.usage.values()].filter(u => u.doc === doc.id);
  const refs = [...S.docs.values()].flatMap(d => [`${d.id}@working`, ...[...S.revisions.values()].filter(r => r.doc === d.id).map(r => r.id)]);
  return `<h3>Revisions</h3>
    <div class="row"><input data-key="commit-msg" data-commit-msg placeholder="Revision message" style="flex:1" value="${esc(UI.pending.get("commit-msg")?.value || "")}"><button type="button" class="primary" data-commit ${dirty ? "" : "disabled"}>Commit working copy</button>
      <button type="button" data-reset ${dirty ? "" : "disabled"}>Discard working edits</button></div>
    <div class="row"><select data-cmp-a>${refs.map(r => `<option${r === (doc.base?.revision || doc.head_revision) ? " selected" : ""}>${esc(r)}</option>`).join("")}</select> vs <select data-cmp-b>${refs.map(r => `<option${r === doc.id + "@working" ? " selected" : ""}>${esc(r)}</option>`).join("")}</select><button type="button" data-compare>Compare</button></div>
    ${revs.map(r => `<div class="rev${r.n === doc.head ? " head" : ""}"><code>${esc(r.id)}</code> ${esc(r.message)} <span class="meta">· ${esc(r.author)} · ${new Date(r.created_at).toLocaleString("en-AU")} · <code>${esc(r.content_sha256.slice(0, 10))}</code></span>
      <div class="row"><button type="button" data-render="${esc(r.id)}">Preview</button><button type="button" data-restore="${esc(r.id)}">Restore to working</button><button type="button" data-export="${esc(r.id)}">Export PDF+DOCX</button>
      <select data-use-job="${esc(r.id)}"><option value="">Mark used for job…</option>${jobs.map(j => `<option value="${esc(j)}">${esc(S.jobs.get(j)?.employer || "")} – ${esc(S.jobs.get(j)?.title || j)}</option>`).join("")}<option value="*">Other job id…</option></select>
      <button type="button" data-review="${esc(r.id)}">Review…</button></div>
      ${[...S.notes.values()].filter(n => n.target?.type === "revision" && n.target.id === r.id).map(n => `<div class="note ${esc(n.kind)}"><span class="who">${esc(n.author)} · ${esc(n.verdict || n.kind)}</span> ${esc(n.body)}</div>`).join("")}</div>`).join("")}
    ${exportsFor.length ? `<h4>Exports</h4>${exportsFor.map(x => `<div class="meta"><code>${esc(x.id)}</code> of <code>${esc(x.ref)}</code>: ${x.files.map(f => `<a href="/files/exports/${esc(x.id)}/${esc(f.file)}">${esc(f.format.toUpperCase())}</a> <code>${esc(f.sha256.slice(0, 10))}</code>`).join(" · ")}</div>`).join("")}` : ""}
    ${uses.length ? `<h4>Used for</h4>${uses.map(u => `<div class="meta"><code>${esc(u.revision)}</code> → ${esc(u.employer)} – ${esc(u.job_title)} · PDF <code>${esc(u.pdf_sha256.slice(0, 10))}</code> · JD <code>${esc(u.job_description_sha256.slice(0, 10))}</code></div>`).join("")}` : ""}`;
}
function proposalsHtml(doc) {
  const ps = [...S.proposals.values()].filter(p => p.doc === doc.id).sort((a, b) => b.created_at.localeCompare(a.created_at));
  if (!ps.length) return "";
  const pend = ps.filter(p => p.status === "pending"), done = ps.filter(p => p.status !== "pending");
  const card = (p) => `<div class="variant"><div class="row-between"><b>${esc(p.message || "(no message)")}</b><span class="meta">${esc(p.author)} · ${new Date(p.created_at).toLocaleString("en-AU")}</span></div>
    <div class="meta"><code>${esc(p.id)}</code> · ${p.ops.length} change(s)${p.action ? ` · for <code>${esc(p.action)}</code>` : ""}${p.status !== "pending" ? ` · <b>${esc(p.status)}</b> by ${esc(p.decided_by)}${p.reason ? ": " + esc(p.reason) : ""}` : ""}</div>
    ${p.status === "pending" ? `<div class="row"><button type="button" data-prop="preview" data-id="${esc(p.id)}">Preview diff + page</button><button type="button" class="primary" data-prop="accept" data-id="${esc(p.id)}">Accept</button><button type="button" data-prop="accept-commit" data-id="${esc(p.id)}">Accept &amp; commit</button><button type="button" class="danger" data-prop="reject" data-id="${esc(p.id)}">Reject</button></div>` : ""}</div>`;
  return `<h3>Proposals (${pend.length} pending)</h3>${pend.map(card).join("")}${done.length ? `<details><summary class="meta">${done.length} decided</summary>${done.map(card).join("")}</details>` : ""}`;
}
const LANE_LABEL = { "applied-ai": "Applied AI", "backend-api": "Backend/API", platform: "Platform", product: "Product", "tech-lead": "Tech lead", "developer-tools": "Developer tools" };
const rankOf = (v) => v.ranking?.rank ?? 999;
function rankBadge(v) {
  if (!v.ranking) return '<span class="pill">unranked</span>';
  const r = v.ranking;
  return `<span class="pill rank ${esc(r.band)}" title="${esc(r.assessment || "")}">#${r.rank} · ${esc(r.band)}</span>${(r.role_tags || []).map(t => `<span class="pill">${esc(t)}</span>`).join("")}${r.ranked_wording_matches === false ? '<span class="pill warn" title="The ranked wording differs from the current text">wording changed since ranking</span>' : ""}`;
}
/** Which role types a posting reads as (from its title and text). Used to prefer bullets ranked for those roles. */
function jobLanes(d) {
  const t = ((d.normalized?.title || "") + " ").toLowerCase(), all = (t + " " + (d.description || "")).toLowerCase();
  const lanes = new Set();
  if (/\b(ai|ml|llm|genai|agent|agentic|machine learning|applied ai|rag)\b/.test(t) || (all.match(/\b(llm|agents?|agentic|rag|evals?|genai|generative)\b/g) || []).length >= 4) lanes.add("applied-ai");
  if (/back[- ]?end|api|java|kotlin|go\b|python|distributed|integration/.test(t) || /\b(apis?|microservices|distributed systems|kafka)\b/.test(all)) lanes.add("backend-api");
  if (/platform|infrastructure|sre|devops|cloud|reliability/.test(t) || (all.match(/\b(kubernetes|terraform|infrastructure|platform|ci\/cd)\b/g) || []).length >= 3) lanes.add("platform");
  if (/developer (productivity|experience|tools)|tooling|dx\b|enablement/.test(all)) lanes.add("developer-tools");
  if (/\b(lead|staff|principal|head|manager)\b/.test(t)) lanes.add("tech-lead");
  if (/product|full[- ]?stack|front[- ]?end/.test(t)) lanes.add("product");
  return [...lanes];
}
const STOP = new Set("the and for with you our are will that this from your have has work team role into across using about their they who can able not but all any also its use new more what such years year".split(" "));
const toks = (t) => new Set((String(t).toLowerCase().match(/[a-z][a-z0-9+#.]{2,}/g) || []).map(w => w.replace(/\.$/, "")).filter(w => !STOP.has(w)));
function suggestionsFor(doc, jobId) {
  const d = UI.detail.get(jobId); if (!d) return [];
  const jt = toks([d.description, d.normalized?.title, JSON.stringify(d.raw?.requirements || ""), JSON.stringify(d.raw?.responsibilities || "")].join(" "));
  const used = new Set(); const bulletsByAch = new Map();
  for (const s of doc.working.content.sections) for (const e of s.entries || []) for (const b of [...e.bullets, ...(e.roles || []).flatMap(r => r.bullets)]) { if (b.variant) used.add(b.variant); if (b.achievement) bulletsByAch.set(b.achievement, b); }
  const preset = [...S.presets.values()].find(p => (p.posting_ids || []).includes(jobId));
  const lanes = jobLanes(d);
  return [...S.variants.values()].filter(v => v.status !== "retired" && !used.has(v.id)).map(v => {
    const vt = toks(v.text); const hits = [...vt].filter(w => jt.has(w));
    const fits = (v.ranking?.role_lanes || []).filter(l => lanes.includes(l));
    const rankScore = v.ranking ? (v.ranking.of + 1 - v.ranking.rank) / v.ranking.of : 0;   // 1 for #1 … ~0 for last
    // reviewed rank dominates; shared words with the posting and role fit refine it
    const overlap = Math.min(1.5, hits.length / Math.sqrt(vt.size || 1));
    const score = 3 * rankScore + overlap + (fits.length ? 1 : 0) + (preset?.priority_variants.includes(v.id) ? 0.5 : 0);
    return { v, hits, fits, score, preset: Boolean(preset?.priority_variants.includes(v.id)), bullet: bulletsByAch.get(v.experience + "/" + v.achievement) };
  }).filter(x => x.hits.length >= 2 || x.preset || x.fits.length).sort((a, b) => b.score - a.score).slice(0, 10);
}
function jobContextHtml(doc, jobId) {
  const d = UI.detail.get(jobId); if (!d) return '<p class="meta">Loading job…</p>';
  const list = (label, v) => { const arr = Array.isArray(v) ? v : typeof v === "string" && v && v !== "None" ? [v] : []; return arr.length ? `<h4>${esc(label)}</h4><ul>${arr.slice(0, 12).map(x => `<li>${esc(typeof x === "string" ? x : JSON.stringify(x))}</li>`).join("")}</ul>` : ""; };
  const raw = d.raw || {};
  const preset = [...S.presets.values()].find(p => (p.posting_ids || []).includes(jobId));
  const open = UI.suggestFor === jobId;
  return `${list("Requirements", raw.requirements)}${list("Responsibilities", raw.responsibilities)}${list("Preferred", raw.preferred_qualifications || raw.preferred)}
    ${preset ? `<p class="meta">A reference preset mentions this posting (<b>${esc(preset.target)}</b>): ${esc(preset.priority_variants.join(", "))}. It is not applied automatically.</p>` : ""}
    <p class="meta">Reads as: ${jobLanes(d).map(l => `<span class="pill">${esc(LANE_LABEL[l])}</span>`).join(" ") || "no clear role type"}</p>
    <button type="button" data-suggest="${esc(jobId)}">${open ? "Hide" : "Suggest"} library variants for this job</button>
    ${open ? chooserHtml(chState("sugg:" + jobId, { host: "sugg", doc: doc.id, bid: null, job: jobId })) : ""}`;
}
function suggestionOps(doc, vid) {
  const v = S.variants.get(vid);
  let target = null;
  for (const s of doc.working.content.sections) for (const e of s.entries || []) for (const b of [...e.bullets, ...(e.roles || []).flatMap(r => r.bullets)]) if (b.achievement === v.experience + "/" + v.achievement) target = b;
  if (target) return [{ op: "setBullet", bullet: target.id, text: v.text, expect: target.text, variant: v.id, achievement: v.experience + "/" + v.achievement }];
  const exp = S.experiences.get(v.experience);
  const key = (exp?.organisation_or_project || "").toLowerCase().split(" ")[0];
  for (const s of doc.working.content.sections) for (const e of s.entries || []) {
    if (!key || !e.org.toLowerCase().startsWith(key)) continue;
    const role = (e.roles || []).find(r => exp.title && r.title.toLowerCase() === exp.title.toLowerCase());
    return [{ op: "insertBullet", parent: role ? role.id : e.id, text: v.text, variant: v.id, achievement: v.experience + "/" + v.achievement }];
  }
  throw new Error("No matching entry in this résumé for " + v.experience);
}
async function proposalAction(btn) {
  const doc = curDoc(), id = btn.dataset.id, kind = btn.dataset.prop;
  if (kind === "preview") {
    toast("Rendering the proposal…");
    const r = await api("GET", `/api/docs/${doc.id}/proposals/${id}/preview?render=1`);
    if (r.conflict) return modal(`<h3>This proposal no longer applies cleanly</h3><p>${esc(r.conflict.message)}</p><p class="meta">The draft changed after the agent wrote it. Reject it with a note, or ask the agent to resubmit.</p>`);
    UI.preview = { ...r.render, ref: "proposal", label: `Proposal ${id} (not applied)`, working: false, lint: r.lint, proposal: id }; UI.previewFor = doc.id; scheduleRender(["doc"]);
    return modal(`<p class="meta">${r.stale ? "The draft changed since this proposal was made; every change still applies cleanly." : "Proposed against the current working copy."}</p>${diffHtml({ a: { ref: doc.id + "@working" }, b: { ref: id }, ...r.diff })}`);
  }
  if (kind === "reject") {
    const v = await ask({ title: "Reject proposal", fields: [{ name: "reason", label: "Reason (the agent sees this)", type: "textarea", rows: 3 }], ok: "Reject", danger: true }); if (!v) return;
    await api("POST", `/api/docs/${doc.id}/proposals/${id}/decide`, { decision: "reject", reason: v.reason }); return toast("Rejected");
  }
  try {
    const r = await api("POST", `/api/docs/${doc.id}/proposals/${id}/decide`, { decision: "accept", commit: kind === "accept-commit" });
    if (UI.preview?.proposal === id) UI.preview = null;
    toast(kind === "accept-commit" ? "Accepted and committed " + (r.proposal.committed || "") : "Accepted into the working copy");
  } catch (e) {
    if (e.code !== "conflict") throw e;
    modal(`<h3>Cannot apply</h3><p>${esc(e.message)}</p><p class="meta">Part of the draft this proposal edits has changed since. Nothing was applied.</p>`);
  }
}
function docNotesHtml(doc) {
  const jobs = doc.targets || [];
  return `${proposalsHtml(doc)}${jobs.map(id => S.jobs.get(id) ? `<details${UI.suggestFor === id ? " open" : ""}><summary>Job context: ${esc(S.jobs.get(id).employer)} – ${esc(S.jobs.get(id).title)}</summary>${jobContextHtml(doc, id)}</details>` : "").join("")}${jobs.map(id => { const j = S.jobs.get(id); return j ? `<details><summary>Target job: ${esc(j.employer)} – ${esc(j.title)}</summary><div data-job-evidence="${esc(id)}">${UI.detail.get(id) ? `<div class="desc">${esc(UI.detail.get(id).description)}</div>` : '<p class="meta">Loading…</p>'}</div>${notesHtml({ type: "job", id }, { title: "Job notes" })}</details>` : ""; }).join("")}
    ${doc.base ? `<p class="meta">Branched from <code>${esc(doc.base.revision)}</code>. ${esc(doc.generation?.note || "")}</p>` : ""}
    ${doc.origin?.docx ? `<p class="meta">Original files: <a href="/files/resumes/${esc(doc.id)}/originals/${esc(doc.origin.docx.archived.split("/").pop())}">DOCX</a> <code>${esc(doc.origin.docx.sha256.slice(0, 10))}</code>${doc.origin.pdf ? ` · <a target="_blank" href="/files/resumes/${esc(doc.id)}/originals/${esc(doc.origin.pdf.archived.split("/").pop())}">PDF</a> <code>${esc(doc.origin.pdf.sha256.slice(0, 10))}</code>` : ""} · from <code>${esc(doc.origin.docx.original_path)}</code></p>` : ""}
    ${notesHtml({ type: "doc", id: doc.id }, { title: "Document notes & reviews" })}
    ${[...S.actions.values()].filter(a => a.inputs?.doc === doc.id || (a.inputs?.job && jobs.includes(a.inputs.job))).map(a => `<p class="meta">Agent request <code>${esc(a.id)}</code>: <b>${esc(a.state)}</b>${a.claim ? " by " + esc(a.claim.agent) : ""}</p>`).join("")}
    ${jobs.length ? `<button type="button" data-tailor-doc-req="${esc(doc.id)}">Request agent tailoring of this draft</button>` : ""}`;
}
function renderResumes() {
  const doc = curDoc();
  if (!doc) { $("#editor").innerHTML = '<p class="meta">Loading…</p>'; return; }
  if (UI.doc !== doc.id) UI.doc = doc.id;
  const root = $("#view-resumes");
  const st = capture(root);
  reconcilePending(doc);
  $("#doc-list").innerHTML = docListHtml();
  $("#editor").innerHTML = editorHtml(doc);
  $("#preview-panel").innerHTML = previewHtml(doc);
  $("#revision-panel").innerHTML = revisionsHtml(doc);
  $("#doc-notes-panel").innerHTML = docNotesHtml(doc);
  const conflicts = [...UI.conflicts.keys()].filter(k => UI.pending.get(k)?.doc === doc.id);
  $("#doc-banner").innerHTML = conflicts.length ? `<div class="banner bad">${conflicts.length} of your unsaved edit${conflicts.length > 1 ? "s" : ""} conflict${conflicts.length > 1 ? "" : "s"} with a change made elsewhere. Your text is kept; choose per field.</div>` : [...UI.pending.values()].some(p => p.doc === doc.id) ? '<div class="banner warn">Saving…</div>' : "";
  restore(root, st);
  for (const id of doc.targets || []) if (!UI.detail.has(id)) api("GET", "/api/jobs/" + encodeURIComponent(id)).then(d => { UI.detail.set(id, d); renderResumes(); }).catch(() => {});
  ensureLint(doc, renderResumes);
}
/** Reconcile unsaved field edits against the file's current values (live updates from anywhere). */
function reconcilePending(doc) {
  for (const [key, p] of UI.pending) {
    if (!/^(top|entry|role|row|bullet|contact)\|/.test(key) || p.doc !== doc.id) continue;
    const theirs = valueFor(doc.working.content, key);
    if (theirs === undefined) { UI.conflicts.set(key, { theirs: "(deleted)", by: doc.working.edited_by }); continue; }
    if (theirs === p.value) { UI.pending.delete(key); UI.conflicts.delete(key); continue; }
    if (theirs !== p.expect && !p.inflight) UI.conflicts.set(key, { theirs, by: doc.working.edited_by });
  }
}
function ensureLint(doc, rerender) {
  if (lintCache.sha === doc.working.content_sha256 || lintCache.loading === doc.working.content_sha256) return;
  lintCache.loading = doc.working.content_sha256;
  api("GET", "/api/lint/" + encodeURIComponent(doc.id + "@working")).then(issues => { lintCache = { sha: doc.working.content_sha256, issues }; rerender(); }).catch(() => { lintCache.loading = false; });
}
// autosave: debounce per field; ops carry `expect` = server value when the edit began
const saveTimers = new Map();
function onFieldInput(el) {
  const key = el.dataset.field, doc = curDoc();
  const prev = UI.pending.get(key);
  const expect = prev ? prev.expect : valueFor(doc.working.content, key);
  UI.pending.set(key, { doc: doc.id, value: el.value, expect, inflight: false });
  el.closest(".field").classList.add("dirty");
  if (UI.conflicts.has(key)) return; // wait for the user's decision
  clearTimeout(saveTimers.get(key));
  saveTimers.set(key, setTimeout(() => flush(key), 700));
}
async function flush(key) {
  const p = UI.pending.get(key); if (!p || p.inflight || UI.conflicts.has(key)) return;
  p.inflight = true;
  const sent = p.value;
  try {
    const r = await api("POST", `/api/docs/${p.doc}/patch`, { ops: [opFor(key, sent, p.expect)] });
    S.docs.set(r.doc.id, r.doc);
    const now = UI.pending.get(key);
    if (now && now.value === sent) UI.pending.delete(key); else if (now) { now.expect = sent; now.inflight = false; setTimeout(() => flush(key), 50); }
  } catch (e) {
    p.inflight = false;
    if (e.code === "conflict") { const d = await api("GET", "/api/docs/" + p.doc); S.docs.set(d.id, d); UI.conflicts.set(key, { theirs: valueFor(d.working.content, key) ?? "(deleted)", by: d.working.edited_by }); }
    else toast(e.message, true);
  }
  scheduleRender(["doc"]);
}
async function structural(ops, msg) {
  const doc = curDoc();
  try {
    const r = await api("POST", `/api/docs/${doc.id}/patch`, { ops });
    S.docs.set(r.doc.id, r.doc); scheduleRender(["doc"]); if (msg) toast(msg);
    return r;
  } catch (e) {
    if (e.code !== "conflict") throw e;
    const fresh = await api("GET", "/api/docs/" + doc.id); S.docs.set(fresh.id, fresh); scheduleRender(["doc"]);
    const cur = e.details?.current;
    const again = await ask({ title: "Changed elsewhere", text: `${esc(e.message)}${cur !== undefined ? `<br>Current value: <q>${esc(typeof cur === "string" ? cur : JSON.stringify(cur))}</q>` : ""}<br>The draft has been reloaded. Apply your change to the reloaded version?`, ok: "Reapply on reloaded draft" });
    if (!again) return { created_ids: [] };
    const reops = ops.map(o => { const c = { ...o }; delete c.expect; return c; });
    const r = await api("POST", `/api/docs/${doc.id}/patch`, { ops: reops });
    S.docs.set(r.doc.id, r.doc); scheduleRender(["doc"]); toast("Reapplied");
    return r;
  }
}
async function showRender(ref, label, extra = {}) {
  const doc = curDoc();
  toast("Rendering with WordCraft…");
  const r = await api("POST", "/api/render", { ref });
  UI.preview = { ...r, label, ...extra }; UI.previewFor = doc.id; scheduleRender(["doc"]);
}
/** In-page dialog (replaces prompt/confirm). Resolves to field values, or null when cancelled. */
function ask({ title, text = "", fields = [], ok = "OK", danger = false }) {
  return new Promise((resolve) => {
    const dlg = $("#ask");
    const field = (f) => {
      const id = "ask-" + f.name;
      if (f.type === "textarea") return `<label class="stack" for="${id}">${esc(f.label)}<textarea id="${id}" name="${esc(f.name)}" rows="${f.rows || 4}">${esc(f.value || "")}</textarea></label>`;
      if (f.type === "select") return `<label class="stack" for="${id}">${esc(f.label)}<select id="${id}" name="${esc(f.name)}">${f.options.map(o => { const v = o.value ?? o; return `<option value="${esc(v)}"${v === f.value ? " selected" : ""}>${esc(o.label ?? o)}</option>`; }).join("")}</select></label>`;
      if (f.type === "checkbox") return `<label class="inline" for="${id}"><input type="checkbox" id="${id}" name="${esc(f.name)}"${f.value ? " checked" : ""}> ${esc(f.label)}</label>`;
      if (f.type === "file") return `<label class="stack" for="${id}">${esc(f.label)}<input type="file" id="${id}" name="${esc(f.name)}" accept="${esc(f.accept || "")}"></label>`;
      return `<label class="stack" for="${id}">${esc(f.label)}<input id="${id}" name="${esc(f.name)}" value="${esc(f.value || "")}" placeholder="${esc(f.placeholder || "")}"></label>`;
    };
    dlg.innerHTML = `<form method="dialog" class="stack"><h3>${esc(title)}</h3>${text ? `<div class="meta">${text}</div>` : ""}${fields.map(field).join("")}
      <div class="ask-buttons"><button value="ok" data-ask="ok" class="${danger ? "danger" : "primary"}">${esc(ok)}</button><button value="cancel" data-ask="cancel" formnovalidate>Cancel</button></div></form>`;
    let settled = false;
    const finish = (val) => { if (settled) return; settled = true; if (dlg.open) dlg.close(); resolve(val); };
    const form = dlg.querySelector("form");
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (e.submitter?.value !== "ok") return finish(null);
      const out = {};
      for (const f of fields) { const el = dlg.querySelector(`[name="${CSS.escape(f.name)}"]`); out[f.name] = f.type === "checkbox" ? el.checked : f.type === "file" ? el.files[0] || null : el.value; }
      finish(out);
    });
    dlg.oncancel = (e) => { e.preventDefault(); finish(null); };
    dlg.onclose = () => finish(null);
    dlg.showModal();
    (dlg.querySelector("textarea,input:not([type=checkbox]),select") || dlg.querySelector("[data-ask=ok]"))?.focus();
  });
}
window.__ask = ask;
function modal(html) { $("#modal-body").innerHTML = html; $("#modal").showModal(); }
function diffHtml(d) {
  return `<h3>${esc(d.a.ref)} → ${esc(d.b.ref)}</h3><p class="meta">${d.summary.changed} changed · ${d.summary.added} added · ${d.summary.removed} removed</p>
    <table class="diff"><tr><th>${esc(d.a.ref)}</th><th>${esc(d.b.ref)}</th></tr>${d.rows.map(r => `<tr class="${r.status}"><td>${esc(r.a ?? "")}</td><td>${esc(r.b ?? "")}</td></tr>`).join("")}</table>`;
}
function swapPicker(bulletId) {
  const doc = curDoc(); const f = findBullet(doc.working.content, bulletId); if (!f) return;
  // rank for the job this résumé is for: the selected application, else the draft's target or assigned job
  const job = (UI.tab === "applications" ? appSel()?.j.id : null) || (doc.targets || []).find(id => S.jobs.has(id)) || [...S.jobState.values()].find(s => s.assigned_doc === doc.id)?.id || null;
  const st = chState("modal", { host: "modal", doc: doc.id, bid: bulletId, job });
  st.q = ""; st.sel = 0; st.open = null; st.all = false;
  const j = job && S.jobs.get(job);
  $("#modal-body").onclick = null;
  modal(`<h3>Replace bullet</h3><p class="meta">${j ? `Ranked for <b>${esc(j.employer)} – ${esc(j.title)}</b> by the requirements each option answers, then your rank.` : "No target job for this résumé, so options are ordered by your rank."}</p>${chooserHtml(st)}`);
  setTimeout(() => $("#modal-body [data-ch-q]")?.focus(), 0);
}
function setupResumes(root = $("#view-resumes")) {
  root.addEventListener("input", (e) => {
    if (e.target.dataset.field) onFieldInput(e.target);
    if (e.target.dataset.noteDraft) UI.pending.set("note:" + e.target.dataset.noteDraft, e.target.value);
    if (e.target.dataset.commitMsg !== undefined) UI.pending.set("commit-msg", { value: e.target.value });
  });
  root.addEventListener("focusout", (e) => { const k = e.target.dataset?.field; if (k && UI.pending.has(k)) { clearTimeout(saveTimers.get(k)); flush(k); } });
  root.addEventListener("change", guard(async (e) => {
    const u = e.target.closest("[data-use-job]");
    if (u && u.value) {
      const ref = u.dataset.useJob; const preset = u.value; u.value = "";
      const v = await ask({ title: `Mark ${ref} as used`, text: "Records the exact revision, PDF/DOCX hashes and the job description hash. Nothing is sent anywhere.",
        fields: [{ name: "job", label: "Job id", value: preset === "*" ? "" : preset, placeholder: "e.g. seek-12345678" }, { name: "note", label: "Note (optional)" }, { name: "setStatus", label: "Also set the job's status to “used”", type: "checkbox", value: false }], ok: "Record use" });
      if (!v || !v.job.trim()) return;
      const r = await api("POST", "/api/usage", { job: v.job.trim(), ref, note: v.note, setStatus: v.setStatus });
      toast(`Recorded ${r.revision} as used for ${r.employer} (PDF ${r.pdf_sha256.slice(0, 10)}). Nothing was submitted.`);
    }
  }));
  root.addEventListener("click", guard(async (e) => {
    const t = e.target, doc = curDoc();
    const q = (sel) => t.closest(sel);
    if (q("[data-open-doc]")) { e.preventDefault(); return openDoc(q("[data-open-doc]").dataset.openDoc); }
    if (q("[data-new-draft]")) { const v = await ask({ title: "New draft from master", fields: [{ name: "title", label: "Title", value: "New draft" }], ok: "Create" }); if (!v) return; const d = await api("POST", "/api/docs", { from: "master", title: v.title }); S.docs.set(d.id, d); return openDoc(d.id); }
    if (q("[data-branch-from]")) { const v = await ask({ title: "Branch a new draft", text: `From <code>${esc(doc.head_revision)}</code>. The source stays unchanged.`, fields: [{ name: "title", label: "Title", value: "Draft from " + doc.title }], ok: "Create" }); if (!v) return; const d = await api("POST", "/api/docs", { from: doc.id, title: v.title }); S.docs.set(d.id, d); return openDoc(d.id); }
    if (q("[data-archive]")) { const r = await api("POST", `/api/docs/${doc.id}/meta`, { status: doc.status === "archived" ? (doc.kind === "library" ? "saved" : "draft") : "archived", expectRev: doc.rev }); S.docs.set(r.id, r); toast(r.status === "archived" ? "Archived (files and revisions are kept)" : "Restored from archive"); return scheduleRender(["doc"]); }
    if (q("[data-cmp-master]")) { const which = q("[data-cmp-master]").dataset.cmpMaster; const m = S.docs.get("master"); return modal(diffHtml(await api("GET", `/api/diff?a=${encodeURIComponent(which === "base" ? doc.base.revision : doc.id + "@working")}&b=${encodeURIComponent(m.head_revision)}`))); }
    if (q("[data-prop]")) return proposalAction(q("[data-prop]"));
    if (q("[data-suggest]")) { UI.suggestFor = UI.suggestFor === q("[data-suggest]").dataset.suggest ? null : q("[data-suggest]").dataset.suggest; return scheduleRender(["doc"]); }
    if (q("[data-save-title]")) { const r = await api("POST", `/api/docs/${doc.id}/meta`, { title: $("[data-doc-title]", root).value, expectRev: doc.rev }); S.docs.set(r.id, r); return scheduleRender(["doc"]); }
    if (q("[data-conflict]")) {
      const b = q("[data-conflict]"), key = b.dataset.ckey, mode = b.dataset.conflict, c = UI.conflicts.get(key), p = UI.pending.get(key);
      if (mode === "theirs") { UI.pending.delete(key); UI.conflicts.delete(key); return scheduleRender(["doc"]); }
      if (mode === "mine") { UI.conflicts.delete(key); p.expect = c.theirs === "(deleted)" ? undefined : c.theirs; if (c.theirs === "(deleted)") return toast("That item was deleted elsewhere; add a new bullet instead.", true); return flush(key); }
      return modal(diffHtml({ a: { ref: "theirs (file)" }, b: { ref: "mine (unsaved)" }, summary: { changed: 1, added: 0, removed: 0 }, rows: [{ status: "changed", a: c.theirs, b: p?.value }] }));
    }
    if (q("[data-move]")) { const b = q("[data-move]"); return structural([{ op: "moveBullet", bullet: b.dataset.move, delta: Number(b.dataset.delta) }]); }
    if (q("[data-move-entry]")) { const b = q("[data-move-entry]"); return structural([{ op: "moveEntry", entry: b.dataset.moveEntry, delta: Number(b.dataset.delta) }]); }
    if (q("[data-del]")) { const id = q("[data-del]").dataset.del; const f = findBullet(doc.working.content, id); if (!(await ask({ title: "Delete this bullet?", text: esc(f.b.text) + "<br>It stays in earlier revisions.", ok: "Delete", danger: true }))) return; return structural([{ op: "deleteBullet", bullet: id, expect: f.b.text }], "Bullet deleted (restore from any revision)"); }
    if (q("[data-add-bullet]")) { const r = await structural([{ op: "insertBullet", parent: q("[data-add-bullet]").dataset.addBullet, text: "New bullet — write it or pick from the library" }]); const id = r.created_ids[0]; setTimeout(() => $(`[data-key="${CSS.escape("bullet|" + id)}"]`, root)?.focus(), 80); return; }
    if (q("[data-swap]")) return swapPicker(q("[data-swap]").dataset.swap);
    if (q("[data-section-notes]")) { const id = q("[data-section-notes]").dataset.sectionNotes; UI.sectionNotes = UI.sectionNotes === id ? null : id; return scheduleRender(["doc"]); }
    if (q("[data-note-add]")) return addNoteFrom(q("[data-note-add]"));
    if (q("[data-note-resolve],[data-note-reply],[data-note-edit]")) { await noteAction(t); return; }
    if (q("[data-render]")) { const ref = q("[data-render]").dataset.render; return showRender(ref, ref.endsWith("@working") ? "Working copy" : ref); }
    if (q("[data-apply-preview]")) { const ops = UI.preview.apply; UI.preview = null; return structural(ops, "Applied"); }
    if (q("[data-discard-preview]")) { UI.preview = null; return scheduleRender(["doc"]); }
    if (q("[data-commit]")) {
      for (const k of [...UI.pending.keys()]) if (UI.pending.get(k).doc === doc.id) await flush(k);
      if ([...UI.conflicts.keys()].some(k => UI.pending.get(k)?.doc === doc.id)) return toast("Resolve conflicts before committing", true);
      const msg = $("[data-commit-msg]", root).value.trim() || "Edit";
      const r = await api("POST", `/api/docs/${doc.id}/commit`, { message: msg, expectRev: S.docs.get(doc.id).rev });
      UI.pending.delete("commit-msg"); S.docs.set(r.doc.id, r.doc); return toast(r.revision ? "Committed " + r.revision.id : "Nothing to commit");
    }
    if (q("[data-reset]")) { if (!(await ask({ title: "Discard uncommitted edits?", text: "The working copy returns to " + esc(doc.head_revision) + ".", ok: "Discard", danger: true }))) return; for (const k of [...UI.pending.keys()]) if (UI.pending.get(k).doc === doc.id) { UI.pending.delete(k); UI.conflicts.delete(k); } const r = await api("POST", `/api/docs/${doc.id}/reset`, {}); S.docs.set(r.id, r); return scheduleRender(["doc"]); }
    if (q("[data-restore]")) { const ref = q("[data-restore]").dataset.restore; if (!(await ask({ title: `Restore ${esc(ref)} to the working copy?`, text: "No revision is lost; commit afterwards to make it the head.", ok: "Restore" }))) return; const r = await api("POST", `/api/docs/${doc.id}/reset`, { revision: ref }); S.docs.set(r.id, r); return scheduleRender(["doc"]); }
    if (q("[data-compare]")) return modal(diffHtml(await api("GET", `/api/diff?a=${encodeURIComponent($("[data-cmp-a]", root).value)}&b=${encodeURIComponent($("[data-cmp-b]", root).value)}`)));
    if (q("[data-export]")) { const ref = q("[data-export]").dataset.export; toast("Exporting " + ref + "…"); const x = await api("POST", "/api/exports", { ref, formats: ["pdf", "docx"], jobs: doc.targets || [] }); return modal(`<h3>Exported ${esc(x.ref)}</h3><p class="meta">Content <code>${esc(x.content_sha256)}</code></p>${x.files.map(f => `<p><a href="/files/exports/${esc(x.id)}/${esc(f.file)}">${esc(f.file)}</a> <code>${esc(f.sha256)}</code></p>`).join("")}<p class="meta">${esc(x.note)}</p>`); }
    if (q("[data-review]")) {
      const ref = q("[data-review]").dataset.review;
      const v = await ask({ title: `Review ${ref}`, fields: [{ name: "verdict", label: "Verdict", type: "select", value: "approve", options: [{ value: "approve", label: "Approve" }, { value: "changes-requested", label: "Changes requested" }, { value: "comment", label: "Comment only" }] }, { name: "body", label: "Comment", type: "textarea", rows: 3 }], ok: "Record review" });
      if (!v) return;
      await api("POST", "/api/notes", { target: { type: "revision", id: ref }, kind: "review", verdict: v.verdict, body: v.body || v.verdict }); return toast("Review recorded");
    }
    if (q("[data-tailor-doc-req]")) { const v = await ask({ title: "Request agent tailoring", text: "The agent submits a proposal for you to preview and accept; it never edits the draft directly.", fields: [{ name: "instr", label: "Instructions", type: "textarea" }], ok: "Queue request" }); if (!v) return; const instr = v.instr; const a = await api("POST", "/api/tailoring-requests", { job: doc.targets[0], doc: doc.id, instructions: instr }); return toast("Queued " + a.id); }
  }));
}

// ======================= LIBRARY =======================
function renderLibrary() {
  const root = $("#library"); const st = capture(root);
  const exps = [...S.experiences.values()].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
  const presets = [...S.presets.values()];
  const F = UI.libFilter || (UI.libFilter = { q: "", lane: "", status: "", role: "", band: "", sort: "achievement" });
  const lanes = [...new Set([...S.variants.values()].map(v => v.target))].sort();
  const usage = new Map();
  for (const d of S.docs.values()) for (const sct of d.working.content.sections) for (const e of sct.entries || []) for (const b of [...e.bullets, ...(e.roles || []).flatMap(r => r.bullets)]) if (b.variant) { if (!usage.has(b.variant)) usage.set(b.variant, new Set()); usage.get(b.variant).add(d.id); }
  const show = (v) => (!F.lane || v.target === F.lane) && (!F.status || v.status === F.status) && (!F.q || (v.text + " " + v.id).toLowerCase().includes(F.q.toLowerCase())) &&
    (!F.role || (v.ranking?.role_lanes || []).includes(F.role)) && (!F.band || (F.band === "unranked" ? !v.ranking : v.ranking?.band === F.band));
  const rankedMeta = [...S.variants.values()].find(v => v.ranking)?.ranking;
  root.innerHTML = `<div class="panel lib-filter"><label>Search<input data-key="lib-q" data-libf="q" value="${esc(F.q)}"></label><label>Lane<select data-libf="lane"><option value="">All lanes</option>${lanes.map(l => `<option${l === F.lane ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
    <label>Role fit<select data-libf="role"><option value="">Any role</option>${Object.entries(LANE_LABEL).map(([k, l]) => `<option value="${k}"${k === F.role ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
    <label>Rank band<select data-libf="band"><option value="">Any band</option>${["lead", "supporting", "selective", "unranked"].map(x => `<option${x === F.band ? " selected" : ""}>${x}</option>`).join("")}</select></label>
    <label>View<select data-libf="sort"><option value="achievement"${F.sort === "achievement" ? " selected" : ""}>By role and achievement</option><option value="rank"${F.sort === "rank" ? " selected" : ""}>Ranked list</option></select></label>
    <label>Status<select data-libf="status"><option value="">Any status</option>${["curated", "proposed", "retired"].map(x => `<option${x === F.status ? " selected" : ""}>${x}</option>`).join("")}</select></label><span class="meta">${[...S.variants.values()].filter(show).length} of ${S.variants.size} variants shown${rankedMeta ? ` · ranking from <a href="/files/context/BULLET-RANKING.md" target="_blank">BULLET-RANKING.md</a>` : " · no ranking imported"}</span><button type="button" data-reimport-ranking>Re-import ranking</button></div>
  <div class="panel"><h2>Bullet library</h2><p class="meta">${esc(S.libraryMeta.meta?.usage || "")}</p>
    <p class="meta">${S.variants.size} variants · ${exps.reduce((n, e) => n + e.achievements.reduce((m, a) => m + (a.draft_wordings || []).length, 0), 0)} historical wordings · evidence: <a href="/files/context/EVIDENCE.md" target="_blank">EVIDENCE.md</a>, <a href="/files/context/claims.json" target="_blank">claims.json</a></p></div>
    ${F.sort === "rank" ? `<div class="panel"><h3>Ranked list</h3><table class="simple ranked"><tr><th>#</th><th>Bullet</th><th>Role</th><th>Fit</th><th>Status</th></tr>${[...S.variants.values()].filter(show).sort((a, b) => rankOf(a) - rankOf(b) || a.id.localeCompare(b.id)).map(v => `<tr data-ranked-row="${esc(v.id)}"><td><b>${v.ranking ? "#" + v.ranking.rank : "—"}</b><br><span class="meta">${esc(v.ranking?.band || "unranked")}</span></td><td>${esc(v.text)}<div class="meta">${esc(v.id)}${v.ranking?.assessment ? " · " + esc(v.ranking.assessment) : ""}</div></td><td>${esc(S.experiences.get(v.experience)?.organisation_or_project || v.experience)}</td><td>${(v.ranking?.role_tags || []).map(t => `<span class="pill">${esc(t)}</span>`).join(" ")}</td><td><span class="pill ${v.status === "curated" ? "ok" : "warn"}">${esc(v.status)}</span></td></tr>`).join("")}</table></div>` : exps.map(e => `<div class="panel"><h3>${esc(e.organisation_or_project)} · ${esc(e.title)} <span class="meta">${esc(e.dates)}</span></h3>
      ${e.achievements.map(a => `<h4>${esc(a.id)} <span class="meta">evidence: ${esc(a.evidence)}${a.evidence_status ? " · " + esc(a.evidence_status) : ""}</span></h4>
        ${[...S.variants.values()].filter(v => v.experience === e.id && v.achievement === a.id && show(v)).sort((x, y) => rankOf(x) - rankOf(y)).map(v => `<div class="variant ${esc(v.status)}">
          <div class="row">${rankBadge(v)}</div>
          ${fieldHtml(`variant|${v.id}`, `${v.id} · ${v.target} · rev ${v.rev}`, UI.pending.get(`variant|${v.id}`)?.value ?? v.text)}
          ${v.ranking?.assessment ? `<p class="meta assessment">${esc(v.ranking.assessment)}</p>` : ""}
          <div class="row"><span class="pill ${v.status === "curated" ? "ok" : "warn"}">${esc(v.status)}</span><span class="meta">${esc(v.provenance?.kind || "")}${v.provenance?.by ? " by " + esc(v.provenance.by) : ""}${(v.history || []).length ? ` · ${v.history.length} earlier wording(s)` : ""}${usage.has(v.id) ? ` · used in ${[...usage.get(v.id)].map(id => `<a href="#" data-open-doc="${esc(id)}">${esc(S.docs.get(id)?.title || id)}</a>`).join(", ")}` : " · not used in any working copy"}</span>
          <button type="button" data-vsave="${esc(v.id)}" data-rev="${v.rev}">Save text</button><select data-vstatus="${esc(v.id)}" data-rev="${v.rev}">${["curated", "proposed", "retired"].map(s => `<option${s === v.status ? " selected" : ""}>${s}</option>`).join("")}</select></div></div>`).join("")}
        <details><summary class="meta">${(a.draft_wordings || []).length} historical wordings</summary>${(a.draft_wordings || []).map(w => `<div class="variant">${esc(w.text)} <span class="meta">${esc((w.sources || []).map(s => s.document + " ¶" + s.paragraph).join(", "))}</span></div>`).join("")}</details>
        <details><summary class="meta">+ Add a variant for ${esc(a.id)}</summary><textarea rows="2" data-key="nv:${esc(e.id)}/${esc(a.id)}" data-newv="${esc(e.id)}/${esc(a.id)}"></textarea><div class="row"><input data-newv-target="${esc(e.id)}/${esc(a.id)}" placeholder="target lane e.g. backend-api"><button type="button" data-addv="${esc(e.id)}/${esc(a.id)}">Add (proposed)</button></div></details>`).join("")}</div>`).join("")}
    <div class="panel"><h3>Target presets (reference only, never auto-applied)</h3><table class="simple"><tr><th>Target</th><th>Posting ids</th><th>Priority variants</th></tr>${presets.map(p => `<tr><td>${esc(p.target)}</td><td>${p.posting_ids.map(id => `<code>${esc(id)}</code>`).join(" ")}</td><td>${esc(p.priority_variants.join(", "))}</td></tr>`).join("")}</table></div>`;
  restore(root, st);
}
function setupLibrary() {
  const root = $("#library");
  root.addEventListener("input", (e) => {
    const k = e.target.dataset.field; if (k) UI.pending.set(k, { value: e.target.value });
    if (e.target.dataset.libf === "q") { UI.libFilter.q = e.target.value; renderLibrary(); }
  });
  root.addEventListener("click", guard(async (e) => {
    if (e.target.closest("[data-open-doc]")) { e.preventDefault(); return openDoc(e.target.closest("[data-open-doc]").dataset.openDoc); }
    if (e.target.closest("[data-reimport-ranking]")) { const r = await api("POST", "/api/import/ranking"); return toast(`Ranking: ${r.updated} updated, ${r.unchanged} unchanged${r.unknown_variants.length ? ", unknown ids: " + r.unknown_variants.join(", ") : ""}${r.unranked_variants.length ? ", unranked: " + r.unranked_variants.length : ""}${r.wording_differs.length ? ", wording changed: " + r.wording_differs.length : ""}`); }
    const s = e.target.closest("[data-vsave]");
    if (s) {
      const id = s.dataset.vsave; const p = UI.pending.get("variant|" + id); if (!p) return toast("No changes");
      try { await api("POST", "/api/library/variants/" + id, { changes: { text: p.value }, expectRev: Number(s.dataset.rev) }); UI.pending.delete("variant|" + id); toast("Saved " + id); }
      catch (err) {
        if (err.code !== "conflict") throw err;
        const cur = err.details?.current || (await api("GET", "/api/library")).variants.find(v => v.id === id);
        const v = await ask({ title: `${id} was changed elsewhere`, text: `${diffHtml({ a: { ref: "theirs (rev " + cur.rev + ")" }, b: { ref: "mine (unsaved)" }, summary: { changed: 1, added: 0, removed: 0 }, rows: [{ status: "changed", a: cur.text, b: p.value }] })}`,
          fields: [{ name: "choice", label: "Resolve", type: "select", value: "mine", options: [{ value: "mine", label: "Save my text over theirs" }, { value: "theirs", label: "Discard mine, keep theirs" }] }], ok: "Apply" });
        if (!v) return;
        if (v.choice === "theirs") { UI.pending.delete("variant|" + id); renderLibrary(); return; }
        await api("POST", "/api/library/variants/" + id, { changes: { text: p.value }, expectRev: cur.rev }); UI.pending.delete("variant|" + id); toast("Saved " + id);
      }
      return;
    }
    const a = e.target.closest("[data-addv]");
    if (a) { const [experience, achievement] = a.dataset.addv.split("/"); const ta = $(`[data-newv="${CSS.escape(a.dataset.addv)}"]`); if (!ta.value.trim()) return toast("Write the variant first", true); const v = await api("POST", "/api/library/variants", { experience, achievement, text: ta.value, target: $(`[data-newv-target="${CSS.escape(a.dataset.addv)}"]`).value || "custom" }); ta.value = ""; toast("Added " + v.id); }
  }));
  root.addEventListener("change", guard(async (e) => { if (e.target.dataset.libf && e.target.dataset.libf !== "q") { UI.libFilter[e.target.dataset.libf] = e.target.value; return renderLibrary(); } const s = e.target.closest("[data-vstatus]"); if (s) await api("POST", "/api/library/variants/" + s.dataset.vstatus, { changes: { status: s.value }, expectRev: Number(s.dataset.rev) }); }));
}

// ======================= QUEUE =======================
function renderQueue() {
  const root = $("#queue"); const st = capture(root);
  const acts = [...S.actions.values()].sort((a, b) => a.priority - b.priority || a.created_at.localeCompare(b.created_at));
  const by = (s) => acts.filter(a => a.state === s);
  const card = (a) => `<div class="variant"><div class="row-between"><b>${esc(a.title)}</b><span class="meta"><code>${esc(a.id)}</code> · ${esc(a.type)} · p${a.priority}</span></div>
    <pre style="white-space:pre-wrap;font:inherit;font-size:12px;margin:4px 0">${esc(a.instructions)}</pre>
    <div class="meta">created by ${esc(a.created_by)} ${new Date(a.created_at).toLocaleString("en-AU")}${a.claim ? ` · claimed by <b>${esc(a.claim.agent)}</b> until ${new Date(a.claim.lease_until).toLocaleTimeString("en-AU")}` : ""}${a.completed_by ? ` · completed by ${esc(a.completed_by)}` : ""}</div>
    ${a.result ? `<details><summary class="meta">Result</summary><pre style="white-space:pre-wrap;font-size:12px">${esc(JSON.stringify(a.result, null, 2))}</pre></details>` : ""}
    <div class="row">${a.state === "pending" ? `<button type="button" data-q="claim" data-id="${esc(a.id)}">Claim as ${esc(actor())}</button>` : ""}${a.state === "claimed" ? `<button type="button" data-q="complete" data-id="${esc(a.id)}">Complete</button><button type="button" data-q="release" data-id="${esc(a.id)}">Release</button>` : ""}
    ${["pending", "claimed"].includes(a.state) ? `<button type="button" class="danger" data-q="cancel" data-id="${esc(a.id)}">Cancel</button>` : `<button type="button" data-q="reopen" data-id="${esc(a.id)}">Reopen</button>`}
    ${a.inputs?.doc ? `<button type="button" data-open-doc="${esc(a.inputs.doc)}">Open draft</button>` : ""}</div></div>`;
  root.innerHTML = `<div class="panel"><h2>Agent queue</h2><p class="meta">File-backed actions in <code>data/actions/</code>. Agents use <code>node workbench/cli.ts actions claim-next --agent NAME</code>; claims are exclusive with a lease and idempotent for the same agent.</p>
    <div class="stack"><textarea rows="2" data-key="q:new" data-qnew placeholder="Instruction for agents (e.g. find more staff-level backend roles)">${esc(UI.pending.get("q:new") || "")}</textarea><div class="row"><select data-qtype><option value="instruction">Instruction</option><option value="discover-jobs">Discover / import jobs</option><option value="write-bullets">Write evidence-backed bullets</option></select><button type="button" data-qcreate>Queue</button></div></div></div>
    ${["pending", "claimed", "completed", "cancelled"].map(s => `<div class="panel"><h3>${s[0].toUpperCase() + s.slice(1)} (${by(s).length})</h3>${by(s).map(card).join("") || '<p class="meta">None</p>'}</div>`).join("")}`;
  restore(root, st);
}
function setupQueue() {
  const root = $("#queue");
  root.addEventListener("input", (e) => { if (e.target.dataset.qnew !== undefined) UI.pending.set("q:new", e.target.value); });
  root.addEventListener("click", guard(async (e) => {
    if (e.target.closest("[data-open-doc]")) return openDoc(e.target.closest("[data-open-doc]").dataset.openDoc);
    if (e.target.closest("[data-qcreate]")) { const text = $("[data-qnew]").value.trim(); if (!text) return toast("Write the instruction", true); const a = await api("POST", "/api/actions", { type: $("[data-qtype]").value, title: text.split("\n")[0].slice(0, 90), instructions: text }); UI.pending.delete("q:new"); $("[data-qnew]").value = ""; return toast("Queued " + a.id); }
    const b = e.target.closest("[data-q]"); if (!b) return;
    const op = b.dataset.q, id = b.dataset.id;
    const body = { agent: actor() };
    if (op === "complete") { const v = await ask({ title: "Complete action", fields: [{ name: "summary", label: "Result summary", type: "textarea", rows: 3 }], ok: "Complete" }); if (!v) return; body.result = { summary: v.summary }; }
    if (op === "cancel" || op === "release") { const v = await ask({ title: op === "cancel" ? "Cancel action" : "Release claim", fields: [{ name: "reason", label: "Reason (optional)" }], ok: op === "cancel" ? "Cancel action" : "Release", danger: op === "cancel" }); if (!v) return; body.reason = v.reason || undefined; }
    await api("POST", `/api/actions/${id}/${op}`, body);
  }));
}

// ======================= ACTIVITY =======================
let activityCache = { at: 0, rows: [] };
function renderActivity() {
  if (Date.now() - activityCache.at > 3000) { activityCache.at = Date.now(); api("GET", "/api/activity?limit=300").then(rows => { activityCache.rows = rows; if (UI.tab === "activity") renderActivity(); }).catch(() => {}); }
  $("#activity").innerHTML = `<div class="panel"><h2>Problems</h2>${[...S.problems.values()].map(p => `<p><code>${esc(p.path)}</code>: ${esc(p.message)} <span class="meta">(showing ${esc(p.keeping)})</span></p>`).join("") || '<p class="meta">No malformed files.</p>'}<div class="row"><button type="button" id="rescan">Rescan files now</button><button type="button" id="backup">Back up data (zip)</button></div></div>
    <div class="panel"><h2>History (kept across restarts)</h2><table class="simple">${activityCache.rows.slice(0, 150).map(ev => `<tr><td class="meta">${ev.at ? new Date(ev.at).toLocaleString("en-AU") : ""}</td><td>${esc(ev.op)}</td><td>${esc(ev.kind || "")}</td><td><code>${esc(ev.path || "")}</code></td><td class="meta">${esc(ev.by || "")}</td></tr>`).join("") || '<tr><td class="meta">No history yet.</td></tr>'}</table></div>
    <div class="panel"><h2>Live changes</h2><p class="meta">Every file change (browser, CLI, agents or hand edits) appears here. Server epoch <code>${esc(S.epoch)}</code>, seq ${S.seq}.</p>
    <table class="simple">${S.log.slice(0, 150).map(ev => `<tr><td class="meta">${ev.at ? new Date(ev.at).toLocaleTimeString("en-AU") : ""}</td><td>${esc(ev.op)}</td><td>${esc(ev.kind || "")}</td><td><code>${esc(ev.path || ev.reason || "")}</code></td><td class="meta">${ev.record?.updated_by || ev.record?.author || ev.record?.created_by || ""}</td></tr>`).join("")}</table></div>`;
  $("#rescan").onclick = guard(async () => { await api("POST", "/api/rescan"); toast("Rescanned"); });
  $("#backup").onclick = guard(async () => { const b = await api("POST", "/api/backup"); toast(`Backup written: ${b.file} (${b.files} files)`); });
}

// ======================= APPLICATIONS =======================
// Review workspace. Sidebar: shortlisted jobs. Centre: the job ad (left) beside the assigned résumé (right).
// The résumé side shows the rendered page, inline editing, ranked library suggestions and history. Suggested
// edits go to the agent queue and come back as proposals you preview and accept. Nothing is sent anywhere.
function appRows() {
  const rows = [];
  for (const j of S.jobs.values()) {
    const st = jobState(j.id);
    const doc = st.assigned_doc ? S.docs.get(st.assigned_doc) : null;
    if (!(st.shortlisted || doc) || st.hidden) continue;
    const reviewed = doc && [...S.notes.values()].some(n => n.kind === "review" && n.verdict === "approve" && n.target?.type === "revision" && n.target.id === doc.head_revision);
    const used = [...S.usage.values()].filter(u => u.job === j.id).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at));
    const stage = !doc ? "no-resume" : used.length ? "used" : reviewed ? "ready" : "review";
    const proposals = doc ? [...S.proposals.values()].filter(p => p.doc === doc.id && p.status === "pending").length : 0;
    rows.push({ j, st, doc, reviewed, used, stage, proposals, exports: [...S.exports.values()].filter(x => (x.jobs || []).some(y => y.id === j.id)) });
  }
  const order = { review: 0, ready: 1, "no-resume": 2, used: 3 };
  return rows.sort((a, b) => order[a.stage] - order[b.stage] || payTier(b.j) - payTier(a.j) || rankValue(b.j) - rankValue(a.j) || a.j.title.localeCompare(b.j.title));
}
function appShown(rows = appRows()) {
  const F = UI.appFilter || "all", q = (UI.appQuery || "").toLowerCase().trim();
  return rows.filter(r => (F === "all" || r.stage === F) && (!q || `${r.j.title} ${r.j.employer} ${r.j.location}`.toLowerCase().includes(q)));
}
function appSel(rows = appRows()) {
  const shown = appShown(rows);
  return rows.find(r => r.j.id === UI.appJob) || shown[0] || rows[0] || null;
}
const appDoc = () => appSel()?.doc || null;
const STAGE_PILL = { review: '<span class="pill review">needs review</span>', ready: '<span class="pill ok">reviewed ✓</span>', used: '<span class="pill ok">used</span>', "no-resume": '<span class="pill">no résumé</span>' };
function shortPay(j) {
  const p = j.pay;
  if (p.state === "Missing") return "Pay undisclosed";
  if (p.state === "Check pay") return "Check pay";
  const v = rankValue(j); if (!v) return "";
  return (p.estimated ? "≈ " : "") + "$" + Math.round(v / 1000) + "k";
}
function appSideHtml(rows, sel) {
  const F = UI.appFilter || "all";
  const count = (k) => rows.filter(r => k === "all" || r.stage === k).length;
  const shown = appShown(rows);
  return `<div class="apps-side-head"><h2>Applications</h2><span class="meta">${rows.length} job${rows.length === 1 ? "" : "s"}</span></div>
    <input type="search" class="compact" data-key="app-q" data-app-q placeholder="Filter by title, employer…" value="${esc(UI.appQuery || "")}">
    <div class="app-filters">${[["all", "All"], ["review", "To review"], ["ready", "Reviewed"], ["used", "Used"], ["no-resume", "None"]].map(([k, l]) => `<button type="button" class="small" data-app-filter="${k}" aria-pressed="${F === k}">${l} ${count(k)}</button>`).join("")}</div>
    ${count("no-resume") ? `<button type="button" class="small" data-app-build-missing>Build ${count("no-resume")} missing from library</button>` : ""}
    <nav class="app-list" aria-label="Jobs">${shown.map(r => `<button type="button" class="app-item" data-app-pick="${esc(r.j.id)}" aria-current="${r === sel}">
      <span class="t">${esc(r.j.title)}</span><span class="e">${esc(r.j.employer)} · ${esc(r.j.location)}</span>
      <span class="row">${STAGE_PILL[r.stage]}${r.proposals ? `<span class="pill warn">${r.proposals} proposal${r.proposals > 1 ? "s" : ""}</span>` : ""}${r.doc && r.doc.working.content_sha256 !== r.doc.head_sha256 ? '<span class="pill warn">edited</span>' : ""}<span class="spacer"></span><span class="meta">${esc(shortPay(r.j))}</span></span></button>`).join("") || '<p class="meta">No jobs match.</p>'}</nav>
    <p class="meta">Shortlist jobs in the Jobs tab to add them here. Keys: <kbd>j</kbd>/<kbd>k</kbd> next/previous.</p>`;
}
function appHeadHtml(r, rows) {
  const { j, st, doc } = r;
  const shown = appShown(rows); const i = shown.indexOf(r);
  return `<div class="apps-head-title"><h2>${esc(j.title)}</h2><span class="meta">${esc(j.employer)} · ${esc(j.location)}${j.posted ? " · " + esc(j.posted) : ""}</span></div>
    <nav class="seg kind-seg" aria-label="Document">${[["resume", "Résumé"], ["letter", "Cover letter" + (letterFor(j.id) ? "" : " +")]].map(([k, l]) => `<button type="button" data-app-kind="${k}" aria-pressed="${(UI.appKind || "resume") === k}">${l}</button>`).join("")}</nav>
    <span class="spacer"></span>${STAGE_PILL[r.stage]}
    <label class="status-pick">Status <select class="compact" data-key="app-status" data-app-status="${esc(j.id)}">${S.statuses.map(x => `<option${x === st.status ? " selected" : ""}>${x}</option>`).join("")}</select></label>
    ${doc && !r.reviewed ? `<button type="button" class="small primary" data-app-act="approve" title="Record that you reviewed ${esc(doc.head_revision)}">Approve</button>` : ""}
    ${doc ? `<button type="button" class="small" data-app-act="used">Mark used</button>` : ""}
    <span class="row nowrap"><button type="button" class="small" data-app-step="-1" ${i <= 0 ? "disabled" : ""} title="Previous (k)">‹</button><span class="meta">${i + 1}/${shown.length}</span><button type="button" class="small" data-app-step="1" ${i < 0 || i >= shown.length - 1 ? "disabled" : ""} title="Next (j)">›</button></span>`;
}
function appAdHtml(r) {
  const { j } = r;
  const d = UI.detail.get(j.id);
  if (!d) { loadDetailQuiet(j.id); return '<p class="meta">Loading the job ad…</p>'; }
  const det = d.detail || {}, raw = d.raw || {};
  const route = det.application || "";
  const routeUrl = (route.match(/https?:\/\/\S+/) || [])[0];
  const list = (label, v) => { const arr = Array.isArray(v) ? v : typeof v === "string" && v && v !== "None" ? [v] : []; return arr.length ? `<h4>${esc(label)}</h4><ul>${arr.map(x => `<li>${esc(typeof x === "string" ? x : JSON.stringify(x))}</li>`).join("")}</ul>` : ""; };
  const lanes = jobLanes(d);
  return `<div class="ad-top"><div class="row"><a href="${esc(j.url)}" target="_blank" rel="noopener noreferrer">Original ad ↗</a>${routeUrl ? `<a href="${esc(routeUrl)}" target="_blank" rel="noopener noreferrer">Apply page ↗</a>` : ""}<span class="meta">${esc(j.board)} · <code>${esc(j.id)}</code></span></div>${payHtml(j)}</div>
    <div class="tags">${tagsHtml(j)}</div>
    ${lanes.length ? `<p class="meta">Reads as: ${lanes.map(l => `<span class="pill">${esc(LANE_LABEL[l])}</span>`).join(" ")}</p>` : ""}
    <div class="facts ad-facts">${fact("How to apply", route)}${fact("Closing date", det.closing)}${fact("Work arrangement", det.work)}${fact("Employment", [det.employment, det.duration].filter(Boolean).join(" · "))}${fact("Eligibility", det.eligibility)}${fact("Résumé fit", det.fit)}${fact("Role focus", det.role_note)}${fact("Pay notes", [j.pay.note, det.pay_note].filter(Boolean).join("\n"))}</div>
    ${list("Requirements", raw.requirements)}${list("Responsibilities", raw.responsibilities)}${list("Preferred", raw.preferred_qualifications || raw.preferred)}
    <h4>Job description</h4><div class="ad-desc">${esc(d.description)}</div>
    <div class="side-box">${notesHtml({ type: "job", id: j.id }, { title: "Job notes" })}</div>`;
}
// Rendered page of the working copy, cached per content hash (the server caches renders too).
UI.appRender = new Map();
function ensureAppRender(doc) {
  const sha = doc.working.content_sha256, cur = UI.appRender.get(doc.id);
  if (cur && (cur.sha === sha || cur.loading === sha || cur.failedSha === sha)) return;
  UI.appRender.set(doc.id, { ...(cur || {}), loading: sha });
  clearTimeout(ensureAppRender.t);
  ensureAppRender.t = setTimeout(async () => {
    try {
      const r = await api("POST", "/api/render", { ref: doc.id + "@working" });
      const now = S.docs.get(doc.id);
      UI.appRender.set(doc.id, { sha: r.content_sha256, r, loading: now && now.working.content_sha256 !== r.content_sha256 ? null : undefined });
    } catch (e) { UI.appRender.set(doc.id, { ...(UI.appRender.get(doc.id) || {}), loading: undefined, failedSha: sha, error: e.message }); }
    if (UI.tab === "applications") renderApplications();
  }, cur ? 500 : 0);
}
function pagesHtml(p) {
  return `<div class="app-pages">${p.files.pages.map(pg => `<img alt="Résumé page ${pg.page}" src="/files/${esc(p.dir)}/${esc(pg.file)}">`).join("")}</div>`;
}
function appPageHtml(doc) {
  const pv = UI.preview && UI.previewFor === doc.id ? UI.preview : null;
  if (pv) return `<div class="banner warn"><b>${esc(pv.label || pv.ref)}</b> · ${pv.page_count} page${pv.page_count > 1 ? "s" : ""} ${pv.one_page ? '<span class="pill ok">one page</span>' : '<span class="pill warn">over one page</span>'}
      <div class="row">${pv.apply ? '<button type="button" class="small primary" data-apply-preview>Apply this change</button>' : ""}${pv.proposal ? `<button type="button" class="small primary" data-prop="accept" data-id="${esc(pv.proposal)}">Accept proposal</button><button type="button" class="small danger" data-prop="reject" data-id="${esc(pv.proposal)}">Reject</button>` : ""}<button type="button" class="small" data-discard-preview>Back to the working copy</button></div>
      ${pv.lint?.length ? `<div class="lint">${pv.lint.map(i => "⚠ " + esc(i.message)).join("<br>")}</div>` : ""}</div>${pagesHtml(pv)}`;
  const c = UI.appRender.get(doc.id);
  if (!c?.r) return `<p class="meta">${c?.error ? "Render failed: " + esc(c.error) : "Rendering the page with WordCraft…"}</p>`;
  const p = c.r;
  const stale = p.content_sha256 !== doc.working.content_sha256;
  return `<p class="meta">Working copy · ${p.page_count} page${p.page_count > 1 ? "s" : ""} ${p.one_page ? '<span class="pill ok">one page</span>' : '<span class="pill warn">over one page</span>'}${stale ? ' <span class="pill warn">updating…</span>' : ""}
      · <a href="/files/${esc(p.dir)}/resume.pdf" target="_blank">Open this PDF ↗</a></p>${pagesHtml(p)}`;
}
function appResumeHtml(r) {
  const { j, doc } = r;
  if (!doc) return `<div class="apps-pane-body"><h3>No résumé assigned</h3><p class="meta">This job resolves to the master by reference. Build a targeted draft from the evidence library, start an editable copy, or use the master as it is.</p>
    <div class="row"><button type="button" class="primary" data-app-act="build">Build from library</button><button type="button" data-app-act="master-pdf">Download master PDF</button><button type="button" data-app-act="start-draft">Blank draft from master</button></div></div>`;
  const mode = UI.appMode || "doc";
  const gen = doc.generation;
  const dirty = doc.working.content_sha256 !== doc.head_sha256;
  const warns = gen?.lint?.filter(x => x.severity === "warn").length || 0;
  const head = `<div class="apps-res-head">
      <div class="row"><b>${esc(doc.title)}</b><code>${esc(doc.head_revision)}</code>
        ${gen?.mode === "library-assembly" ? `<span class="pill" title="${esc(gen.note || "")}">assembled from library</span>` : ""}
        ${gen?.proposed_variants_used?.length ? `<span class="pill review" title="Not yet curated: ${esc(gen.proposed_variants_used.join(", "))}">${gen.proposed_variants_used.length} proposed bullet(s)</span>` : ""}
        ${warns ? `<span class="pill warn">${warns} metric warning(s)</span>` : ""}
        ${dirty ? '<span class="pill warn" title="Downloads use the last committed revision">uncommitted edits</span>' : ""}</div>
      <div class="row"><nav class="seg" aria-label="Résumé view">${[["doc", "Document"], ["page", "PDF page"], ["edit", "Fields"], ["library", "Library"], ["history", "History"]].map(([k, l]) => `<button type="button" class="small" data-app-mode="${k}" aria-pressed="${mode === k}">${l}</button>`).join("")}</nav>
        <span class="spacer"></span>
        <button type="button" class="small primary" data-app-act="pdf" title="PDF of ${esc(doc.head_revision)}, named for the employer">PDF</button><button type="button" class="small" data-app-act="docx">DOCX</button><button type="button" class="small" data-app-act="text">Copy text</button>
        ${gen?.mode === "library-assembly" ? '<button type="button" class="small" data-app-act="rebuild" title="Re-assemble from the current library and ranking">Rebuild</button>' : ""}
        <button type="button" class="small" data-open-doc="${esc(doc.id)}" title="Open in the full Résumés editor">Full editor</button></div>
      ${dirty ? `<div class="row commit-bar"><input class="compact grow" data-key="commit-msg" data-commit-msg placeholder="Revision message (e.g. Tightened API bullet)" value="${esc(UI.pending.get("commit-msg")?.value || "")}"><button type="button" class="small primary" data-commit>Commit edits</button><button type="button" class="small" data-reset>Discard</button></div>` : ""}
      ${r.proposals && mode !== "doc" ? `<div class="app-proposals">${proposalsHtml(doc)}</div>` : ""}
    </div>`;
  let body = "";
  if (mode === "doc") body = appDocHtml(doc, r);
  else if (mode === "page") body = appPageHtml(doc);
  else if (mode === "edit") body = `<p class="meta">Edits save to the working copy as you type (other people's changes show as conflicts, never overwritten). Use ✨ on a bullet to ask the AI to rework it. The Document view edits the same text in place. Commit when you're happy.</p>${editorHtml(doc, { compact: true })}`;
  else if (mode === "library") { UI.suggestFor = j.id; body = `<p class="meta">Your ranked bullets that fit this posting and aren't on the page yet. Preview shows the rendered page before anything changes.</p>${jobContextHtml(doc, j.id)}`; }
  else body = `${revisionsHtml(doc)}${notesHtml({ type: "doc", id: doc.id }, { title: "Résumé notes & reviews" })}`;
  return head + `<div class="apps-pane-body" data-scroll="res">${body}</div>` + appComposerHtml(r);
}
function appComposerHtml(r) {
  const { j, doc } = r;
  const key = "sugg:" + doc.id;
  const p = UI.pending.get(key) || {};
  const acts = [...S.actions.values()].filter(a => a.type === "tailor-resume" && (a.inputs?.doc === doc.id || (!a.inputs?.doc && a.inputs?.job === j.id))).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const open = acts.filter(a => !["completed", "cancelled"].includes(a.state));
  const scope = p.bullet ? findBullet(doc.working.content, p.bullet) : null;
  return `<div class="app-composer">
    <div class="row-between"><b>Suggest edits</b><span class="meta">${open.length ? `${open.length} request${open.length > 1 ? "s" : ""} with the agent: ${open.map(a => `${esc(a.state)}${a.claim ? " by " + esc(a.claim.agent) : ""}`).join(", ")}` : acts.length ? `last request ${esc(acts[0].state)}` : "An agent picks these up from the queue and replies with a proposal"}</span></div>
    ${scope ? `<div class="meta scope">On bullet: “${esc(scope.b.text.slice(0, 110))}${scope.b.text.length > 110 ? "…" : ""}” <button type="button" class="small" data-app-scope-clear>✕ whole résumé</button></div>` : ""}
    <textarea rows="2" data-key="${esc(key)}" data-app-sugg="${esc(doc.id)}" placeholder="e.g. Lead with the API integration work; shorten the least relevant bullet; mention Kotlin from the ad">${esc(p.value || "")}</textarea>
    <div class="row"><button type="button" class="small primary" data-app-act="ai-send">Send to AI agent</button><button type="button" class="small" data-app-act="note-save" title="Keep it as an instruction note on this résumé">Save as note</button><span class="spacer"></span><span class="meta">Changes come back as proposals; nothing changes until you accept.</span></div></div>`;
}
function setPane(el, html) {
  if (!el || el._h === html) return false;
  const st = capture(el); const scrolls = $$("[data-scroll]", el).map(x => [x.dataset.scroll, x.scrollTop]); const top = el.scrollTop;
  el.innerHTML = html; el._h = html; el.scrollTop = top;
  for (const [k, v] of scrolls) { const x = el.querySelector(`[data-scroll="${k}"]`); if (x) x.scrollTop = v; }
  if (st.key) { const f = el.querySelector(`[data-key="${CSS.escape(st.key)}"]`); if (f) { f.focus({ preventScroll: true }); try { if (st.start != null) f.setSelectionRange(st.start, st.end); } catch {} } }
  return true;
}
function renderApplications() {
  const root = $("#applications");
  if (!root.querySelector(".apps")) root.innerHTML = `<div class="apps"><aside class="apps-side" data-app-side></aside><section class="apps-main"><header class="apps-head" data-app-head></header>
    <div class="apps-compare"><article class="apps-pane ad" data-app-ad aria-label="Job ad"></article><article class="apps-pane res" data-app-res aria-label="Résumé"></article></div></section></div>`;
  const rows = appRows(), r = appSel(rows);
  setPane(root.querySelector("[data-app-side]"), appSideHtml(rows, r));
  if (!r) { setPane(root.querySelector("[data-app-head]"), ""); setPane(root.querySelector("[data-app-ad]"), '<p class="meta">Nothing shortlisted yet. Shortlist jobs in the Jobs tab.</p>'); setPane(root.querySelector("[data-app-res]"), ""); return; }
  if (UI.appJob !== r.j.id) { UI.appJob = r.j.id; lsSet("wb.appJob", r.j.id); hidePop(); }
  if (r.doc) {
    reconcilePending(r.doc); ensureLint(r.doc, renderApplications);
    if (UI.preview && UI.previewFor === r.doc.id && UI.preview !== UI.appSeenPreview) { UI.appSeenPreview = UI.preview; UI.appMode = "page"; }
    if (["page", "doc"].includes(UI.appMode || "doc")) ensureAppRender(r.doc);
  }
  const adEl = root.querySelector("[data-app-ad]");
  if (adEl.dataset.job !== r.j.id) { adEl.dataset.job = r.j.id; adEl._h = null; adEl.scrollTop = 0; }
  setPane(root.querySelector("[data-app-head]"), appHeadHtml(r, rows));
  setPane(adEl, appAdHtml(r));
  const resEl = root.querySelector("[data-app-res]");
  if (resEl.dataset.job !== r.j.id) { resEl.dataset.job = r.j.id; resEl._h = null; }
  const typing = document.activeElement?.isContentEditable && resEl.contains(document.activeElement);
  if (!typing && setPane(resEl, UI.appKind === "letter" ? appLetterHtml(r) : appResumeHtml(r)) && POP.el && !POP.el.hidden) {
    const t = POP.key && !POP.key.startsWith("letter:") && $(`[data-docview] [data-pop="${CSS.escape(POP.key)}"]`);
    if (t && POP.pinned) showPop(t, true); else hidePop();
  }
  fitPapers();
  if (UI.focusAfter && !typing) { const spec = UI.focusAfter; UI.focusAfter = null; if (spec.startsWith("lp|")) focusLetterField(spec); else focusDocField(spec); }
  const side = root.querySelector("[data-app-side] [aria-current=true]");
  if (side && UI.appScrollSide) { UI.appScrollSide = false; side.scrollIntoView({ block: "nearest" }); }
}
async function loadDetailQuiet(id) {
  if (detailLoading.has(id)) return; detailLoading.add(id);
  try { UI.detail.set(id, await api("GET", "/api/jobs/" + encodeURIComponent(id))); } catch {}
  detailLoading.delete(id);
  clearTimeout(loadDetailQuiet.t); loadDetailQuiet.t = setTimeout(() => { if (UI.tab === "applications") renderApplications(); }, 50);
}
async function exportFor(job, ref, format) {
  toast("Preparing " + format.toUpperCase() + "…");
  const x = await api("POST", "/api/exports", { ref, formats: [format], jobs: [job] });
  const f = x.files[0];
  const a = Object.assign(document.createElement("a"), { href: `/files/exports/${x.id}/${f.file}`, download: f.file });
  document.body.append(a); a.click(); a.remove();
  toast(`${f.file} · revision ${x.ref} · SHA-256 ${f.sha256.slice(0, 12)}`);
  return x;
}
function appPick(id) {
  if (id === UI.appJob) return;
  UI.appJob = id; lsSet("wb.appJob", id); UI.preview = null; UI.appScrollSide = true; hidePop();
  renderApplications();
}
function appStep(delta) {
  const shown = appShown(); const i = shown.findIndex(r => r.j.id === UI.appJob);
  const n = shown[Math.min(shown.length - 1, Math.max(0, i + delta))]; if (n) appPick(n.j.id);
}
function setupApplications() {
  const root = $("#applications");
  UI.appJob = lsGet("wb.appJob", null); UI.appMode = lsGet("wb.appMode2", "doc"); UI.appKind = lsGet("wb.appKind", "resume"); UI.dvMarks = lsGet("wb.dvMarks", false);
  root.addEventListener("input", (e) => {
    const t = e.target;
    if (t.dataset.appQ !== undefined) { UI.appQuery = t.value; renderApplications(); }
    if (t.dataset.appSugg) UI.pending.set("sugg:" + t.dataset.appSugg, { ...(UI.pending.get("sugg:" + t.dataset.appSugg) || {}), value: t.value });
  });
  document.addEventListener("keydown", (e) => {
    if (UI.tab !== "applications" || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || document.activeElement?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "") || $("dialog[open]")) return;
    if (e.key === "j") { e.preventDefault(); appStep(1); } else if (e.key === "k") { e.preventDefault(); appStep(-1); }
  });
  root.addEventListener("change", guard(async (e) => {
    const s = e.target.closest("[data-app-status]");
    if (s) { const id = s.dataset.appStatus; const r = await api("POST", `/api/jobs/${encodeURIComponent(id)}/state`, { changes: { status: s.value }, expectRev: jobState(id).rev ?? 0 }); S.jobState.set(id, r); renderApplications(); }
  }));
  root.addEventListener("click", guard(async (e) => {
    const q = (sel) => e.target.closest(sel);
    if (q("[data-app-pick]")) return appPick(q("[data-app-pick]").dataset.appPick);
    if (q("[data-app-step]")) return appStep(Number(q("[data-app-step]").dataset.appStep));
    if (q("[data-app-filter]")) { UI.appFilter = q("[data-app-filter]").dataset.appFilter; return renderApplications(); }
    if (q("[data-app-mode]")) { e.preventDefault(); hidePop(); UI.appMode = q("[data-app-mode]").dataset.appMode; lsSet("wb.appMode2", UI.appMode); if (UI.appMode !== "page") UI.preview = null; return renderApplications(); }
    if (q("[data-discard-preview]") || q("[data-apply-preview]")) return; // handled by the shared résumé handler
    if (q("[data-suggest-bullet]")) {
      const doc = appDoc(); const id = q("[data-suggest-bullet]").dataset.suggestBullet; const key = "sugg:" + doc.id;
      UI.pending.set(key, { ...(UI.pending.get(key) || {}), bullet: id }); renderApplications();
      return root.querySelector("[data-app-sugg]")?.focus();
    }
    if (q("[data-app-scope-clear]")) { const doc = appDoc(); const key = "sugg:" + doc.id; const p = UI.pending.get(key) || {}; delete p.bullet; UI.pending.set(key, p); return renderApplications(); }
    if (q("[data-app-build-missing]")) {
      const missing = appRows().filter(r => r.stage === "no-resume");
      if (!(await ask({ title: `Build ${missing.length} résumé(s) from the library?`, text: "Each starts from the master, uses your ranked library bullets for the job, stays on one page and is assigned to that job. You review each before use.", ok: "Build" }))) return;
      for (const r of missing) { toast(`Building ${r.j.employer}…`); await api("POST", "/api/tailor", { job: r.j.id }); }
      return toast(`Built ${missing.length} résumé(s)`);
    }
    const b = q("[data-app-act]"); if (!b) return;
    const r = appSel(); if (!r) return;
    const { j, doc } = r; const jobId = j.id;
    const act = b.dataset.appAct;
    if (act === "build") { toast("Building from the library…"); const x = await api("POST", "/api/tailor", { job: jobId }); return toast(x.skipped ? "Existing draft: " + x.revision : `Built ${x.revision}: ${x.pages} page, ${x.proposed_used.length} proposed bullet(s)`); }
    if (act === "master-pdf") return exportFor(jobId, S.docs.get("master").head_revision, "pdf");
    if (act === "start-draft") { const d = await api("POST", "/api/docs", { from: "master", forJob: jobId, assign: "if-unassigned", title: `${j.employer} – ${j.title}` }); S.docs.set(d.id, d); return toast("Draft started and assigned"); }
    if (!doc) return;
    const ref = doc.head_revision;
    if (act === "pdf" || act === "docx") {
      if (doc.working.content_sha256 !== doc.head_sha256) toast(`Note: downloading ${ref}; your uncommitted edits aren't in it. Commit first to include them.`);
      return exportFor(jobId, ref, act);
    }
    if (act === "text") {
      const { text } = await api("GET", `/api/refs/${encodeURIComponent(ref)}/text`);
      const fallback = () => { modal(`<h3>Résumé text</h3><p class="meta">Select all and copy.</p><textarea rows="24" style="width:100%" data-key="app-text">${esc(text)}</textarea>`); const ta = $("#modal textarea"); ta?.focus(); ta?.select(); };
      try {
        const ok = await Promise.race([navigator.clipboard.writeText(text).then(() => true), new Promise(res => setTimeout(() => res(false), 1500))]);
        return ok ? toast("Copied the résumé text to the clipboard") : fallback();
      } catch { return fallback(); }
    }
    if (act === "approve") {
      const v = await ask({ title: `Approve ${ref} for ${j.employer}?`, text: doc.generation?.proposed_variants_used?.length ? `Uses ${doc.generation.proposed_variants_used.length} proposed bullet(s): ${esc(doc.generation.proposed_variants_used.join(", "))}.` : "", fields: [{ name: "body", label: "Comment (optional)", type: "textarea", rows: 2 }], ok: "Approve" });
      if (!v) return;
      await api("POST", "/api/notes", { target: { type: "revision", id: ref }, kind: "review", verdict: "approve", body: v.body || "Approved for application." });
      return toast("Approved");
    }
    if (act === "used") {
      const v = await ask({ title: `Record that ${ref} was used for ${j.employer}`, text: "Records the exact revision, PDF/DOCX hashes and the job description hash. Nothing is sent anywhere.", fields: [{ name: "note", label: "Note (optional), e.g. applied via SEEK" }, { name: "setStatus", label: "Also set the job's status to “used”", type: "checkbox", value: true }], ok: "Record" });
      if (!v) return;
      await api("POST", "/api/usage", { job: jobId, ref, note: v.note, setStatus: v.setStatus });
      return toast("Recorded");
    }
    if (act === "rebuild") {
      if (!(await ask({ title: "Rebuild from the library?", text: `Creates a new revision of <b>${esc(doc.title)}</b> from the current master, library and ranking. Earlier revisions (including any you edited) are kept and can be restored.`, ok: "Rebuild" }))) return;
      const x = await api("POST", "/api/tailor", { job: jobId, rebuild: true });
      return toast(`Rebuilt as ${x.revision}`);
    }
    if (act === "ai-send" || act === "note-save") {
      const key = "sugg:" + doc.id; const p = UI.pending.get(key) || {};
      const text = (root.querySelector("[data-app-sugg]")?.value || "").trim();
      if (!text) return toast("Write the suggestion first", true);
      const f = p.bullet ? findBullet(doc.working.content, p.bullet) : null;
      const body = f ? `For bullet ${p.bullet} (currently: "${f.b.text}"):\n${text}` : text;
      if (act === "ai-send") {
        const a = await api("POST", "/api/tailoring-requests", { job: jobId, doc: doc.id, instructions: body });
        toast(`Queued ${a.id} for an agent. Its proposal will appear here for you to preview and accept.`);
      } else {
        const n = await api("POST", "/api/notes", { target: { type: "doc", id: doc.id }, kind: "instruction", body }); S.notes.set(n.id, n);
        toast("Saved as an instruction note on this résumé");
      }
      UI.pending.delete(key); return renderApplications();
    }
  }));
}

// ======================= DOCUMENT VIEW (Applications) =======================
// The résumé as an editable page. Every text is contenteditable and autosaves through the same pending/flush
// path as the field editor (expect values, conflicts kept). Hover a bullet for why it was chosen, how it
// matches the ad (terms highlighted on the left) and alternatives; hover an alternative to see it in place.
// Pending agent proposals are shown inline as tracked changes with accept/reject.
const TERM_SKIP = new Set(["amp", "quot", "nbsp"]);
function jobCtx(jobId) {
  const d = UI.detail.get(jobId); if (!d) return null;
  if (d._ctx) return d._ctx;
  const jt = toks([d.description, d.normalized?.title, JSON.stringify(d.raw?.requirements || ""), JSON.stringify(d.raw?.responsibilities || "")].join(" "));
  return (d._ctx = { d, jt, lanes: jobLanes(d) });
}
/** Mirrors lib/tailor.ts scoring: reviewed rank dominates, role fit and shared terms refine. */
function scoreVariantFor(v, ctx) {
  const r = v.ranking;
  const rankScore = r ? (r.of + 1 - r.rank) / r.of : 0;
  const fits = (r?.role_lanes || []).filter(l => ctx.lanes.includes(l));
  const fit = fits.reduce((s, l) => s + (l === "tech-lead" ? 0.5 : 1), 0);
  const vt = toks(v.text); const hits = [...vt].filter(w => ctx.jt.has(w) && !TERM_SKIP.has(w));
  const overlap = Math.min(1.5, hits.length / Math.sqrt(vt.size || 1));
  return { score: Math.round((3 * rankScore + 2 * Math.min(fit, 1.5) + overlap) * 100) / 100, fits, hits };
}
function propMarks(doc) {
  const m = { set: new Map(), del: new Map(), ins: new Map(), list: [] };
  for (const p of [...S.proposals.values()].filter(p => p.doc === doc.id && p.status === "pending").sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    m.list.push(p);
    for (const op of p.ops || []) {
      const key = op.op === "set" ? `top|${op.field}` : op.op === "setBullet" ? `bullet|${op.bullet}` : op.op === "setEntry" ? `entry|${op.entry}|${op.field}` : op.op === "setRole" ? `role|${op.role}|${op.field}` : op.op === "setRow" ? `row|${op.row}|${op.field}` : op.op === "setContact" ? `contact|${op.index}` : null;
      if (key) m.set.set(key, { p, value: op.op === "setBullet" ? op.text : op.value });
      if (op.op === "deleteBullet") m.del.set(op.bullet, p);
      if (op.op === "insertBullet") { const k = op.after || op.parent; if (!m.ins.has(k)) m.ins.set(k, []); m.ins.get(k).push({ p, text: op.text, atEnd: !op.after }); }
    }
  }
  return m;
}
function appDocHtml(doc, r) {
  const c = doc.working.content, marks = propMarks(doc);
  const lint = lintCache.sha === doc.working.content_sha256 ? lintCache.issues : [];
  const ed = (key, value, tag = "span", cls = "", ph = "") => {
    const sug = marks.set.get(key);
    if (sug) return `<${tag} class="${cls} dv-sugg" data-sugg-prop="${esc(sug.p.id)}" title="Suggested by ${esc(sug.p.author)}: ${esc(sug.p.message || "")}"><del>${esc(value)}</del><ins>${esc(sug.value)}</ins></${tag}>`;
    const p = UI.pending.get(key), conflict = UI.conflicts.has(key);
    const v = p && p.doc === doc.id ? p.value : value;
    return `<${tag} class="${cls} dv-ed${p ? " dirty" : ""}${conflict ? " conflict" : ""}" contenteditable="plaintext-only" spellcheck="true" data-ed="${esc(key)}" data-key="${esc(key)}"${ph ? ` data-ph="${esc(ph)}"` : ""}${conflict ? ' title="Changed elsewhere while you were editing; resolve in the Fields view"' : ""}>${esc(v)}</${tag}>`;
  };
  const insHtml = (k, atEnd) => (marks.ins.get(k) || []).filter(x => x.atEnd === atEnd).map(x => `<li class="dv-b dv-sugg" data-sugg-prop="${esc(x.p.id)}" title="Suggested by ${esc(x.p.author)}"><ins>${esc(x.text)}</ins></li>`).join("");
  const bullets = (list, parentId) => `<ul>${list.map(b => {
    const v = b.variant ? S.variants.get(b.variant) : null;
    const issues = lint.filter(i => i.key.endsWith("/" + b.id));
    const cls = ["dv-b", v?.status === "proposed" ? "proposed" : "", v && v.text !== b.text ? "edited" : "", !b.achievement ? "unlinked" : "", issues.length ? "lint" : "", marks.del.has(b.id) ? "dv-delmark" : ""].filter(Boolean).join(" ");
    return `<li class="${cls}" data-pop="bullet:${esc(b.id)}" data-parent="${esc(parentId)}"><span class="dv-handle" data-pin="bullet:${esc(b.id)}" title="Why this bullet · alternatives">⋮</span>${marks.del.has(b.id) ? `<del title="Suggested deletion by ${esc(marks.del.get(b.id).author)}">${esc(b.text)}</del>` : ed("bullet|" + b.id, b.text, "span", "dv-bt", "Write a bullet, or hover for library options")}</li>${insHtml(b.id, false)}`;
  }).join("")}${insHtml(parentId, true)}<li class="dv-add"><button type="button" class="dv-addbtn" data-dv-add="${esc(parentId)}">+ bullet</button></li></ul>`;
  const sec = (s) => {
    if (s.kind === "skills") return `<h2>${esc(s.title)}</h2>${s.rows.map(row => `<div class="dv-skill">${ed(`row|${row.id}|label`, row.label, "span", "dv-skl")}${ed(`row|${row.id}|text`, row.text, "span", "dv-skt")}</div>`).join("")}`;
    if (s.rows) return `<h2>${esc(s.title)}</h2>${s.rows.map(row => `<div class="dv-line dv-edu">${ed(`row|${row.id}|text`, row.text)}<span class="dv-dates em">${ed(`row|${row.id}|dates`, row.dates)}</span></div>`).join("")}`;
    return `<h2>${esc(s.title)}</h2>${s.entries.map(e => `<div class="dv-entry${s.kind === "projects" ? " proj" : ""}">
      <div class="dv-line">${ed(`entry|${e.id}|org`, e.org, "span", "dv-org")}${e.title ? '<span class="dv-sep">|</span>' : ""}${ed(`entry|${e.id}|title`, e.title, "span", "dv-title")}<span class="dv-dates">${ed(`entry|${e.id}|dates`, e.dates)}</span></div>
      ${e.description || s.kind === "experience" ? `<div class="dv-desc">${ed(`entry|${e.id}|description`, e.description || "", "span", "", "Italic description line")}</div>` : ""}
      ${e.bullets.length || !(e.roles || []).length ? bullets(e.bullets, e.id) : ""}
      ${(e.roles || []).map(ro => `<div class="dv-line dv-role">${ed(`role|${ro.id}|title`, ro.title)}<span class="dv-dates em">${ed(`role|${ro.id}|dates`, ro.dates)}</span></div>${bullets(ro.bullets, ro.id)}`).join("")}
    </div>`).join("")}`;
  };
  const conflicts = [...UI.conflicts.keys()].filter(k => UI.pending.get(k)?.doc === doc.id).length;
  const render = UI.appRender.get(doc.id);
  const rr = render?.r;
  const fitNote = render?.failedSha === doc.working.content_sha256 ? '<span class="meta">Page fit unavailable</span>' : !rr ? '<span class="meta">checking page fit…</span>' : rr.content_sha256 !== doc.working.content_sha256 ? '<span class="meta">re-checking page fit…</span>' : rr.one_page ? '<span class="pill ok">fits one page</span>' : `<span class="pill warn">runs to ${rr.page_count} pages</span>`;
  const props = marks.list.length ? `<div class="dv-props">${marks.list.map(p => `<div class="dv-prop" data-prop-card="${esc(p.id)}"><div><b>${esc(p.author)}</b> suggests: ${esc(p.message || "(no message)")} <span class="meta">${p.ops.length} change${p.ops.length > 1 ? "s" : ""} · ${new Date(p.created_at).toLocaleString("en-AU")}</span></div>
      <div class="row"><button type="button" class="small" data-prop="preview" data-id="${esc(p.id)}">Preview page</button><button type="button" class="small primary" data-prop="accept" data-id="${esc(p.id)}">Accept</button><button type="button" class="small" data-prop="accept-commit" data-id="${esc(p.id)}">Accept &amp; commit</button><button type="button" class="small danger" data-prop="reject" data-id="${esc(p.id)}">Reject</button></div></div>`).join("")}</div>` : "";
  const fit = fitFor(r.j.id, doc);
  return `${coverageHtml(fit)}<div class="dv-bar">${fitNote}${conflicts ? `<span class="pill warn">${conflicts} edit conflict(s): <a href="#" data-app-mode="edit">resolve in Fields</a></span>` : ""}<span class="spacer"></span>
      <span class="meta dv-legend">Hover a bullet for reasons &amp; alternatives · click text to edit · Enter adds a bullet</span>
      <button type="button" class="small" data-dv-marks aria-pressed="${Boolean(UI.dvMarks)}" title="Underline proposed (uncurated) wordings, edited wordings and metric warnings">Review marks</button>${UI.dvMarks ? '<span class="meta dv-legend"><span class="dv-key proposed">proposed</span><span class="dv-key edited">edited</span><span class="dv-key lint">metric warning</span></span>' : ""}</div>
    ${props}
    <div class="dv-paper${UI.dvMarks ? " marks" : ""}" data-docview="${esc(doc.id)}">
      <div class="dv-intro" data-pop="intro">${ed("top|name", c.name, "h1")}${ed("top|headline", c.headline, "div", "dv-headline")}
      <div class="dv-contact">${c.contact.map((x, i) => ed(`contact|${i}`, x.text, "span")).join('<span class="dv-dot">•</span>')}</div>
      ${ed("top|summary", c.summary, "p", "dv-summary")}</div>
      ${c.sections.map(sec).join("")}
    </div>`;
}

// ---------- hover card ----------
const POP = { el: null, key: null, pinned: false, showT: 0, hideT: 0 };
function popEl() {
  if (POP.el) return POP.el;
  const el = document.createElement("div"); el.className = "dv-pop"; el.hidden = true; el.setAttribute("role", "dialog");
  document.body.append(el); POP.el = el;
  el.addEventListener("mouseenter", () => clearTimeout(POP.hideT));
  el.addEventListener("mouseleave", () => { if (!POP.pinned) POP.hideT = setTimeout(hidePop, 250); });
  el.addEventListener("mouseover", (e) => { const a = e.target.closest("[data-ghost]"); if (a) ghost(a.dataset.ghost, a.dataset.ghostText, a.dataset.ghostText2); });
  el.addEventListener("mouseout", (e) => { const a = e.target.closest("[data-ghost]"); if (a && !a.contains(e.relatedTarget)) unghost(); });
  el.addEventListener("click", guard(popClick));
  return el;
}
function hidePop() { if (!POP.el) return; POP.el.hidden = true; POP.key = null; POP.pinned = false; unghost(); highlightAd([]); $$(".dv-b.hot, .cl-p.hot").forEach(x => x.classList.remove("hot")); }
function bulletInfo(doc, id) {
  const f = findBullet(doc.working.content, id); if (!f) return null;
  const [expId, achId] = (f.b.achievement || "").split("/");
  const exps = [...S.experiences.values()];
  const exp = exps.find(e => e.id === expId) || exps.find(e => f.e.org && e.organisation_or_project.toLowerCase().startsWith(f.e.org.toLowerCase().split(" ")[0]));
  return { ...f, exp, achId, ach: exp?.achievements.find(a => a.id === achId), v: f.b.variant ? S.variants.get(f.b.variant) : null };
}
function popBulletHtml(doc, id, r) {
  const info = bulletInfo(doc, id); if (!info) return "";
  const ctx = jobCtx(r.j.id);
  const { b, v, exp, ach } = info;
  const choice = (doc.generation?.choices || []).flatMap(s => s.bullets || []).find(x => x.variant === b.variant);
  const mine = ctx ? scoreVariantFor({ text: b.text, ranking: v?.ranking }, ctx) : { hits: [], fits: [], score: 0 };
  const fit = fitFor(r.j.id, doc);
  const tl = (id) => fit?.themes.find(t => t.id === id)?.short || id;
  const myThemes = (fit?.coverage?.bullets?.[b.id] || []).filter(t => fit.themes.some(x => x.id === t));
  const only = myThemes.filter(t => { const c = fit?.coverage?.themes.find(x => x.id === t); return c && c.covered_by.length === 1; });
  const issues = lintCache.sha === doc.working.content_sha256 ? lintCache.issues.filter(i => i.key.endsWith("/" + b.id)) : [];
  const st = chState("pop", { host: "pop", doc: doc.id, bid: b.id, job: r.j.id });
  return `<div class="dv-pop-head"><b>Why this bullet</b><span class="spacer"></span>${POP.pinned ? "" : '<span class="meta">click ⋮ to pin · ↓ to choose</span>'}<button type="button" class="small" data-pa="close" title="Close (Esc)">✕</button></div>
    <div class="row">${v ? rankBadge(v) : '<span class="pill">not from the library</span>'}${v ? `<span class="pill ${v.status === "curated" ? "ok" : "warn"}">${esc(v.status)}${v.status === "proposed" ? " · not yet curated" : ""}</span>` : ""}${v && v.text !== b.text ? '<span class="pill warn">edited from library wording</span>' : ""}<span class="meta">${wordCount(b.text)} words · ${measureLines(b.text)} line${measureLines(b.text) > 1 ? "s" : ""}</span></div>
    ${fit ? (myThemes.length ? `<p>Answers from the ad: ${myThemes.map(t => `<span class="pill theme covered"${only.includes(t) ? ' title="Only this bullet shows it on the page"' : ""}>${esc(tl(t))}${only.includes(t) ? " ·only" : ""}</span>`).join(" ")}</p>` : `<p class="lint">Doesn't answer any of the ad's requirements — consider a wording below.</p>`) : ""}
    <p class="meta">${choice ? `Picked by library assembly with match <b>${choice.score}</b> (rank #${choice.rank}${choice.fit?.length ? `, fits ${esc(choice.fit.map(l => LANE_LABEL[l] || l).join(", "))}` : ""}).` : `Match for this job: <b>${mine.score}</b>${mine.fits.length ? `, fits ${esc(mine.fits.map(l => LANE_LABEL[l]).join(", "))}` : ""}.`}
      ${mine.hits.length ? `Shares <b>${mine.hits.length}</b> term${mine.hits.length > 1 ? "s" : ""} with the ad (highlighted on the left): ${mine.hits.map(h => `<mark>${esc(h)}</mark>`).join(" ")}` : "Shares no distinctive terms with the ad."}</p>
    <details class="dv-evidence" data-pop-why${UI.popWhyOpen ? " open" : ""}><summary class="meta">${v?.ranking?.assessment ? "Ranking note &amp; evidence" : "Evidence"}</summary>
      ${v?.ranking?.assessment ? `<p class="dv-assess"><b>Ranking note.</b> ${esc(v.ranking.assessment)}</p>` : ""}
      ${ach || v?.evidence ? `<p class="meta"><b>Evidence:</b> ${esc([ach?.evidence, v?.evidence].filter(Boolean).join(" — ").slice(0, 420))}</p>` : '<p class="meta">No linked evidence. Cite it before using new numbers.</p>'}</details>
    ${issues.map(i => `<div class="lint">⚠ ${esc(i.message)}</div>`).join("")}
    <h4 class="ch-title">Replace with… <span class="meta">ranked for this job · hover or ↑↓ to see it in place</span></h4>
    ${chooserHtml(st)}
    <div class="dv-ask"><textarea rows="2" data-pa-ask placeholder="Ask the AI to rework this bullet, e.g. lead with the outcome; mention Kotlin"></textarea>
      <div class="row"><button type="button" class="small primary" data-pa="ask">Send to AI agent</button><span class="spacer"></span><button type="button" class="small" data-pa="move" data-delta="-1" title="Move up">↑</button><button type="button" class="small" data-pa="move" data-delta="1" title="Move down">↓</button><button type="button" class="small danger" data-pa="delete">Delete</button></div></div>`;
}
function popIntroHtml(doc) {
  const c = doc.working.content, g = doc.generation?.intro;
  const seen = new Set([c.headline + "\n" + c.summary]);
  const alts = [...S.docs.values()].filter(d => d.kind !== "draft" || d.id === "master").map(d => ({ d, h: d.working.content.headline, s: d.working.content.summary })).filter(x => { const k = x.h + "\n" + x.s; if (seen.has(k)) return false; seen.add(k); return true; });
  return `<div class="dv-pop-head"><b>Headline &amp; summary</b><span class="spacer"></span><button type="button" class="small" data-pa="close">✕</button></div>
    <p class="meta">${g ? `Intro taken from <code>${esc(g.from)}</code> (match ${esc(g.score)}).` : "Click the text to edit it."} Hover an alternative to see it in place.</p>
    ${alts.map(x => `<div class="dv-alt" data-ghost="top|summary" data-ghost-text="${esc(x.s)}" data-ghost-text2="${esc(x.h)}"><div><b>${esc(x.h)}</b></div><div>${esc(x.s)}</div>
      <div class="row"><span class="meta">from ${esc(x.d.title)}</span><span class="spacer"></span><button type="button" class="small primary" data-pa="intro" data-h="${esc(x.h)}" data-s="${esc(x.s)}">Use this intro</button></div></div>`).join("") || '<p class="meta">No other intros saved.</p>'}`;
}
function showPop(target, pinned = false) {
  const r = appSel(); const doc = r?.doc; if (!doc) return;
  const key = target.dataset.pop || target.dataset.pin;
  const el = popEl();
  const same = POP.key === key && !el.hidden;
  if (!same) UI.ch.delete("pop"); // a fresh card starts at the top: no filter, first option selected
  const html = key === "intro" ? popIntroHtml(doc) : popBulletHtml(doc, key.slice(7), r);
  if (!html) return hidePop();
  POP.key = key; POP.pinned = pinned || (POP.pinned && same);
  // keep the chooser's focus, caret and scroll across re-renders (live updates, fit results)
  const a = document.activeElement, fk = same && a && el.contains(a) ? a.dataset.key : null, caret = fk ? [a.selectionStart, a.selectionEnd] : null, sc = same ? el.scrollTop : 0;
  el.innerHTML = html; el.hidden = false; el.classList.toggle("pinned", POP.pinned);
  el.scrollTop = sc;
  $$(".dv-b.hot").forEach(x => x.classList.remove("hot"));
  const anchor = key === "intro" ? target : target.closest("li") || target; anchor.classList.add("hot");
  const rect = anchor.getBoundingClientRect(), pane = $("[data-app-res]").getBoundingClientRect();
  const narrow = pane.width < 420, L = narrow ? 8 : pane.left + 12, R = narrow ? window.innerWidth - 8 : pane.right - 12;
  const w = Math.min(620, R - L); el.style.width = w + "px";
  el.style.left = Math.max(L, Math.min(rect.left, R - w)) + "px";
  // never cover the bullet itself: use the side with more room and shrink to fit it. Below, leave room for the
  // in-place preview of an option to grow the bullet; above, anchor by the bottom edge so the card grows upwards.
  const ch = key !== "intro" ? UI.ch.get("pop") : null;
  const zoom = Number(anchor.closest(".dv-paper")?.style.zoom) || 1;
  const reserve = ch ? Math.min(4, ch.maxGrow || 0) * (parseFloat(getComputedStyle(anchor).lineHeight) || 15) * zoom : 0;
  const floor = Math.max(pane.top, 8), below = window.innerHeight - rect.bottom - 14 - reserve, above = rect.top - floor - 8;
  const useBelow = below >= Math.min(el.scrollHeight, 360) || below >= above;
  const room = Math.max(160, useBelow ? below : above);
  el.style.maxHeight = Math.min(room, window.innerHeight * 0.8) + "px";
  if (useBelow) { el.style.top = (rect.bottom + 6 + reserve) + "px"; el.style.bottom = "auto"; }
  else { el.style.top = "auto"; el.style.bottom = (window.innerHeight - rect.top + 6) + "px"; }
  if (fk) { const f = el.querySelector(`[data-key="${CSS.escape(fk)}"]`); if (f) { f.focus({ preventScroll: true }); try { f.setSelectionRange(...caret); } catch {} } }
  else if (POP.pinned && !el.contains(document.activeElement)) el.querySelector("[data-ch-q]")?.focus({ preventScroll: true });
  if (key !== "intro") { const ctx = jobCtx(r.j.id); const f = findBullet(doc.working.content, key.slice(7)); highlightAd(ctx && f ? [...toks(f.b.text)].filter(w => ctx.jt.has(w) && !TERM_SKIP.has(w)) : []); }
}
let ghosted = null;
function ghost(key, text, text2) {
  unghost();
  const el = $(`[data-docview] [data-ed="${CSS.escape(key)}"]`); if (!el || el === document.activeElement) return;
  const old = el.textContent; ghosted = [[el, el.innerHTML]];
  el.innerHTML = `<del>${esc(old)}</del><ins>${esc(text)}</ins>`;
  if (text2 !== undefined) { const h = $('[data-docview] [data-ed="top|headline"]'); if (h) { ghosted.push([h, h.innerHTML]); h.innerHTML = `<del>${esc(h.textContent)}</del><ins>${esc(text2)}</ins>`; } }
}
function unghost() { if (ghosted) for (const [el, html] of ghosted) el.innerHTML = html; ghosted = null; }
function highlightAd(terms) {
  const pane = $("[data-app-ad]"); if (!pane) return;
  for (const el of $$(".ad-desc, li, .ad-facts p", pane)) { if (el._orig !== undefined) { el.innerHTML = el._orig; delete el._orig; } }
  if (!terms.length) return;
  const re = new RegExp(`\\b(${terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "gi");
  let first = null;
  for (const el of $$(".ad-desc, li, .ad-facts p", pane)) {
    const h = el.innerHTML; const n = h.replace(re, "<mark class=\"dv-hit\">$1</mark>");
    if (n !== h) { el._orig = h; el.innerHTML = n; first ||= el.querySelector("mark"); }
  }
  // keep the ad where the user left it, but bring a match into view when none is visible
  if (first) { const pr = pane.getBoundingClientRect(); const vis = $$("mark.dv-hit", pane).some(m => { const r = m.getBoundingClientRect(); return r.top >= pr.top && r.bottom <= pr.bottom; }); if (!vis) first.scrollIntoView({ block: "center", behavior: "smooth" }); }
}
async function popClick(e) {
  const b = e.target.closest("[data-pa]"); if (!b) return;
  const doc = appDoc(); const r = appSel(); if (!doc) return;
  const kind = b.dataset.pa; const bid = POP.key?.startsWith("bullet:") ? POP.key.slice(7) : null;
  if (kind === "close") return hidePop();
  if (kind === "intro") {
    const c = doc.working.content;
    await structural([{ op: "set", field: "headline", value: b.dataset.h, expect: c.headline }, { op: "set", field: "summary", value: b.dataset.s, expect: c.summary }], "Intro replaced");
    return hidePop();
  }
  const f = bid ? findBullet(doc.working.content, bid) : null; if (!f) return hidePop();
  if (kind === "use" || kind === "preview") {
    const pick = JSON.parse(b.dataset.pick);
    const op = b.dataset.mode === "add" ? { op: "insertBullet", parent: $(`[data-pop="bullet:${CSS.escape(bid)}"]`)?.dataset.parent, after: bid, text: pick.text, variant: pick.variant || null, achievement: pick.achievement }
      : { op: "setBullet", bullet: bid, text: pick.text, expect: f.b.text, variant: pick.variant || null, achievement: pick.achievement };
    unghost(); hidePop();
    if (kind === "use") return structural([op], op.op === "insertBullet" ? "Bullet added" : "Bullet replaced");
    toast("Rendering the page with this change…");
    const x = await api("POST", "/api/preview-ops", { doc: doc.id, ops: [op] });
    UI.preview = { ...x.render, ref: "proposal", label: "Suggested change (not applied)", working: false, lint: x.lint, apply: [op] }; UI.previewFor = doc.id;
    return scheduleRender(["doc"]);
  }
  if (kind === "move") return structural([{ op: "moveBullet", bullet: bid, delta: Number(b.dataset.delta) }]).then(() => setTimeout(() => { const t = $(`[data-pop="bullet:${CSS.escape(bid)}"]`); if (t && POP.pinned) showPop(t, true); }, 120));
  if (kind === "delete") { hidePop(); return structural([{ op: "deleteBullet", bullet: bid, expect: f.b.text }], "Bullet deleted (restore from History)"); }
  if (kind === "ask") {
    const text = (POP.el.querySelector("[data-pa-ask]")?.value || "").trim(); if (!text) return toast("Write what you want changed first", true);
    const a = await api("POST", "/api/tailoring-requests", { job: r.j.id, doc: doc.id, instructions: `For bullet ${bid} (currently: "${f.b.text}"):\n${text}` });
    hidePop(); return toast(`Queued ${a.id}. The agent's suggestion will appear inline for you to accept or reject.`);
  }
}
function setupDocView() {
  const root = $("#applications");
  root.addEventListener("mouseover", (e) => {
    const pc = e.target.closest("[data-prop-card]");
    $$("[data-sugg-prop].flash").forEach(x => x.classList.remove("flash"));
    if (pc) $$(`[data-sugg-prop="${CSS.escape(pc.dataset.propCard)}"]`).forEach(x => x.classList.add("flash"));
    const chip = e.target.closest("[data-cov]");
    $$(".dv-b.covhot").forEach(x => x.classList.remove("covhot"));
    if (chip) {
      const r = appSel(); const fit = r?.doc && fitFor(r.j.id, r.doc); const th = fit?.coverage?.themes.find(t => t.id === chip.dataset.cov);
      if (th) { th.covered_by.forEach(id => $(`[data-docview] [data-pop="bullet:${CSS.escape(id)}"]`)?.classList.add("covhot")); highlightAd(th.terms || []); }
      return;
    } else if (e.target.closest(".cov") === null && $$("[data-app-ad] mark.dv-hit").length && !POP.key) highlightAd([]);
    const t = e.target.closest("[data-docview] [data-pop]"); if (!t || POP.pinned) return;
    if (document.activeElement?.isContentEditable && document.activeElement.closest("[data-docview]")) return; // don't cover text being typed
    clearTimeout(POP.hideT);
    if (POP.key === t.dataset.pop && !POP.el.hidden) return;
    clearTimeout(POP.showT); POP.showT = setTimeout(() => showPop(t), POP.el && !POP.el.hidden ? 120 : 350);
  });
  root.addEventListener("mouseout", (e) => {
    const t = e.target.closest("[data-docview] [data-pop]"); if (!t || t.contains(e.relatedTarget)) return;
    clearTimeout(POP.showT); if (!POP.pinned) POP.hideT = setTimeout(hidePop, 300);
  });
  root.addEventListener("click", guard(async (e) => {
    if (e.target.closest("[data-dv-marks]")) { UI.dvMarks = !UI.dvMarks; lsSet("wb.dvMarks", UI.dvMarks); return renderApplications(); }
    const pin = e.target.closest("[data-pin]"); if (pin) { e.preventDefault(); return showPop(pin, true); }
    const add = e.target.closest("[data-dv-add]");
    if (add) { const x = await structural([{ op: "insertBullet", parent: add.dataset.dvAdd, text: "" }]); UI.focusAfter = "bullet|" + x.created_ids?.[0]; return renderApplications(); }
    if (e.target.closest(".dv-sugg") && !e.target.closest("button")) { const id = e.target.closest(".dv-sugg").dataset.suggProp; $(`[data-prop-card="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); $(`[data-prop-card="${CSS.escape(id)}"]`)?.classList.add("flash"); }
  }));
  root.addEventListener("input", (e) => { const el = e.target.closest?.("[data-ed]"); if (el) onDocInput(el); });
  root.addEventListener("focusin", (e) => { if (e.target.closest?.("[data-ed]") && !POP.pinned) { clearTimeout(POP.showT); hidePop(); } });
  root.addEventListener("focusout", (e) => {
    const el = e.target.closest?.("[data-ed]"); if (!el) return;
    const k = el.dataset.ed; if (UI.pending.has(k)) { clearTimeout(saveTimers.get(k)); flush(k); }
    if (k.startsWith("bullet|") && !el.textContent.trim()) {
      const id = k.slice(7); UI.pending.delete(k); UI.conflicts.delete(k);
      setTimeout(() => { const t = document.activeElement?.dataset?.ed; if (t !== k) structural([{ op: "deleteBullet", bullet: id }]).catch(() => {}); }, 30);
    }
    setTimeout(() => { if (!document.activeElement?.closest?.("[data-docview]")) renderApplications(); }, 0);
  });
  root.addEventListener("paste", (e) => { const el = e.target.closest?.("[data-ed]"); if (!el) return; e.preventDefault(); document.execCommand("insertText", false, (e.clipboardData.getData("text/plain") || "").replace(/\s*\n\s*/g, " ")); });
  root.addEventListener("keydown", guard(async (e) => {
    const el = e.target.closest?.("[data-ed]"); if (!el) return;
    const key = el.dataset.ed;
    if (e.key === "Escape") { el.blur(); return; }
    if (e.key !== "Enter" && !(e.key === "Backspace" && key.startsWith("bullet|") && el.textContent === "")) return;
    e.preventDefault();
    if (e.key === "Enter" && !key.startsWith("bullet|")) return el.blur();
    const id = key.slice(7), li = el.closest("li");
    clearTimeout(saveTimers.get(key)); if (UI.pending.has(key)) await flush(key);
    if (e.key === "Enter") { const x = await structural([{ op: "insertBullet", parent: li.dataset.parent, after: id, text: "" }]); UI.focusAfter = "bullet|" + x.created_ids?.[0]; el.blur(); return; }
    const prev = li.previousElementSibling?.querySelector("[data-ed]")?.dataset.ed;
    UI.pending.delete(key); UI.conflicts.delete(key);
    await structural([{ op: "deleteBullet", bullet: id }]); UI.focusAfter = prev ? prev + "|end" : null; el.blur();
  }));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && POP.el && !POP.el.hidden) hidePop(); });
  document.addEventListener("mousedown", (e) => { if (POP.pinned && POP.el && !POP.el.contains(e.target) && !e.target.closest("[data-pin]")) hidePop(); });
  window.addEventListener("resize", () => { if (POP.el && !POP.el.hidden) hidePop(); });
}
function onDocInput(el) {
  const key = el.dataset.ed, doc = curDoc();
  const prev = UI.pending.get(key);
  const expect = prev && prev.doc === doc.id ? prev.expect : valueFor(doc.working.content, key);
  UI.pending.set(key, { doc: doc.id, value: el.innerText.replace(/\n+/g, " ").replace(/\s+$/, key.startsWith("bullet|") ? "" : " ").trimEnd(), expect, inflight: false });
  el.classList.add("dirty");
  if (UI.conflicts.has(key)) return;
  clearTimeout(saveTimers.get(key)); saveTimers.set(key, setTimeout(() => flush(key), 700));
}
function focusDocField(spec) {
  const k = spec.endsWith("|end") ? spec.slice(0, -4) : spec;
  const el = $(`[data-docview] [data-ed="${CSS.escape(k)}"]`); if (!el) return false;
  el.focus(); const sel = getSelection(); const rg = document.createRange(); rg.selectNodeContents(el); rg.collapse(false); sel.removeAllRanges(); sel.addRange(rg);
  return true;
}

// ======================= FIT (requirement coverage) =======================
// Server-computed (lib/fit.ts via /api/fit): the ad's weighted themes, what the working résumé covers
// per bullet, and each library variant's themes/relevance. Cached per job + content hash.
UI.fit = new Map();
function fitFor(jobId, doc) {
  const key = jobId + "|" + doc.working.content_sha256;
  const c = UI.fit.get(key);
  if (c && c !== "loading") return c;
  if (!c) {
    UI.fit.set(key, "loading");
    api("GET", `/api/fit?job=${encodeURIComponent(jobId)}&ref=${encodeURIComponent(doc.id + "@working")}`)
      .then(r => { UI.fit.set(key, r); if (UI.tab === "applications") renderApplications(); else scheduleRender(["doc"]); chRefresh(); })
      .catch(() => UI.fit.delete(key));
  }
  // while loading, reuse the latest report for this job so the strip doesn't flicker
  return [...UI.fit.entries()].reverse().find(([k, v]) => k.startsWith(jobId + "|") && v !== "loading")?.[1] || null;
}
const themeChip = (t, extra = "") => `<span class="pill theme ${esc(t.status || "")}" ${extra}>${esc(t.short || t.label)}</span>`;
function coverageHtml(fit) {
  if (!fit?.coverage) return '<span class="meta">checking requirement coverage…</span>';
  const ts = fit.coverage.themes.filter(t => t.weight >= 0.15);
  return `<div class="cov" aria-label="What the ad asks for">${ts.map(t => `<span class="cov-chip ${esc(t.status)}" data-cov="${esc(t.id)}" style="--w:${Math.max(0.35, t.weight)}"
      title="${esc(t.label)} · ad weight ${t.weight}${t.in_title ? " (in the title)" : ""} · ad says: ${esc((t.terms || []).join(", "))}\n${t.status === "covered" ? `Covered by ${t.covered_by.length} bullet(s)` : t.status === "skills-only" ? "Only in Skills — no bullet shows it" : "Not shown anywhere on the page"}">
      ${t.status === "covered" ? "✓" : t.status === "skills-only" ? "◐" : "⚠"} ${esc(t.short || t.label)}${t.status === "covered" ? ` <b>${t.covered_by.length}</b>` : ""}</span>`).join("")}</div>`;
}

// ======================= BULLET CHOOSER =======================
// One chooser for replacement bullets, shared by the Document view hover card (host "pop"), the "Library…"
// picker in Fields / the Résumés editor ("modal") and Library suggestions ("sugg:<job>"). Options are ranked
// for the job from /api/fit: the weight of the ad requirements an option answers, plus extra credit for
// requirements the page doesn't show in any bullet yet, minus requirements only the current bullet covers;
// your reviewed rank breaks ties. Retired variants (and historical wordings identical to them) never appear.
// Nothing changes until Use; Use offers Undo (a reverse setBullet / deleteBullet with expect).
UI.ch = new Map();       // chooser id -> state {host, doc, bid, job, q, hist, sel, open, all, checks}
UI.fitText = new Map();  // job|text -> {themes, relevance} | "loading"
let fitTextsOk = true;   // false when the server predates POST /api/fit/texts (then historical wordings show no chips)
const STACK_IDS = ["python", "java", "typescript"];
const wordCount = (t) => String(t || "").split(/\s+/).filter(Boolean).length;
const CH_LIMIT = 6;      // "different achievement" rows shown before "Show all"
function chState(id, init) {
  let s = UI.ch.get(id);
  if (!s || s.doc !== init.doc || s.bid !== init.bid || s.job !== init.job) { s = { id, q: "", hist: Boolean(UI.chHist), sel: 0, open: null, all: false, checks: new Map(), ...init }; UI.ch.set(id, s); }
  return s;
}
function fitTextGet(job, text, need) {
  if (!job || !text) return null;
  const v = UI.fitText.get(job + "|" + text);
  if (v && v !== "loading") return v;
  if (!v && fitTextsOk) need.push(text);
  return null;
}
function fitTextFetch(job, need) {
  const texts = [...new Set(need)]; if (!texts.length) return;
  texts.forEach(t => UI.fitText.set(job + "|" + t, "loading"));
  api("POST", "/api/fit/texts", { job, texts })
    .then(r => { texts.forEach((t, i) => UI.fitText.set(job + "|" + t, r.texts[i] || { themes: [], relevance: 0 })); chRefresh(); })
    .catch(() => { fitTextsOk = false; texts.forEach(t => UI.fitText.delete(job + "|" + t)); chRefresh(); });
}
/** Lines a bullet takes on the page, measured in a hidden, unzoomed copy of the Document view's paper
 *  (which mirrors the exported layout at a fixed width), so the count doesn't depend on the pane's zoom. */
function measureLines(text) {
  const k = text, c = measureLines.c;
  if (c.has(k)) return c.get(k);
  if (c.size > 3000) c.clear();
  let box = measureLines.box;
  if (!box) { box = measureLines.box = document.createElement("div"); box.className = "dv-paper dv-measure"; box.setAttribute("aria-hidden", "true"); box.innerHTML = '<ul><li class="dv-b"><span class="dv-bt"></span></li></ul>'; document.body.append(box); }
  const li = box.querySelector("li"); li.firstChild.textContent = text;
  const lh = parseFloat(getComputedStyle(li).lineHeight) || 17;
  const n = Math.max(1, Math.round(li.getBoundingClientRect().height / lh));
  c.set(k, n); return n;
}
measureLines.c = new Map();
function chModel(st) {
  const doc = S.docs.get(st.doc); if (!doc) return null;
  const content = doc.working.content;
  const fit = st.job ? fitFor(st.job, doc) : null;
  const W = new Map((fit?.themes || []).map(t => [t.id, t]));
  const cov = new Map((fit?.coverage?.themes || []).map(t => [t.id, t]));
  const need = [];
  const all = [];
  for (const s of content.sections) for (const e of s.entries || []) { for (const b of e.bullets) all.push({ b, e }); for (const r of e.roles || []) for (const b of r.bullets) all.push({ b, e, r }); }
  const usedAch = new Set(all.map(x => x.b.achievement).filter(Boolean));
  const stackCache = new Map();
  const stackOf = (e) => {
    if (!e) return [];
    if (stackCache.has(e.id)) return stackCache.get(e.id);
    let out = [];
    if (e.description) {
      const tf = fitTextGet(st.job, e.description, need);
      if (tf) out = tf.themes.filter(t => STACK_IDS.includes(t));
      else { const bs = all.filter(x => x.e === e).map(x => fit?.coverage?.bullets?.[x.b.id] || []); out = STACK_IDS.filter(t => W.has(t) && bs.length && bs.every(ts => ts.includes(t))); }
    }
    stackCache.set(e.id, out); return out;
  };
  const curOf = (bid) => {
    const f = all.find(x => x.b.id === bid); if (!f) return null;
    const v = f.b.variant ? S.variants.get(f.b.variant) : null;
    return { ...f, bid, text: f.b.text, v, rank: v?.ranking?.rank ?? null, themes: (fit?.coverage?.bullets?.[bid] || []).filter(t => W.has(t)) };
  };
  const retiredText = new Set([...S.variants.values()].filter(v => v.status === "retired").map(v => v.text));
  const opts = [], hist = [];
  let cur = null;
  if (st.bid) {
    cur = curOf(st.bid); if (!cur) return null;
    const info = bulletInfo(doc, st.bid); const exp = info?.exp, achId = info?.achId;
    if (exp) {
      for (const v of S.variants.values()) {
        if (v.experience !== exp.id || v.status === "retired" || v.text === cur.text) continue;
        const same = v.achievement === achId;
        if (!same && usedAch.has(exp.id + "/" + v.achievement)) continue;
        opts.push({ key: "v:" + v.id, kind: "variant", v, text: v.text, variant: v.id, achievement: exp.id + "/" + v.achievement, status: v.status, rank: v.ranking?.rank ?? null, group: same ? "same" : "other", target: cur });
      }
      const seen = new Set([...S.variants.values()].map(v => v.text)); // includes retired variants, so their wording never comes back as "historical"
      for (const a of exp.achievements) {
        const same = a.id === achId; if (!same && usedAch.has(exp.id + "/" + a.id)) continue;
        for (const w of a.draft_wordings || []) {
          if (seen.has(w.text) || retiredText.has(w.text) || w.text === cur.text) continue; seen.add(w.text);
          hist.push({ key: "h:" + a.id + ":" + hist.length, kind: "historical", w, text: w.text, variant: null, achievement: exp.id + "/" + a.id, status: "historical", rank: null, group: same ? "same" : "other", target: cur, src: (w.sources || []).map(s => s.document + (s.paragraph != null ? " ¶" + s.paragraph : "")).join(", ") });
        }
      }
    }
    st.exp = exp?.organisation_or_project || "";
  } else {
    for (const x of suggestionsFor(doc, st.job)) {
      if (x.v.status === "retired") continue;
      const t = x.bullet ? curOf(x.bullet.id) : null;
      opts.push({ key: "v:" + x.v.id, kind: "variant", v: x.v, text: x.v.text, variant: x.v.id, achievement: x.v.experience + "/" + x.v.achievement, status: x.v.status, rank: x.v.ranking?.rank ?? null, group: t ? "reword" : "add", target: t, org: S.experiences.get(x.v.experience)?.organisation_or_project || x.v.experience });
    }
  }
  const w = (t) => W.get(t)?.weight || 0, sum = (ts) => ts.reduce((s, t) => s + w(t), 0);
  const annotate = (o) => {
    let th = null;
    if (o.variant && fit?.variants?.[o.variant] && S.variants.get(o.variant)?.text === o.text) th = fit.variants[o.variant].themes;
    else { const tf = fitTextGet(st.job, o.text, need); if (tf) th = tf.themes; }
    o.known = Boolean(fit) && th != null;
    const stack = o.target ? stackOf(o.target.e) : [];
    o.themes = [...new Set([...(th || []), ...stack])].filter(t => W.has(t)).sort((a, b) => w(b) - w(a));
    const ct = o.target ? o.target.themes : [];
    o.gains = o.themes.filter(t => !ct.includes(t));
    o.loses = o.known ? ct.filter(t => !o.themes.includes(t)) : [];
    o.fills = o.gains.filter(t => (cov.get(t)?.status || "gap") !== "covered");
    o.only = o.loses.filter(t => { const c = cov.get(t); return c && c.covered_by.length === 1 && c.covered_by[0] === o.target.bid; });
    o.net = Math.round((sum(o.themes) + sum(o.fills) - sum(o.only)) * 100) / 100;
    o.dw = wordCount(o.text) - (o.target ? wordCount(o.target.text) : 0);
  };
  opts.forEach(annotate);
  const histOn = st.hist;
  if (histOn) hist.forEach(annotate);
  if (cur) cur.net = Math.round(sum(cur.themes) * 100) / 100;
  if (st.job) fitTextFetch(st.job, need);
  const cmp = (a, b) => (b.net - a.net) || ((a.rank ?? 999) - (b.rank ?? 999)) || ((a.status === "curated" ? 0 : 1) - (b.status === "curated" ? 0 : 1)) || ((a.kind === "historical") - (b.kind === "historical"));
  const list = [...opts, ...(histOn ? hist : [])].sort(cmp);
  for (const o of list) o.why = chWhy(o, cur, fit, W, cov);
  return { doc, fit, W, cov, cur, list, histCount: hist.length, hist, cmp };
}
function chWhy(o, cur, fit, W, cov) {
  const L = (ts) => { const n = ts.map(t => W.get(t)?.short || t); return n.length <= 1 ? n.join("") : n.slice(0, -1).join(", ") + " and " + n[n.length - 1]; };
  const rankTxt = () => o.rank != null && cur?.rank != null && o.rank !== cur.rank ? (o.rank < cur.rank ? `ranked higher (#${o.rank} vs #${cur.rank})` : `ranked lower (#${o.rank} vs #${cur.rank})`) : o.rank != null && cur && cur.rank == null ? `ranked #${o.rank}` : "";
  if (!fit) return [o.rank != null ? `Ranked #${o.rank}` : o.kind === "historical" ? "Historical wording" : "Unranked", "no target job, so ordered by your rank"].join("; ");
  if (!o.known) return o.kind === "historical" && !fitTextsOk ? "Requirements not checked for historical wordings on this server" : "Checking requirements…";
  const parts = [];
  const gap = o.fills.filter(t => (cov.get(t)?.status || "gap") === "gap"), sk = o.fills.filter(t => cov.get(t)?.status === "skills-only");
  if (gap.length) parts.push(`covers ${L(gap)}, which nothing else on the page does`);
  if (sk.length) parts.push(`shows ${L(sk)} in a bullet (now only in Skills)`);
  if (o.only.length) parts.push(`drops ${L(o.only)}, which only the current bullet covers`);
  if (!parts.length) {
    const more = o.gains.filter(t => !o.fills.includes(t));
    if (more.length && o.loses.length) parts.push(`trades ${L(o.loses)} for ${L(more)} (all still shown elsewhere)`);
    else if (more.length) parts.push(`adds ${L(more)} (already shown elsewhere)`);
    else if (o.loses.length) parts.push(`answers less: loses ${L(o.loses)} (still shown elsewhere)`);
    else if (o.themes.length) parts.push(o.target ? "answers the same requirements as the current bullet" : `answers ${L(o.themes)}`);
    else parts.push("answers none of the ad's requirements");
    const r = rankTxt(); if (r) parts.push(r);
  }
  const s = parts.slice(0, 2).join("; ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
const CH_GROUPS = {
  same: (st) => "Same achievement — other wordings",
  other: (st) => `Different ${st.exp ? esc(st.exp) + " " : ""}achievement — replaces this one`,
  reword: () => "Rewords a bullet already on the page",
  add: () => "Adds a new bullet",
};
function chooserHtml(st) {
  const m = chModel(st); if (!m) return '<p class="meta">This bullet is no longer in the working copy.</p>';
  const rr = UI.appRender.get(st.doc)?.r;
  const page = rr && rr.content_sha256 === m.doc.working.content_sha256 ? (rr.one_page ? '<span class="pill ok" title="The working copy fits one page now">page fits now</span>' : `<span class="pill warn">${rr.page_count} pages now</span>`) : "";
  const curRow = m.cur && st.host !== "pop" ? `<div class="ch-cur"><span class="meta">Current</span> <span>${esc(m.cur.text)}</span>
      <div class="ch-sub">${m.cur.v?.ranking ? `<span class="pill rank ${esc(m.cur.v.ranking.band)}">#${m.cur.v.ranking.rank}</span>` : ""}${m.cur.themes.map(t => `<span class="ch-chip has">${esc(m.W.get(t)?.short || t)}</span>`).join("")}<span class="meta">${wordCount(m.cur.text)} words</span></div></div>` : "";
  return `<div class="ch" data-chooser="${esc(st.id)}">
    ${curRow}
    <div class="ch-tools"><input type="search" class="compact" data-ch-q data-key="chq:${esc(st.id)}" placeholder="Filter by words or requirement…" aria-label="Filter options" aria-controls="chl-${esc(st.id)}" value="${esc(st.q)}">
      ${m.histCount ? `<label class="inline meta ch-hist"><input type="checkbox" data-ch-hist${st.hist ? " checked" : ""}> historical wordings (${m.histCount})</label>` : ""}${page}</div>
    <div class="ch-list" data-ch-list role="listbox" id="chl-${esc(st.id)}" aria-label="Replacement options">${chListHtml(st, m)}</div>
    <div class="meta ch-keys"><kbd>↑</kbd><kbd>↓</kbd> move · <kbd>Enter</kbd> use${st.bid ? " · <kbd>Shift</kbd>+<kbd>Enter</kbd> add below" : ""} · <kbd>→</kbd> details · <kbd>Esc</kbd> close</div>
  </div>`;
}
function chListHtml(st, m) {
  const q = st.q.trim().toLowerCase();
  const match = (o) => !q || `${o.text} ${o.variant || ""} ${o.status} ${o.src || ""} ${o.themes.map(t => (m.W.get(t)?.short || "") + " " + (m.W.get(t)?.label || "")).join(" ")}`.toLowerCase().includes(q);
  const shown = m.list.filter(match);
  const best = m.fit && shown.length ? shown[0] : null;
  const better = best && (!m.cur || best.net > m.cur.net);
  const flat = [];
  let maxGrow = 0, html = "";
  const groups = st.bid ? ["same", "other"] : ["reword", "add"];
  for (const g of groups) {
    let rows = shown.filter(o => o.group === g);
    if (!rows.length) continue;
    const total = rows.length;
    if (g === "other" && !q && !st.all && rows.length > CH_LIMIT) rows = rows.slice(0, CH_LIMIT);
    html += `<div class="ch-group" role="group" aria-label="${CH_GROUPS[g](st)}"><div class="ch-gh">${CH_GROUPS[g](st)} <span class="meta">${total}</span></div>`;
    for (const o of rows) {
      const i = flat.length; flat.push(o);
      html += chRowHtml(st, m, o, i, o === best ? (better ? "Best for this job" : "Top alternative") : "");
      if (st.host === "pop" && o.target) maxGrow = Math.max(maxGrow, measureLines(o.target.text + " " + o.text, o.target.bid) - measureLines(o.target.text, o.target.bid));
    }
    if (rows.length < total) html += `<button type="button" class="small ch-all" data-ch-act="all">Show all ${total}</button>`;
    html += "</div>";
  }
  st._flat = flat; st.maxGrow = maxGrow;
  if (st.sel >= flat.length) st.sel = Math.max(0, flat.length - 1);
  const hiddenHist = !st.hist && q ? m.hist.filter(o => o.text.toLowerCase().includes(q)).length : 0;
  const note = best && !better && m.cur ? `<p class="meta ch-note">Nothing here answers more of this ad than the current bullet; options are ordered by requirements, then your rank.</p>` : "";
  return note + (html || `<p class="meta">${q ? "No options match the filter." : st.bid ? "No other library wordings for this bullet." : "No variants share enough terms with this posting."}</p>`)
    + (hiddenHist ? `<p class="meta">${hiddenHist} historical wording${hiddenHist > 1 ? "s" : ""} match — <a href="#" data-ch-act="hist">include them</a></p>` : "");
}
function chRowHtml(st, m, o, i, bestLabel) {
  const sel = i === st.sel, open = st.open === o.key;
  const lab = (t) => esc(m.W.get(t)?.short || t);
  const ttl = (t, why) => esc(`${m.W.get(t)?.label || t} · ad weight ${m.W.get(t)?.weight ?? "?"}${why ? " · " + why : ""}`);
  const chips = [
    ...o.fills.map(t => `<span class="ch-chip fill" title="${ttl(t, (m.cov.get(t)?.status || "gap") === "gap" ? "not shown anywhere on the page yet" : "only in Skills now")}">+${lab(t)}</span>`),
    ...o.themes.filter(t => !o.fills.includes(t)).map(t => `<span class="ch-chip has" title="${ttl(t, "already shown on the page")}">${lab(t)}</span>`),
    ...o.only.map(t => `<span class="ch-chip lose" title="${ttl(t, "only the current bullet covers this; it would become a gap")}">−${lab(t)}</span>`),
    ...o.loses.filter(t => !o.only.includes(t)).map(t => `<span class="ch-chip drop" title="${ttl(t, "the current bullet covers this; other bullets still do")}">−${lab(t)}</span>`),
  ].join("");
  const r = o.v?.ranking;
  const rank = r ? `<span class="pill rank ${esc(r.band)}" title="${esc(`Your rank #${r.rank} of ${r.of} · ${r.band}${r.assessment ? " — " + r.assessment : ""}`)}">#${r.rank}</span>` : o.kind === "variant" ? '<span class="pill" title="Not in BULLET-RANKING.md">unranked</span>' : "";
  const status = o.kind === "historical" ? `<span class="pill hist" title="${esc("From " + (o.src || "an earlier résumé"))}">historical</span>`
    : o.status === "curated" ? '<span class="pill ok">curated</span>' : '<span class="pill warn proposed" title="Proposed wording that you haven\'t curated yet">proposed · uncurated</span>';
  let delta = "";
  if (o.target) {
    const dl = measureLines(o.text, o.target.bid) - measureLines(o.target.text, o.target.bid);
    delta = `<span class="ch-delta${dl > 0 ? " up" : dl < 0 ? " down" : ""}" title="${esc(`${o.dw >= 0 ? "+" : ""}${o.dw} words; ${dl >= 0 ? "+" : ""}${dl} line${Math.abs(dl) === 1 ? "" : "s"} on the page (estimated)`)}">${o.dw >= 0 ? "+" : "−"}${Math.abs(o.dw)}w${dl ? ` · ${dl > 0 ? "+" : "−"}${Math.abs(dl)} line${Math.abs(dl) > 1 ? "s" : ""}` : ""}</span>`;
  } else delta = `<span class="ch-delta up" title="A new bullet">+${measureLines(o.text)} line${measureLines(o.text) > 1 ? "s" : ""}</span>`;
  const ck = st.checks.get(o.key);
  const doc = S.docs.get(st.doc);
  const fitPill = ck === "loading" ? '<span class="meta">rendering…</span>' : ck && ck.sha === doc?.working.content_sha256 ? (ck.one ? '<span class="pill ok" title="Rendered with WordCraft">fits 1 page</span>' : `<span class="pill warn" title="Rendered with WordCraft">${ck.pages} pages</span>`) : "";
  const ghostAttr = st.host === "pop" && o.target ? ` data-ghost="bullet|${esc(o.target.bid)}" data-ghost-text="${esc(o.text)}"` : "";
  const target = !st.bid && o.target ? `<div class="meta">replaces: “${esc(o.target.text)}”</div>` : !st.bid ? `<div class="meta">adds to ${esc(o.org || "")}</div>` : "";
  return `<div class="ch-row${sel ? " sel" : ""}${open ? " open" : ""}${bestLabel ? " best" : ""}${o.status === "proposed" ? " proposed" : ""}" role="option" aria-selected="${sel}" aria-expanded="${open}" id="cho-${esc(st.id)}-${i}" data-ch-i="${i}"${ghostAttr}>
    <div class="ch-line">${bestLabel ? `<span class="ch-best">★ ${esc(bestLabel)}</span>` : ""}<span class="ch-text">${esc(o.text)}</span>${delta}${fitPill}
      <button type="button" class="small primary" data-ch-act="use" data-i="${i}">${o.target ? "Use" : "Add"}</button></div>
    <div class="ch-sub">${rank}${status}${chips}<span class="ch-why">${esc(o.why)}</span></div>
    ${open ? `<div class="ch-more">${target}<div class="ch-diff">${o.target ? `<del>${esc(o.target.text)}</del> ` : ""}<ins>${esc(o.text)}</ins></div>
      ${r?.assessment ? `<p class="meta"><b>Ranking note.</b> ${esc(r.assessment)}</p>` : ""}${o.kind === "historical" ? `<p class="meta">From ${esc(o.src || "an earlier résumé")}. Not a curated variant: check its numbers before using it.</p>` : ""}${o.status === "proposed" ? '<p class="meta">Proposed wording: not yet curated in the library.</p>' : ""}
      <div class="row">${st.bid ? `<button type="button" class="small" data-ch-act="add" data-i="${i}">Add below instead</button>` : ""}<button type="button" class="small" data-ch-act="fit" data-i="${i}" title="Render the page with this change, without applying it">Check page fit</button><button type="button" class="small" data-ch-act="preview" data-i="${i}">Page preview</button><span class="spacer"></span>${o.variant ? `<code class="meta">${esc(o.variant)}</code>` : ""}</div></div>` : ""}
  </div>`;
}
function chRenderList(root, st) {
  const m = chModel(st); if (!m) return;
  const list = root.querySelector("[data-ch-list]"); if (!list) return;
  list.innerHTML = chListHtml(st, m);
  const h = root.querySelector(".ch-hist"); if (h) h.lastChild.textContent = ` historical wordings (${m.histCount})`;
  const q = root.querySelector("[data-ch-q]"); if (q) q.setAttribute("aria-activedescendant", `cho-${st.id}-${st.sel}`);
}
function chRefresh() { for (const root of $$("[data-chooser]")) { const st = UI.ch.get(root.dataset.chooser); if (st) chRenderList(root, st); } }
function chSelect(root, st, i, { preview = true } = {}) {
  const n = (st._flat || []).length; if (!n) return;
  i = Math.max(0, Math.min(n - 1, i));
  st.sel = i;
  for (const r of $$("[data-ch-i]", root)) { const on = Number(r.dataset.chI) === i; r.classList.toggle("sel", on); r.setAttribute("aria-selected", String(on)); }
  const row = root.querySelector(`[data-ch-i="${i}"]`);
  root.querySelector("[data-ch-q]")?.setAttribute("aria-activedescendant", row?.id || "");
  row?.scrollIntoView({ block: "nearest" });
  if (preview && st.host === "pop") { const o = st._flat[i]; if (o?.target) ghost("bullet|" + o.target.bid, o.text); }
}
function chOps(doc, st, o, mode) {
  const f = o.target ? findBullet(doc.working.content, o.target.bid) : null;
  let op;
  if (f && mode === "replace") op = { op: "setBullet", bullet: f.b.id, text: o.text, expect: f.b.text, variant: o.variant || null, achievement: o.achievement || null };
  else if (f) op = { op: "insertBullet", parent: (f.r || f.e).id, after: f.b.id, text: o.text, variant: o.variant || null, achievement: o.achievement || null };
  else if (o.target) throw new Error("That bullet is no longer on the page");
  else op = suggestionOps(doc, o.variant)[0];
  const undo = op.op === "setBullet"
    ? () => [{ op: "setBullet", bullet: f.b.id, text: f.b.text, expect: String(o.text).trim(), variant: f.b.variant || null, achievement: f.b.achievement || null }]
    : (r) => r?.created_ids?.[0] ? [{ op: "deleteBullet", bullet: r.created_ids[0], expect: String(o.text).trim() }] : null;
  return { ops: [op], undo };
}
function chClose(st) {
  if (st.host === "pop") { unghost(); hidePop(); }
  else if (st.host === "modal" && $("#modal").open) $("#modal").close();
}
async function chApply(st, o, mode, fromKeyboard = false) {
  const doc = S.docs.get(st.doc);
  if (!doc || curDoc()?.id !== doc.id) return toast("That résumé is no longer open", true);
  if (o.variant && S.variants.get(o.variant)?.status === "retired") return toast("That variant has been retired, so it can't be used", true);
  const { ops, undo } = chOps(doc, st, o, mode);
  chClose(st);
  const r = await structural(ops);
  if (!r?.doc) return; // conflict dialog cancelled
  toastUndo(ops[0].op === "setBullet" ? "Bullet replaced" : "Bullet added", doc.id, undo(r), fromKeyboard);
}
async function chCheckFit(st, o) {
  const doc = S.docs.get(st.doc); if (!doc) return;
  const { ops } = chOps(doc, st, o, o.target ? "replace" : "add");
  st.checks.set(o.key, "loading"); chRefresh();
  try { const x = await api("POST", "/api/preview-ops", { doc: doc.id, ops }); st.checks.set(o.key, { pages: x.render.page_count, one: x.render.one_page, sha: doc.working.content_sha256 }); }
  catch (e) { st.checks.delete(o.key); toast(e.message, true); }
  chRefresh();
}
async function chPreview(st, o, mode) {
  const doc = S.docs.get(st.doc); if (!doc) return;
  const { ops } = chOps(doc, st, o, mode);
  chClose(st);
  toast("Rendering the page with this change…");
  const x = await api("POST", "/api/preview-ops", { doc: doc.id, ops });
  UI.preview = { ...x.render, ref: "proposal", label: "Suggested change (not applied)", working: false, lint: x.lint, apply: ops }; UI.previewFor = doc.id;
  scheduleRender(["doc"]);
}
function toastUndo(msg, docId, ops, focus) {
  if (!ops) return toast(msg);
  const t = $("#toast"); t.className = "toast"; t.hidden = false;
  t.innerHTML = `${esc(msg)} <button type="button" class="small" data-undo>Undo</button>`;
  UI.undo = { docId, ops };
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 12000);
  if (focus) t.querySelector("[data-undo]").focus({ preventScroll: true });
}
function setupChooser() {
  const stOf = (el) => { const root = el?.closest?.("[data-chooser]"); return root ? [root, UI.ch.get(root.dataset.chooser)] : [null, null]; };
  const modeOf = (st, o) => (o.target ? "replace" : "add");
  document.addEventListener("toggle", (e) => { if (e.target.matches?.("[data-pop-why]")) UI.popWhyOpen = e.target.open; }, true);
  document.addEventListener("input", (e) => {
    if (!e.target.matches?.("[data-ch-q]")) return; const [root, st] = stOf(e.target); if (!st) return;
    st.q = e.target.value; st.sel = 0; st.open = null; unghost(); chRenderList(root, st);
  });
  document.addEventListener("change", (e) => {
    if (!e.target.matches?.("[data-ch-hist]")) return; const [root, st] = stOf(e.target); if (!st) return;
    st.hist = UI.chHist = e.target.checked; st.sel = 0; chRenderList(root, st);
  });
  document.addEventListener("mouseover", (e) => {
    const row = e.target.closest?.("[data-ch-i]"); if (!row) return; const [root, st] = stOf(row); if (!st) return;
    const i = Number(row.dataset.chI); if (i !== st.sel) chSelect(root, st, i, { preview: false });
  });
  document.addEventListener("click", guard(async (e) => {
    const [root, st] = stOf(e.target); if (!st) return;
    const b = e.target.closest("[data-ch-act]");
    if (b) {
      e.preventDefault();
      const act = b.dataset.chAct;
      if (act === "all") { st.all = true; return chRenderList(root, st); }
      if (act === "hist") { st.hist = UI.chHist = true; const c = root.querySelector("[data-ch-hist]"); if (c) c.checked = true; return chRenderList(root, st); }
      const o = st._flat?.[Number(b.dataset.i)]; if (!o) return;
      if (act === "use") return chApply(st, o, modeOf(st, o));
      if (act === "add") return chApply(st, o, "add");
      if (act === "fit") return chCheckFit(st, o);
      if (act === "preview") return chPreview(st, o, modeOf(st, o));
      return;
    }
    const row = e.target.closest("[data-ch-i]");
    if (row && !e.target.closest("button, a, input, .ch-more")) {
      const i = Number(row.dataset.chI), o = st._flat[i]; if (!o) return;
      st.sel = i; st.open = st.open === o.key ? null : o.key; chRenderList(root, st);
    }
  }));
  document.addEventListener("keydown", guard(async (e) => {
    // a hover card that isn't pinned: ↑/↓ pin it and move into its chooser
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && POP.el && !POP.el.hidden && POP.key?.startsWith("bullet:") && !POP.el.contains(document.activeElement)
      && !document.activeElement?.isContentEditable && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "") && !$("dialog[open]")) {
      const root = POP.el.querySelector("[data-chooser]"); const st = root && UI.ch.get(root.dataset.chooser); if (!st) return;
      e.preventDefault(); POP.pinned = true; POP.el.classList.add("pinned");
      root.querySelector("[data-ch-q]")?.focus({ preventScroll: true }); return chSelect(root, st, st.sel);
    }
    const [root, st] = stOf(e.target); if (!st) return;
    const n = (st._flat || []).length;
    const inInput = e.target.matches("input[type=search]");
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); return chSelect(root, st, st.sel + (e.key === "ArrowDown" ? 1 : -1)); }
    if (e.key === "Home" && !inInput || e.key === "End" && !inInput) { e.preventDefault(); return chSelect(root, st, e.key === "Home" ? 0 : n - 1); }
    if (e.key === "Enter" && !e.target.closest("button, a, label")) {
      e.preventDefault(); const o = st._flat?.[st.sel]; if (!o) return;
      return chApply(st, o, e.shiftKey && st.bid ? "add" : modeOf(st, o), true);
    }
    if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && (!inInput || (e.key === "ArrowRight" ? e.target.selectionStart === e.target.value.length : e.target.selectionStart === 0 && e.target.selectionEnd === 0))) {
      const o = st._flat?.[st.sel]; if (!o) return;
      const want = e.key === "ArrowRight" ? o.key : null; if (st.open === want) return;
      e.preventDefault(); st.open = want; chRenderList(root, st); root.querySelector(`[data-ch-i="${st.sel}"]`)?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (e.key === "Escape" && st.host.startsWith("sugg") && st.q) { e.preventDefault(); st.q = ""; e.target.value = ""; chRenderList(root, st); }
  }));
  $("#toast").addEventListener("click", guard(async (e) => {
    if (!e.target.closest("[data-undo]") || !UI.undo) return;
    const { docId, ops } = UI.undo; UI.undo = null; $("#toast").hidden = true;
    try { const r = await api("POST", `/api/docs/${docId}/patch`, { ops }); S.docs.set(r.doc.id, r.doc); scheduleRender(["doc"]); toast("Undone"); }
    catch (err) { if (err.code === "conflict") toast("That bullet changed since, so it wasn't undone. Restore it from History.", true); else throw err; }
  }));
}

// ======================= COVER LETTERS =======================
const letterFor = (jobId) => [...S.letters.values()].find(l => l.job === jobId) || null;
const letterDirty = (L) => L && L.versions.length && L.versions[L.versions.length - 1].paragraphs.map(p => p.text).join("\u0001") !== L.working.paragraphs.map(p => p.text).join("\u0001");
UI.letterRender = new Map();
function ensureLetterRender(L) {
  const key = L.id + "|" + L.rev; const c = UI.letterRender.get(L.id);
  if (c && (c.key === key || c.loading === key)) return;
  UI.letterRender.set(L.id, { ...(c || {}), loading: key });
  clearTimeout(ensureLetterRender.t);
  ensureLetterRender.t = setTimeout(async () => {
    try { const r = await api("POST", `/api/letters/${L.id}/render`); UI.letterRender.set(L.id, { key, r }); }
    catch (e) { UI.letterRender.set(L.id, { key, error: e.message }); }
    if (UI.tab === "applications") renderApplications();
  }, c ? 600 : 0);
}
function appLetterHtml(r) {
  const { j } = r;
  const L = letterFor(j.id);
  if (!L) return `<div class="apps-pane-body"><h3>Cover letter</h3><p class="meta">Drafts a letter from your assigned résumé's own bullets and the ad's requirements: an opening that names what the role focuses on, two paragraphs of evidence chosen to cover different requirements, and a closing. Nothing is invented; the "why this company" paragraph is left for you (it's marked until you write it).</p>
    <div class="row"><button type="button" class="primary" data-letter-act="generate">Generate cover letter</button></div></div>`;
  const mode = UI.letterMode || "doc";
  const dirty = letterDirty(L);
  const open = L.working.paragraphs.filter(p => p.needs_input).length;
  const rr = UI.letterRender.get(L.id); const pr = rr?.key === L.id + "|" + L.rev ? rr.r : null;
  const words = L.working.paragraphs.map(p => p.text).join(" ").split(/\s+/).filter(Boolean).length;
  const head = `<div class="apps-res-head">
    <div class="row"><b>Cover letter</b><code>v${L.versions.length}${dirty ? "+" : ""}</code><span class="meta">${words} words</span>
      ${pr ? (pr.one_page ? '<span class="pill ok">fits one page</span>' : `<span class="pill warn">${pr.page_count} pages</span>`) : '<span class="meta">checking page fit…</span>'}
      ${open ? `<span class="pill warn">${open} paragraph${open > 1 ? "s" : ""} for you to write</span>` : ""}${dirty ? '<span class="pill warn">unsaved version</span>' : ""}
      <span class="meta">from <code>${esc(L.generation?.resume_ref || "")}</code></span></div>
    <div class="row"><nav class="seg" aria-label="Letter view">${[["doc", "Document"], ["page", "PDF page"], ["versions", `Versions (${L.versions.length})`]].map(([k, l]) => `<button type="button" class="small" data-letter-mode="${k}" aria-pressed="${mode === k}">${l}</button>`).join("")}</nav>
      <span class="spacer"></span>
      <button type="button" class="small primary" data-letter-act="pdf" ${open ? 'disabled title="Write the marked paragraph first"' : ""}>PDF</button><button type="button" class="small" data-letter-act="docx" ${open ? "disabled" : ""}>DOCX</button><button type="button" class="small" data-letter-act="text">Copy text</button>
      <button type="button" class="small" data-letter-act="regenerate" title="Draft again from the current résumé and ad; your current text is kept as a version">Regenerate</button></div>
    ${dirty ? `<div class="row commit-bar"><input class="compact grow" data-key="letter-msg" data-letter-msg placeholder="Version note (e.g. Wrote the why paragraph)"><button type="button" class="small primary" data-letter-act="commit">Save version</button></div>` : ""}
  </div>`;
  let body;
  if (mode === "page") {
    ensureLetterRender(L);
    body = pr ? `<p class="meta">${pr.page_count} page${pr.page_count > 1 ? "s" : ""} · <a href="/files/${esc(pr.dir)}/letter.pdf" target="_blank">Open this PDF ↗</a></p>${pagesHtml(pr)}` : `<p class="meta">${rr?.error ? "Render failed: " + esc(rr.error) : "Rendering with WordCraft…"}</p>`;
  } else if (mode === "versions") {
    body = `<div class="stack">${[...L.versions].reverse().map(v => `<div class="variant"><div class="row-between"><b>v${v.n} · ${esc(v.message)}</b><span class="meta">${esc(v.by)} · ${new Date(v.at).toLocaleString("en-AU")}</span></div>
      <details><summary class="meta">Show text</summary><div class="ad-desc">${esc(v.paragraphs.map(p => p.text).join("\n\n"))}</div></details>
      <div class="row"><button type="button" class="small" data-letter-restore="${v.n}">Restore to working copy</button></div></div>`).join("")}</div>`;
  } else {
    ensureLetterRender(L);
    const ed = (key, value, tag, cls = "", ph = "") => {
      const pend = UI.pending.get(key); const conflict = UI.conflicts.has(key);
      return `<${tag} class="${cls} dv-ed${pend ? " dirty" : ""}${conflict ? " conflict" : ""}" contenteditable="plaintext-only" spellcheck="true" data-led="${esc(key)}" data-key="${esc(key)}"${ph ? ` data-ph="${esc(ph)}"` : ""}>${esc(pend ? pend.value : value)}</${tag}>`;
    };
    body = `<div class="dv-bar"><span class="meta dv-legend">Hover a paragraph to see where it came from · click to edit · Enter starts a new paragraph, Shift+Enter a new line</span></div>
      <div class="dv-paper letter" data-letterview="${esc(L.id)}">
        <h1 class="cl-name">${esc(L.header.name)}</h1>
        <div class="dv-contact">${(L.header.contact || []).map(c => `<span>${esc(c.text)}</span>`).join('<span class="dv-sep">·</span>')}</div><hr>
        ${ed("lh|date", L.date || "", "div", "cl-date")}
        ${ed("lh|recipient", L.header.recipient || "", "div", "cl-recipient")}
        ${L.working.paragraphs.map(p => `<div class="cl-p ${esc(p.kind)}${p.needs_input ? " needs" : ""}${p.edited ? " edited" : ""}" data-lpop="${esc(p.id)}"><span class="dv-handle" data-lpin="${esc(p.id)}" title="Where this came from">⋮</span>${ed("lp|" + p.id, p.text, "p", "", "Write this paragraph…")}</div>`).join("")}
      </div>`;
  }
  return head + `<div class="apps-pane-body" data-scroll="res">${body}</div>` + `<div class="app-composer">
    <div class="row-between"><b>Ask the AI to improve the letter</b><span class="meta">${(() => { const acts = [...S.actions.values()].filter(a => a.type === "write-cover-letter" && a.inputs?.letter === L.id && !["completed", "cancelled"].includes(a.state)); return acts.length ? `${acts.length} request(s) with the agent: ${acts.map(a => esc(a.state)).join(", ")}` : "An agent edits the letter and saves a version you can compare or restore"; })()}</span></div>
    <textarea rows="2" data-key="lsugg:${esc(L.id)}" data-letter-sugg="${esc(L.id)}" placeholder="e.g. Make the opening warmer; mention the 10–12 week delivery cycle; tighten to 250 words">${esc(UI.pending.get("lsugg:" + L.id)?.value || "")}</textarea>
    <div class="row"><button type="button" class="small primary" data-letter-act="ai">Send to AI agent</button><span class="spacer"></span><span class="meta">Facts come only from your résumé and evidence; the agent never invents a reason for applying.</span></div></div>`;
}
function popLetterHtml(L, pidv) {
  const p = L.working.paragraphs.find(x => x.id === pidv); if (!p) return "";
  const gen = L.generation || {};
  const srcs = (p.sources || []);
  const label = { salutation: "Greeting", opening: "Opening", evidence: "Evidence", why: "Why this company", closing: "Closing", signoff: "Sign-off", body: "Paragraph" }[p.kind] || "Paragraph";
  return `<div class="dv-pop-head"><b>${esc(label)}</b><span class="spacer"></span><button type="button" class="small" data-lpa="close">✕</button></div>
    ${p.needs_input ? '<p class="lint">This one is yours: say in your own words why you want this job. The generator never invents motivation.</p>' : ""}
    ${p.edited ? '<p class="meta">Edited since it was generated.</p>' : ""}
    ${(p.themes || []).length ? `<p>Answers: ${(p.themes || []).map(t => `<span class="pill theme covered">${esc([...UI.fit.values()].find(v => v && v !== "loading" && v.job === L.job)?.themes.find(x => x.id === t)?.short || t)}</span>`).join(" ")}</p>` : ""}
    ${srcs.length ? `<h4>Built from</h4>${srcs.map(s => s.bullet ? `<div class="dv-alt"><div>${esc(s.text)}</div><div class="meta">${esc(s.org)} · résumé bullet <code>${esc(s.bullet)}</code>${s.variant ? ` · variant <code>${esc(s.variant)}</code>` : ""}</div></div>`
      : s.summary ? `<div class="dv-alt"><div>${esc(s.text)}</div><div class="meta">résumé summary</div></div>` : s.ad ? `<div class="dv-alt"><div>“${esc(s.text)}”</div><div class="meta">from the ad</div></div>` : "").join("")}` : '<p class="meta">No recorded source (written by hand or by an agent).</p>'}
    <div class="dv-ask"><textarea rows="2" data-lpa-ask placeholder="Ask the AI to rework this paragraph"></textarea>
      <div class="row"><button type="button" class="small primary" data-lpa="ask">Send to AI agent</button><span class="spacer"></span><button type="button" class="small" data-lpa="move" data-delta="-1">↑</button><button type="button" class="small" data-lpa="move" data-delta="1">↓</button><button type="button" class="small danger" data-lpa="delete">Delete</button></div></div>`;
}
function showLetterPop(target, pinned = false) {
  const r = appSel(); const L = r && letterFor(r.j.id); if (!L) return;
  const pidv = target.dataset.lpop || target.dataset.lpin;
  const el = popEl(); const html = popLetterHtml(L, pidv); if (!html) return hidePop();
  POP.key = "letter:" + pidv; POP.pinned = pinned; el.innerHTML = html; el.hidden = false; el.classList.toggle("pinned", pinned);
  const anchor = target.closest(".cl-p") || target; $$(".cl-p.hot").forEach(x => x.classList.remove("hot")); anchor.classList.add("hot");
  const rect = anchor.getBoundingClientRect(), pane = $("[data-app-res]").getBoundingClientRect();
  const w = Math.min(560, pane.width - 24); el.style.width = w + "px";
  el.style.left = Math.max(pane.left + 12, Math.min(rect.left, pane.right - w - 12)) + "px";
  const floor = Math.max(pane.top, 8), below = window.innerHeight - rect.bottom - 14, above = rect.top - floor - 8;
  const useBelow = below >= Math.min(el.scrollHeight, 300) || below >= above; const room = Math.max(160, useBelow ? below : above);
  el.style.maxHeight = Math.min(room, window.innerHeight * 0.7) + "px";
  el.style.top = (useBelow ? rect.bottom + 6 : Math.max(floor, rect.top - Math.min(el.scrollHeight, room) - 6)) + "px";
  const srcTerms = (L.working.paragraphs.find(x => x.id === pidv)?.sources || []).filter(s => s.ad).map(s => s.text);
  if (srcTerms.length) highlightAd(toks(srcTerms.join(" ")).size ? [...toks(srcTerms[0])].slice(0, 6) : []);
}
async function letterFlush(key) {
  const pend = UI.pending.get(key); if (!pend || pend.inflight || UI.conflicts.has(key)) return;
  pend.inflight = true; const sent = pend.value;
  const [, k] = key.split("|");
  const op = key.startsWith("lh|") ? { op: "header", field: k, value: sent } : { op: "set", id: k, text: sent, expect: pend.expect };
  try {
    const x = await api("POST", `/api/letters/${pend.letter}/patch`, { ops: [op] }); S.letters.set(x.letter.id, x.letter);
    const now = UI.pending.get(key); if (now && now.value === sent) UI.pending.delete(key); else if (now) { now.expect = sent; now.inflight = false; setTimeout(() => letterFlush(key), 50); }
  } catch (e) {
    pend.inflight = false;
    if (e.code === "conflict") { const L = await api("GET", "/api/letters/" + pend.letter); S.letters.set(L.id, L); UI.conflicts.set(key, { theirs: e.details?.current ?? "(deleted)" }); toast("That paragraph changed elsewhere; your text is kept. Save again to overwrite, or reload.", true); }
    else toast(e.message, true);
  }
  scheduleRender(["letter"]);
}
async function letterOps(L, ops, msg) {
  const x = await api("POST", `/api/letters/${L.id}/patch`, { ops }); S.letters.set(x.letter.id, x.letter); scheduleRender(["letter"]); if (msg) toast(msg); return x;
}
function setupLetters() {
  const root = $("#applications");
  root.addEventListener("click", guard(async (e) => {
    const q = (s) => e.target.closest(s);
    if (q("[data-app-side]") && false) return;
    if (q("[data-app-kind]")) { UI.appKind = q("[data-app-kind]").dataset.appKind; lsSet("wb.appKind", UI.appKind); hidePop(); return renderApplications(); }
    if (q("[data-letter-mode]")) { UI.letterMode = q("[data-letter-mode]").dataset.letterMode; hidePop(); return renderApplications(); }
    if (q("[data-lpin]")) { e.preventDefault(); return showLetterPop(q("[data-lpin]"), true); }
    if (q("[data-letter-restore]")) {
      const r = appSel(); const L = letterFor(r.j.id); const n = Number(q("[data-letter-restore]").dataset.letterRestore);
      if (!(await ask({ title: `Restore v${n}?`, text: "Your current text is kept as a version first.", ok: "Restore" }))) return;
      const x = await api("POST", `/api/letters/${L.id}/restore`, { version: n }); S.letters.set(x.id, x); UI.letterMode = "doc"; return renderApplications();
    }
    const b = q("[data-letter-act]"); if (!b) return;
    const r = appSel(); if (!r) return; const L = letterFor(r.j.id); const act = b.dataset.letterAct;
    if (act === "generate" || act === "regenerate") {
      if (act === "regenerate" && !(await ask({ title: "Regenerate the cover letter?", text: "Drafts again from the job's current résumé and the ad. Your current text is saved as a version first, so nothing is lost.", ok: "Regenerate" }))) return;
      toast("Drafting from your résumé and the ad…");
      const x = await api("POST", "/api/letters", { job: r.j.id }); S.letters.set(x.id, x); UI.letterMode = "doc"; renderApplications(); return toast("Draft ready. Write the marked “why” paragraph in your own words.");
    }
    if (!L) return;
    if (act === "commit") { const m = (root.querySelector("[data-letter-msg]")?.value || "").trim(); for (const k of [...UI.pending.keys()]) if (k.startsWith("lp|") || k.startsWith("lh|")) await letterFlush(k); const x = await api("POST", `/api/letters/${L.id}/commit`, { message: m || "Edited" }); S.letters.set(x.id, x); renderApplications(); return toast(`Saved v${x.versions.length}`); }
    if (act === "pdf" || act === "docx") {
      toast("Preparing " + act.toUpperCase() + "…");
      const x = await api("POST", `/api/letters/${L.id}/export`, { formats: [act] });
      const f = x.files[0]; const a = Object.assign(document.createElement("a"), { href: `/files/exports/${x.id}/${f.file}`, download: f.file }); document.body.append(a); a.click(); a.remove();
      return toast(`${f.file} · ${x.ref}`);
    }
    if (act === "text") {
      const { text } = await api("GET", `/api/letters/${L.id}/text`);
      const fallback = () => { modal(`<h3>Cover letter text</h3><textarea rows="24" style="width:100%">${esc(text)}</textarea>`); $("#modal textarea")?.select(); };
      try { const ok = await Promise.race([navigator.clipboard.writeText(text).then(() => true), new Promise(res => setTimeout(() => res(false), 1500))]); return ok ? toast("Copied the letter text") : fallback(); } catch { return fallback(); }
    }
    if (act === "ai") {
      const text = (root.querySelector("[data-letter-sugg]")?.value || "").trim(); if (!text) return toast("Write what you want changed first", true);
      const a = await api("POST", `/api/letters/${L.id}/request`, { instructions: text }); UI.pending.delete("lsugg:" + L.id); renderApplications();
      return toast(`Queued ${a.id}. The agent's edit arrives as a new version you can compare or restore.`);
    }
  }));
  root.addEventListener("input", (e) => {
    const t = e.target;
    if (t.dataset?.letterSugg) UI.pending.set("lsugg:" + t.dataset.letterSugg, { value: t.value });
    const el = t.closest?.("[data-led]"); if (!el) return;
    const key = el.dataset.led; const r = appSel(); const L = letterFor(r.j.id); if (!L) return;
    const prev = UI.pending.get(key);
    const cur = key.startsWith("lh|") ? (key === "lh|date" ? L.date : L.header.recipient) : L.working.paragraphs.find(p => p.id === key.slice(3))?.text;
    UI.pending.set(key, { letter: L.id, value: el.innerText.replace(/\n$/, ""), expect: prev ? prev.expect : cur, inflight: false });
    el.classList.add("dirty");
    clearTimeout(saveTimers.get(key)); saveTimers.set(key, setTimeout(() => letterFlush(key), 700));
  });
  root.addEventListener("focusout", (e) => {
    const el = e.target.closest?.("[data-led]"); if (!el) return;
    const k = el.dataset.led; if (UI.pending.has(k)) { clearTimeout(saveTimers.get(k)); letterFlush(k); }
    setTimeout(() => { if (!document.activeElement?.closest?.("[data-letterview]")) renderApplications(); }, 0);
  });
  root.addEventListener("keydown", guard(async (e) => {
    const el = e.target.closest?.("[data-led]"); if (!el || !el.dataset.led.startsWith("lp|")) return;
    if (e.key === "Escape") return el.blur();
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    const r = appSel(); const L = letterFor(r.j.id); const key = el.dataset.led;
    clearTimeout(saveTimers.get(key)); if (UI.pending.has(key)) await letterFlush(key);
    const x = await letterOps(S.letters.get(L.id), [{ op: "insert", after: key.slice(3), text: "" }]);
    UI.focusAfter = "lp|" + x.created_ids[0]; el.blur();
  }));
  root.addEventListener("mouseover", (e) => {
    const t = e.target.closest("[data-letterview] [data-lpop]"); if (!t || POP.pinned) return;
    if (document.activeElement?.isContentEditable && document.activeElement.closest("[data-letterview]")) return;
    clearTimeout(POP.hideT); if (POP.key === "letter:" + t.dataset.lpop && !POP.el?.hidden) return;
    clearTimeout(POP.showT); POP.showT = setTimeout(() => showLetterPop(t), POP.el && !POP.el.hidden ? 120 : 350);
  });
  root.addEventListener("mouseout", (e) => { const t = e.target.closest("[data-letterview] [data-lpop]"); if (!t || t.contains(e.relatedTarget)) return; clearTimeout(POP.showT); if (!POP.pinned) POP.hideT = setTimeout(hidePop, 300); });
  popEl().addEventListener("click", guard(async (e) => {
    const b = e.target.closest("[data-lpa]"); if (!b || !POP.key?.startsWith("letter:")) return;
    const pidv = POP.key.slice(7); const r = appSel(); const L = letterFor(r.j.id); const p = L?.working.paragraphs.find(x => x.id === pidv); if (!p) return hidePop();
    const k = b.dataset.lpa;
    if (k === "close") return hidePop();
    if (k === "move") { await letterOps(L, [{ op: "move", id: pidv, delta: Number(b.dataset.delta) }]); return hidePop(); }
    if (k === "delete") { hidePop(); return letterOps(L, [{ op: "delete", id: pidv, expect: p.text }], "Paragraph deleted (restore from Versions)"); }
    if (k === "ask") {
      const text = (POP.el.querySelector("[data-lpa-ask]")?.value || "").trim(); if (!text) return toast("Write what you want changed first", true);
      const a = await api("POST", `/api/letters/${L.id}/request`, { instructions: text, paragraph: pidv }); hidePop(); return toast(`Queued ${a.id} for this paragraph.`);
    }
  }));
}
function focusLetterField(spec) {
  const el = $(`[data-letterview] [data-led="${CSS.escape(spec)}"]`); if (!el) return false;
  el.focus(); const rg = document.createRange(); rg.selectNodeContents(el); rg.collapse(false); getSelection().removeAllRanges(); getSelection().addRange(rg); return true;
}

// ======================= tabs & boot =======================
/** The editable page is laid out at true A4 width (595pt) and zoomed to fit its pane, so wrapping matches the PDF. */
function fitPapers() {
  for (const paper of $$("#applications .dv-paper")) {
    const avail = paper.parentElement.clientWidth - 6; const full = 793.33; // 595pt in CSS px
    const z = Math.max(0.55, Math.min(1.15, avail / full));
    if (Math.abs((Number(paper.style.zoom) || 1) - z) > 0.005) paper.style.zoom = z.toFixed(3);
  }
}
function topHeight() { const h = $("header.top")?.offsetHeight || 50; document.documentElement.style.setProperty("--top-h", h + "px"); }
function switchTab(tab) {
  UI.tab = tab; lsSet("wb.tab", tab); document.body.dataset.tab = tab; topHeight();
  for (const b of $$("#tabs [data-tab]")) b.setAttribute("aria-pressed", String(b.dataset.tab === tab));
  for (const v of $$(".view")) v.hidden = v.id !== "view-" + tab;
  scheduleRender(["*"]);
}
async function boot() {
  const ht = location.hash.match(/tab=(\w+)/); if (ht) UI.tab = ht[1];
  $("#actor").value = lsGet("wb.actor", "");
  $("#actor").addEventListener("change", () => lsSet("wb.actor", actor()));
  $("#tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-tab]"); if (b) switchTab(b.dataset.tab); });
  setupJobs(); setupResumes(); setupResumes($("#view-applications")); setupLibrary(); setupQueue(); setupApplications(); setupDocView(); setupLetters(); setupChooser();
  window.addEventListener("resize", () => { topHeight(); fitPapers(); });
  window.addEventListener("beforeunload", (e) => { if ([...UI.pending.keys()].some(k => /\|/.test(k))) { e.preventDefault(); e.returnValue = ""; } });
  loadBootstrap(await api("GET", "/api/bootstrap"));
  connect();
  switchTab(UI.tab);
}
boot().catch((e) => { document.body.insertAdjacentHTML("afterbegin", `<p class="banner bad">Could not load: ${esc(e.message)}</p>`); });
window.__wb = { S, UI };
