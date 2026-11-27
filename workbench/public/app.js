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
  variants: new Map(), experiences: new Map(), presets: new Map(), usage: new Map(), exports: new Map(),
  settings: { contract_discount_percent: 30 }, problems: new Map(), statuses: [], libraryMeta: {},
  epoch: null, seq: 0, log: [],
};
const UI = {
  tab: lsGet("wb.tab", "jobs"), view: "browse", page: 0, open: new Set(), detail: new Map(),
  doc: lsGet("wb.doc", "master"), pending: new Map(), conflicts: new Map(), preview: null, previewFor: null,
};
const actor = () => ($("#actor").value.trim() || "editor");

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
const KIND = { job: "jobs", jobState: "jobState", note: "notes", action: "actions", doc: "docs", revision: "revisions", proposal: "proposals", variant: "variants", experience: "experiences", preset: "presets", usage: "usage", export: "exports" };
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
  if (UI.tab === "applications" && (all || ["job", "jobState", "doc", "revision", "note", "usage", "export", "proposal"].some(k => kinds.has(k)))) renderApplications();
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
        <div class="box-head"><h4>Résumé</h4><span class="meta">${resolved.implicit ? `Master by reference · <code>${esc(resolved.revision)}</code>` : `Assigned · <code>${esc(resolved.revision)}</code>`}</span></div>
        ${resolved.implicit ? "" : `<p class="assigned"><b>${esc(assignedDoc?.title || resolved.doc)}</b></p>`}
        <div class="row nowrap"><select class="compact grow" data-key="as:${esc(j.id)}" data-assign-select="${esc(j.id)}" aria-label="Saved résumé or draft to assign"><option value="">Assign a saved résumé or draft…</option>${docOptions}</select><button type="button" class="small" data-assign="${esc(j.id)}">Assign</button></div>
        <div class="row"><button type="button" class="primary small" data-start-draft="${esc(j.id)}">Start draft from master</button>${st.assigned_doc ? `<button type="button" class="small" data-open-doc="${esc(st.assigned_doc)}">Open</button><button type="button" class="small" data-unassign="${esc(j.id)}" title="Back to the master by reference">Clear</button>` : ""}</div>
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
  const ta = $(`[data-note-draft="${CSS.escape(key)}"]`);
  const body = ta.value.trim(); if (!body) return toast("Write the note first", true);
  const [kind, verdict] = $(`[data-note-kind="${CSS.escape(key)}"]`).value.split(":");
  const n = await api("POST", "/api/notes", { target: JSON.parse(btn.dataset.target), kind, verdict, body });
  S.notes.set(n.id, n); UI.pending.delete("note:" + key); ta.value = "";
  scheduleRender(["note"]);
}

