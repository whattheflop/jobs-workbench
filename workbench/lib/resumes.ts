// Résumé documents: exactly one master, a library of saved (unassigned) résumés, and explicitly created drafts.
// Working copies are edited with patch operations; commits create immutable revision files.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { platform } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  p, rel, readJson, writeJson, createExclusive, updateJson, listJson, jsonText, withLock, ensureDir,
  WorkbenchError, nowIso, demoMode, sha256, hashJson, randomId, slug, actorOf, exists, profile,
} from "./store.ts";
import { buildDocx, resumeLines } from "./docx.ts";
import { getJob, getJobState, setJobState, createAction, paths as corePaths, listLibrary } from "./core.ts";

const run = promisify(execFile);
const installedWordCraft = "C:/Program Files/ArtCraft/WordCraft/wordcraft-cli.exe";
export const WORDCRAFT = process.env.WORDCRAFT_CLI ||
  (platform() === "win32" && exists(installedWordCraft) ? installedWordCraft : "wordcraft-cli");
export const MASTER = "master";
export const KINDS = ["master", "library", "draft"];

export type Bullet = { id: string; text: string; achievement?: string; variant?: string; source_paragraph?: number };
export type Resume = { schema: number; name: string; headline: string; contact: { text: string; url?: string }[]; summary: string; sections: any[] };

const docDir = (id: string) => p("resumes", id);
const docFile = (id: string) => path.join(docDir(id), "doc.json");
const revFile = (id: string, n: number) => path.join(docDir(id), "revisions", "r" + String(n).padStart(4, "0") + ".json");
const safeDoc = (id: string) => { if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(String(id || ""))) throw new WorkbenchError("bad_request", "Invalid document id: " + id); return id; };
export const contentHash = (c: Resume) => hashJson(c);
export const revisionId = (doc: string, n: number) => `${doc}@r${n}`;
export function parseRevisionRef(ref: string): { doc: string; n: number | "working" | "head" } {
  const m = String(ref).match(/^([a-z0-9-]+)(?:@(r(\d+)|working|head))?$/);
  if (!m) throw new WorkbenchError("bad_request", "Bad revision reference " + ref + " (use <doc>, <doc>@rN, <doc>@head or <doc>@working)");
  return { doc: m[1], n: m[3] ? Number(m[3]) : (m[2] as any) || "head" };
}

// ---------- read ----------
export async function getDoc(id: string) { return readJson(docFile(safeDoc(id))); }
export async function listDocs() {
  const out = [];
  let dirs: string[] = [];
  try { dirs = await fsp.readdir(p("resumes")); } catch {}
  for (const d of dirs.sort()) { const doc = await readJson(path.join(p("resumes"), d, "doc.json"), null).catch(() => null); if (doc) out.push(doc); }
  return out;
}
export function docSummary(doc: any, masterHead?: string) {
  const { working, ...rest } = doc;
  return { ...rest, working_dirty: working ? working.content_sha256 !== doc.head_sha256 : false, working_rev: doc.rev,
    ...(masterHead && doc.base?.doc === MASTER ? { base_outdated: doc.base.revision !== masterHead, master_head: masterHead } : {}) };
}
/** Drafts whose base master revision is older than the current master head. */
export async function staleDrafts() {
  const m = await getDoc(MASTER);
  return (await listDocs()).filter(d => d.base?.doc === MASTER && d.base.revision !== m.head_revision && d.status !== "archived")
    .map(d => ({ id: d.id, title: d.title, base: d.base.revision, master_head: m.head_revision }));
}

