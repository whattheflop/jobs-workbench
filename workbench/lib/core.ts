// Core file-backed operations shared by CLI and server. Every write goes to a file;
// the server's watcher turns file changes into browser events.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  p, rel, readJson, writeJson, createExclusive, updateJson, listJson, jsonText, withLock,
  WorkbenchError, nowIso, sha256, hashJson, randomId, slug, actorOf, exists,
} from "./store.ts";
import { normalizeNewJob, boardName, BOARD_PREFIX } from "./normalize.ts";

export const STATUSES = ["new", "reviewing", "interested", "drafting", "ready", "used", "on-hold", "rejected"];

/** Job ids may contain ':' (open-web ids such as web-jobs.ashbyhq.com:…); file names encode it reversibly. */
export const fileId = (id) => String(id).replace(/%/g, "%25").replace(/:/g, "%3A");
export const idFromFile = (name) => String(name).replace(/\.json$/, "").replace(/%3A/gi, ":").replace(/%25/g, "%");
export const paths = {
  job: (id) => p("jobs", fileId(id) + ".json"),
  jobState: (id) => p("job-state", fileId(id) + ".json"),
  note: (id) => p("notes", id + ".json"),
  action: (id) => p("actions", id + ".json"),
  settings: () => p("settings.json"),
  variant: (id) => p("library", "variants", id + ".json"),
  experience: (id) => p("library", "experiences", id + ".json"),
  preset: (id) => p("library", "presets", id + ".json"),
  usage: (id) => p("usage", id + ".json"),
  importLedger: (id) => p("imports", id + ".json"),
};

const safeId = (id) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._@:-]{0,160}$/.test(String(id || ""))) throw new WorkbenchError("bad_request", "Invalid id: " + id);
  return String(id);
};
const timeId = (prefix) => `${prefix}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomId(3)}`;

// ---------------- jobs ----------------
export function jobSummary(job) {
  if (!job) return null;
  return { id: job.id, ...job.normalized, order: job.source?.dashboard_index ?? 100000 + Date.parse(job.imported_at || 0) / 1e9, has_pay_research: Boolean(job.pay_research), source_file: job.source?.file, description_sha256: job.description_sha256 };
}
export async function getJob(id) { return readJson(paths.job(safeId(id))); }
export async function listJobIds() { return (await listJson(p("jobs"))).map(idFromFile); }

export function jobContentHash(job) {
  const { imported_at, updated_at, updated_by, rev, history, ...rest } = job;
  return hashJson(rest);
}

/**
 * Add or update a job from a raw posting (agent discovery). Stable id = <board>-<listing_id>.
 * Idempotent: identical source content is a no-op. Never merges different postings silently.
 */
export async function addJob(raw, { actor, round, payResearch, all: allJobs, force = false }: any = {}) {
  if (!raw || typeof raw !== "object") throw new WorkbenchError("bad_request", "Job JSON object required");
  if (!raw.title || !(raw.url || raw.listing_id)) throw new WorkbenchError("bad_request", "Job needs at least title and url or listing_id");
  const board = boardName(raw.board || raw.source_board);
  const prefix = BOARD_PREFIX[board] || slug(board, 12);
  const id = raw.id ? safeId(raw.id) : raw.listing_id ? `${prefix}-${slug(String(raw.listing_id), 40)}` : `manual-${sha256(String(raw.url)).slice(0, 12)}`;
  const description = String(raw.description || "");
  const record: any = {
    schema: 1, id, board, listing_id: raw.listing_id ? String(raw.listing_id) : null,
    source: { kind: "agent-import", file: null, round: round || raw.round || "Agent import", added_by: actorOf(actor) },
    normalized: normalizeNewJob(raw, { board, round: round || raw.round || "Agent import" }),
    normalized_by: "workbench/lib/normalize.ts",
    detail: { fit: raw.fit_reason || "", employment: raw.employment_type || "", work: raw.work_arrangement || "", eligibility: raw.eligibility || "", closing: raw.closing_date || "", application: typeof raw.application_route === "string" ? raw.application_route : "" },
    description, description_sha256: sha256(description), raw, pay_research: payResearch || null, role_tags: null,
  };
  const file = paths.job(id);
  const all = allJobs || await listAllJobs();
  const possible_duplicates = all.filter(j => j.id !== id && j.normalized && j.normalized.employer && record.normalized.employer &&
    j.normalized.employer.toLowerCase() === record.normalized.employer.toLowerCase() && j.normalized.title.toLowerCase() === record.normalized.title.toLowerCase()).map(j => j.id);
  record.source_sha256 = hashJson({ raw, round: record.source.round, board, pay: payResearch || null });
  return withLock(file, async () => {
    const existing = await readJson(file, null);
    if (existing && existing.source_sha256 === record.source_sha256) return { id, created: false, changed: false, possible_duplicates };
    if (existing && existing.source?.kind === "report" && !force) return { id, created: false, changed: false, possible_duplicates, note: "Already imported from the report with the dashboard's normalisation; pass force to replace." };
    const next = { ...record, imported_at: existing?.imported_at || nowIso(), rev: (existing?.rev || 0) + 1, updated_at: nowIso(), updated_by: actorOf(actor),
      history: [...(existing?.history || []), ...(existing ? [{ at: nowIso(), by: actorOf(actor), change: "source updated", previous_source_sha256: existing.source_sha256 || null }] : [])] };
    await writeJson(file, next);
    return { id, created: !existing, changed: true, possible_duplicates };
  });
}

