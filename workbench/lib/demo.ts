// The fixtures are synthetic. The marker prevents accidental demo seeding in a private workspace.
import fsp from "node:fs/promises";
import path from "node:path";
import { dataRoot, ensureDir, exists, p, readJson, REPO_ROOT, withLock, WorkbenchError, writeJson } from "./store.ts";
import { importJobsBatch, setJobState } from "./core.ts";
import { importBulletLibrary, importMaster } from "./importers.ts";
import { branchDoc, getDoc, MASTER, requestTailoring } from "./resumes.ts";

const actor = "demo";
const example = (...parts: string[]) => path.join(REPO_ROOT, "demo", ...parts);

export async function initializeDemo() {
  ensureDir(dataRoot());
  const marker = p(".demo-workspace.json");
  return withLock(marker, async () => {
    const state = await readJson(marker, null);
    if (state?.ready) return;
    if (!state) {
      const files = await fsp.readdir(dataRoot());
      if (files.some(file => file !== path.basename(marker) + ".lock")) {
        throw new WorkbenchError("bad_request", "Demo mode needs an empty directory or a directory it created. Use WORKBENCH_DEMO_DATA to choose a separate location.");
      }
      await writeJson(marker, { ready: false });
    }
    const jobs = await readJson(example("jobs.json"));
    await importJobsBatch(jobs, { actor, round: "Example jobs" });
    await importBulletLibrary({ file: example("library.json") });
    if (!exists(p("resumes", MASTER, "doc.json"))) {
      await importMaster({ actor, content: await readJson(example("master.json")) });
    }
    const job = "seek-demo-platform";
    const doc = await getDoc("draft-demo-platform").catch(e => {
      if (e.code !== "not_found") throw e;
      return null;
    });
    if (!doc) await branchDoc({ actor, id: "draft-demo-platform", forJob: job, title: "Platform engineering example" });
    await setJobState(job, { shortlisted: true, status: "reviewing" }, { actor });
    const noteFile = p("notes", "demo-note.json");
    if (!exists(noteFile)) await writeJson(noteFile, {
      id: "demo-note", target: { type: "job", id: job }, author: actor, kind: "instruction",
      body: "Compare the deployment tooling and observability bullets against the fictional posting.",
      created_at: new Date().toISOString(), rev: 1,
    });
    await requestTailoring({ job, doc: "draft-demo-platform", instructions: "Suggest a revision using the fictional evidence library.", actor });
    await writeJson(marker, { ready: true });
  });
}