// ======================= RÉSUMÉS =======================
function openDoc(id) { UI.doc = id; lsSet("wb.doc", id); UI.preview = null; switchTab("resumes"); }
const curDoc = () => S.docs.get(UI.doc) || S.docs.get("master");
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
    <button type="button" data-swap="${esc(b.id)}" title="Swap with a library variant or historical wording">Library…</button><button type="button" class="danger" data-del="${esc(b.id)}" title="Delete bullet">✕</button></div>
    <div class="bullet-meta">${b.achievement ? `evidence: <b>${esc(b.achievement)}</b>${b.achievement_basis ? ` (${esc(b.achievement_basis)})` : ""}` : "no linked evidence"}${v ? ` · variant <code>${esc(v.id)}</code>` : ""}${issues.map(i => `<div class="lint">⚠ ${esc(i.message)}</div>`).join("")}</div></div>`;
}
function editorHtml(doc) {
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
    <h4>Reference</h4><a href="/files/resumes/master/reference/reference-resume.pdf" target="_blank">November reference PDF</a><br>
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
    ${open ? suggestionsFor(doc, jobId).map((x, i) => `<div class="suggest"><div>${esc(x.v.text)}</div><div class="meta">${rankBadge(x.v)} ${esc(x.v.id)} · ${x.fits.length ? "fits " + esc(x.fits.map(l => LANE_LABEL[l]).join(", ")) + " · " : ""}${x.preset ? "in preset · " : ""}matches: ${esc(x.hits.slice(0, 8).join(", ") || "—")}</div>
      <div class="row">${x.bullet ? `<span class="meta">would replace: “${esc(x.bullet.text.slice(0, 70))}…”</span>` : `<span class="meta">would be added to ${esc(x.v.experience)}</span>`}
      <button type="button" data-sugg="preview" data-vid="${esc(x.v.id)}">Preview page</button><button type="button" data-sugg="use" data-vid="${esc(x.v.id)}">Use</button></div></div>`).join("") || '<p class="meta">No variants share enough terms with this posting.</p>' : ""}`;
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
async function suggestionAction(btn) {
  const doc = curDoc(); const ops = suggestionOps(doc, btn.dataset.vid);
  if (btn.dataset.sugg === "use") return structural(ops, "Variant applied");
  toast("Rendering preview of the suggestion…");
  const r = await api("POST", "/api/preview-ops", { doc: doc.id, ops });
  UI.preview = { ...r.render, ref: "proposal", label: "Suggested variant (not applied)", working: false, lint: r.lint, apply: ops }; UI.previewFor = doc.id; scheduleRender(["doc"]);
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
  // reconcile pending edits against the file's current values
  for (const [key, p] of UI.pending) {
    if (!/^(top|entry|role|row|bullet|contact)\|/.test(key) || p.doc !== doc.id) continue;
    const theirs = valueFor(doc.working.content, key);
    if (theirs === undefined) { UI.conflicts.set(key, { theirs: "(deleted)", by: doc.working.edited_by }); continue; }
    if (theirs === p.value) { UI.pending.delete(key); UI.conflicts.delete(key); continue; }
    if (theirs !== p.expect && !p.inflight) UI.conflicts.set(key, { theirs, by: doc.working.edited_by });
  }
  $("#doc-list").innerHTML = docListHtml();
  $("#editor").innerHTML = editorHtml(doc);
  $("#preview-panel").innerHTML = previewHtml(doc);
  $("#revision-panel").innerHTML = revisionsHtml(doc);
  $("#doc-notes-panel").innerHTML = docNotesHtml(doc);
  const conflicts = [...UI.conflicts.keys()].filter(k => UI.pending.get(k)?.doc === doc.id);
  $("#doc-banner").innerHTML = conflicts.length ? `<div class="banner bad">${conflicts.length} of your unsaved edit${conflicts.length > 1 ? "s" : ""} conflict${conflicts.length > 1 ? "" : "s"} with a change made elsewhere. Your text is kept; choose per field.</div>` : [...UI.pending.values()].some(p => p.doc === doc.id) ? '<div class="banner warn">Saving…</div>' : "";
  restore(root, st);
  for (const id of doc.targets || []) if (!UI.detail.has(id)) api("GET", "/api/jobs/" + encodeURIComponent(id)).then(d => { UI.detail.set(id, d); renderResumes(); }).catch(() => {});
  if (lintCache.sha !== doc.working.content_sha256 && !lintCache.loading) {
    lintCache.loading = true;
    api("GET", "/api/lint/" + encodeURIComponent(doc.id + "@working")).then(issues => { lintCache = { sha: doc.working.content_sha256, issues }; renderResumes(); }).catch(() => { lintCache.loading = false; });
  }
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
  const [expId] = (f.b.achievement || "").split("/");
  const exps = [...S.experiences.values()];
  const exp = exps.find(e => e.id === expId) || exps.find(e => f.e.org && e.organisation_or_project.toLowerCase().includes(f.e.org.toLowerCase().split(" ")[0]));
  const own = (f.b.achievement || "").split("/")[1];
  const achs = exp ? [...exp.achievements].sort((x, y) => (y.id === own) - (x.id === own)) : [];
  const vlist = (a) => [...S.variants.values()].filter(v => v.experience === exp.id && v.achievement === a.id && v.status !== "retired").sort((x, y) => rankOf(x) - rankOf(y));
  modal(`<h3>Replace bullet</h3><p class="meta">Current: ${esc(f.b.text)}</p>
    ${exp ? achs.map(a => `<h4>${esc(a.id)} <span class="meta">evidence: ${esc(a.evidence)}${a.id === (f.b.achievement || "").split("/")[1] ? " · same achievement" : ""}</span></h4>
      ${vlist(a).map(v => `<div class="variant"><div>${esc(v.text)}</div><div class="row"><span class="pill ${v.status === "curated" ? "ok" : "warn"}">${esc(v.status)}</span>${rankBadge(v)}<span class="meta">${esc(v.id)} · ${esc(v.target)}</span>
        <button type="button" data-pick='${esc(JSON.stringify({ text: v.text, variant: v.id, achievement: exp.id + "/" + a.id }))}' data-mode="preview">Preview rendered</button><button type="button" data-pick='${esc(JSON.stringify({ text: v.text, variant: v.id, achievement: exp.id + "/" + a.id }))}' data-mode="apply">Use</button></div></div>`).join("")}
      <details><summary class="meta">${(a.draft_wordings || []).length} historical wordings</summary>${(a.draft_wordings || []).map(w => `<div class="variant"><div>${esc(w.text)}</div><div class="row"><span class="meta">${esc((w.sources || []).map(s => s.document + " ¶" + s.paragraph).join(", "))}</span>
        <button type="button" data-pick='${esc(JSON.stringify({ text: w.text, achievement: exp.id + "/" + a.id }))}' data-mode="preview">Preview rendered</button><button type="button" data-pick='${esc(JSON.stringify({ text: w.text, achievement: exp.id + "/" + a.id }))}' data-mode="apply">Use</button></div></div>`).join("")}</details>`).join("") : '<p class="meta">No library experience matches this entry.</p>'}`);
  $("#modal-body").onclick = guard(async (e) => {
    const b = e.target.closest("[data-pick]"); if (!b) return;
    const pick = JSON.parse(b.dataset.pick);
    const op = { op: "setBullet", bullet: bulletId, text: pick.text, expect: f.b.text, variant: pick.variant || null, achievement: pick.achievement };
    $("#modal").close();
    if (b.dataset.mode === "apply") return structural([op], "Bullet replaced");
    toast("Rendering preview of the proposed change…");
    const r = await api("POST", "/api/preview-ops", { doc: doc.id, ops: [op] });
    UI.preview = { ...r.render, ref: "proposal", label: "Proposed (not applied)", working: false, lint: r.lint, apply: [op] }; UI.previewFor = doc.id;
    scheduleRender(["doc"]);
  });
}
function setupResumes() {
  const root = $("#view-resumes");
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
    if (q("[data-sugg]")) return suggestionAction(q("[data-sugg]"));
    if (q("[data-save-title]")) { const r = await api("POST", `/api/docs/${doc.id}/meta`, { title: $("[data-doc-title]").value, expectRev: doc.rev }); S.docs.set(r.id, r); return scheduleRender(["doc"]); }
    if (q("[data-conflict]")) {
      const b = q("[data-conflict]"), key = b.dataset.ckey, mode = b.dataset.conflict, c = UI.conflicts.get(key), p = UI.pending.get(key);
      if (mode === "theirs") { UI.pending.delete(key); UI.conflicts.delete(key); return scheduleRender(["doc"]); }
      if (mode === "mine") { UI.conflicts.delete(key); p.expect = c.theirs === "(deleted)" ? undefined : c.theirs; if (c.theirs === "(deleted)") return toast("That item was deleted elsewhere; add a new bullet instead.", true); return flush(key); }
      return modal(diffHtml({ a: { ref: "theirs (file)" }, b: { ref: "mine (unsaved)" }, summary: { changed: 1, added: 0, removed: 0 }, rows: [{ status: "changed", a: c.theirs, b: p?.value }] }));
    }
    if (q("[data-move]")) { const b = q("[data-move]"); return structural([{ op: "moveBullet", bullet: b.dataset.move, delta: Number(b.dataset.delta) }]); }
    if (q("[data-move-entry]")) { const b = q("[data-move-entry]"); return structural([{ op: "moveEntry", entry: b.dataset.moveEntry, delta: Number(b.dataset.delta) }]); }
    if (q("[data-del]")) { const id = q("[data-del]").dataset.del; const f = findBullet(doc.working.content, id); if (!(await ask({ title: "Delete this bullet?", text: esc(f.b.text) + "<br>It stays in earlier revisions.", ok: "Delete", danger: true }))) return; return structural([{ op: "deleteBullet", bullet: id, expect: f.b.text }], "Bullet deleted (restore from any revision)"); }
    if (q("[data-add-bullet]")) { const r = await structural([{ op: "insertBullet", parent: q("[data-add-bullet]").dataset.addBullet, text: "New bullet — write it or pick from the library" }]); const id = r.created_ids[0]; setTimeout(() => $(`[data-key="${CSS.escape("bullet|" + id)}"]`)?.focus(), 80); return; }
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
      const msg = $("[data-commit-msg]").value.trim() || "Edit";
      const r = await api("POST", `/api/docs/${doc.id}/commit`, { message: msg, expectRev: S.docs.get(doc.id).rev });
      UI.pending.delete("commit-msg"); S.docs.set(r.doc.id, r.doc); return toast(r.revision ? "Committed " + r.revision.id : "Nothing to commit");
    }
    if (q("[data-reset]")) { if (!(await ask({ title: "Discard uncommitted edits?", text: "The working copy returns to " + esc(doc.head_revision) + ".", ok: "Discard", danger: true }))) return; for (const k of [...UI.pending.keys()]) if (UI.pending.get(k).doc === doc.id) { UI.pending.delete(k); UI.conflicts.delete(k); } const r = await api("POST", `/api/docs/${doc.id}/reset`, {}); S.docs.set(r.id, r); return scheduleRender(["doc"]); }
    if (q("[data-restore]")) { const ref = q("[data-restore]").dataset.restore; if (!(await ask({ title: `Restore ${esc(ref)} to the working copy?`, text: "No revision is lost; commit afterwards to make it the head.", ok: "Restore" }))) return; const r = await api("POST", `/api/docs/${doc.id}/reset`, { revision: ref }); S.docs.set(r.id, r); return scheduleRender(["doc"]); }
    if (q("[data-compare]")) return modal(diffHtml(await api("GET", `/api/diff?a=${encodeURIComponent($("[data-cmp-a]").value)}&b=${encodeURIComponent($("[data-cmp-b]").value)}`)));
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
    <div class="stack"><textarea rows="2" data-key="q:new" data-qnew placeholder="Instruction for agents (e.g. find more Brisbane staff roles)">${esc(UI.pending.get("q:new") || "")}</textarea><div class="row"><select data-qtype><option value="instruction">Instruction</option><option value="discover-jobs">Discover / import jobs</option><option value="write-bullets">Write evidence-backed bullets</option></select><button type="button" data-qcreate>Queue</button></div></div></div>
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
// One place to use each job's assigned résumé in a real application: preview the exact page, download
// PDF/DOCX of the committed revision (named for the employer), copy plain text for forms, record use.
function appRows() {
  const rows = [];
  for (const j of S.jobs.values()) {
    const st = jobState(j.id);
    const doc = st.assigned_doc ? S.docs.get(st.assigned_doc) : null;
    if (!(st.shortlisted || doc) || st.hidden) continue;
    const reviewed = doc && [...S.notes.values()].some(n => n.kind === "review" && n.verdict === "approve" && n.target?.type === "revision" && n.target.id === doc.head_revision);
    const used = [...S.usage.values()].filter(u => u.job === j.id).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at));
    const stage = !doc ? "no-resume" : used.length ? "used" : reviewed ? "ready" : "review";
    rows.push({ j, st, doc, reviewed, used, stage, exports: [...S.exports.values()].filter(x => (x.jobs || []).some(y => y.id === j.id)) });
  }
  const order = { review: 0, ready: 1, "no-resume": 2, used: 3 };
  return rows.sort((a, b) => order[a.stage] - order[b.stage] || payTier(b.j) - payTier(a.j) || rankValue(b.j) - rankValue(a.j) || a.j.title.localeCompare(b.j.title));
}
function appCard(r) {
  const { j, st, doc } = r;
  const det = UI.detail.get(j.id)?.detail;
  const route = det?.application || "";
  const routeUrl = (route.match(/https?:\/\/\S+/) || [])[0];
  const gen = doc?.generation;
  const stagePill = { review: '<span class="pill review">needs your review</span>', ready: '<span class="pill ok">reviewed ✓</span>', used: '<span class="pill ok">used</span>', "no-resume": '<span class="pill">no résumé yet</span>' }[r.stage];
  return `<article class="app-card" data-app="${esc(j.id)}">
    <div><h3>${esc(j.title)}</h3><div class="meta">${esc(j.employer)} · ${esc(j.location)} · <a href="${esc(j.url)}" target="_blank" rel="noopener noreferrer">Original ad ↗</a>${routeUrl ? ` · <a href="${esc(routeUrl)}" target="_blank" rel="noopener noreferrer">Apply page ↗</a>` : ""}</div>
      ${route ? `<div class="meta">How to apply: ${esc(route.replace(/\s+/g, " ").slice(0, 180))}</div>` : ""}</div>
    <div class="app-pay">${payHtml(j)}<label class="status-pick">Status <select class="compact" data-app-status="${esc(j.id)}">${S.statuses.map(x => `<option${x === st.status ? " selected" : ""}>${x}</option>`).join("")}</select></label></div>
    <div class="app-resume">${doc ? `<span class="title">${esc(doc.title)}</span><code>${esc(doc.head_revision)}</code>${stagePill}
        ${gen?.mode === "library-assembly" ? `<span class="pill" title="${esc(gen.note || "")}">assembled from library</span>${gen.proposed_variants_used?.length ? `<span class="pill review" title="${esc(gen.proposed_variants_used.join(", "))}">${gen.proposed_variants_used.length} proposed bullet(s)</span>` : ""}${gen.lint?.filter(x => x.severity === "warn").length ? `<span class="pill warn">${gen.lint.filter(x => x.severity === "warn").length} metric warning(s)</span>` : ""}` : ""}
        ${doc.working.content_sha256 !== doc.head_sha256 ? '<span class="pill warn" title="Downloads use the last committed revision">uncommitted edits</span>' : ""}
        <span class="spacer"></span>
        <div class="app-actions">
          <button type="button" class="small" data-app-act="preview">Preview page</button>
          <button type="button" class="small primary" data-app-act="pdf">Download PDF</button>
          <button type="button" class="small" data-app-act="docx">DOCX</button>
          <button type="button" class="small" data-app-act="text">Copy as text</button>
          <button type="button" class="small" data-app-act="edit">Edit</button>
          ${r.reviewed ? "" : `<button type="button" class="small" data-app-act="approve">Approve</button>`}
          <button type="button" class="small" data-app-act="used">Mark used</button>
          ${gen?.mode === "library-assembly" ? `<button type="button" class="small" data-app-act="rebuild" title="Re-assemble from the current library and ranking">Rebuild</button>` : ""}
        </div>`
      : `<span class="meta">Resolves to the master by reference.</span><span class="spacer"></span><div class="app-actions"><button type="button" class="small primary" data-app-act="build">Build from library</button><button type="button" class="small" data-app-act="master-pdf">Use master (PDF)</button></div>`}</div>
    ${r.used.length || r.exports.length ? `<div class="app-history">${r.used.length ? "Used: " + r.used.map(u => `${esc(u.revision)} on ${new Date(u.recorded_at).toLocaleDateString("en-AU")}${u.note ? " (" + esc(u.note) + ")" : ""}`).join("; ") + ". " : ""}${r.exports.length ? "Downloads: " + r.exports.slice(-3).map(x => x.files.map(f => `<a href="/files/exports/${esc(x.id)}/${esc(f.file)}">${esc(f.file)}</a>`).join(" ")).join(" · ") : ""}</div>` : ""}
  </article>`;
}
function renderApplications() {
  const root = $("#applications"); const st = capture(root);
  const rows = appRows();
  const F = UI.appFilter || (UI.appFilter = "all");
  const count = (k) => rows.filter(r => k === "all" || r.stage === k).length;
  const shown = rows.filter(r => F === "all" || r.stage === F);
  for (const r of shown) if (!UI.detail.has(r.j.id) && !detailLoading.has(r.j.id)) loadDetailQuiet(r.j.id);
  root.innerHTML = `<div class="panel"><div class="row-between"><h2>Applications</h2><span class="meta">Shortlisted jobs and their assigned résumés. Downloads are the exact committed revision, named for the employer; nothing is sent anywhere.</span></div>
    <div class="app-filters">${[["all", "All"], ["review", "Needs review"], ["ready", "Reviewed"], ["used", "Used"], ["no-resume", "No résumé"]].map(([k, l]) => `<button type="button" data-app-filter="${k}" aria-pressed="${F === k}">${l} (${count(k)})</button>`).join("")}
      <span class="spacer"></span><button type="button" data-app-build-missing ${count("no-resume") ? "" : "disabled"}>Build missing from library</button></div></div>
    ${shown.map(appCard).join("") || '<p class="meta">Nothing here yet. Shortlist jobs in the Jobs tab.</p>'}`;
  restore(root, st);
}
async function loadDetailQuiet(id) {
  if (detailLoading.has(id)) return; detailLoading.add(id);
  try { UI.detail.set(id, await api("GET", "/api/jobs/" + encodeURIComponent(id))); } catch {}
  detailLoading.delete(id);
  clearTimeout(loadDetailQuiet.t); loadDetailQuiet.t = setTimeout(() => { if (UI.tab === "applications") renderApplications(); }, 150);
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
function setupApplications() {
  const root = $("#applications");
  root.addEventListener("change", guard(async (e) => {
    const s = e.target.closest("[data-app-status]");
    if (s) { const id = s.dataset.appStatus; const r = await api("POST", `/api/jobs/${encodeURIComponent(id)}/state`, { changes: { status: s.value }, expectRev: jobState(id).rev ?? 0 }); S.jobState.set(id, r); renderApplications(); }
  }));
  root.addEventListener("click", guard(async (e) => {
    const f = e.target.closest("[data-app-filter]"); if (f) { UI.appFilter = f.dataset.appFilter; return renderApplications(); }
    if (e.target.closest("[data-app-build-missing]")) {
      const missing = appRows().filter(r => r.stage === "no-resume");
      if (!(await ask({ title: `Build ${missing.length} résumé(s) from the library?`, text: "Each starts from the master, uses your ranked library bullets for the job, stays on one page and is assigned to that job. You review each before use.", ok: "Build" }))) return;
      for (const r of missing) { toast(`Building ${r.j.employer}…`); await api("POST", "/api/tailor", { job: r.j.id }); }
      return toast(`Built ${missing.length} résumé(s)`);
    }
    const b = e.target.closest("[data-app-act]"); if (!b) return;
    const card = b.closest("[data-app]"); const jobId = card.dataset.app; const j = S.jobs.get(jobId); const st = jobState(jobId);
    const doc = st.assigned_doc ? S.docs.get(st.assigned_doc) : null;
    const act = b.dataset.appAct;
    if (act === "build") { toast("Building from the library…"); const r = await api("POST", "/api/tailor", { job: jobId }); return toast(`Built ${r.revision}: ${r.pages} page, ${r.proposed_used.length} proposed bullet(s)`); }
    if (act === "master-pdf") { const m = S.docs.get("master"); return exportFor(jobId, m.head_revision, "pdf"); }
    if (!doc) return;
    const ref = doc.head_revision;
    if (act === "pdf" || act === "docx") return exportFor(jobId, ref, act);
    if (act === "preview") {
      toast("Rendering…");
      const r = await api("POST", "/api/render", { ref });
      return modal(`<div class="preview-modal"><h3>${esc(doc.title)} · ${esc(ref)}</h3><p class="meta">${r.page_count} page${r.page_count > 1 ? "s" : ""} · content ${esc(r.content_sha256.slice(0, 12))}</p>${r.files.pages.map(pg => `<img alt="Page ${pg.page}" src="/files/${esc(r.dir)}/${esc(pg.file)}">`).join("")}</div>`);
    }
    if (act === "text") {
      const { text } = await api("GET", `/api/refs/${encodeURIComponent(ref)}/text`);
      const fallback = () => { modal(`<h3>Résumé text</h3><p class="meta">Select all and copy.</p><textarea rows="24" style="width:100%" data-key="app-text">${esc(text)}</textarea>`); const ta = $("#modal textarea"); ta?.focus(); ta?.select(); };
      try {
        const ok = await Promise.race([navigator.clipboard.writeText(text).then(() => true), new Promise(r => setTimeout(() => r(false), 1500))]);
        return ok ? toast("Copied the résumé text to the clipboard") : fallback();
      } catch { return fallback(); }
    }
    if (act === "edit") return openDoc(doc.id);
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
      const r = await api("POST", "/api/tailor", { job: jobId, rebuild: true });
      return toast(`Rebuilt as ${r.revision}`);
    }
  }));
}

// ======================= tabs & boot =======================
function switchTab(tab) {
  UI.tab = tab; lsSet("wb.tab", tab);
  for (const b of $$("#tabs [data-tab]")) b.setAttribute("aria-pressed", String(b.dataset.tab === tab));
  for (const v of $$(".view")) v.hidden = v.id !== "view-" + tab;
  scheduleRender(["*"]);
}
async function boot() {
  $("#actor").value = lsGet("wb.actor", "editor");
  $("#actor").addEventListener("change", () => lsSet("wb.actor", actor()));
  $("#tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-tab]"); if (b) switchTab(b.dataset.tab); });
  setupJobs(); setupResumes(); setupLibrary(); setupQueue(); setupApplications();
  window.addEventListener("beforeunload", (e) => { if ([...UI.pending.keys()].some(k => /\|/.test(k))) { e.preventDefault(); e.returnValue = ""; } });
  loadBootstrap(await api("GET", "/api/bootstrap"));
  connect();
  switchTab(UI.tab);
}
boot().catch((e) => { document.body.insertAdjacentHTML("afterbegin", `<p class="banner bad">Could not load: ${esc(e.message)}</p>`); });
window.__wb = { S, UI };
