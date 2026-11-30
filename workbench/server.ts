// Local-only HTTP server: a live view over the authoritative files.
// All writes go to files (via lib); a recursive watcher + periodic rescan turn file changes
// (from this server, the CLI, agents or hand edits) into SSE events with replay on reconnect.
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "./lib/core.ts";
import * as res from "./lib/resumes.ts";
import * as imp from "./lib/importers.ts";
import * as tailor from "./lib/tailor.ts";
import * as letters from "./lib/letters.ts";
import * as fit from "./lib/fit.ts";
import { dataRoot, p, rel, WorkbenchError, contextDir, demoMode, ensureDir, randomId, sha256, actorOf } from "./lib/store.ts";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || process.env.WORKBENCH_PORT || 4317);
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const EPOCH = Date.now().toString(36) + randomId(2);

// ---------------- in-memory derived index (rebuildable from files) ----------------
type Rec = { kind: string; id: string; record: any; sig: string };
const index = new Map<string, Rec>();             // relpath -> record
const stamps = new Map<string, string>(); // relpath -> "mtimeMs:size" of the last read
const problems = new Map<string, any>();          // relpath -> problem (last good kept in index)
const events: any[] = [];
let seq = 0;
const clients = new Set<http.ServerResponse>();

function classify(relPath: string): { kind: string; id: string } | null {
  const parts = relPath.split("/");
  if (!relPath.endsWith(".json") || /\.(tmp|lock)$/.test(relPath) || relPath.includes(".tmp-")) return null;
  const base = parts[parts.length - 1].slice(0, -5);
  switch (parts[0]) {
    case "jobs": return parts.length === 2 ? { kind: "job", id: core.idFromFile(base) } : null;
    case "job-state": return parts.length === 2 ? { kind: "jobState", id: core.idFromFile(base) } : null;
    case "notes": return parts.length === 2 ? { kind: "note", id: base } : null;
    case "actions": return parts.length === 2 ? { kind: "action", id: base } : null;
    case "usage": return parts.length === 2 ? { kind: "usage", id: base } : null;
    case "letters": return parts.length === 2 ? { kind: "letter", id: base } : null;
    case "settings.json": return { kind: "settings", id: "settings" };
    case "exports": return parts.length === 3 && base === "manifest" ? { kind: "export", id: parts[1] } : null;
    case "resumes":
      if (parts.length === 3 && base === "doc") return { kind: "doc", id: parts[1] };
      if (parts.length === 4 && parts[2] === "revisions") return { kind: "revision", id: `${parts[1]}@r${Number(base.slice(1))}` };
      if (parts.length === 4 && parts[2] === "proposals") return { kind: "proposal", id: base };
      return null;
    case "library":
      if (parts[1] === "variants" && parts.length === 3) return { kind: "variant", id: base };
      if (parts[1] === "experiences" && parts.length === 3) return { kind: "experience", id: base };
      if (parts[1] === "presets" && parts.length === 3) return { kind: "preset", id: base };
      if (parts.length === 2 && ["metric-rules", "evidence-sources", "meta"].includes(base)) return { kind: "libraryMeta", id: base };
      return null;
  }
  return null;
}
function project(kind: string, rec: any) {
  if (kind === "job") return core.jobSummary(rec);
  if (kind === "revision") { const { content, ...meta } = rec; return meta; }
  return rec;
}
function emit(ev: any) {
  ev.seq = ++seq; ev.epoch = EPOCH; ev.at = new Date().toISOString();
  events.push(ev); if (events.length > 20000) events.splice(0, events.length - 20000);
  persistActivity(ev);
  const line = `id: ${EPOCH}:${ev.seq}\nevent: change\ndata: ${JSON.stringify(ev)}\n\n`;
  for (const c of clients) c.write(line);
}
async function loadPath(relPath: string, { quiet = false }: any = {}) {
  const cls = classify(relPath);
  if (!cls) return;
  const abs = path.join(dataRoot(), relPath);
  let text: string;
  try { const st = await fsp.stat(abs); text = await fsp.readFile(abs, "utf8"); stamps.set(relPath, st.mtimeMs + ":" + st.size); }
  catch (e) {
    if (e.code === "ENOENT") {
      problems.delete(relPath);
      if (index.delete(relPath) && !quiet) emit({ op: "delete", kind: cls.kind, id: cls.id, path: relPath });
      return;
    }
    return;
  }
  const sig = sha256(text);
  if (index.get(relPath)?.sig === sig && !problems.has(relPath)) return;
  let record;
  try { record = JSON.parse(text.replace(/^﻿/, "")); if (!record || typeof record !== "object") throw new Error("not a JSON object"); }
  catch (e) {
    if (text.trim() === "") return; // mid-write by an external editor; the next change event will carry content
    const prob = { path: relPath, kind: cls.kind, id: cls.id, message: e.message, at: new Date().toISOString(), keeping: index.has(relPath) ? "last good version" : "nothing (never loaded)" };
    const was = problems.get(relPath)?.message;
    problems.set(relPath, prob);
    if (!quiet && was !== prob.message) emit({ op: "problem", kind: cls.kind, id: cls.id, path: relPath, problem: prob });
    return;
  }
  if (problems.delete(relPath) && !quiet) emit({ op: "problem-cleared", kind: cls.kind, id: cls.id, path: relPath });
  index.set(relPath, { ...cls, record, sig });
  if (!quiet) emit({ op: "upsert", kind: cls.kind, id: cls.id, path: relPath, rev: record.rev ?? null, record: project(cls.kind, record) });
}
async function walk(dir: string, out: string[] = []) {
  let ents: fs.Dirent[] = [];
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "renders" && e.name !== ".cache" && !e.name.includes(".tmp-")) await walk(abs, out); }
    else out.push(rel(abs));
  }
  return out;
}
let lastScan = { files: 0, read: 0, ms: 0 };
async function fullScan(quiet: boolean) {
  const t0 = Date.now();
  const files = new Set(await walk(dataRoot()));
  let read = 0; const readPaths: string[] = [];
  for (const f of files) {
    if (!classify(f)) continue; // not a record (exports' PDF/DOCX, originals, backups): nothing to index
    let st: fs.Stats;
    try { st = await fsp.stat(path.join(dataRoot(), f)); } catch { continue; }
    const stamp = st.mtimeMs + ":" + st.size;
    if (stamps.get(f) === stamp && (index.has(f) || problems.has(f) || !classify(f))) continue; // unchanged since last read
    read++; if (readPaths.length < 10) readPaths.push(f);
    await loadPath(f, { quiet });
    stamps.set(f, stamp);
  }
  for (const k of [...stamps.keys()]) if (!files.has(k)) stamps.delete(k);
  lastScan = { files: files.size, read, ms: Date.now() - t0, read_paths: readPaths } as any;
  for (const k of [...index.keys()]) if (!files.has(k)) await loadPath(k, { quiet });
  for (const k of [...problems.keys()]) if (!files.has(k)) problems.delete(k);
}
const pending = new Map<string, NodeJS.Timeout>();
function startWatcher() {
  fs.mkdirSync(dataRoot(), { recursive: true });
  const w = fs.watch(dataRoot(), { recursive: true }, (_t, name) => {
    if (!name) return;
    const r = String(name).split(path.sep).join("/");
    if (r.startsWith("renders/") || r.startsWith(".cache/") || /\.(tmp|lock)$/.test(r)) return;
    clearTimeout(pending.get(r));
    pending.set(r, setTimeout(() => { pending.delete(r); loadPath(r).catch(() => {}); }, 25));
  });
  w.on("error", (e) => console.error("watcher error", e));
  // Safety net for missed watcher notifications (network drives, editors that swap files, sleep).
  setInterval(() => fullScan(false).catch(() => {}), 5000).unref();
}
// Activity log (derived, rebuildable): compact event lines in data/.cache/activity.jsonl.
const activityFile = () => p(".cache", "activity.jsonl");
let activityBuf: string[] = [];
function persistActivity(ev: any) {
  const r = ev.record || {};
  activityBuf.push(JSON.stringify({ seq: ev.seq, epoch: ev.epoch, at: ev.at, op: ev.op, kind: ev.kind, id: ev.id, path: ev.path,
    by: r.updated_by || r.author || r.created_by || r.decided_by || r.completed_by || r.recorded_by || null, problem: ev.problem?.message }));
  if (activityBuf.length === 1) setTimeout(flushActivity, 200);
}
async function flushActivity() {
  const lines = activityBuf; activityBuf = [];
  if (!lines.length) return;
  try {
    fs.mkdirSync(p(".cache"), { recursive: true });
    await fsp.appendFile(activityFile(), lines.join("\n") + "\n");
    const st = await fsp.stat(activityFile());
    if (st.size > 5e6) { const t = (await fsp.readFile(activityFile(), "utf8")).split("\n"); await fsp.writeFile(activityFile(), t.slice(-20000).join("\n")); }
  } catch {}
}
async function readActivity(limit: number) {
  try { return (await fsp.readFile(activityFile(), "utf8")).trim().split("\n").filter(Boolean).slice(-limit).reverse().map(l => JSON.parse(l)); } catch { return []; }
}
const all = (kind: string) => [...index.values()].filter(r => r.kind === kind).map(r => project(kind, r.record));

