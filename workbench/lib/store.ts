// File-first store: atomic writes, cross-process locks, compare-and-swap revisions.
// Every authoritative record is a JSON (or Markdown) file under the data root.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const demoMode = () => process.argv.includes("--demo");
export function dataRoot() {
  return demoMode()
    ? path.resolve(process.env.WORKBENCH_DEMO_DATA || path.join(REPO_ROOT, ".workbench-demo"))
    : path.resolve(process.env.WORKBENCH_DATA || path.join(REPO_ROOT, "data"));
}
export function inputsRoot() {
  return demoMode() ? path.join(REPO_ROOT, "demo") : path.resolve(process.env.WORKBENCH_INPUTS || REPO_ROOT);
}
export function contextDir() {
  return path.resolve((!demoMode() && process.env.WORKBENCH_CONTEXT) || path.join(inputsRoot(), "resume-context"));
}
export function p(...parts) { return path.join(dataRoot(), ...parts); }
export function rel(abs) { return path.relative(dataRoot(), abs).split(path.sep).join("/"); }

export class WorkbenchError extends Error {
  code: string;
  details: any;
  constructor(code: string, message: string, details: any = {}) { super(message); this.code = code; this.details = details; }
}

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const nowIso = () => new Date().toISOString();

export function sha256(data) { return crypto.createHash("sha256").update(data).digest("hex"); }
export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}
export const hashJson = (v) => sha256(canonical(v));
export function randomId(n = 6) { return crypto.randomBytes(n).toString("hex").slice(0, n * 2); }
export function slug(s, max = 48) {
  return String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "") || "x";
}

export function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

async function retry(fn, tries = 12) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (!["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(e.code)) throw e;
      await sleep(15 + i * 25);
    }
  }
  throw last;
}

/** Atomic replace: write a temp sibling then rename over the target. */
export async function writeAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = file + "." + process.pid + "." + randomId(4) + ".tmp";
  const fh = await fsp.open(tmp, "w");
  try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
  try { await retry(() => fsp.rename(tmp, file)); }
  catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
}
export const jsonText = (v) => JSON.stringify(v, null, 2) + "\n";
export const writeJson = (file, v) => writeAtomic(file, jsonText(v));

/** Create a file only if absent (immutable records, idempotent creation). Returns false if it existed. */
export async function createExclusive(file, data) {
  ensureDir(path.dirname(file));
  const tmp = file + "." + process.pid + "." + randomId(4) + ".tmp";
  await fsp.writeFile(tmp, data);
  try {
    await retry(() => fsp.link(tmp, file));
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  } finally { await fsp.rm(tmp, { force: true }); }
}

export async function readJson(file, fallback?: any) {
  let text;
  try { text = await retry(() => fsp.readFile(file, "utf8")); }
  catch (e) { if (e.code === "ENOENT" && fallback !== undefined) return fallback; if (e.code === "ENOENT") throw new WorkbenchError("not_found", "Not found: " + rel(file)); throw e; }
  try { return JSON.parse(text.replace(/^﻿/, "")); }
  catch (e) { throw new WorkbenchError("malformed", `Malformed JSON in ${rel(file)}: ${e.message}`, { file: rel(file) }); }
}
export function readJsonSync(file, fallback?: any) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")); }
  catch (e) { if (e.code === "ENOENT" && fallback !== undefined) return fallback; throw e; }
}
export const exists = (f) => fs.existsSync(f);
export async function listJson(dir) {
  try { return (await fsp.readdir(dir)).filter(f => f.endsWith(".json")).sort(); } catch { return []; }
}