export async function listAllJobs() {
  const ids = await listJobIds();
  const out = [];
  for (const id of ids) { try { out.push(await getJob(id)); } catch {} }
  return out;
}

// ---------------- job state (shortlist / hidden / status) ----------------
const blankState = (id) => ({ id, shortlisted: false, stretch: false, hidden: false, status: "new", history: [] });
export async function getJobState(id) { return (await readJson(paths.jobState(safeId(id)), null)) || { ...blankState(id), rev: 0 }; }

export async function setJobState(id, changes, { actor, expectRev }: any = {}) {
  safeId(id);
  if (!exists(paths.job(id))) throw new WorkbenchError("not_found", "Unknown job " + id);
  const allowed: any = {};
  for (const k of ["shortlisted", "stretch", "hidden"]) if (k in changes) allowed[k] = Boolean(changes[k]);
  if ("status" in changes) {
    if (!STATUSES.includes(changes.status)) throw new WorkbenchError("bad_request", "Status must be one of " + STATUSES.join(", "));
    allowed.status = changes.status;
  }
  if ("assigned_doc" in changes) allowed.assigned_doc = changes.assigned_doc || null;
  return (await updateJson(paths.jobState(id), (cur) => {
    const diff = Object.fromEntries(Object.entries(allowed).filter(([k, v]) => cur[k] !== v));
    if (!Object.keys(diff).length) return undefined;
    Object.assign(cur, diff);
    cur.history = [...(cur.history || []), { at: nowIso(), by: actorOf(actor), change: diff, ...(changes.reason ? { reason: changes.reason } : {}) }].slice(-200);
    return cur;
  }, { expectRev, create: () => blankState(id), actor: actorOf(actor) })).record;
}

/**
 * Import shortlist/hidden lists from a dashboard export ({shortlist:[{id}], hidden:[{id}]}) or a raw
 * localStorage value ({shortlist:[ids], hidden:[ids], discount}). Ledger keyed by content hash makes it repeatable.
 * mode "merge": only adds flags. mode "replace": lists become exactly the file's lists.
 */