// ---------------- HTTP ----------------
const send = (resp: http.ServerResponse, code: number, obj: any) => {
  resp.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  resp.end(JSON.stringify(obj));
};
async function readBody(req: http.IncomingMessage) {
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > 20e6) throw new WorkbenchError("bad_request", "Body too large"); chunks.push(c); }
  const t = Buffer.concat(chunks).toString("utf8");
  if (!t) return {};
  try { return JSON.parse(t); } catch { throw new WorkbenchError("bad_request", "Body must be JSON"); }
}
const MIME: any = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".pdf": "application/pdf", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".svg": "image/svg+xml", ".md": "text/markdown; charset=utf-8", ".json": "application/json" };
async function sendFile(resp: http.ServerResponse, file: string, download?: string) {
  try {
    const buf = await fsp.readFile(file);
    const h: any = { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" };
    if (download) h["content-disposition"] = `attachment; filename="${download}"`;
    resp.writeHead(200, h); resp.end(buf);
  } catch { send(resp, 404, { ok: false, error: { code: "not_found", message: "File not found" } }); }
}
const inside = (base: string, f: string) => { const r = path.resolve(base, f); if (!r.startsWith(path.resolve(base) + path.sep)) throw new WorkbenchError("bad_request", "Bad path"); return r; };

type Route = [string, RegExp, (m: RegExpMatchArray, body: any, q: URLSearchParams, actor: string) => Promise<any>];
const routes: Route[] = [
  ["GET", /^\/api\/bootstrap$/, async () => ({
    epoch: EPOCH, seq, data_root: dataRoot(),
    jobs: all("job"), jobState: all("jobState"), notes: all("note"), actions: all("action"), docs: all("doc"),
    revisions: all("revision"), proposals: all("proposal"), variants: all("variant"), experiences: all("experience"), presets: all("preset"),
    libraryMeta: Object.fromEntries([...index.values()].filter(r => r.kind === "libraryMeta").map(r => [r.id, r.record])),
    settings: index.get("settings.json")?.record || { contract_discount_percent: 30 }, usage: all("usage"), exports: all("export"), letters: all("letter"),
    problems: [...problems.values()], statuses: core.STATUSES,
  })],
  ["GET", /^\/api\/problems$/, async () => [...problems.values()]],
  ["GET", /^\/api\/health$/, async () => ({ epoch: EPOCH, seq, indexed: index.size, problems: problems.size, last_scan: lastScan, clients: clients.size })],
  ["GET", /^\/api\/jobs\/([^/]+)$/, async (m) => ({ ...(await core.getJob(m[1])), state: await core.getJobState(m[1]), resume: await res.resolveJobResume(m[1]) })],
  ["POST", /^\/api\/jobs\/batch$/, async (_m, b, _q, actor) => core.importJobsBatch(b.payload ?? b.jobs, { actor, board: b.board, round: b.round })],
  ["GET", /^\/api\/activity$/, async (_m, _b, q) => { await flushActivity(); return readActivity(Math.min(5000, Number(q.get("limit") || 300))); }],
  ["GET", /^\/api\/stale-drafts$/, async () => res.staleDrafts()],
  ["POST", /^\/api\/tailor$/, async (_m, b, _q, actor) => tailor.buildForJob(b.job, { actor, rebuild: Boolean(b.rebuild), assign: b.assign || "if-unassigned" })],
  ["GET", /^\/api\/fit$/, async (_m, _b, q) => tailor.fitReport(q.get("job"), q.get("ref") || undefined)],
  // read-only: requirement themes + relevance for arbitrary wordings (historical wordings, entry stack lines) for the bullet chooser
  ["POST", /^\/api\/fit\/texts$/, async (_m, b) => {
    const W = fit.weightMap(fit.adThemes(await core.getJob(b.job)));
    return { texts: (Array.isArray(b.texts) ? b.texts : []).slice(0, 300).map((t: any) => String(t ?? "")).map(t => ({ themes: fit.bulletThemes(t).filter(id => W[id]), relevance: +fit.relevance(t, W).toFixed(3) })) };
  }],
  ["POST", /^\/api\/letters$/, async (_m, b, _q, actor) => letters.generateLetter(b.job, { actor, ref: b.ref, message: b.message })],
  ["GET", /^\/api\/letters\/(cl-[a-z0-9-]+)$/, async (m) => letters.getLetter(m[1])],
  ["POST", /^\/api\/letters\/(cl-[a-z0-9-]+)\/patch$/, async (m, b, _q, actor) => letters.patchLetter(m[1], b.ops || [], { actor, expectRev: b.expectRev })],
  ["POST", /^\/api\/letters\/(cl-[a-z0-9-]+)\/commit$/, async (m, b, _q, actor) => letters.commitLetter(m[1], { actor, message: b.message })],
  ["POST", /^\/api\/letters\/(cl-[a-z0-9-]+)\/restore$/, async (m, b, _q, actor) => letters.restoreLetter(m[1], b.version, { actor })],
  ["POST", /^\/api\/letters\/(cl-[a-z0-9-]+)\/render$/, async (m) => letters.renderLetter(m[1])],
  ["POST", /^\/api\/letters\/(cl-[a-z0-9-]+)\/export$/, async (m, b, _q, actor) => letters.exportLetter(m[1], { formats: b.formats, actor })],
  ["POST", /^\/api\/letters\/(cl-[a-z0-9-]+)\/request$/, async (m, b, _q, actor) => letters.requestLetterRewrite(m[1], { instructions: b.instructions, paragraph: b.paragraph, actor })],
  ["GET", /^\/api\/letters\/(cl-[a-z0-9-]+)\/text$/, async (m) => ({ text: letters.letterText(await letters.getLetter(m[1])) })],
  ["GET", /^\/api\/refs\/([^/]+)\/text$/, async (m) => ({ text: tailor.plainText((await res.resolveRef(m[1])).content) })],
  ["POST", /^\/api\/import\/ranking$/, async (_m, _b, _q, actor) => imp.importBulletRanking({ actor })],
  ["POST", /^\/api\/backup$/, async () => core.backupData({})],
  ["GET", /^\/api\/proposals$/, async (_m, _b, q) => res.listProposals(q.get("doc") || undefined)],
  ["POST", /^\/api\/docs\/([a-z0-9-]+)\/proposals$/, async (m, b, _q, actor) => res.proposeChange(m[1], { ops: b.ops, message: b.message, action: b.action, actor })],
  ["GET", /^\/api\/docs\/([a-z0-9-]+)\/proposals\/([a-z0-9-]+)\/preview$/, async (m, _b, q) => res.previewProposal(m[1], m[2], { render: q.get("render") === "1" })],
  ["POST", /^\/api\/docs\/([a-z0-9-]+)\/proposals\/([a-z0-9-]+)\/decide$/, async (m, b, _q, actor) => res.decideProposal(m[1], m[2], { decision: b.decision, reason: b.reason, commit: b.commit, message: b.message, actor })],
  ["POST", /^\/api\/jobs$/, async (_m, b, _q, actor) => core.addJob(b.job || b, { actor, round: b.round })],
  ["POST", /^\/api\/jobs\/([^/]+)\/state$/, async (m, b, _q, actor) => core.setJobState(m[1], b.changes || {}, { actor, expectRev: b.expectRev })],
  ["GET", /^\/api\/jobs\/([^/]+)\/resume$/, async (m) => res.resolveJobResume(m[1])],
  ["POST", /^\/api\/jobs\/([^/]+)\/assign$/, async (m, b, _q, actor) => res.assignResume(m[1], b.doc || null, { actor })],
  ["POST", /^\/api\/lists\/import$/, async (_m, b, _q, actor) => core.importLists(b.payload, { actor, mode: b.mode || "merge", source: b.source || "browser upload", force: Boolean(b.force) })],
  ["GET", /^\/api\/lists\/export$/, async () => core.exportLists()],
  ["GET", /^\/api\/settings$/, async () => core.getSettings()],
  ["POST", /^\/api\/settings$/, async (_m, b, _q, actor) => core.setSettings(b, { actor, expectRev: b.expectRev })],
  ["POST", /^\/api\/notes$/, async (_m, b, _q, actor) => core.addNote({ ...b, author: actor })],
  ["POST", /^\/api\/notes\/([^/]+)$/, async (m, b, _q, actor) => core.updateNote(m[1], b.changes || {}, { actor, expectRev: b.expectRev })],
  ["GET", /^\/api\/actions$/, async (_m, _b, q) => core.listActions({ state: q.get("state") || undefined, type: q.get("type") || undefined })],
  ["POST", /^\/api\/actions$/, async (_m, b, _q, actor) => core.createAction({ ...b, actor })],
  ["POST", /^\/api\/actions\/claim-next$/, async (_m, b, _q, actor) => ({ action: await core.claimNext({ agent: b.agent || actor, type: b.type, leaseMinutes: b.leaseMinutes }) })],
  ["POST", /^\/api\/actions\/([^/]+)\/(claim|complete|release|cancel|reopen)$/, async (m, b, _q, actor) => {
    const agent = b.agent || actor;
    if (m[2] === "claim") return core.claimAction(m[1], { agent, leaseMinutes: b.leaseMinutes });
    if (m[2] === "complete") return core.completeAction(m[1], { agent, result: b.result, force: b.force });
    if (m[2] === "release") return core.releaseAction(m[1], { agent, reason: b.reason });
    if (m[2] === "cancel") return core.cancelAction(m[1], { actor, reason: b.reason });
    return core.reopenAction(m[1], { actor, reason: b.reason });
  }],
  ["POST", /^\/api\/tailoring-requests$/, async (_m, b, _q, actor) => res.requestTailoring({ job: b.job, doc: b.doc, instructions: b.instructions, actor })],
  ["GET", /^\/api\/docs$/, async () => { const mh = index.get("resumes/master/doc.json")?.record?.head_revision; return all("doc").map((d: any) => res.docSummary(d, mh)); }],
  ["POST", /^\/api\/docs$/, async (_m, b, _q, actor) => res.branchDoc({ from: b.from || "master", revision: b.revision, forJob: b.forJob, title: b.title, actor, assign: b.assign || "if-unassigned" })],
  ["GET", /^\/api\/docs\/([a-z0-9-]+)$/, async (m) => res.getDoc(m[1])],
  ["GET", /^\/api\/docs\/([a-z0-9-]+)\/revisions$/, async (m) => res.listRevisions(m[1])],
  ["GET", /^\/api\/refs\/([^/]+)$/, async (m) => res.resolveRef(decodeURIComponent(m[1]))],
  ["POST", /^\/api\/docs\/([a-z0-9-]+)\/patch$/, async (m, b, _q, actor) => res.patchDoc(m[1], b.ops, { actor, expectRev: b.expectRev, commit: b.commit, message: b.message })],
  ["POST", /^\/api\/docs\/([a-z0-9-]+)\/commit$/, async (m, b, _q, actor) => res.commitDoc(m[1], { actor, message: b.message, expectRev: b.expectRev })],
  ["POST", /^\/api\/docs\/([a-z0-9-]+)\/reset$/, async (m, b, _q, actor) => res.resetWorking(m[1], { revision: b.revision, actor, expectRev: b.expectRev })],
  ["POST", /^\/api\/docs\/([a-z0-9-]+)\/meta$/, async (m, b, _q, actor) => res.updateDocMeta(m[1], b, { actor, expectRev: b.expectRev })],
  ["POST", /^\/api\/preview-ops$/, async (_m, b) => { const d = await res.getDoc(b.doc); const content = res.applyOps(d.working.content, b.ops || []); return { content, lint: await res.lintContent(content), render: await res.renderContent(content) }; }],
  ["GET", /^\/api\/diff$/, async (_m, _b, q) => res.diffRefs(q.get("a"), q.get("b"))],
  ["GET", /^\/api\/lint\/([^/]+)$/, async (m) => res.lintContent((await res.resolveRef(decodeURIComponent(m[1]))).content)],
  ["POST", /^\/api\/render$/, async (_m, b) => res.renderRef(b.ref)],
  ["POST", /^\/api\/exports$/, async (_m, b, _q, actor) => res.exportRevision(b.ref, { formats: b.formats || ["pdf", "docx"], jobs: b.jobs || [], actor })],
  ["POST", /^\/api\/usage$/, async (_m, b, _q, actor) => res.markUsed({ job: b.job, ref: b.ref, exportId: b.export, note: b.note, actor, setStatus: Boolean(b.setStatus) })],
  ["GET", /^\/api\/library$/, async () => core.listLibrary()],
  ["POST", /^\/api\/library\/variants$/, async (_m, b, _q, actor) => core.addVariant({ ...b, actor })],
  ["POST", /^\/api\/library\/variants\/([^/]+)$/, async (m, b, _q, actor) => core.updateVariant(m[1], b.changes || {}, { actor, expectRev: b.expectRev })],
  ["POST", /^\/api\/library\/achievements$/, async (_m, b, _q, actor) => core.addAchievement({ ...b, actor })],
  ["POST", /^\/api\/rescan$/, async () => { await fullScan(false); return { seq, problems: [...problems.values()] }; }],
];

const server = http.createServer(async (req, resp) => {
  const url = new URL(req.url || "/", `http://${HOST}`);
  // Loopback only + DNS-rebinding guard + same-origin writes.
  const host = String(req.headers.host || "");
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) { resp.writeHead(403); resp.end("Forbidden host"); return; }
  if (req.method !== "GET" && req.headers.origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(req.headers.origin))) { resp.writeHead(403); resp.end("Forbidden origin"); return; }
  try {
    if (url.pathname === "/api/events") {
      resp.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      const last = String(req.headers["last-event-id"] || url.searchParams.get("since") || "");
      const [ep, s] = last.includes(":") ? last.split(":") : [url.searchParams.get("epoch") || "", last];
      const since = Number(s);
      resp.write(`retry: 1500\nevent: hello\ndata: ${JSON.stringify({ epoch: EPOCH, seq })}\n\n`);
      if (last) {
        const oldest = events.length ? events[0].seq : seq + 1;
        if (ep !== EPOCH || !Number.isFinite(since) || since < oldest - 1) resp.write(`event: resync\ndata: ${JSON.stringify({ epoch: EPOCH, seq, reason: ep !== EPOCH ? "server restarted" : "too far behind" })}\n\n`);
        else for (const ev of events) if (ev.seq > since) resp.write(`id: ${EPOCH}:${ev.seq}\nevent: change\ndata: ${JSON.stringify(ev)}\n\n`);
      }
      clients.add(resp);
      const ping = setInterval(() => resp.write(`: ping ${seq}\n\n`), 15000);
      req.on("close", () => { clients.delete(resp); clearInterval(ping); });
      return;
    }
    let m: RegExpMatchArray | null;
    if ((m = url.pathname.match(/^\/files\/renders\/([0-9a-f]{24})\/([a-z0-9-]+\.(png|pdf|docx))$/))) return sendFile(resp, inside(p("renders"), `${m[1]}/${m[2]}`), url.searchParams.get("download") || undefined);
    if ((m = url.pathname.match(/^\/files\/exports\/([A-Za-z0-9-]+)\/([A-Za-z0-9@._-]+)$/))) return sendFile(resp, inside(p("exports"), `${m[1]}/${m[2]}`), m[2]);
    if ((m = url.pathname.match(/^\/files\/resumes\/([a-z0-9-]+)\/(originals|reference)\/([A-Za-z0-9._-]+)$/))) return sendFile(resp, inside(p("resumes"), `${m[1]}/${m[2]}/${m[3]}`));
    if ((m = url.pathname.match(/^\/files\/context\/([A-Za-z0-9._-]+\.(md|json))$/))) return sendFile(resp, inside(contextDir(), m[1]));
    if (url.pathname === "/" || url.pathname === "/index.html") {
      // version static assets per server start + file mtime so browsers never run a stale app.js
      const v = async (f: string) => EPOCH + "-" + Math.round((await fsp.stat(path.join(PUBLIC, f))).mtimeMs).toString(36);
      const html = (await fsp.readFile(path.join(PUBLIC, "index.html"), "utf8"))
        .replace('src="/app.js"', `src="/app.js?v=${await v("app.js")}"`).replace('href="/styles.css"', `href="/styles.css?v=${await v("styles.css")}"`);
      const page = demoMode() ? html.replace("<body>", '<body data-workspace="demo">') : html;
      resp.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); resp.end(page); return;
    }
    if ((m = url.pathname.match(/^\/(app\.js|styles\.css|icon\.svg)$/))) return sendFile(resp, path.join(PUBLIC, m[1]));
    if (process.env.WORKBENCH_TEST === "1" && (m = url.pathname.match(/^\/__test\/(ui-smoke|parity)\.js$/))) return sendFile(resp, path.join(path.dirname(fileURLToPath(import.meta.url)), "test", m[1] + ".js"));
    for (const [method, re, fn] of routes) {
      if (req.method !== method) continue;
      const mm = url.pathname.match(re);
      if (!mm) continue;
      for (let k = 1; k < mm.length; k++) if (mm[k]) mm[k] = decodeURIComponent(mm[k]);
      const body = method === "POST" ? await readBody(req) : {};
      const actor = String(req.headers["x-actor"] || body.actor || actorOf()).slice(0, 60);
      const result = await fn(mm, body, url.searchParams, actor);
      return send(resp, 200, { ok: true, result, seq });
    }
    send(resp, 404, { ok: false, error: { code: "not_found", message: "No route " + req.method + " " + url.pathname } });
  } catch (e) {
    const code = e.code === "conflict" ? 409 : e.code === "not_found" ? 404 : e.code === "bad_request" ? 400 : e.code === "malformed" ? 422 : 500;
    if (code === 500) console.error(e);
    send(resp, code, { ok: false, error: { code: e.code || "error", message: e.message, details: e.details } });
  }
});

async function main() {
  if (demoMode()) {
    const { initializeDemo } = await import("./lib/demo.ts");
    await initializeDemo();
  } else if (process.argv.includes("--import") ||
      (!fs.existsSync(p("resumes", "master", "doc.json")) && fs.existsSync(path.join(imp.reportDir(), "job-search.html")))) {
    console.log("Importing existing data into", dataRoot());
    const r = await imp.importAll({ actor: "import" });
    console.log(`  jobs ${r.reports.counts.total}, variants ${r.library.variants}, saved résumés ${r.saved_resumes.length}, master ${r.master.master}`);
  }
  ensureDir(dataRoot());
  await fullScan(true);
  startWatcher();
  server.listen(PORT, HOST, () => {
    const address = server.address();
    if (address && typeof address !== "string") console.log("Workbench: http://" + HOST + ":" + address.port + "/");
  });
}
main().catch((e) => { console.error(e); process.exit(1); });