// ---------- proposals: agent (or human) changes that wait for review ----------
const propDir = (doc: string) => path.join(docDir(doc), "proposals");
export async function proposeChange(docId: string, { ops, message, actor, action }: any = {}) {
  const d = await getDoc(safeDoc(docId));
  if (d.kind === "master" && !process.env.WORKBENCH_ALLOW_MASTER_PROPOSALS) { /* allowed: master edits are reviewed too */ }
  if (!Array.isArray(ops) || !ops.length) throw new WorkbenchError("bad_request", "ops array required");
  const preview = applyOps(d.working.content, structuredClone(ops)); // validates now; acceptance re-checks every expect
  const id = `prop-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomId(2)}`;
  const rec = { id, doc: docId, status: "pending", ops, message: message || "", author: actorOf(actor), created_at: nowIso(), action: action || null,
    base_working_sha256: d.working.content_sha256, preview_sha256: contentHash(preview), rev: 1 };
  await createExclusive(path.join(propDir(docId), id + ".json"), jsonText(rec));
  return rec;
}
export async function listProposals(docId?: string) {
  const docs = docId ? [docId] : (await listDocs()).map(d => d.id);
  const out = [];
  for (const d of docs) for (const f of await listJson(propDir(d))) { const r = await readJson(path.join(propDir(d), f), null).catch(() => null); if (r) out.push(r); }
  return out.sort((a, b) => a.created_at.localeCompare(b.created_at));
}
export async function getProposal(docId: string, id: string) { return readJson(path.join(propDir(safeDoc(docId)), safeProp(id) + ".json")); }
const safeProp = (id: string) => { if (!/^prop-[0-9a-z-]+$/.test(String(id))) throw new WorkbenchError("bad_request", "Bad proposal id"); return id; };
/** Preview against the CURRENT working copy: resulting content, diff and lint (render on request). */
export async function previewProposal(docId: string, id: string, { render = false }: any = {}) {
  const p = await getProposal(docId, id);
  const d = await getDoc(docId);
  let content, conflict = null;
  try { content = applyOps(d.working.content, structuredClone(p.ops)); } catch (e) { conflict = { code: e.code, message: e.message, details: e.details }; }
  return { proposal: p, stale: d.working.content_sha256 !== p.base_working_sha256, conflict,
    ...(content ? { diff: diffContents(d.working.content, content), lint: await lintContent(content), ...(render ? { render: await renderContent(content) } : {}) } : {}) };
}
export async function decideProposal(docId: string, id: string, { decision, actor, reason, commit, message }: any = {}) {
  if (!["accept", "reject"].includes(decision)) throw new WorkbenchError("bad_request", "decision must be accept or reject");
  const file = path.join(propDir(safeDoc(docId)), safeProp(id) + ".json");
  const cur = await readJson(file);
  if (cur.status !== "pending") {
    if ((decision === "accept" && cur.status === "accepted") || (decision === "reject" && cur.status === "rejected")) return { proposal: cur, idempotent: true };
    throw new WorkbenchError("conflict", `Proposal ${id} is already ${cur.status}`, { current: cur });
  }
  let applied = null;
  if (decision === "accept") applied = await patchDoc(docId, cur.ops, { actor, commit, message: message || `Accepted ${id}: ${cur.message}` });
  const res = await updateJson(file, (p) => {
    if (p.status !== "pending") throw new WorkbenchError("conflict", `Proposal ${id} is already ${p.status}`);
    p.status = decision === "accept" ? "accepted" : "rejected"; p.decided_by = actorOf(actor); p.decided_at = nowIso();
    if (reason) p.reason = reason;
    if (applied) { p.applied_working_sha256 = applied.doc.working.content_sha256; p.committed = applied.committed?.revision?.id || null; }
    return p;
  }, { actor: actorOf(actor) });
  return { proposal: res.record, doc: applied ? docSummary(applied.doc) : undefined };
}
export async function getRevision(doc: string, n: number) { return readJson(revFile(safeDoc(doc), n)); }
export async function listRevisions(doc: string) {
  const out = [];
  for (const f of await listJson(path.join(docDir(safeDoc(doc)), "revisions"))) {
    const r = await readJson(path.join(docDir(doc), "revisions", f), null);
    if (r) { const { content, ...meta } = r; out.push(meta); }
  }
  return out;
}
/** Resolve <doc>@rN | @head | @working to {content, id, sha}. */
export async function resolveRef(ref: string) {
  const { doc, n } = parseRevisionRef(ref);
  const d = await getDoc(doc);
  if (n === "working") return { doc, ref: `${doc}@working`, revision: null, content: d.working.content, content_sha256: d.working.content_sha256, working: true };
  const num = n === "head" ? d.head : n;
  const r = await getRevision(doc, num);
  if (r.content_sha256 !== contentHash(r.content)) throw new WorkbenchError("integrity", `Revision ${r.id} content hash mismatch: file was altered`);
  return { doc, ref: r.id, revision: r.id, content: r.content, content_sha256: r.content_sha256, working: false };
}