export async function importLists(payload, { actor, mode = "merge", source = "upload", force = false }: any = {}) {
  if (typeof payload === "string") payload = JSON.parse(payload);
  if (!payload || typeof payload !== "object") throw new WorkbenchError("bad_request", "Lists JSON object required");
  if (!["merge", "replace"].includes(mode)) throw new WorkbenchError("bad_request", "mode must be merge or replace");
  const ids = (list) => (Array.isArray(list) ? list : []).map(x => (typeof x === "string" ? x : x && x.id)).filter(Boolean);
  const shortlist = ids(payload.shortlist), hidden = ids(payload.hidden), stretch = ids(payload.stretch);
  const key = "lists-" + sha256(JSON.stringify({ shortlist: [...shortlist].sort(), hidden: [...hidden].sort(), ...(stretch.length ? { stretch: [...stretch].sort() } : {}), mode })).slice(0, 16);
  const ledger = await readJson(paths.importLedger(key), null);
  if (ledger && !force) return { key, skipped: true, reason: "This exact list file was already imported at " + ledger.applied_at + " (" + ledger.mode + "). Later manual changes are kept.", ...ledger.summary };
  const known = new Set(await listJobIds());
  const unknown = [...shortlist, ...stretch, ...hidden].filter(id => !known.has(id));
  const changed = [];
  const targets = new Map();
  for (const id of shortlist) if (known.has(id)) targets.set(id, { ...(targets.get(id) || {}), shortlisted: true });
  for (const id of stretch) if (known.has(id)) targets.set(id, { ...(targets.get(id) || {}), stretch: true });
  for (const id of hidden) if (known.has(id)) targets.set(id, { ...(targets.get(id) || {}), hidden: true });
  if (mode === "replace") {
    for (const f of await listJson(p("job-state"))) {
      const id = idFromFile(f);
      const st = await getJobState(id);
      const t = targets.get(id) || {};
      if (st.shortlisted && !t.shortlisted) targets.set(id, { ...t, shortlisted: false });
      if (st.hidden && !t.hidden) targets.set(id, { ...(targets.get(id) || {}), hidden: false });
      if (st.stretch && !t.stretch && Array.isArray(payload.stretch)) targets.set(id, { ...(targets.get(id) || {}), stretch: false });
    }
  }
  for (const [id, change] of targets) {
    const before = await getJobState(id);
    const after = await setJobState(id, { ...change, reason: `list import (${mode}) from ${source}` }, { actor });
    if (after.rev !== before.rev) changed.push(id);
  }
  let discount = null;
  const d = payload.contract_discount_percent ?? payload.discount;
  if (mode === "replace" && Number.isFinite(d)) { await setSettings({ contract_discount_percent: d }, { actor }); discount = d; }
  const summary = { shortlist: shortlist.length, stretch: stretch.length, hidden: hidden.length, changed: changed.length, unknown_ids: unknown, discount_applied: discount };
  await writeJson(paths.importLedger(key), { key, kind: "lists", source, mode, applied_at: nowIso(), applied_by: actorOf(actor), exported_at: payload.exported_at || null, summary });
  return { key, skipped: false, ...summary };
}

export async function exportLists() {
  const settings = await getSettings();
  const shortlist = [], hidden = [], stretch = [];
  for (const f of await listJson(p("job-state"))) {
    const st = await readJson(p("job-state", f), null);
    if (!st) continue;
    let job; try { job = jobSummary(await getJob(st.id)); } catch { continue; }
    const discount = job.types?.includes("Contract") ? settings.contract_discount_percent : 0;
    const pay = effectivePay(job);
    const row = { id: job.id, title: job.title, employer: job.employer, url: job.url, board: job.board, location: job.location, employment: job.types,
      levels: job.levels, work_arrangement: job.work, remote_policy: job.remotePolicy || null, role_focus: job.role || null,
      web_eligibility: job.geo || null, posting_date_status: job.dateStatus || null, search_round: job.round,
      tags: job.tags, pay_evidence: job.payEvidence || null,
      advertised_pay: job.pay?.raw || (pay.researched && !pay.estimated ? [job.researchPay.currency, pay.low + "–" + pay.high, "per", job.researchPay.period].join(" ") : null),
      researched_pay: job.researchPay || null,
      adjusted_annual_pay_aud: pay.state === "Ranked" ? Math.round(pay.annual * (1 - discount / 100)) : null, stretch: Boolean(st.stretch), hidden: st.hidden, status: st.status };
    if (st.shortlisted) shortlist.push(row);
    if (st.stretch) stretch.push(row);
    if (st.hidden) hidden.push(row);
  }
  return { schema: 1, exported_at: nowIso(), contract_discount_percent: settings.contract_discount_percent, shortlist, stretch, hidden };
}

