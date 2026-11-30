#!/usr/bin/env node
// Jobs & résumé workbench CLI. Operates directly on the authoritative files (no server needed);
// a running server picks changes up through its file watcher. Output is always JSON on stdout.
import fs from "node:fs";
import * as core from "./lib/core.ts";
import * as res from "./lib/resumes.ts";
import * as imp from "./lib/importers.ts";
import * as tailor from "./lib/tailor.ts";
import * as letters from "./lib/letters.ts";
import { dataRoot, WorkbenchError } from "./lib/store.ts";

const HELP = `node workbench/cli.ts <group> <command> [args] [--flags]
Global: --actor NAME (attribution; default $WORKBENCH_ACTOR or profile.json defaultActor), --input FILE|- (JSON body), --json '<json>'
Data root: $WORKBENCH_DATA (default <repo>/data); --demo selects the isolated demo directory

import all | reports [directory] | library [file.json] | ranking [file.md]
       master [--input resume.json | --docx workbench-export.docx] | saved-resumes [directory] | lists <file> [--mode merge|replace] [--force]
       jobs <file.json> [--board B] [--round R]   (array or {board, jobs:[...]}) | report-dir <dir> [--round R]
tailor build --job ID [--rebuild] | tailor shortlist [--rebuild]   assemble job résumés from the library (explicit; assigns only unassigned jobs)
tailor fit --job ID [--ref REF]                                    the posting's requirement themes and what a résumé covers
letters generate --job ID [--ref REF] | get ID | list | text ID | patch ID --json OPS | commit ID -m MSG | restore ID --version N | render ID | export ID [--formats pdf,docx] | request ID --instructions TEXT [--paragraph PID]
backup [--out DIR]                              zip of data/ without the render cache
jobs list [--status S] [--shortlisted] [--hidden] [--q TEXT] [--limit N] | get <id> | add --input job.json
     state <id> [--shortlisted true|false] [--stretch true|false] [--hidden true|false] [--status S] [--expect-rev N]
     resume <id>                       (which résumé a job resolves to; master by reference unless assigned)
     assign <id> <doc|none>             export-lists | import-lists <file> [--mode merge|replace]
notes add --target-type job|doc|revision|section|variant|action|general --target ID [--section KEY] [--kind note|instruction|review] [--verdict approve|changes-requested|comment] --body TEXT [--parent NOTE]
      list [--target ID] | resolve <id> | edit <id> --body TEXT
actions list [--state S] [--type T] | create --input action.json | claim <id> --agent A | claim-next --agent A [--type T]
        complete <id> --agent A [--input result.json] | release <id> --agent A | cancel <id> | reopen <id> | request-tailoring --job ID [--doc DRAFT] [--body TEXT]
docs list | get <doc> | revisions <doc> | show <doc@rN|doc@working> | branch [--from DOC] [--revision rN] [--for-job JOB] [--assign if-unassigned|replace|none] [--title T]
     patch <doc> --input ops.json [--expect-rev N] [--commit] [-m MSG] | commit <doc> [-m MSG] [--expect-rev N]
     reset <doc> [--revision rN] | meta <doc> [--title T] [--status S] | diff <refA> <refB> | lint <ref>
     propose <doc> --input ops.json [-m MSG] [--action ACT] [--dry-run] | proposals [doc] | proposal-preview <doc> <prop> [--render]
     accept <doc> <prop> [--commit] [-m MSG] | reject <doc> <prop> [--reason T] | stale
     render <ref> | export <doc@rN> [--formats pdf,docx] [--jobs a,b] [--out DIR] | mark-used --job ID --ref doc@rN [--export ID] [--note T] [--set-status]
     exports | usage [--job ID]
library list | variant-add --input v.json | variant-edit <id> [--text T] [--status S] [--expect-rev N] | achievement-add --input a.json
settings get | set --discount N
info`;