// ---------- create ----------
async function writeNewDoc(meta: any, content: Resume, message: string, actor: string, extraRev: any = {}) {
  const id = safeDoc(meta.id);
  const sha = contentHash(content);
  const rev1 = { id: revisionId(id, 1), doc: id, n: 1, parent: meta.base?.revision || null, content_sha256: sha, message, author: actorOf(actor), created_at: nowIso(), ...extraRev, content };
  const doc = { schema: 1, ...meta, id, head: 1, head_revision: rev1.id, head_sha256: sha, working: { content, content_sha256: sha, base_revision: rev1.id }, created_at: nowIso(), created_by: actorOf(actor), rev: 1 };
  const created = await createExclusive(docFile(id), jsonText(doc));
  if (!created) throw new WorkbenchError("conflict", `Document ${id} already exists`, { current: await getDoc(id) });
  await createExclusive(revFile(id, 1), jsonText(rev1));
  return doc;
}
export async function createMaster(content: Resume, meta: any, actor: string) {
  if (exists(docFile(MASTER))) throw new WorkbenchError("conflict", "The master résumé already exists; there is exactly one master.");
  return writeNewDoc({ ...meta, id: MASTER, kind: "master", title: meta.title || "Master résumé", status: "active", targets: [] }, content, meta.message || "Seed master", actor, meta.revision_extra || {});
}
export async function createLibraryDoc(id: string, content: Resume, meta: any, actor: string) {
  return writeNewDoc({ ...meta, id, kind: "library", status: "saved", targets: [] }, content, meta.message || "Imported saved résumé", actor, meta.revision_extra || {});
}

/**
 * Explicitly start a draft from master (default) or any document revision. Optional job binding is
 * written only because the caller asked for it (forJob). Never modifies the source document.
 */
/**
 * assign: "if-unassigned" (default) binds the job only when it has no résumé yet; "replace" rebinds it; "none" never binds.
 * The result reports what happened in `assignment` so callers can tell the user.
 */
export async function branchDoc({ from = MASTER, revision, title, forJob, actor, id, assign = "if-unassigned" }: any = {}) {
  const src = await resolveRef(revision ? (String(revision).includes("@") ? revision : `${from}@${revision}`) : `${from}@head`);
  if (src.working) throw new WorkbenchError("bad_request", "Branch from a committed revision, not a working copy");
  let job = null;
  if (forJob) job = await getJob(forJob);
  const newId = safeDoc(id || `draft-${slug(job ? `${job.normalized.employer}-${job.normalized.title}` : title || "draft", 40)}-${randomId(2)}`);
  const doc = await writeNewDoc({
    id: newId, kind: "draft", status: "draft", title: title || (job ? `${job.normalized.employer} – ${job.normalized.title}` : "Untitled draft"),
    targets: job ? [job.id] : [], base: { doc: src.doc, revision: src.revision, content_sha256: src.content_sha256 },
    generation: { mode: "manual", live_model_call: false, note: "Copied unchanged from the base revision. Edits are manual or by agents through the CLI/API." },
  }, src.content, `Branched from ${src.revision}`, actor);
  let assignment: any = { action: "none" };
  while (job && assign !== "none") {
    const st = await getJobState(job.id);
    if (!st.assigned_doc || assign === "replace") {
      try {
        await setJobState(job.id, { assigned_doc: newId, reason: st.assigned_doc ? `draft started for this job (replaced ${st.assigned_doc})` : "draft explicitly started for this job" }, { actor, expectRev: st.rev });
      } catch (e) {
        if (e.code === "conflict") continue;
        throw e;
      }
      assignment = { action: st.assigned_doc ? "replaced" : "assigned", previous: st.assigned_doc || null };
    } else assignment = { action: "kept", current: st.assigned_doc, note: `Job stays assigned to ${st.assigned_doc}; pass assign=replace to switch.` };
    break;
  }
  return { ...doc, assignment };
}

// ---------- job ↔ résumé resolution (explicit only) ----------
export async function resolveJobResume(jobId: string) {
  const st = await getJobState(jobId);
  if (st.assigned_doc) {
    const d = await getDoc(st.assigned_doc).catch(() => null);
    if (d) return { job: jobId, doc: d.id, kind: d.kind, revision: d.head_revision, implicit: false, assigned_by: lastAssign(st) };
  }
  if (!exists(docFile(MASTER))) return { job: jobId, doc: null, kind: null, revision: null, implicit: true, note: "Set up a master r?sum? with the CLI." };
  const m = await getDoc(MASTER);
  return { job: jobId, doc: MASTER, kind: "master", revision: m.head_revision, implicit: true, note: "No résumé assigned; resolves to the master by reference." };
}
const lastAssign = (st: any) => [...(st.history || [])].reverse().find((h: any) => h.change && "assigned_doc" in h.change) || null;
export async function assignResume(jobId: string, docId: string | null, { actor }: any = {}) {
  await getJob(jobId);
  if (docId) await getDoc(docId);
  const state = await setJobState(jobId, { assigned_doc: docId || null, reason: docId ? "résumé assigned" : "assignment cleared (back to master by reference)" }, { actor });
  return { state, resolved: await resolveJobResume(jobId) };
}