// ---------------- settings ----------------
export async function getSettings() { return { contract_discount_percent: 30, ...(await readJson(paths.settings(), {})) }; }
export async function setSettings(changes, { actor, expectRev }: any = {}) {
  return (await updateJson(paths.settings(), (cur) => {
    if ("contract_discount_percent" in changes) {
      const v = Math.min(100, Math.max(0, Number(changes.contract_discount_percent)));
      if (!Number.isFinite(v)) throw new WorkbenchError("bad_request", "Discount must be a number");
      if (cur.contract_discount_percent === v) return undefined;
      cur.contract_discount_percent = v;
    }
    return cur;
  }, { expectRev, create: () => ({ contract_discount_percent: 30 }), actor: actorOf(actor) })).record;
}

// ---------------- notes (additive, one file each) ----------------
const TARGET_TYPES = ["job", "doc", "revision", "section", "variant", "action", "general"];
export async function addNote({ target, body, kind = "note", verdict, parent, author }: any = {}) {
  if (!body || !String(body).trim()) throw new WorkbenchError("bad_request", "Note body required");
  if (!target || !TARGET_TYPES.includes(target.type)) throw new WorkbenchError("bad_request", "target.type must be one of " + TARGET_TYPES.join(", "));
  if (!["note", "instruction", "review"].includes(kind)) throw new WorkbenchError("bad_request", "kind must be note, instruction or review");
  if (kind === "review" && !["approve", "changes-requested", "comment"].includes(verdict || "comment")) throw new WorkbenchError("bad_request", "verdict must be approve, changes-requested or comment");
  const id = timeId("note");
  const note = { id, target, kind, ...(kind === "review" ? { verdict: verdict || "comment" } : {}), body: String(body), parent: parent || null,
    author: actorOf(author), created_at: nowIso(), resolved: false, rev: 1 };
  await createExclusive(paths.note(id), jsonText(note));
  return note;
}
export async function updateNote(id, changes, { actor, expectRev }: any = {}) {
  return (await updateJson(paths.note(safeId(id)), (cur) => {
    if ("resolved" in changes) cur.resolved = Boolean(changes.resolved);
    if ("body" in changes) { cur.edits = [...(cur.edits || []), { at: nowIso(), by: actorOf(actor), previous: cur.body }]; cur.body = String(changes.body); }
    return cur;
  }, { expectRev, actor: actorOf(actor) })).record;
}
export async function listNotes(filter: any = {}) {
  const out = [];
  for (const f of await listJson(p("notes"))) {
    const n = await readJson(p("notes", f), null); if (!n) continue;
    if (filter.type && n.target?.type !== filter.type) continue;
    if (filter.id && n.target?.id !== filter.id) continue;
    out.push(n);
  }
  return out;
}

