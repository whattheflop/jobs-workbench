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

export const paths = {
  job: (id) => p("jobs", id + ".json"),
  jobState: (id) => p("job-state", id + ".json"),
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
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]{0,120}$/.test(String(id || ""))) throw new WorkbenchError("bad_request", "Invalid id: " + id);
  return String(id);
};
const timeId = (prefix) => `${prefix}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomId(3)}`;

// ---------------- jobs ----------------
export function jobSummary(job) {
  if (!job) return null;
  return { id: job.id, ...job.normalized, has_pay_research: Boolean(job.pay_research), source_file: job.source?.file, description_sha256: job.description_sha256 };
}
export async function getJob(id) { return readJson(paths.job(safeId(id))); }
export async function listJobIds() { return (await listJson(p("jobs"))).map(f => f.slice(0, -5)); }

export function jobContentHash(job) {
  const { imported_at, updated_at, updated_by, rev, history, ...rest } = job;
  return hashJson(rest);
}

/**
 * Add or update a job from a raw posting (agent discovery). Stable id = <board>-<listing_id>.
 * Idempotent: identical source content is a no-op. Never merges different postings silently.
 */
export async function addJob(raw, { actor, round } = {}) {
  if (!raw || typeof raw !== "object") throw new WorkbenchError("bad_request", "Job JSON object required");
  if (!raw.title || !(raw.url || raw.listing_id)) throw new WorkbenchError("bad_request", "Job needs at least title and url or listing_id");
  const board = boardName(raw.board || raw.source_board);
  const prefix = BOARD_PREFIX[board] || slug(board, 12);
  const id = raw.id ? safeId(raw.id) : raw.listing_id ? `${prefix}-${slug(String(raw.listing_id), 40)}` : `manual-${sha256(String(raw.url)).slice(0, 12)}`;
  const description = String(raw.description || "");
  const record = {
    schema: 1, id, board, listing_id: raw.listing_id ? String(raw.listing_id) : null,
    source: { kind: "agent-import", file: null, round: round || raw.round || "Agent import", added_by: actorOf(actor) },
    normalized: normalizeNewJob(raw, { board, round: round || raw.round || "Agent import" }),
    normalized_by: "workbench/lib/normalize.ts",
    detail: { fit: raw.fit_reason || "", employment: raw.employment_type || "", work: raw.work_arrangement || "", eligibility: raw.eligibility || "", closing: raw.closing_date || "", application: typeof raw.application_route === "string" ? raw.application_route : "" },
    description, description_sha256: sha256(description), raw, pay_research: null, role_tags: null,
  };
  const file = paths.job(id);
  const all = await listAllJobs();
  const possible_duplicates = all.filter(j => j.id !== id && j.normalized && j.normalized.employer && record.normalized.employer &&
    j.normalized.employer.toLowerCase() === record.normalized.employer.toLowerCase() && j.normalized.title.toLowerCase() === record.normalized.title.toLowerCase()).map(j => j.id);
  record.source_sha256 = hashJson({ raw, round: record.source.round, board });
  return withLock(file, async () => {
    const existing = await readJson(file, null);
    if (existing && existing.source_sha256 === record.source_sha256) return { id, created: false, changed: false, possible_duplicates };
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
const blankState = (id) => ({ id, shortlisted: false, hidden: false, status: "new", history: [] });
export async function getJobState(id) { return (await readJson(paths.jobState(safeId(id)), null)) || { ...blankState(id), rev: 0 }; }

export async function setJobState(id, changes, { actor, expectRev } = {}) {
  safeId(id);
  if (!exists(paths.job(id))) throw new WorkbenchError("not_found", "Unknown job " + id);
  const allowed = {};
  for (const k of ["shortlisted", "hidden"]) if (k in changes) allowed[k] = Boolean(changes[k]);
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
export async function importLists(payload, { actor, mode = "merge", source = "upload", force = false } = {}) {
  if (typeof payload === "string") payload = JSON.parse(payload);
  if (!payload || typeof payload !== "object") throw new WorkbenchError("bad_request", "Lists JSON object required");
  if (!["merge", "replace"].includes(mode)) throw new WorkbenchError("bad_request", "mode must be merge or replace");
  const ids = (list) => (Array.isArray(list) ? list : []).map(x => (typeof x === "string" ? x : x && x.id)).filter(Boolean);
  const shortlist = ids(payload.shortlist), hidden = ids(payload.hidden);
  const key = "lists-" + sha256(JSON.stringify({ shortlist: [...shortlist].sort(), hidden: [...hidden].sort(), mode })).slice(0, 16);
  const ledger = await readJson(paths.importLedger(key), null);
  if (ledger && !force) return { key, skipped: true, reason: "This exact list file was already imported at " + ledger.applied_at + " (" + ledger.mode + "). Later manual changes are kept.", ...ledger.summary };
  const known = new Set(await listJobIds());
  const unknown = [...shortlist, ...hidden].filter(id => !known.has(id));
  const changed = [];
  const targets = new Map();
  for (const id of shortlist) if (known.has(id)) targets.set(id, { ...(targets.get(id) || {}), shortlisted: true });
  for (const id of hidden) if (known.has(id)) targets.set(id, { ...(targets.get(id) || {}), hidden: true });
  if (mode === "replace") {
    for (const f of await listJson(p("job-state"))) {
      const id = f.slice(0, -5);
      const st = await getJobState(id);
      const t = targets.get(id) || {};
      if (st.shortlisted && !t.shortlisted) targets.set(id, { ...t, shortlisted: false });
      if (st.hidden && !t.hidden) targets.set(id, { ...(targets.get(id) || {}), hidden: false });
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
  const summary = { shortlist: shortlist.length, hidden: hidden.length, changed: changed.length, unknown_ids: unknown, discount_applied: discount };
  await writeJson(paths.importLedger(key), { key, kind: "lists", source, mode, applied_at: nowIso(), applied_by: actorOf(actor), exported_at: payload.exported_at || null, summary });
  return { key, skipped: false, ...summary };
}

export async function exportLists() {
  const settings = await getSettings();
  const shortlist = [], hidden = [];
  for (const f of await listJson(p("job-state"))) {
    const st = await readJson(p("job-state", f), null);
    if (!st) continue;
    let job; try { job = jobSummary(await getJob(st.id)); } catch { continue; }
    const discount = job.types?.includes("Contract") ? settings.contract_discount_percent : 0;
    const row = { id: job.id, title: job.title, employer: job.employer, url: job.url, board: job.board, location: job.location, employment: job.types,
      levels: job.levels, work_arrangement: job.work, remote_policy: job.remotePolicy || null, role_focus: job.role || null, search_round: job.round,
      tags: job.tags, pay_evidence: job.payEvidence || null, advertised_pay: job.pay?.raw || null,
      adjusted_annual_pay_aud: job.pay?.state === "Ranked" ? Math.round(job.pay.annual * (1 - discount / 100)) : null, hidden: st.hidden, status: st.status };
    if (st.shortlisted) shortlist.push(row);
    if (st.hidden) hidden.push(row);
  }
  return { report_date: "2026-11-26", exported_at: nowIso(), contract_discount_percent: settings.contract_discount_percent, shortlist, hidden };
}

// ---------------- settings ----------------
export async function getSettings() { return { contract_discount_percent: 30, ...(await readJson(paths.settings(), {})) }; }
export async function setSettings(changes, { actor, expectRev } = {}) {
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
export async function addNote({ target, body, kind = "note", verdict, parent, author } = {}) {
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
export async function updateNote(id, changes, { actor, expectRev } = {}) {
  return (await updateJson(paths.note(safeId(id)), (cur) => {
    if ("resolved" in changes) cur.resolved = Boolean(changes.resolved);
    if ("body" in changes) { cur.edits = [...(cur.edits || []), { at: nowIso(), by: actorOf(actor), previous: cur.body }]; cur.body = String(changes.body); }
    return cur;
  }, { expectRev, actor: actorOf(actor) })).record;
}
export async function listNotes(filter = {}) {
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
export async function createAction({ type, title, instructions, target, inputs, priority = 5, dedupe_key, actor } = {}) {
  if (!type || !title) throw new WorkbenchError("bad_request", "type and title required");
  const id = dedupe_key ? "act-" + sha256(String(dedupe_key)).slice(0, 14) : timeId("act");
  const action = { id, type, title, instructions: instructions || "", target: target || null, inputs: inputs || {}, priority: Number(priority) || 5,
    state: "pending", created_by: actorOf(actor), created_at: nowIso(), dedupe_key: dedupe_key || null, claim: null, result: null,
    history: [{ at: nowIso(), by: actorOf(actor), event: "created" }], rev: 1 };
  const created = await createExclusive(paths.action(id), jsonText(action));
  return { ...(created ? action : await readJson(paths.action(id))), created };
}
export async function listActions(filter = {}) {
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
export async function claimAction(id, { agent, leaseMinutes = 60 } = {}) {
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
export async function claimNext({ agent, type, leaseMinutes } = {}) {
  for (const a of await listActions({ type })) {
    if (a.state === "pending" || leaseExpired(a)) {
      try { return await claimAction(a.id, { agent, leaseMinutes }); } catch (e) { if (e.code !== "conflict") throw e; }
    }
  }
  return null;
}
export async function completeAction(id, { agent, result, force = false } = {}) {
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
export async function releaseAction(id, { agent, reason } = {}) {
  return (await updateJson(paths.action(safeId(id)), (cur) => {
    if (cur.state !== "claimed") throw new WorkbenchError("conflict", `Action ${id} is ${cur.state}`);
    cur.history.push({ at: nowIso(), by: agent || cur.claim?.agent, event: "released", reason });
    cur.state = "pending"; cur.claim = null; return cur;
  }, { actor: agent })).record;
}
export async function cancelAction(id, { actor, reason } = {}) {
  return (await updateJson(paths.action(safeId(id)), (cur) => {
    if (cur.state === "cancelled") return undefined;
    cur.history.push({ at: nowIso(), by: actorOf(actor), event: "cancelled", reason }); cur.state = "cancelled"; return cur;
  }, { actor: actorOf(actor) })).record;
}
export async function reopenAction(id, { actor, reason } = {}) {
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
export async function addVariant({ id, experience, achievement, text, target, notes, evidence_note, actor } = {}) {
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
export async function updateVariant(id, changes, { actor, expectRev } = {}) {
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
export async function addAchievement({ experience, id, evidence, summary, actor } = {}) {
  if (!experience || !id || !evidence) throw new WorkbenchError("bad_request", "experience, id and evidence (source description) are required");
  return (await updateJson(paths.experience(safeId(experience)), (cur) => {
    if (cur.achievements.some(a => a.id === id)) return undefined;
    cur.achievements.push({ id, evidence, summary: summary || "", draft_wordings: [], added_by: actorOf(actor), added_at: nowIso(), evidence_status: "needs-review" });
    return cur;
  }, { actor: actorOf(actor) })).record;
}

export { fs, fsp, path, rel };