// ---------- patch operations on the working copy ----------
function findBulletList(c: Resume, parentId: string) {
  for (const s of c.sections) for (const e of s.entries || []) {
    if (e.id === parentId) return e.bullets;
    for (const r of e.roles || []) if (r.id === parentId) return r.bullets;
  }
  return null;
}
function locateBullet(c: Resume, id: string) {
  for (const s of c.sections) for (const e of s.entries || []) {
    let i = (e.bullets || []).findIndex((b: Bullet) => b.id === id);
    if (i >= 0) return { list: e.bullets, i, parent: e.id };
    for (const r of e.roles || []) { i = r.bullets.findIndex((b: Bullet) => b.id === id); if (i >= 0) return { list: r.bullets, i, parent: r.id }; }
  }
  return null;
}
function locateEntry(c: Resume, id: string) {
  for (const s of c.sections) { const i = (s.entries || []).findIndex((e: any) => e.id === id); if (i >= 0) return { section: s, i, entry: s.entries[i] }; }
  return null;
}
function locateRole(c: Resume, id: string) {
  for (const s of c.sections) for (const e of s.entries || []) { const r = (e.roles || []).find((r: any) => r.id === id); if (r) return r; }
  return null;
}
function locateRow(c: Resume, id: string) { for (const s of c.sections) { const r = (s.rows || []).find((r: any) => r.id === id); if (r) return r; } return null; }
const allIds = (c: Resume) => new Set(resumeLines(c).map(l => l.key.split("/").pop()));

function check(op: any, current: any) {
  if (op.expect !== undefined && op.expect !== current) {
    throw new WorkbenchError("conflict", `Operation ${op.op} on ${op.bullet || op.entry || op.role || op.row || op.field || ""}: value changed since you loaded it`, { op, current });
  }
}
export function applyOps(content: Resume, ops: any[]) {
  const c: Resume = structuredClone(content);
  for (const op of ops) {
    switch (op.op) {
      case "set": {
        if (!["name", "headline", "summary"].includes(op.field)) throw new WorkbenchError("bad_request", "set.field must be name, headline or summary");
        check(op, (c as any)[op.field]); (c as any)[op.field] = String(op.value); break;
      }
      case "deleteContact": { check(op, c.contact?.[op.index]?.text); if (!c.contact[op.index]) throw new WorkbenchError("bad_request", "No contact item " + op.index); c.contact.splice(op.index, 1); break; }
      case "setContact": { check(op, c.contact?.[op.index]?.text); if (!c.contact[op.index]) throw new WorkbenchError("bad_request", "No contact item " + op.index); c.contact[op.index].text = String(op.value); break; }
      case "setEntry": {
        const loc = locateEntry(c, op.entry); if (!loc) throw new WorkbenchError("not_found", "No entry " + op.entry);
        if (!["org", "title", "dates", "description"].includes(op.field)) throw new WorkbenchError("bad_request", "setEntry.field must be org, title, dates or description");
        check(op, loc.entry[op.field] ?? ""); loc.entry[op.field] = String(op.value); break;
      }
      case "setRole": {
        const r = locateRole(c, op.role); if (!r) throw new WorkbenchError("not_found", "No role " + op.role);
        if (!["title", "dates"].includes(op.field)) throw new WorkbenchError("bad_request", "setRole.field must be title or dates");
        check(op, r[op.field]); r[op.field] = String(op.value); break;
      }
      case "setRow": {
        const r = locateRow(c, op.row); if (!r) throw new WorkbenchError("not_found", "No row " + op.row);
        if (!["label", "text", "dates"].includes(op.field)) throw new WorkbenchError("bad_request", "setRow.field must be label, text or dates");
        check(op, r[op.field]); r[op.field] = String(op.value); break;
      }
      case "setBullet": {
        const loc = locateBullet(c, op.bullet); if (!loc) throw new WorkbenchError("conflict", "Bullet " + op.bullet + " no longer exists", { op });
        const b = loc.list[loc.i]; check(op, b.text);
        b.text = String(op.text).trim();
        if ("variant" in op) { if (op.variant) b.variant = op.variant; else delete b.variant; }
        if ("achievement" in op) { if (op.achievement) b.achievement = op.achievement; else delete b.achievement; (b as any).achievement_basis = op.achievement ? "chosen from library" : undefined; if (!op.achievement) delete (b as any).achievement_basis; }
        if (!("variant" in op)) delete b.variant; // free text no longer matches a library variant verbatim
        break;
      }
      case "insertBullet": {
        const list = findBulletList(c, op.parent); if (!list) throw new WorkbenchError("not_found", "No entry/role " + op.parent);
        const ids = allIds(c);
        let id = op.id || `${op.parent}.n${randomId(2)}`; while (ids.has(id)) id = `${op.parent}.n${randomId(2)}`;
        const b: Bullet = { id, text: String(op.text || "").trim(), ...(op.variant ? { variant: op.variant } : {}), ...(op.achievement ? { achievement: op.achievement } : {}) };
        let at = list.length;
        if (op.after) { const i = list.findIndex((x: Bullet) => x.id === op.after); if (i >= 0) at = i + 1; }
        else if (Number.isInteger(op.index)) at = Math.max(0, Math.min(list.length, op.index));
        list.splice(at, 0, b); op.created_id = id; break;
      }
      case "deleteBullet": {
        const loc = locateBullet(c, op.bullet); if (!loc) break; // already gone: idempotent
        check(op, loc.list[loc.i].text); loc.list.splice(loc.i, 1); break;
      }
      case "moveBullet": {
        const loc = locateBullet(c, op.bullet); if (!loc) throw new WorkbenchError("conflict", "Bullet " + op.bullet + " no longer exists", { op });
        const [b] = loc.list.splice(loc.i, 1);
        const dest = op.parent ? findBulletList(c, op.parent) : loc.list;
        if (!dest) throw new WorkbenchError("not_found", "No entry/role " + op.parent);
        const idx = op.delta !== undefined ? loc.i + Number(op.delta) : Number(op.index);
        dest.splice(Math.max(0, Math.min(dest.length, Number.isFinite(idx) ? idx : dest.length)), 0, b); break;
      }
      case "moveEntry": {
        const loc = locateEntry(c, op.entry); if (!loc) throw new WorkbenchError("not_found", "No entry " + op.entry);
        const [e] = loc.section.entries.splice(loc.i, 1);
        const idx = op.delta !== undefined ? loc.i + Number(op.delta) : Number(op.index);
        loc.section.entries.splice(Math.max(0, Math.min(loc.section.entries.length, idx)), 0, e); break;
      }
      case "moveSection": {
        const i = c.sections.findIndex((x: any) => x.id === op.section || x.kind === op.section);
        if (i < 0) throw new WorkbenchError("not_found", "No section " + op.section);
        const [sec] = c.sections.splice(i, 1);
        const idx = op.delta !== undefined ? i + Number(op.delta) : Number(op.index);
        c.sections.splice(Math.max(0, Math.min(c.sections.length, idx)), 0, sec); break;
      }
      case "replaceContent": { if (!op.content?.sections) throw new WorkbenchError("bad_request", "replaceContent needs a résumé object"); Object.assign(c, structuredClone(op.content)); break; }
      default: throw new WorkbenchError("bad_request", "Unknown op " + op.op);
    }
  }
  return c;
}