function parseArgs(argv: string[]) {
  const pos: string[] = [], flags: any = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--demo") continue;
    if (a === "-m") { flags.message = argv[++i]; continue; }
    if (a.startsWith("--")) {
      const k = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const next = argv[i + 1];
      if (next === undefined || /^-[a-zA-Z-]/.test(next)) flags[k] = true; else { flags[k] = next; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}
const bool = (v: any) => (v === undefined ? undefined : v === true || v === "true" || v === "1" || v === "yes");
function body(flags: any) {
  if (flags.json) return JSON.parse(flags.json);
  if (flags.input === "-") return JSON.parse(fs.readFileSync(0, "utf8"));
  if (flags.input) return JSON.parse(fs.readFileSync(flags.input, "utf8"));
  return undefined;
}
const need = (v: any, what: string) => { if (v === undefined || v === null || v === "" || v === true) throw new WorkbenchError("bad_request", `Missing ${what}`); return v; };

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const [group, cmd, a1, a2] = pos;
  const actor = flags.actor;
  const expectRev = flags.expectRev !== undefined ? Number(flags.expectRev) : undefined;
  switch (group) {
    case undefined: case "help": return { help: HELP };
    case "info": return { data_root: dataRoot(), wordcraft: res.WORDCRAFT, wordcraft_version: await res.wordcraftVersion() };
    case "import":
      if (cmd === "all") return imp.importAll({ actor });
      if (cmd === "reports") return imp.importReports({ actor, dir: a1 });
      if (cmd === "library") return imp.importBulletLibrary({ file: a1 });
      if (cmd === "ranking") return imp.importBulletRanking({ actor, ...(a1 ? { file: a1 } : {}) });
      if (cmd === "master") {
        if (flags.input || flags.json || flags.docx) return imp.importMaster({ content: body(flags), docx: flags.docx && need(flags.docx, "DOCX file"), actor });
        return imp.seedMaster({ actor });
      }
      if (cmd === "saved-resumes") return imp.importSavedResumes({ actor, directory: a1 });
      if (cmd === "jobs") return core.importJobsBatch(JSON.parse(fs.readFileSync(need(a1, "file"), "utf8")), { actor, board: flags.board, round: flags.round });
      if (cmd === "report-dir") return core.importReportDir(need(a1, "directory"), { actor, round: flags.round });
      if (cmd === "lists") return imp.importListsFile(need(a1, "file"), { actor, mode: flags.mode || "merge", force: bool(flags.force) });
      break;
    case "jobs": {
      if (cmd === "list") {
        const jobs = await core.listAllJobs();
        const out = [];
        for (const j of jobs) {
          const st = await core.getJobState(j.id);
          if (flags.status && st.status !== flags.status) continue;
          if (flags.shortlisted && !st.shortlisted) continue;
          if (flags.hidden && !st.hidden) continue;
          if (flags.q && !JSON.stringify(j.normalized).toLowerCase().includes(String(flags.q).toLowerCase())) continue;
          out.push({ id: j.id, title: j.normalized.title, employer: j.normalized.employer, board: j.normalized.board, pay: j.normalized.pay?.raw || null, status: st.status, shortlisted: st.shortlisted, hidden: st.hidden, assigned_doc: st.assigned_doc || null });
        }
        return { count: out.length, jobs: flags.limit ? out.slice(0, Number(flags.limit)) : out };
      }
      if (cmd === "get") { const j = await core.getJob(need(a1, "job id")); return { ...j, state: await core.getJobState(j.id), resume: await res.resolveJobResume(j.id) }; }
      if (cmd === "add") return core.addJob(need(body(flags), "--input job JSON"), { actor, round: flags.round });
      if (cmd === "state") return core.setJobState(need(a1, "job id"), Object.fromEntries(Object.entries({ shortlisted: bool(flags.shortlisted), stretch: bool(flags.stretch), hidden: bool(flags.hidden), status: flags.status, reason: flags.reason }).filter(([, v]) => v !== undefined)), { actor, expectRev });
      if (cmd === "resume") return res.resolveJobResume(need(a1, "job id"));
      if (cmd === "assign") return res.assignResume(need(a1, "job id"), need(a2, "doc id or none") === "none" ? null : a2, { actor });
      if (cmd === "export-lists") return core.exportLists();
      if (cmd === "import-lists") return imp.importListsFile(need(a1, "file"), { actor, mode: flags.mode || "merge", force: bool(flags.force) });
      break;
    }
    case "notes": {
      if (cmd === "add") return core.addNote({ target: { type: need(flags.targetType, "--target-type"), id: flags.target, ...(flags.section ? { section: flags.section } : {}) }, kind: flags.kind || "note", verdict: flags.verdict, body: flags.body ?? body(flags)?.body, parent: flags.parent, author: actor });
      if (cmd === "list") return core.listNotes({ id: flags.target, type: flags.targetType });
      if (cmd === "resolve") return core.updateNote(need(a1, "note id"), { resolved: flags.reopen ? false : true }, { actor, expectRev });
      if (cmd === "edit") return core.updateNote(need(a1, "note id"), { body: need(flags.body, "--body") }, { actor, expectRev });
      break;
    }
    case "actions": {
      if (cmd === "list") return core.listActions({ state: flags.state, type: flags.type, target: flags.target });
      if (cmd === "create") return core.createAction({ ...need(body(flags), "--input"), actor });
      if (cmd === "claim") return core.claimAction(need(a1, "action id"), { agent: need(flags.agent || actor, "--agent"), leaseMinutes: Number(flags.lease || 60) });
      if (cmd === "claim-next") return { action: await core.claimNext({ agent: need(flags.agent || actor, "--agent"), type: flags.type, leaseMinutes: Number(flags.lease || 60) }) };
      if (cmd === "complete") return core.completeAction(need(a1, "action id"), { agent: need(flags.agent || actor, "--agent"), result: body(flags) ?? { summary: flags.summary || "" }, force: bool(flags.force) });
      if (cmd === "release") return core.releaseAction(need(a1, "action id"), { agent: flags.agent || actor, reason: flags.reason });
      if (cmd === "cancel") return core.cancelAction(need(a1, "action id"), { actor, reason: flags.reason });
      if (cmd === "reopen") return core.reopenAction(need(a1, "action id"), { actor, reason: flags.reason });
      if (cmd === "request-tailoring") return res.requestTailoring({ job: need(flags.job, "--job"), doc: flags.doc, instructions: flags.body, actor });
      break;
    }
    case "docs": {
      if (cmd === "list") { const docs = await res.listDocs(); const mh = docs.find(d => d.id === "master")?.head_revision; return docs.map(d => res.docSummary(d, mh)); }
      if (cmd === "get") return res.getDoc(need(a1, "doc"));
      if (cmd === "revisions") return res.listRevisions(need(a1, "doc"));
      if (cmd === "show") return res.resolveRef(need(a1, "ref"));
      if (cmd === "branch") { const d = await res.branchDoc({ from: flags.from || "master", revision: flags.revision, forJob: flags.forJob, title: flags.title, actor, id: flags.id, assign: flags.assign || "if-unassigned" }); return { ...res.docSummary(d), assignment: d.assignment }; }
      if (cmd === "stale") return res.staleDrafts();
      if (cmd === "propose") {
        const b = need(body(flags), "--input ops"); const ops = Array.isArray(b) ? b : b.ops;
        if (bool(flags.dryRun)) { const d = await res.getDoc(need(a1, "doc")); const c = res.applyOps(d.working.content, ops); return { dry_run: true, diff: res.diffContents(d.working.content, c), lint: await res.lintContent(c) }; }
        return res.proposeChange(need(a1, "doc"), { ops, message: flags.message || b.message, action: flags.action || b.action, actor });
      }
      if (cmd === "proposals") return res.listProposals(a1);
      if (cmd === "proposal-preview") return res.previewProposal(need(a1, "doc"), need(a2, "proposal id"), { render: bool(flags.render) });
      if (cmd === "accept") return res.decideProposal(need(a1, "doc"), need(a2, "proposal id"), { decision: "accept", actor, commit: bool(flags.commit), message: flags.message });
      if (cmd === "reject") return res.decideProposal(need(a1, "doc"), need(a2, "proposal id"), { decision: "reject", actor, reason: flags.reason });
      if (cmd === "patch") { const b = need(body(flags), "--input ops"); const r = await res.patchDoc(need(a1, "doc"), Array.isArray(b) ? b : b.ops, { actor, expectRev: expectRev ?? b.expectRev, commit: bool(flags.commit), message: flags.message }); return { ...r, doc: res.docSummary(r.doc) }; }
      if (cmd === "commit") { const r = await res.commitDoc(need(a1, "doc"), { actor, message: flags.message, expectRev }); return { ...r, doc: res.docSummary(r.doc) }; }
      if (cmd === "reset") return res.docSummary(await res.resetWorking(need(a1, "doc"), { revision: flags.revision, actor, expectRev }));
      if (cmd === "meta") return res.docSummary(await res.updateDocMeta(need(a1, "doc"), { title: flags.title, status: flags.status }, { actor, expectRev }));
      if (cmd === "diff") return res.diffRefs(need(a1, "ref A"), need(a2, "ref B"));
      if (cmd === "lint") return res.lintContent((await res.resolveRef(need(a1, "ref"))).content);
      if (cmd === "render") return res.renderRef(need(a1, "ref"));
      if (cmd === "text") return { text: tailor.plainText((await res.resolveRef(need(a1, "ref"))).content) };
      if (cmd === "export") return res.exportRevision(need(a1, "doc@rN"), { formats: String(flags.formats || "pdf,docx").split(","), jobs: flags.jobs ? String(flags.jobs).split(",") : [], actor, outDir: flags.out });
      if (cmd === "mark-used") return res.markUsed({ job: need(flags.job, "--job"), ref: need(flags.ref, "--ref"), exportId: flags.export, note: flags.note, actor, setStatus: bool(flags.setStatus) });
      if (cmd === "exports") return res.listExports();
      if (cmd === "usage") return res.listUsage({ job: flags.job });
      break;
    }
    case "library": {
      if (cmd === "list") return core.listLibrary();
      if (cmd === "variant-add") return core.addVariant({ ...need(body(flags), "--input"), actor });
      if (cmd === "variant-edit") return core.updateVariant(need(a1, "variant id"), Object.fromEntries(Object.entries({ text: flags.text, status: flags.status, target: flags.target }).filter(([, v]) => v !== undefined)), { actor, expectRev });
      if (cmd === "achievement-add") return core.addAchievement({ ...need(body(flags), "--input"), actor });
      break;
    }
    case "backup": return core.backupData({ out: flags.out });
    case "letters": {
      if (cmd === "generate") return letters.generateLetter(need(flags.job, "--job"), { actor, ref: flags.ref, message: flags.m || flags.message });
      if (cmd === "get") return letters.getLetter(need(a1, "letter id"));
      if (cmd === "list") return (await letters.listLetters()).map((l: any) => ({ id: l.id, job: l.job, employer: l.employer, title: l.title, versions: l.versions.length, rev: l.rev }));
      if (cmd === "text") return { text: letters.letterText(await letters.getLetter(need(a1, "letter id"))) };
      if (cmd === "patch") return letters.patchLetter(need(a1, "letter id"), body(flags), { actor, expectRev: flags["expect-rev"] });
      if (cmd === "commit") return letters.commitLetter(need(a1, "letter id"), { actor, message: flags.m || flags.message });
      if (cmd === "restore") return letters.restoreLetter(need(a1, "letter id"), Number(need(flags.version, "--version")), { actor });
      if (cmd === "render") return letters.renderLetter(need(a1, "letter id"));
      if (cmd === "export") return letters.exportLetter(need(a1, "letter id"), { formats: (flags.formats || "pdf").split(","), actor });
      if (cmd === "request") return letters.requestLetterRewrite(need(a1, "letter id"), { instructions: flags.instructions, paragraph: flags.paragraph, actor });
      break;
    }
    case "tailor": {
      if (cmd === "fit") return tailor.fitReport(need(flags.job, "--job"), flags.ref);
      if (cmd === "build") return tailor.buildForJob(need(flags.job, "--job"), { actor, rebuild: bool(flags.rebuild), assign: flags.assign || "if-unassigned" });
      if (cmd === "shortlist") {
        const out = [];
        for (const id of await core.listJobIds()) {
          const st = await core.getJobState(id);
          if (!st.shortlisted || st.hidden) continue;
          try { out.push(await tailor.buildForJob(id, { actor, rebuild: bool(flags.rebuild), assign: flags.assign || "if-unassigned" })); }
          catch (e) { out.push({ job: id, error: e.message }); }
        }
        return { count: out.length, built: out.filter(x => !x.skipped && !x.error).length, skipped: out.filter(x => x.skipped).length, errors: out.filter(x => x.error).length, not_one_page: out.filter(x => x.one_page === false).map(x => x.job), results: out };
      }
      break;
    }
    case "settings":
      if (cmd === "get") return core.getSettings();
      if (cmd === "set") return core.setSettings({ contract_discount_percent: Number(need(flags.discount, "--discount")) }, { actor, expectRev });
      break;
  }
  throw new WorkbenchError("bad_request", `Unknown command: ${pos.join(" ")}\n${HELP}`);
}

main().then((result) => { process.stdout.write(JSON.stringify({ ok: true, result }, null, 2) + "\n"); })
  .catch((e) => {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: e.code || "error", message: e.message, details: e.details && e.code === "conflict" ? { ...e.details, current: e.details.current ? { rev: e.details.current.rev, state: e.details.current.state, claim: e.details.current.claim } : undefined } : e.details } }, null, 2) + "\n");
    process.exitCode = e.code === "conflict" ? 3 : e.code === "not_found" ? 4 : e.code === "bad_request" ? 2 : 1;
  });