// ---------------- action queue ----------------
export const ACTION_STATES = ["pending", "claimed", "completed", "cancelled"];
export async function createAction({ type, title, instructions, target, inputs, priority = 5, dedupe_key, actor }: any = {}) {
  if (!type || !title) throw new WorkbenchError("bad_request", "type and title required");
  const id = dedupe_key ? "act-" + sha256(String(dedupe_key)).slice(0, 14) : timeId("act");
  const action = { id, type, title, instructions: instructions || "", target: target || null, inputs: inputs || {}, priority: Number(priority) || 5,
    state: "pending", created_by: actorOf(actor), created_at: nowIso(), dedupe_key: dedupe_key || null, claim: null, result: null,
    history: [{ at: nowIso(), by: actorOf(actor), event: "created" }], rev: 1 };
  const created = await createExclusive(paths.action(id), jsonText(action));
  return { ...(created ? action : await readJson(paths.action(id))), created };
}
export async function listActions(filter: any = {}) {
  const out = [];
  for (const f of await listJson(p("actions"))) {
    const a = await readJson(p("actions", f), null); if (!a) continue;
    if (filter.state && a.state !== filter.state) continue;
    if (filter.type && a.type !== filter.type) continue;
    if (filter.target && a.target?.id !== filter.target) continue;
    out.push(a);
  }
  return out.sort((a, b) => a.priority - b.priority || a.created_at.localeCompare(b.created_at));
}
const leaseExpired = (a) => a.state === "claimed" && a.claim && Date.parse(a.claim.lease_until) < Date.now();
export async function claimAction(id, { agent, leaseMinutes = 60 }: any = {}) {
  if (!agent) throw new WorkbenchError("bad_request", "agent name required to claim");
  return (await updateJson(paths.action(safeId(id)), (cur) => {
    if (cur.state === "claimed" && cur.claim?.agent === agent && !leaseExpired(cur)) {
      cur.claim.lease_until = new Date(Date.now() + leaseMinutes * 60000).toISOString(); return cur; // idempotent re-claim extends lease
    }
    if (!(cur.state === "pending" || leaseExpired(cur))) throw new WorkbenchError("conflict", `Action ${id} is ${cur.state}${cur.claim ? " by " + cur.claim.agent : ""}`, { current: cur });
    const prev = cur.claim?.agent;
    cur.state = "claimed";
    cur.claim = { agent, at: nowIso(), lease_until: new Date(Date.now() + leaseMinutes * 60000).toISOString() };
    cur.history.push({ at: nowIso(), by: agent, event: prev ? `claimed (lease of ${prev} expired)` : "claimed" });
    return cur;
  }, { actor: agent })).record;
}
export async function claimNext({ agent, type, leaseMinutes }: any = {}) {
  for (const a of await listActions({ type })) {
    if (a.state === "pending" || leaseExpired(a)) {
      try { return await claimAction(a.id, { agent, leaseMinutes }); } catch (e) { if (e.code !== "conflict") throw e; }
    }
  }
  return null;
}
export async function completeAction(id, { agent, result, force = false }: any = {}) {
  const resultHash = hashJson(result ?? null);
  return (await updateJson(paths.action(safeId(id)), (cur) => {
    if (cur.state === "completed" && cur.result_sha256 === resultHash && cur.completed_by === agent) return undefined; // idempotent
    if (cur.state !== "claimed" && !force) throw new WorkbenchError("conflict", `Action ${id} is ${cur.state}; claim it first`, { current: cur });
    if (cur.state === "claimed" && cur.claim?.agent !== agent && !force) throw new WorkbenchError("conflict", `Action ${id} is claimed by ${cur.claim?.agent}`, { current: cur });
    cur.state = "completed"; cur.result = result ?? null; cur.result_sha256 = resultHash; cur.completed_by = agent || actorOf(); cur.completed_at = nowIso();
    cur.history.push({ at: nowIso(), by: cur.completed_by, event: "completed" });
    return cur;
  }, { actor: agent })).record;
}
export async function releaseAction(id, { agent, reason }: any = {}) {
  return (await updateJson(paths.action(safeId(id)), (cur) => {
    if (cur.state !== "claimed") throw new WorkbenchError("conflict", `Action ${id} is ${cur.state}`);
    cur.history.push({ at: nowIso(), by: agent || cur.claim?.agent, event: "released", reason });
    cur.state = "pending"; cur.claim = null; return cur;
  }, { actor: agent })).record;
}
export async function cancelAction(id, { actor, reason }: any = {}) {
  return (await updateJson(paths.action(safeId(id)), (cur) => {
    if (cur.state === "cancelled") return undefined;
    cur.history.push({ at: nowIso(), by: actorOf(actor), event: "cancelled", reason }); cur.state = "cancelled"; return cur;
  }, { actor: actorOf(actor) })).record;
}
export async function reopenAction(id, { actor, reason }: any = {}) {
  return (await updateJson(paths.action(safeId(id)), (cur) => {
    if (cur.state === "pending") return undefined;
    cur.history.push({ at: nowIso(), by: actorOf(actor), event: "reopened", reason }); cur.state = "pending"; cur.claim = null; return cur;
  }, { actor: actorOf(actor) })).record;
}