/** Cross-process lock using an exclusively-created lock file. Stale locks (>30s) are broken. */
export async function withLock(file, fn, { timeoutMs = 15000 }: any = {}) {
  const lock = file + ".lock";
  ensureDir(path.dirname(lock));
  const start = Date.now();
  let fh;
  for (let i = 0; ; i++) {
    try { fh = await fsp.open(lock, "wx"); break; }
    catch (e) {
      if (!["EEXIST", "EPERM", "EBUSY"].includes(e.code)) throw e;
      try {
        const st = await fsp.stat(lock);
        if (Date.now() - st.mtimeMs > 30000) { await fsp.rm(lock, { force: true }); continue; }
      } catch {}
      if (Date.now() - start > timeoutMs) throw new WorkbenchError("lock_timeout", "Timed out waiting for lock on " + rel(file));
      await sleep(5 + Math.random() * 20 + Math.min(i, 20) * 3);
    }
  }
  try {
    await fh.writeFile(JSON.stringify({ pid: process.pid, at: nowIso() }));
    await fh.close(); fh = null;
    return await fn();
  } finally {
    if (fh) await fh.close().catch(() => {});
    await retry(() => fsp.rm(lock, { force: true })).catch(() => {});
  }
}

/**
 * Compare-and-swap update of a JSON record with an integer `rev`.
 * expectRev: number → must match current rev (conflict otherwise); null/undefined → no check.
 * mutate(current) returns the new record (rev/updated_at are set here) or undefined for no change.
 */
export async function updateJson(file, mutate, { expectRev, create, actor }: any = {}) {
  return withLock(file, async () => {
    let current = await readJson(file, null);
    if (!current) {
      if (!create) throw new WorkbenchError("not_found", "Not found: " + rel(file));
      current = typeof create === "function" ? create() : create;
      current.rev = 0;
    }
    if (expectRev !== undefined && expectRev !== null && Number(expectRev) !== current.rev) {
      throw new WorkbenchError("conflict", `Revision conflict on ${rel(file)}: expected rev ${expectRev}, found ${current.rev}`, { current, file: rel(file) });
    }
    const next = await mutate(structuredClone(current));
    if (next === undefined) return { record: current, changed: false };
    next.rev = (current.rev || 0) + 1;
    next.updated_at = nowIso();
    if (actor) next.updated_by = actor;
    await writeJson(file, next);
    return { record: next, changed: true };
  });
}

/**
 * Personal settings live outside git, in <data>/profile.json, next to the rest of the private data.
 * Every field has a neutral default so the workbench runs (and its code stays generic) without one.
 */
export type Profile = {
  name: string;                 // "Jane Doe": letter sign-off, DOCX author
  fileStem: string;             // "Jane-Doe": export file names (<stem>-Resume-<Employer>.pdf)
  homeCity: string;             // cover-letter location line; "" omits it
  defaultActor: string;         // who edits are attributed to when no actor is given
  referencePdf: string;         // original résumé PDF to archive on first import (absolute path)
  listAttachmentMatch: string;  // optional unique filename fragment for the lists export
  layoutDocx: string;           // editable DOCX whose layout seeds the master (repo-relative)
  aiTitle: string;              // headline title for AI roles (one the owner actually held)
  defaultTitle: string;         // headline title otherwise
  rangeSentence: string;        // intro sentence 1, e.g. "Senior software engineer with 6+ years across …"
  metricRules: any[];           // résumé-specific lint rules (claims that need qualifiers)
  themeTerms: Record<string, string[]>; // extra words that mark a bullet as answering a requirement theme
};
const PROFILE_DEFAULTS: Profile = {
  name: "Your Name", fileStem: "", homeCity: "", defaultActor: "me", referencePdf: "", listAttachmentMatch: "", layoutDocx: "",
  aiTitle: "Senior AI Engineer", defaultTitle: "Senior Software Engineer", rangeSentence: "", metricRules: [], themeTerms: {},
};
const profileCache = new Map<string, Profile>();
export function profile(): Profile {
  const file = path.join(dataRoot(), "profile.json");
  if (!profileCache.has(file)) {
    const p = { ...PROFILE_DEFAULTS, ...(readJsonSync(file, {}) || {}) };
    if (!p.fileStem) p.fileStem = String(p.name).trim().replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "Resume";
    profileCache.set(file, p);
  }
  return profileCache.get(file)!;
}

export function actorOf(x?: any) { return (x && String(x).trim()) || process.env.WORKBENCH_ACTOR || profile().defaultActor; }