/**
 * Apply ops to a document's working copy under a cross-process lock. Fine-grained `expect` values let
 * concurrent writers touch different fields without conflicts; expectRev gives whole-document CAS.
 */
export async function patchDoc(id: string, ops: any[], { actor, expectRev, commit, message, generation, base }: any = {}) {
  if (!Array.isArray(ops) || !ops.length) throw new WorkbenchError("bad_request", "ops array required");
  let revision = null;
  let changed = false;
  const res = await updateJson(docFile(safeDoc(id)), async (doc) => {
    const content = applyOps(doc.working.content, ops);
    const sha = contentHash(content);
    changed = sha !== doc.working.content_sha256;
    if (changed) doc.working = { content, content_sha256: sha, base_revision: doc.working.base_revision, edited_by: actorOf(actor), edited_at: nowIso() };
    if (commit) revision = await writeRevision(doc, actor, message);
    if (generation) doc.generation = generation;
    if (base) doc.base = base;
    if (changed || revision || generation || base) return doc;
  }, { expectRev, actor: actorOf(actor) });
  const committed = commit ? { doc: res.record, revision: revision && revisionSummary(revision), changed: Boolean(revision) } : null;
  return { doc: res.record, changed, created_ids: ops.filter(o => o.created_id).map(o => o.created_id), committed };
}

function revisionSummary({ content, ...meta }) { return meta; }

async function writeRevision(doc, actor, message) {
  if (doc.working.content_sha256 === doc.head_sha256) return null;
  const n = doc.head + 1;
  const r = { id: revisionId(doc.id, n), doc: doc.id, n, parent: doc.head_revision, content_sha256: doc.working.content_sha256, message: message || "Edit", author: actorOf(actor), created_at: nowIso(), content: doc.working.content };
  if (!(await createExclusive(revFile(doc.id, n), jsonText(r)))) throw new WorkbenchError("conflict", "Revision file already exists: " + r.id);
  doc.head = n;
  doc.head_revision = r.id;
  doc.head_sha256 = r.content_sha256;
  doc.working.base_revision = r.id;
  return r;
}