// ---------------- bullet library ----------------
export async function listLibrary() {
  const experiences = [], variants = [], presets = [];
  for (const f of await listJson(p("library", "experiences"))) { const x = await readJson(p("library", "experiences", f), null); if (x) experiences.push(x); }
  for (const f of await listJson(p("library", "variants"))) { const x = await readJson(p("library", "variants", f), null); if (x) variants.push(x); }
  for (const f of await listJson(p("library", "presets"))) { const x = await readJson(p("library", "presets", f), null); if (x) presets.push(x); }
  experiences.sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
  return { experiences, variants, presets, evidence_sources: await readJson(p("library", "evidence-sources.json"), {}), metric_rules: await readJson(p("library", "metric-rules.json"), []) };
}
export async function addVariant({ id, experience, achievement, text, target, notes, evidence_note, actor }: any = {}) {
  if (!experience || !achievement || !text) throw new WorkbenchError("bad_request", "experience, achievement and text are required");
  const exp = await readJson(paths.experience(safeId(experience)));
  const ach = exp.achievements.find(a => a.id === achievement);
  if (!ach) throw new WorkbenchError("bad_request", `Unknown achievement ${achievement} under ${experience}. New achievements need evidence: add them with 'library achievement-add'.`);
  const vid = safeId(id || `${achievement}.${slug(target || "custom", 20)}-${randomId(2)}`);
  const rec = { id: vid, experience, achievement, evidence: ach.evidence, text: String(text).trim(), target: target || "custom", status: "proposed",
    provenance: { kind: "added", by: actorOf(actor), at: nowIso(), ...(notes ? { notes } : {}), ...(evidence_note ? { evidence_note } : {}) }, history: [], rev: 1 };
  const created = await createExclusive(paths.variant(vid), jsonText(rec));
  if (!created) {
    const existing = await readJson(paths.variant(vid));
    if (existing.text === rec.text) return { ...existing, created: false };
    throw new WorkbenchError("conflict", `Variant ${vid} already exists with different text`, { current: existing });
  }
  return { ...rec, created: true };
}
export async function updateVariant(id, changes, { actor, expectRev }: any = {}) {
  return (await updateJson(paths.variant(safeId(id)), (cur) => {
    const before = { text: cur.text, target: cur.target, status: cur.status };
    if ("text" in changes) cur.text = String(changes.text).trim();
    if ("target" in changes) cur.target = changes.target;
    if ("status" in changes) { if (!["curated", "proposed", "retired"].includes(changes.status)) throw new WorkbenchError("bad_request", "status must be curated, proposed or retired"); cur.status = changes.status; }
    if (before.text === cur.text && before.target === cur.target && before.status === cur.status) return undefined;
    cur.history = [...(cur.history || []), { at: nowIso(), by: actorOf(actor), previous: before }];
    return cur;
  }, { expectRev, actor: actorOf(actor) })).record;
}
export async function addAchievement({ experience, id, evidence, summary, actor }: any = {}) {
  if (!experience || !id || !evidence) throw new WorkbenchError("bad_request", "experience, id and evidence (source description) are required");
  return (await updateJson(paths.experience(safeId(experience)), (cur) => {
    if (cur.achievements.some(a => a.id === id)) return undefined;
    cur.achievements.push({ id, evidence, summary: summary || "", draft_wordings: [], added_by: actorOf(actor), added_at: nowIso(), evidence_status: "needs-review" });
    return cur;
  }, { actor: actorOf(actor) })).record;
}

export { fs, fsp, path, rel };

/**
 * Batch import: an array of postings, {jobs:[…]} (a board report), or a report directory's board files.
 * Each posting keeps its own stable id; identical content is a no-op; nothing is merged across postings.
 */
export async function importJobsBatch(payload, { actor, round, board, payResearch, force = false }: any = {}) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.jobs) ? payload.jobs : null;
  if (!list) throw new WorkbenchError("bad_request", "Expected an array of jobs or an object with a jobs array");
  const b = board || (!Array.isArray(payload) ? payload.board : undefined);
  const all = await listAllJobs();
  const out: any = { total: list.length, created: 0, updated: 0, unchanged: 0, skipped_report: 0, errors: [] as any[], possible_duplicates: [] as any[], ids: [] as string[] };
  for (const [i, raw] of list.entries()) {
    try {
      const job = b && !raw?.board && !raw?.source_board ? { ...raw, board: b } : raw;
      const pr = payResearch?.get(payResearchKey(job?.board || job?.source_board, job?.listing_id)) || null;
      const r = await addJob(job, { actor, round, payResearch: pr, all, force });
      if ((r as any).note) out.skipped_report = (out.skipped_report || 0) + 1;
      out.ids.push(r.id);
      if (r.created) out.created++; else if (r.changed) out.updated++; else out.unchanged++;
      if (r.possible_duplicates.length) out.possible_duplicates.push({ id: r.id, of: r.possible_duplicates });
      if (r.created || r.changed) { const rec = await getJob(r.id).catch(() => null); if (rec) { const k = all.findIndex(x => x.id === rec.id); if (k >= 0) all[k] = rec; else all.push(rec); } }
    } catch (e) { out.errors.push({ index: i, title: raw?.title, message: e.message }); }
  }
  return out;
}

