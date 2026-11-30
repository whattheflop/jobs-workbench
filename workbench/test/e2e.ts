// End-to-end verification against an ISOLATED data directory (never the repo's data/).
// Uses the real reports, résumé files, attachment lists and WordCraft.
// Run: node workbench/test/e2e.ts
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WB = path.resolve(HERE, "..");
const REPO = path.resolve(WB, "..");
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-workbench-e2e-"));
const DATA = path.join(SANDBOX, "data");
const PORT = 4400 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, WORKBENCH_DATA: DATA, PORT: String(PORT) };
// the owner's private settings (name, layout and reference files, claim rules) travel with the test copy when present
fs.mkdirSync(DATA, { recursive: true });
const PRIVATE_PROFILE = path.join(REPO, "data", "profile.json");
if (fs.existsSync(PRIVATE_PROFILE)) fs.copyFileSync(PRIVATE_PROFILE, path.join(DATA, "profile.json"));
const PROFILE = fs.existsSync(path.join(DATA, "profile.json")) ? JSON.parse(fs.readFileSync(path.join(DATA, "profile.json"), "utf8")) : {};
const STEM = PROFILE.fileStem || String(PROFILE.name || "Your Name").replace(/[^A-Za-z0-9]+/g, "-");

const results: { name: string; ok: boolean; info?: any }[] = [];
let failures = 0;
function check(name: string, ok: boolean, info?: any) { results.push({ name, ok, info }); if (!ok) failures++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info !== undefined ? "  " + JSON.stringify(info).slice(0, 300) : ""}`); }
const sha = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function cli(args: string[], { input, actor = "e2e" }: any = {}) {
  return new Promise<any>((resolve) => {
    const p = spawn(process.execPath, [path.join(WB, "cli.ts"), ...args, "--actor", actor, ...(input ? ["--input", "-"] : [])], { env, cwd: REPO });
    let out = ""; p.stdout.on("data", d => (out += d)); p.stderr.on("data", d => (out += ""));
    if (input) { p.stdin.write(JSON.stringify(input)); p.stdin.end(); }
    p.on("close", (code) => { try { resolve({ code, ...JSON.parse(out) }); } catch { resolve({ code, ok: false, raw: out }); } });
  });
}
async function api(method: string, url: string, body?: any, actor = "e2e-browser") {
  const r = await fetch(BASE + url, { method, headers: { "content-type": "application/json", "x-actor": actor }, body: body ? JSON.stringify(body) : undefined });
  const j: any = await r.json(); return { status: r.status, ...j };
}
let server: any;
async function startServer() {
  server = spawn(process.execPath, [path.join(WB, "server.ts")], { env, cwd: REPO });
  let log = ""; server.stdout.on("data", (d: any) => (log += d)); server.stderr.on("data", (d: any) => (log += d));
  for (let i = 0; i < 400; i++) { try { const r = await fetch(BASE + "/api/problems"); if (r.ok) return log; } catch {} await sleep(250); }
  throw new Error("server did not start: " + log);
}
async function stopServer() { server.kill(); await new Promise(r => server.on("close", r)); }

// SSE listener collecting change events
function listen(since?: string) {
  const events: any[] = []; const ctrl = new AbortController(); let hello: any = null; let resync: any = null;
  (async () => {
    const r = await fetch(BASE + "/api/events" + (since ? "?since=" + encodeURIComponent(since) : ""), { signal: ctrl.signal });
    const reader = r.body!.getReader(); const dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /event: (\w+)/.exec(chunk)?.[1]; const data = /data: (.*)/.exec(chunk)?.[1];
        if (!data) continue;
        const d = JSON.parse(data);
        if (ev === "hello") hello = d; else if (ev === "resync") resync = d; else if (ev === "change") events.push({ ...d, t: Date.now() });
      }
    }
  })().catch(() => {});
  return { events, stop: () => ctrl.abort(), get hello() { return hello; }, get resync() { return resync; } };
}
async function waitFor(fn: () => any, ms = 5000) { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(25); } return null; }
async function snapshotTree(dir: string) {
  const out: Record<string, string> = {};
  async function walk(d: string) { for (const e of await fsp.readdir(d, { withFileTypes: true })) { const a = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== "renders") await walk(a); } else out[path.relative(dir, a)] = sha(await fsp.readFile(a)); } }
  await walk(dir); return out;
}

async function main() {
  console.log("Isolated data dir:", DATA, "port", PORT);
  // ---------- imports ----------
  const imp = await cli(["import", "all"], { actor: "import" });
  const r = imp.result;
  const DASH = r.reports.dashboard_jobs;
  check("import: every dashboard posting, incl. all 575 from the six board files, each with its raw source record", imp.ok && r.reports.counts.total === DASH && r.reports.counts.board_files === 575 && Object.keys(r.reports.files).length === 6 && r.reports.counts.open_web === DASH - 575 && r.reports.counts.without_raw === 0 && r.reports.missing_from_sources.length === 0, { dashboard: DASH, ...r?.reports?.counts });
  check("import: pay research (313) and role tags (33) attached", r.reports.counts.with_pay_research === 313 && r.reports.counts.with_role_tags === 33);
  check("import: bullet library 7 experiences, 42 variants, 105 historical wordings, 12 presets", r.library.experiences === 7 && r.library.variants === 42 && r.library.historical_wordings === 105 && r.library.presets === 12, r.library);
  // The ranking now also covers variants added later through the CLI (they exist only in the live library, so a
  // fresh import reports them as unknown), and the seed's retired wordings are deliberately left unranked.
  check("import: bullet ranking attached to every ranked variant, idempotent", !r.ranking || (r.ranking.rows >= 61 && r.ranking.updated + r.ranking.unknown_variants.length === r.ranking.rows), r.ranking && { rows: r.ranking.rows, updated: r.ranking.updated, unknown: r.ranking.unknown_variants.length, unranked: r.ranking.unranked_variants.length });
  check("import: existing shortlist/hidden attachment (13/6)", r.lists.length === 1 && r.lists[0].shortlist === 13 && r.lists[0].hidden === 6 && r.lists[0].unknown_ids.length === 0, r.lists);
  const docs = (await cli(["docs", "list"])).result;
  const masters = docs.filter((d: any) => d.kind === "master"), lib = docs.filter((d: any) => d.kind === "library"), drafts = docs.filter((d: any) => d.kind === "draft");
  check("exactly one master; ten saved résumés; zero drafts", masters.length === 1 && lib.length === 10 && drafts.length === 0, { masters: masters.length, lib: lib.length, drafts: drafts.length });
  check("saved résumés are unassigned (no targets)", lib.every((d: any) => (d.targets || []).length === 0));
  let origOk = true; const versions = new Set();
  for (const d of lib) {
    const docx = await fsp.readFile(path.join(REPO, d.origin.docx.original_path)); const pdf = await fsp.readFile(path.join(REPO, d.origin.pdf.original_path));
    const adocx = await fsp.readFile(path.join(DATA, "resumes", d.id, d.origin.docx.archived));
    origOk &&= sha(docx) === d.origin.docx.sha256 && sha(pdf) === d.origin.pdf.sha256 && sha(adocx) === d.origin.docx.sha256;
    versions.add(d.head_sha256);
  }
  check("saved résumés preserve original DOCX/PDF bytes and hashes; 10 distinct versions", origOk && versions.size === 10);
  const states = (await fsp.readdir(path.join(DATA, "job-state"))).map(f => JSON.parse(fs.readFileSync(path.join(DATA, "job-state", f), "utf8")));
  check("no job is bound to a résumé after import", states.every(s => !s.assigned_doc));
  const reimp = (await cli(["import", "all"], { actor: "import" })).result;
  check("re-import is idempotent", reimp.reports.counts.unchanged === DASH && reimp.library.variants_created === 0 && (!reimp.ranking || reimp.ranking.updated === 0) && !reimp.master.created && reimp.saved_resumes.every((x: any) => !x.created) && reimp.lists[0].skipped);

  // ---------- server start: no implicit work ----------
  const before = await snapshotTree(DATA);
  await startServer();
  const bs = (await api("GET", "/api/bootstrap")).result;
  check("server bootstrap: all postings, 11 documents", bs.jobs.length === DASH && bs.docs.length === 11, { jobs: bs.jobs.length, docs: bs.docs.length });
  const sample = bs.jobs.slice(0, 25).map((j: any) => j.id);
  for (const id of sample) await api("GET", "/api/jobs/" + id);
  const resolved = await Promise.all(sample.map((id: string) => api("GET", `/api/jobs/${id}/resume`)));
  await sleep(300);
  const after = await snapshotTree(DATA);
  check("startup + opening 25 jobs writes no files", JSON.stringify(before) === JSON.stringify(after), Object.keys(after).filter(k => before[k] !== after[k]));
  check("unassigned jobs resolve to the master by reference", resolved.every((x: any) => x.result.doc === "master" && x.result.implicit), resolved[0].result);

  // ---------- filters / lists parity data ----------
  const live = listen();
  await waitFor(() => live.hello);
  const { shortlist, hidden } = (await api("GET", "/api/lists/export")).result;
  const job = shortlist.find((x: any) => x.id.startsWith("seek-")).id;
  const unused = bs.jobs.filter((j: any) => ![...shortlist, ...hidden].some((x: any) => x.id === j.id));
  const [mergeId, stretchId] = unused.map((j: any) => j.id);
  const st0 = (await api("GET", `/api/jobs/${job}`)).result.state;
  const hide = await api("POST", `/api/jobs/${job}/state`, { changes: { hidden: true, status: "rejected" }, expectRev: st0.rev });
  const stale = await api("POST", `/api/jobs/${job}/state`, { changes: { hidden: false }, expectRev: st0.rev });
  const restore = await api("POST", `/api/jobs/${job}/state`, { changes: { hidden: false, status: "reviewing" }, expectRev: hide.result.rev });
  check("reject/hide then restore; stale revision rejected (409)", hide.ok && hide.result.hidden && stale.status === 409 && restore.ok && !restore.result.hidden && restore.result.shortlisted);
  const exported = (await api("GET", "/api/lists/export")).result;
  const rep = await api("POST", "/api/lists/import", { payload: exported, mode: "replace" });
  const rep2 = await api("POST", "/api/lists/import", { payload: exported, mode: "replace" });
  check("lists export → replace import is a no-op on the same state, and repeat is skipped", exported.shortlist.length === 13 && exported.hidden.length === 6 && rep.result.changed === 0 && rep2.result.skipped, { changed: rep.result.changed });
  const ls = await api("POST", "/api/lists/import", { payload: { shortlist: [mergeId, "nope-1"], hidden: [], discount: 25 }, mode: "merge" });
  check("raw localStorage-format import adds flags and reports unknown IDs (no silent drop)", ls.result.changed === 1 && ls.result.unknown_ids[0] === "nope-1");

  const sr = await api("POST", "/api/lists/import", { payload: { shortlist: [], stretch: [stretchId], hidden: [] }, mode: "merge" });
  const srExp = (await api("GET", "/api/lists/export")).result;
  check("stretch list (dashboard's third list) imports and exports", sr.result.changed === 1 && srExp.stretch.some((x: any) => x.id === stretchId));
  // ---------- live updates: CLI write and raw file write reach the open stream ----------
  const t0 = Date.now();
  await cli(["notes", "add", "--target-type", "job", "--target", job, "--body", "from CLI agent"], { actor: "agent-a" });
  const evCli = await waitFor(() => live.events.find(e => e.kind === "note" && e.record?.author === "agent-a"));
  check("CLI write → browser event", Boolean(evCli), evCli ? { ms: evCli.t - t0 } : null);
  const sf = path.join(DATA, "job-state", job + ".json");
  const raw = JSON.parse(await fsp.readFile(sf, "utf8")); raw.status = "interested"; raw.rev += 1;
  const t1 = Date.now(); await fsp.writeFile(sf, JSON.stringify(raw, null, 2));
  const evFile = await waitFor(() => live.events.find(e => e.kind === "jobState" && e.id === job && e.record?.status === "interested"));
  check("external file edit → browser event", Boolean(evFile), evFile ? { ms: evFile.t - t1 } : null);
  await fsp.writeFile(path.join(DATA, "notes", "zz-bad.json"), "{ not json");
  const evBad = await waitFor(() => live.events.find(e => e.op === "problem" && e.path === "notes/zz-bad.json"));
  await fsp.writeFile(path.join(DATA, "notes", "zz-bad.json"), JSON.stringify({ id: "zz-bad", target: { type: "general" }, kind: "note", body: "fixed", author: "hand", created_at: new Date().toISOString(), rev: 1 }));
  const evFixed = await waitFor(() => live.events.find(e => e.op === "problem-cleared" && e.path === "notes/zz-bad.json"));
  check("malformed direct edit reported, last good kept, then cleared when fixed", Boolean(evBad && evFixed));
  // reconnect replay
  const lastSeq = live.events[live.events.length - 1].seq; const epoch = live.hello.epoch; live.stop();
  await cli(["jobs", "state", job, "--status", "drafting"], { actor: "agent-b" });
  await sleep(400);
  const re = listen(`${epoch}:${lastSeq}`);
  const replayed = await waitFor(() => re.events.find(e => e.kind === "jobState" && e.record?.status === "drafting"));
  check("reconnect replays events missed while disconnected", Boolean(replayed) && !re.resync);
  re.stop();
  const wrong = listen(`otherepoch:5`); await waitFor(() => wrong.resync, 3000);
  check("reconnect after server restart/unknown epoch asks for full resync", Boolean(wrong.resync)); wrong.stop();

  // ---------- explicit drafts are independent ----------
  const master0 = (await cli(["docs", "get", "master"])).result;
  const libDoc0 = (await cli(["docs", "get", lib[0].id])).result;
  const A = (await api("POST", "/api/docs", { from: "master", forJob: job })).result;
  const B = (await cli(["docs", "branch", "--from", "master", "--for-job", job, "--title", "Second draft"])).result;
  const bulletA = A.working.content.sections[0].entries[0].bullets[0];
  await api("POST", `/api/docs/${A.id}/patch`, { ops: [{ op: "setBullet", bullet: bulletA.id, text: "Draft A only wording.", expect: bulletA.text }, { op: "set", field: "headline", value: "Draft A headline", expect: A.working.content.headline }], commit: true, message: "A edits" });
  const A1 = (await cli(["docs", "get", A.id])).result, B1 = (await cli(["docs", "get", B.id])).result, M1 = (await cli(["docs", "get", "master"])).result, L1 = (await cli(["docs", "get", lib[0].id])).result;
  check("two explicit drafts for the same job are independent; master and library untouched",
    A1.head === 2 && A1.working.content.headline === "Draft A headline" && B1.head_sha256 === master0.head_sha256 && B1.working.content_sha256 === master0.head_sha256 &&
    M1.head_sha256 === master0.head_sha256 && M1.rev === master0.rev && L1.rev === libDoc0.rev && L1.head_sha256 === libDoc0.head_sha256);
  const resolvedNow = (await api("GET", `/api/jobs/${job}/resume`)).result;
  check("first explicit draft binds the job; a second draft keeps that binding (reported as kept)", resolvedNow.implicit === false && resolvedNow.doc === A.id && B.assignment?.action === "kept", { resolved: resolvedNow.doc, assignment: B.assignment });
  const C = (await cli(["docs", "branch", "--from", "master", "--for-job", job, "--assign", "replace", "--title", "Third draft"])).result;
  const resolvedC = (await api("GET", `/api/jobs/${job}/resume`)).result;
  await cli(["jobs", "assign", job, B.id]);
  check("explicit --assign replace rebinds and records the previous binding", C.assignment?.action === "replaced" && C.assignment.previous === A.id && resolvedC.doc === C.id);

  const concurrentDrafts = await Promise.all([
    api("POST", "/api/docs", { from: "master", forJob: stretchId }),
    cli(["docs", "branch", "--for-job", stretchId]),
    cli(["docs", "branch", "--for-job", stretchId]),
  ]);
  const branchWinners = concurrentDrafts.filter(x => x.ok && x.result.assignment.action === "assigned");
  const assignment = (await cli(["jobs", "resume", stretchId])).result;
  check("concurrent default branches create independent drafts with a single assignment",
    concurrentDrafts.every(x => x.ok) && new Set(concurrentDrafts.map(x => x.result.id)).size === 3 &&
    branchWinners.length === 1 && assignment.doc === branchWinners[0].result.id);

  // ---------- concurrent writers on one draft ----------
  const bullets = B1.working.content.sections[0].entries[1].bullets; // the second experience entry
  const writers = bullets.slice(0, 4).map((b: any, i: number) => cli(["docs", "patch", B.id], { input: [{ op: "setBullet", bullet: b.id, text: `Writer ${i} text.`, expect: b.text }], actor: `agent-${i}` }));
  writers.push(api("POST", `/api/docs/${B.id}/patch`, { ops: [{ op: "set", field: "summary", value: "Human summary edit.", expect: B1.working.content.summary }] }, "owner"));
  const wr = await Promise.all(writers);
  const B2 = (await cli(["docs", "get", B.id])).result;
  const atl = B2.working.content.sections[0].entries[1].bullets;
  check("4 CLI agents + 1 human edit different fields of one draft concurrently: all applied", wr.every((x: any) => x.ok) && [0, 1, 2, 3].every(i => atl[i].text === `Writer ${i} text.`) && B2.working.content.summary === "Human summary edit.", wr.map((x: any) => x.ok));
  const same = await Promise.all([0, 1, 2].map(i => cli(["docs", "patch", B.id], { input: [{ op: "set", field: "headline", value: `Racer ${i}`, expect: B2.working.content.headline }], actor: `racer-${i}` })));
  const winners = same.filter((x: any) => x.ok), losers = same.filter((x: any) => !x.ok);
  check("same-field race: exactly one wins, others get conflict (exit 3) with current value", winners.length === 1 && losers.every((x: any) => x.code === 3 && x.error.code === "conflict"), same.map((x: any) => x.code));
  const cur = (await cli(["docs", "get", B.id])).result.working.content.headline;
  const retry = await cli(["docs", "patch", B.id], { input: [{ op: "set", field: "headline", value: "Retried after reload", expect: cur }], actor: "racer-retry" });
  check("loser retries after reload and succeeds", retry.ok && (await cli(["docs", "get", B.id])).result.working.content.headline === "Retried after reload");
  const casFail = await api("POST", `/api/docs/${B.id}/commit`, { message: "stale", expectRev: 1 });
  check("whole-document commit with stale rev is rejected", casFail.status === 409);

  // ---------- queue ----------
  const reqA = (await api("POST", "/api/tailoring-requests", { job, doc: B.id, instructions: "Emphasise backup/recovery." })).result;
  const claims = await Promise.all(["agent-x", "agent-y", "agent-z"].map(a => cli(["actions", "claim", reqA.id, "--agent", a], { actor: a })));
  const claimWinners = claims.filter((c: any) => c.ok);
  const again = await cli(["actions", "claim", reqA.id, "--agent", claimWinners[0]?.result.claim.agent], { actor: "x" });
  const done1 = await cli(["actions", "complete", reqA.id, "--agent", claimWinners[0]?.result.claim.agent], { input: { summary: "done", revision: B.id + "@r2" } });
  const done2 = await cli(["actions", "complete", reqA.id, "--agent", claimWinners[0]?.result.claim.agent], { input: { summary: "done", revision: B.id + "@r2" } });
  const dupReq = (await cli(["actions", "create"], { input: { type: "instruction", title: "dedupe test", dedupe_key: "x1" } })).result;
  const dupReq2 = (await cli(["actions", "create"], { input: { type: "instruction", title: "dedupe test", dedupe_key: "x1" } })).result;
  check("tailoring request: one of three concurrent claims wins; re-claim idempotent; completion idempotent; dedupe create", claimWinners.length === 1 && again.ok && done1.ok && done2.ok && done2.result.rev === done1.result.rev && dupReq.id === dupReq2.id && dupReq2.created === false);

  // ---------- concurrent bullet library additions ----------
  const LIB0 = (await cli(["library", "list"])).result;
  const adds = await Promise.all([0, 1, 2, 3, 4].map(i => cli(["library", "variant-add"], { input: { experience: LIB0.experiences[1].id, achievement: LIB0.experiences[1].achievements[0].id, text: `New evidence-backed variant ${i}.`, target: "platform" }, actor: `writer-${i}` })));
  const libNow = (await cli(["library", "list"])).result;
  check("5 concurrent variant additions all land without touching existing variants", adds.every((a: any) => a.ok) && libNow.variants.length === 47 && libNow.variants.filter((v: any) => v.status === "curated").length === 42);

  // ---------- render / export / historical identity ----------
  const lint = (await cli(["docs", "lint", "master@r1"])).result;
  check("metric lint applies the profile's claim rules to the master", !(PROFILE.metricRules || []).length || lint.some((i: any) => PROFILE.metricRules.some((r: any) => r.id === i.rule)), lint.map((i: any) => i.rule));
  await cli(["docs", "commit", B.id, "-m", "Concurrent edits"], { actor: "owner" });
  const exp1 = (await cli(["docs", "export", B.id + "@r2", "--jobs", job])).result;
  const statusBeforeUse = (await api("GET", `/api/jobs/${job}`)).result.state.status;
  const used = (await cli(["docs", "mark-used", "--job", job, "--ref", B.id + "@r2", "--export", exp1.id])).result;
  check("marking used leaves the job status alone unless --set-status", (await api("GET", `/api/jobs/${job}`)).result.state.status === statusBeforeUse);
  check("export file names carry the employer", new RegExp(`^${STEM}-Resume-[A-Za-z0-9-]+\\.(pdf|docx)$`).test(exp1.files[0].file), exp1.files[0].file);
  const r2content = (await cli(["docs", "show", B.id + "@r2"])).result;
  await cli(["docs", "patch", B.id, "--commit", "-m", "later edit"], { input: [{ op: "set", field: "headline", value: "Later edit after export" }] });
  const pdf1 = await fsp.readFile(path.join(DATA, "exports", exp1.id, exp1.files.find((f: any) => f.format === "pdf").file));
  check("export records revision, content, PDF/DOCX and job description hashes", exp1.page_count === 1 && exp1.files.length === 2 && exp1.jobs[0].description_sha256?.length === 64 && used.pdf_sha256 === sha(pdf1) && used.revision === B.id + "@r2");
  await stopServer();
  await startServer();
  const exp2 = (await cli(["docs", "export", B.id + "@r2"])).result;
  const r2again = (await cli(["docs", "show", B.id + "@r2"])).result;
  const head = (await cli(["docs", "get", B.id])).result;
  const ff = (e: any, f: string) => e.files.find((x: any) => x.format === f).sha256;
  check("after later edits and a restart, r2 re-exports byte-identical PDF and DOCX", ff(exp1, "pdf") === ff(exp2, "pdf") && ff(exp1, "docx") === ff(exp2, "docx") && r2again.content_sha256 === r2content.content_sha256 && head.head === 3, { pdf: ff(exp2, "pdf").slice(0, 12) });
  const wc = process.env.WORDCRAFT_CLI || "C:/Program Files/ArtCraft/WordCraft/wordcraft-cli.exe";
  const txt = (await run(wc, ["text", path.join(DATA, "exports", exp2.id, exp2.files.find((f: any) => f.format === "docx").file)])).stdout;
  check("exported DOCX text is the historical r2 (not the later head)", txt.includes(r2content.content.headline) && !txt.includes("Later edit after export"));
  // integrity: tamper detection on an immutable revision file
  const rf = path.join(DATA, "resumes", B.id, "revisions", "r0002.json");
  const orig = await fsp.readFile(rf, "utf8"); const t = JSON.parse(orig); t.content.headline = "tampered"; await fsp.writeFile(rf, JSON.stringify(t));
  const tam = await cli(["docs", "show", B.id + "@r2"]);
  await fsp.writeFile(rf, orig);
  check("tampering with an immutable revision file is detected", !tam.ok && tam.error.code === "integrity");
  const usage = (await api("GET", "/api/bootstrap")).result.usage;
  check("usage record survives restart", usage.some((u: any) => u.id === used.id));
  const act = (await api("GET", "/api/activity?limit=2000")).result;
  check("activity history persists across restart", act.some((a: any) => a.kind === "note" && a.by === "agent-a"), act.length);

  // ---------- proposals ----------
  const P = (await cli(["docs", "get", B.id])).result;
  const pb = P.working.content.sections[0].entries[0].bullets[0];
  const dry = await cli(["docs", "propose", B.id, "--dry-run"], { input: [{ op: "setBullet", bullet: pb.id, text: "Cut replay by 99% with zero downtime.", expect: pb.text }] });
  check("propose --dry-run returns diff and flags an unsourced metric without saving", dry.ok && dry.result.diff.summary.changed === 1 && dry.result.lint.some((i: any) => i.rule === "unsourced-number" || i.rule === "downtime") && (await cli(["docs", "proposals", B.id])).result.length === 0, { ok: dry.ok, err: dry.error, changed: dry.result?.diff?.summary, lint: dry.result?.lint?.map((i: any) => i.rule) });
  const p1 = (await cli(["docs", "propose", B.id, "-m", "agent wording"], { input: [{ op: "setBullet", bullet: pb.id, text: "Agent proposed wording.", expect: pb.text }], actor: "agent-p" })).result;
  const p2 = (await cli(["docs", "propose", B.id, "-m", "stale"], { input: [{ op: "setBullet", bullet: pb.id, text: "Conflicting wording.", expect: pb.text }], actor: "agent-q" })).result;
  const unchanged = (await cli(["docs", "get", B.id])).result;
  check("proposals do not modify the draft", unchanged.working.content_sha256 === P.working.content_sha256 && unchanged.rev === P.rev);
  const prev = (await cli(["docs", "proposal-preview", B.id, p1.id, "--render"])).result;
  check("proposal preview renders the proposed page", prev.render?.one_page === true && prev.diff.summary.changed === 1 && !prev.conflict, { pages: prev.render?.page_count, diff: prev.diff?.summary, conflict: prev.conflict });
  const acc = await cli(["docs", "accept", B.id, p1.id, "--commit", "-m", "accept p1"], { actor: "owner" });
  const acc2 = await cli(["docs", "accept", B.id, p1.id], { actor: "owner" });
  const staleAcc = await cli(["docs", "accept", B.id, p2.id], { actor: "owner" });
  const rej = await cli(["docs", "reject", B.id, p2.id, "--reason", "superseded"], { actor: "owner" });
  const afterP = (await cli(["docs", "get", B.id])).result;
  check("accept applies + commits; repeat accept is idempotent; a stale proposal cannot apply and can be rejected",
    acc.ok && acc.result.proposal.committed && acc2.ok && acc2.result.idempotent && staleAcc.code === 3 && rej.ok && rej.result.proposal.status === "rejected" &&
    afterP.working.content.sections[0].entries[0].bullets[0].text === "Agent proposed wording.", { stale: staleAcc.code });

  // ---------- stale base ----------
  const m0 = (await cli(["docs", "get", "master"])).result;
  await cli(["docs", "patch", "master", "--commit", "-m", "master update"], { input: [{ op: "set", field: "summary", value: m0.working.content.summary + " Updated.", expect: m0.working.content.summary }] });
  const stales = (await cli(["docs", "stale"])).result;
  check("drafts branched from an older master are reported as out of date", stales.some((x: any) => x.id === B.id) && stales.some((x: any) => x.id === A.id));

  // ---------- batch + report-dir import ----------
  const batch = { board: "SEEK", jobs: [
    { listing_id: "e2e-1", title: "Platform Engineer", employer: "Acme", location: "Brisbane QLD", url: "https://example.invalid/1", salary: "$150 - 200K + Super + Bonus", description: "Python AWS" },
    { listing_id: "e2e-2", title: "Platform Engineer", employer: "Acme", location: "Sydney NSW", url: "https://example.invalid/2", salary: "$125 - $145ph (inc-Sup)", employment_type: "Contract" },
    { title: "Bad posting" } ] };
  const bf = path.join(DATA, "..", path.basename(DATA) + "-batch.json"); await fsp.writeFile(bf, JSON.stringify(batch));
  const b1 = (await cli(["import", "jobs", bf, "--round", "e2e"])).result, b2 = (await cli(["import", "jobs", bf, "--round", "e2e"])).result;
  const j1 = (await cli(["jobs", "get", "seek-e2e-1"])).result, j2 = (await cli(["jobs", "get", "seek-e2e-2"])).result;
  check("batch import: creates, reports errors and possible duplicates, idempotent on repeat", b1.created === 2 && b1.errors.length === 1 && b1.possible_duplicates.length === 1 && b2.unchanged === 2 && b2.created === 0, { b1, b2: { created: b2.created, unchanged: b2.unchanged } });
  check("new-job pay parser: k-ranges and per-hour rates", j1.normalized.pay.annual === 175000 && j2.normalized.pay.basis === "Hourly" && j2.normalized.pay.low === 125, { p1: j1.normalized.pay, p2: j2.normalized.pay });
  const rd = path.join(DATA, "..", path.basename(DATA) + "-report"); await fsp.mkdir(rd, { recursive: true });
  await fsp.writeFile(path.join(rd, "seek.json"), JSON.stringify({ board: "SEEK", jobs: [{ listing_id: "e2e-r1", title: "Staff Engineer", employer: "Beta", url: "https://example.invalid/r1" }, { listing_id: job.slice("seek-".length), title: "Overwrite attempt", employer: "X", url: "https://example.invalid/x" }] }));
  await fsp.writeFile(path.join(rd, "pay-research-seek.json"), JSON.stringify({ jobs: [{ listing_id: "e2e-r1", evidence_tier: "market_benchmark", pay_estimate: { low: 200000, high: 240000 } }] }));
  const rdr = (await cli(["import", "report-dir", rd])).result;
  const jr = (await cli(["jobs", "get", "seek-e2e-r1"])).result, original = (await cli(["jobs", "get", job])).result;
  check("report-dir import attaches pay research and never overwrites report-imported postings", rdr.files["seek.json"].created === 1 && rdr.files["seek.json"].skipped_report === 1 && jr.pay_research?.record?.evidence_tier === "market_benchmark" && original.source.kind === "report" && original.normalized.title !== "Overwrite attempt");

  // ---------- normaliser agreement with the dashboard on all 575 ----------
  const norm = await import("../lib/normalize.ts");
  const prevData = process.env.WORKBENCH_DATA; process.env.WORKBENCH_DATA = DATA;
  const coreMod = await import("../lib/core.ts");
  const jobsAll = (await coreMod.listAllJobs()).filter((j: any) => j.source?.kind === "report" && /2026-11-26\/(seek|linkedin|indeed|lead-staff-\w+)\.json$/.test(j.source.file));
  process.env.WORKBENCH_DATA = prevData;
  let st = 0, both = 0, amt = 0;
  for (const j of jobsAll) { const x = norm.parsePay(j.raw.salary); const d = j.normalized.pay; if (x.state === d.state) st++; if (x.state === "Ranked" && d.state === "Ranked") { both++; if (Math.abs(x.annual - d.annual) < 1 && x.bound === d.bound) amt++; } }
  check("new-job pay parser agrees with the dashboard (≥98% state, ≥97% amounts)", jobsAll.length === 575 && st / 575 >= 0.98 && amt / both >= 0.97, { state: `${st}/575`, amounts: `${amt}/${both}` });

  // ---------- library assembly for a job (explicit) ----------
  const tailorJob = (unused.find((j: any) => /genai|generative ai/.test(j.title.toLowerCase())) || unused[2]).id;
  const tb = await cli(["tailor", "build", "--job", tailorJob], { actor: "tailor" });
  const tb2 = await cli(["tailor", "build", "--job", tailorJob], { actor: "tailor" });
  const tres = (await api("GET", "/api/jobs/" + encodeURIComponent(tailorJob) + "/resume")).result;
  const tdoc = tb.ok ? (await cli(["docs", "get", tb.result.doc])).result : null;
  const mUnchanged = (await cli(["docs", "get", "master"])).result;
  const libText = new Set((await cli(["library", "list"])).result.variants.map((v: any) => v.text));
  const tBullets = tdoc ? tdoc.working.content.sections.flatMap((s: any) => (s.entries || []).flatMap((e: any) => [...e.bullets, ...(e.roles || []).flatMap((r: any) => r.bullets)])) : [];
  check("tailor build: one page, assigned, every bullet is a library wording, repeat is skipped, master untouched",
    tb.ok && tb.result.one_page && tb.result.assigned && tres.doc === tb.result.doc && tb2.result.skipped && tBullets.length >= 15 && tBullets.every((b: any) => libText.has(b.text)) &&
    tdoc.generation?.mode === "library-assembly" && tdoc.generation.live_model_call === false && mUnchanged.head === 2, { pages: tb.result?.pages, bullets: tBullets.length, err: tb.error });
  const txt2 = (await api("GET", `/api/refs/${encodeURIComponent(tb.result.revision)}/text`)).result.text;
  check("plain-text résumé for application forms", txt2.startsWith(String(tdoc.working.content.name)) && txt2.includes("EXPERIENCE") && txt2.includes("• "));

  const editedTitle = "Uncommitted manual headline";
  await cli(["docs", "patch", tdoc.id], { input: [{ op: "set", field: "headline", value: editedTitle, expect: tdoc.working.content.headline }] });
  const rebuild = await cli(["tailor", "build", "--job", tailorJob, "--rebuild"], { actor: "tailor" });
  const afterRebuild = (await cli(["docs", "get", tdoc.id])).result;
  check("rebuild reports a conflict and keeps uncommitted edits",
    rebuild.code === 3 && afterRebuild.working.content.headline === editedTitle && afterRebuild.head_revision === tdoc.head_revision);

  // ---------- rescan cost + backup ----------
  await sleep(6000);
  const h = (await api("GET", "/api/health")).result;
  check("idle rescan reads no unchanged files", h.last_scan.read === 0 && h.last_scan.files > 600, h.last_scan);
  const bk = (await cli(["backup"])).result;
  const { readZip } = await import("../lib/zip.ts");
  const names = [...readZip(await fsp.readFile(bk.file)).keys()];
  check("backup zip holds the data files, excludes renders, and lands outside the repo", names.includes("resumes/master/doc.json") && !names.some(n => n.startsWith("renders/")) && !bk.file.startsWith(REPO), { file: bk.file, files: names.length });
  await stopServer();
  const summary = { data: DATA, passed: results.filter(r => r.ok).length, failed: failures };
  await fsp.writeFile(path.join(DATA, "e2e-results.json"), JSON.stringify({ ...summary, results }, null, 2));
  console.log(JSON.stringify(summary));
  if (!process.env.E2E_KEEP) await fsp.rm(SANDBOX, { recursive: true, force: true }).catch(() => {});
  process.exit(failures ? 1 : 0);
}
main().catch(async (e) => { console.error(e); try { await stopServer(); } catch {} process.exit(1); });