/** Commit the working copy as a new immutable revision (no-op if identical to head). */
export async function commitDoc(id: string, { actor, message, expectRev }: any = {}) {
  let revision = null;
  const res = await updateJson(docFile(safeDoc(id)), async (doc) => {
    revision = await writeRevision(doc, actor, message);
    if (revision) return doc;
  }, { expectRev, actor: actorOf(actor) });
  return { doc: res.record, revision: revision && revisionSummary(revision), changed: res.changed };
}

/** Replace the working copy with a committed revision (discard working edits / restore history). */
export async function resetWorking(id: string, { revision, actor, expectRev }: any = {}) {
  const src = await resolveRef(revision ? (String(revision).includes("@") ? revision : `${id}@${revision}`) : `${id}@head`);
  return (await updateJson(docFile(safeDoc(id)), (doc) => {
    if (doc.working.content_sha256 === src.content_sha256) return undefined;
    doc.working = { content: src.content, content_sha256: src.content_sha256, base_revision: src.revision, edited_by: actorOf(actor), edited_at: nowIso(), restored_from: src.revision };
    return doc;
  }, { expectRev, actor: actorOf(actor) })).record;
}
export async function updateDocMeta(id: string, changes: any, { actor, expectRev }: any = {}) {
  return (await updateJson(docFile(safeDoc(id)), (doc) => {
    let changed = false;
    if (changes.title !== undefined && changes.title !== doc.title) { doc.title = String(changes.title); changed = true; }
    if (changes.status !== undefined && changes.status !== doc.status) {
      if (doc.kind === "master" && changes.status !== "active") throw new WorkbenchError("bad_request", "The master stays active");
      if (!["draft", "ready", "saved", "archived", "active"].includes(changes.status)) throw new WorkbenchError("bad_request", "Bad status");
      doc.status = changes.status; changed = true;
    }
    return changed ? doc : undefined;
  }, { expectRev, actor: actorOf(actor) })).record;
}

// ---------- diff ----------
export function diffContents(a: Resume, b: Resume) {
  const A = resumeLines(a), B = resumeLines(b);
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = A[i].text === B[j].text ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const rows: any[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i].text === B[j].text) { rows.push({ status: "same", key: B[j].key, a: A[i].text, b: B[j].text }); i++; j++; }
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { rows.push({ status: "added", key: B[j].key, b: B[j].text }); j++; }
    else { rows.push({ status: "removed", key: A[i].key, a: A[i].text }); i++; }
  }
  // pair a removed line and an added line with the same key (in either order) as one "changed" row
  const out: any[] = [];
  const used = new Set<number>();
  rows.forEach((r, i) => {
    if (used.has(i)) return;
    if (r.status === "removed" || r.status === "added") {
      const k = rows.findIndex((x, j) => j > i && !used.has(j) && x.key === r.key && x.status === (r.status === "removed" ? "added" : "removed"));
      if (k >= 0) { used.add(k); const rem = r.status === "removed" ? r : rows[k], add = r.status === "added" ? r : rows[k]; out.push({ status: "changed", key: r.key, a: rem.a, b: add.b }); return; }
    }
    out.push(r);
  });
  return { rows: out, summary: { changed: out.filter(r => r.status === "changed").length, added: out.filter(r => r.status === "added").length, removed: out.filter(r => r.status === "removed").length } };
}
export async function diffRefs(aRef: string, bRef: string) {
  const a = await resolveRef(aRef), b = await resolveRef(bRef);
  return { a: { ref: a.ref, content_sha256: a.content_sha256 }, b: { ref: b.ref, content_sha256: b.content_sha256 }, ...diffContents(a.content, b.content) };
}

// ---------- metric / evidence lint ----------
export async function lintContent(content: Resume) {
  const lib = await listLibrary();
  const corpus = [...lib.variants.map((v: any) => v.text), ...lib.experiences.flatMap((e: any) => e.achievements.flatMap((a: any) => (a.draft_wordings || []).map((w: any) => w.text)))];
  try { const m = await getDoc(MASTER); corpus.push(...resumeLines((await getRevision(MASTER, 1)).content).map(l => l.text)); void m; } catch {}
  const known = new Set(corpus.join(" ").match(/\$?\d[\d,.]*\+?%?M?/g) || []);
  const issues: any[] = [];
  for (const l of resumeLines(content)) {
    for (const rule of lib.metric_rules || []) if (new RegExp(rule.pattern, "i").test(l.text)) issues.push({ key: l.key, rule: rule.id, severity: rule.severity || "warn", message: rule.message, evidence: rule.evidence });
    for (const num of l.text.match(/\$?\d[\d,.]*\+?%?M?/g) || []) {
      if (/^(19|20)\d\d$/.test(num) || /^\d$/.test(num)) continue;
      if (!known.has(num)) issues.push({ key: l.key, rule: "unsourced-number", severity: "warn", message: `"${num}" does not appear in the master, curated variants or historical wordings. Confirm its evidence before use.` });
    }
  }
  return issues;
}