const payResearchKey = (board, listingId) => JSON.stringify([boardName(board).toLowerCase(), String(listingId)]);

/** Import board reports and attach only pay evidence with an unambiguous board and listing ID. */
export async function importReportDir(dir, { actor, round }: any = {}) {
  const files = (await fsp.readdir(dir)).filter(f => f.endsWith(".json")).sort();
  const pay = new Map();
  const ambiguous = new Set<string>();
  const payIssues = [];
  for (const f of files.filter(f => f.startsWith("pay-research"))) {
    const d = JSON.parse(await fsp.readFile(path.join(dir, f), "utf8"));
    const suffix = f.match(/^pay-research-(seek|linkedin|indeed)\.json$/i)?.[1];
    for (const r of d.jobs || []) {
      const board = r?.board || r?.source_board || d.board || suffix;
      if (!board || r?.listing_id == null || r.listing_id === "") {
        payIssues.push({ file: f, listing_id: r?.listing_id ?? null, reason: "Missing board or listing ID" });
        continue;
      }
      const key = payResearchKey(board, r.listing_id);
      if (ambiguous.has(key)) continue;
      if (pay.has(key)) {
        pay.delete(key);
        ambiguous.add(key);
        payIssues.push({ file: f, board: boardName(board), listing_id: r.listing_id, reason: "Multiple pay research records" });
      } else {
        pay.set(key, { file: path.join(dir, f), record: r });
      }
    }
  }
  const results: any = {};
  for (const f of files.filter(f => !f.startsWith("pay-research"))) {
    const d = JSON.parse(await fsp.readFile(path.join(dir, f), "utf8"));
    if (!Array.isArray(d.jobs) || !d.jobs.length || !d.jobs[0].title) continue;
    results[f] = await importJobsBatch(d, { actor, round: round || `${path.basename(dir)} ${f.replace(/\.json$/, "")}`, payResearch: pay });
    delete results[f].ids;
  }
  return { dir, files: results, pay_issues: payIssues };
}

/** Zip of the authoritative files (render cache excluded) for backup. */
export async function backupData({ out }: any = {}) {
  const { writeZip } = await import("./zip.ts");
  const { dataRoot, REPO_ROOT } = await import("./store.ts");
  const root = dataRoot();
  const entries: [string, Buffer][] = [];
  async function walk(d) {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const a = path.join(d, e.name);
      if (e.isDirectory()) { if (!["renders", ".cache"].includes(e.name) && !e.name.includes(".tmp-")) await walk(a); }
      else if (!/\.(tmp|lock)$/.test(e.name)) entries.push([path.relative(root, a).split(path.sep).join("/"), await fsp.readFile(a)]);
    }
  }
  await walk(root);
  const dir = out || path.join(path.dirname(root), path.basename(root) + "-backups");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `data-${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}.zip`);
  const buf = writeZip(entries);
  await fsp.writeFile(file, buf);
  return { file, files: entries.length, bytes: buf.length, sha256: sha256(buf), excluded: ["renders/ (rebuildable)", ".cache/"] };
}

/** Same rule as the dashboard: researched pay replaces missing pay, or exact listing pay found by research. */
export function effectivePay(job) {
  const figure = job.researchPay;
  if (figure && (job.payEvidence === "Exact listing pay found" || job.pay?.state === "Missing")) {
    const periods = { year: ["Annual", 1], day: ["Daily", 220], hour: ["Hourly", 1976] };
    const unit = periods[figure.period];
    const { low, high } = figure;
    if (unit && Number.isFinite(low) && Number.isFinite(high) && high >= low && low > 0) {
      const mid = (low + high) / 2;
      return { state: figure.currency === "AUD" ? "Ranked" : "Check pay", basis: unit[0], low, high, mid, annual: mid * unit[1], annual_low: low * unit[1],
        researched: true, estimated: job.payEvidence !== "Exact listing pay found", note: job.pay?.note };
    }
  }
  return job.pay || { state: "Missing" };
}