// ---------- rendering (WordCraft) ----------
const renderDir = (sha: string) => p("renders", sha.slice(0, 24));
export async function wordcraftVersion() { try { return (await run(WORDCRAFT, ["--version"])).stdout.trim(); } catch (e) { return "unavailable: " + e.message; } }

/** Render content to DOCX/PDF/PNG with WordCraft. Cached immutably by content hash, so a revision's files never change. */
export async function renderContent(content: Resume) {
  const sha = contentHash(content);
  const dir = renderDir(sha);
  const manifestFile = path.join(dir, "manifest.json");
  const existing = await readJson(manifestFile, null);
  if (existing) return existing;
  return withLock(dir, async () => {
    const again = await readJson(manifestFile, null);
    if (again) return again;
    const tmp = dir + ".tmp-" + randomId(3);
    ensureDir(tmp);
    try {
      const docx = buildDocx(content);
      await fsp.writeFile(path.join(tmp, "resume.docx"), docx);
      await run(WORDCRAFT, ["convert", path.join(tmp, "resume.docx"), path.join(tmp, "resume.pdf")], { timeout: 120000 });
      const info = JSON.parse((await run(WORDCRAFT, ["info", path.join(tmp, "resume.docx")], { timeout: 60000 })).stdout);
      const pages = [];
      for (let pg = 1; pg <= Math.min(info.pages || 1, 4); pg++) {
        const png = `page-${pg}.png`;
        await run(WORDCRAFT, ["render", path.join(tmp, "resume.docx"), path.join(tmp, png), "--page", String(pg), "--scale", "1.5"], { timeout: 60000 });
        pages.push({ page: pg, file: png, sha256: sha256(await fsp.readFile(path.join(tmp, png))) });
      }
      const manifest = {
        content_sha256: sha, rendered_at: nowIso(), renderer: { tool: "wordcraft-cli", version: await wordcraftVersion() },
        page_count: info.pages, one_page: info.pages === 1, words: info.words,
        files: {
          docx: { file: "resume.docx", sha256: sha256(docx) },
          pdf: { file: "resume.pdf", sha256: sha256(await fsp.readFile(path.join(tmp, "resume.pdf"))) },
          pages,
        },
        dir: rel(dir),
      };
      await fsp.writeFile(path.join(tmp, "manifest.json"), jsonText(manifest));
      await fsp.rename(tmp, dir);
      return manifest;
    } catch (e) {
      await fsp.rm(tmp, { recursive: true, force: true });
      throw new WorkbenchError("render_failed", "WordCraft render failed: " + (e.stderr || e.message));
    }
  });
}
export async function renderRef(ref: string) {
  const r = await resolveRef(ref);
  return { ref: r.ref, revision: r.revision, working: r.working, ...(await renderContent(r.content)) };
}

// ---------- export & usage records ----------
export async function exportRevision(ref: string, { formats = ["pdf", "docx"], jobs = [], actor, outDir }: any = {}) {
  const r = await resolveRef(ref);
  if (r.working) throw new WorkbenchError("bad_request", "Export a committed revision (commit the working copy first) so the export is reproducible");
  const manifest = await renderContent(r.content);
  const id = `exp-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomId(2)}`;
  const dir = p("exports", id);
  ensureDir(dir);
  let label = r.doc;
  let base = `${profile().fileStem}-${label}-r${r.revision.split("@r")[1]}`;
  if (jobs.length) { try { const j0 = await getJob(jobs[0]); const emp = j0.normalized.employer.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40); base = `${profile().fileStem}-Resume-${emp}`; } catch {} }
  const files = [];
  for (const f of formats) {
    if (!["pdf", "docx"].includes(f)) throw new WorkbenchError("bad_request", "formats: pdf, docx");
    const src = path.join(p(manifest.dir), manifest.files[f].file);
    const name = `${base}.${f}`;
    await fsp.copyFile(src, path.join(dir, name));
    const h = sha256(await fsp.readFile(path.join(dir, name)));
    if (h !== manifest.files[f].sha256) throw new WorkbenchError("integrity", "Export copy hash mismatch for " + name);
    files.push({ format: f, file: name, sha256: h });
    if (outDir) { ensureDir(outDir); await fsp.copyFile(src, path.join(outDir, name)); }
  }
  const jobRefs = [];
  for (const j of jobs) { const job = await getJob(j); jobRefs.push({ id: job.id, description_sha256: job.description_sha256, record_source_sha256: job.source_sha256 || hashJson(job.raw) }); }
  const record = { id, ref: r.revision, doc: r.doc, content_sha256: r.content_sha256, render_dir: manifest.dir, page_count: manifest.page_count, files, jobs: jobRefs, created_at: nowIso(), created_by: actorOf(actor), note: "Local export only. Nothing was uploaded or submitted." };
  await writeJson(path.join(dir, "manifest.json"), record);
  return record;
}
export async function listExports() {
  let dirs: string[] = []; try { dirs = await fsp.readdir(p("exports")); } catch {}
  const out = [];
  for (const d of dirs.sort()) { const m = await readJson(p("exports", d, "manifest.json"), null).catch(() => null); if (m) out.push(m); }
  return out;
}

/** Record that a specific immutable revision/export was used for a job (no application is sent). */
export async function markUsed({ job, ref, exportId, note, actor, setStatus = false }: any = {}) {
  const j = await getJob(job);
  const r = await resolveRef(ref);
  if (r.working) throw new WorkbenchError("bad_request", "Mark a committed revision as used");
  let exp = null;
  if (exportId) { exp = await readJson(p("exports", exportId, "manifest.json")); if (exp.ref !== r.revision) throw new WorkbenchError("bad_request", `Export ${exportId} is of ${exp.ref}, not ${r.revision}`); }
  const manifest = await renderContent(r.content);
  const id = `use-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomId(2)}`;
  const rec = {
    id, job: j.id, job_title: j.normalized.title, employer: j.normalized.employer, revision: r.revision, doc: r.doc, content_sha256: r.content_sha256,
    docx_sha256: manifest.files.docx.sha256, pdf_sha256: manifest.files.pdf.sha256, export: exp ? { id: exp.id, files: exp.files } : null,
    job_description_sha256: j.description_sha256, job_source_sha256: j.source_sha256 || hashJson(j.raw), note: note || "", recorded_by: actorOf(actor), recorded_at: nowIso(),
    disclaimer: "Usage record only. The workbench never submits applications.",
  };
  await createExclusive(corePaths.usage(id), jsonText(rec));
  if (setStatus) await setJobState(j.id, { status: "used", reason: `résumé ${r.revision} marked used` }, { actor });
  return rec;
}
export async function listUsage(filter: any = {}) {
  const out = [];
  for (const f of await listJson(p("usage"))) { const u = await readJson(p("usage", f), null); if (u && (!filter.job || u.job === filter.job)) out.push(u); }
  return out;
}

// ---------- agent tailoring request (file-backed, no live model call) ----------
export async function requestTailoring({ job, doc, instructions, actor }: any = {}) {
  const j = await getJob(job);
  if (doc) { const d = await getDoc(doc); if (d.kind === "master") throw new WorkbenchError("bad_request", "Tailoring edits a draft, never the master. Start a job draft first or omit doc."); }
  const target = doc ? { type: "doc", id: doc } : { type: "job", id: j.id };
  const cli = "node workbench/cli.ts" + (demoMode() ? " --demo" : "");
  const steps = [
    doc ? `Edit draft ${doc} only (never master or other drafts).` : `Create a draft: ${cli} docs branch --from master --for-job ${j.id} --actor <agent>`,
    `Read the posting: ${cli} jobs get ${j.id}`,
    `Read skills/resume-bullets/SKILL.md, supplied evidence and ${cli} library list`,
    `Check your ops: ${cli} docs propose <draft> --input ops.json --dry-run (shows diff and metric lint without saving)`,
    `Submit for review: ${cli} docs propose <draft> --input ops.json -m "why" --action <action> --actor <agent> (ops carry expect values)`,
    `Complete: ${cli} actions complete <action> --agent <agent> --input result.json with {"proposal": "<prop-id>", "summary": "..."}. The owner previews the rendered page and accepts or rejects it.`,
  ];
  return createAction({
    type: "tailor-resume", title: `Tailor résumé for ${j.normalized.employer} – ${j.normalized.title}`,
    instructions: (instructions ? instructions.trim() + "\n\n" : "") + "Use only evidence-backed bullets (library variants, historical wordings or new text whose evidence you cite). Keep the one-page layout. Do not change the master. Submit changes as a proposal; do not patch the draft directly. See workbench/AGENTS.md.\n" + steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    target, inputs: { job: j.id, doc: doc || null, job_description_sha256: j.description_sha256 }, priority: 3, actor,
  });
}
