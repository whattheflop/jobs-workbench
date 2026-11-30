import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const workspace = (file: string) => path.join(repo, file);

test("clean checkout supports demo and private workspaces without a renderer", { timeout: 30000 }, async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "workbench-public-"));
  const env = {
    ...process.env,
    WORKBENCH_DEMO_DATA: path.join(tmp, "demo"),
    WORKBENCH_DATA: path.join(tmp, "local"),
    WORKBENCH_INPUTS: path.join(tmp, "inputs"),
    WORKBENCH_CONTEXT: path.join(tmp, "context"),
    WORKBENCH_REPORT_DIR: path.join(tmp, "inputs", "reports"),
    WORDCRAFT_CLI: path.join(tmp, "missing-wordcraft"),
    PORT: "0",
  };
  const cli = (...args: string[]) => {
    const output = execFileSync(process.execPath, [workspace("workbench/cli.ts"), ...args], { env, encoding: "utf8" });
    const parsed = JSON.parse(output);
    assert.equal(parsed.ok, true);
    return parsed.result;
  };

  let child;
  let baseUrl: string;
  async function stop() {
    if (child && child.exitCode === null) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
  }
  async function start(demo = false) {
    child = spawn(process.execPath, [workspace("workbench/server.ts"), ...(demo ? ["--demo"] : [])], { env });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", value => { stderr += value; });
    const lines = createInterface({ input: child.stdout });
    let address;
    for await (const line of lines) {
      const match = line.match(/^Workbench: (http:\/\/127\.0\.0\.1:\d+\/)/);
      if (match) { address = match[1]; break; }
    }
    assert.ok(address, stderr);
    baseUrl = address;
    return async (route: string, body?: any) => {
      const response = await fetch(new URL(route, address), body && {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result.error || ""));
      assert.equal(result.ok, true);
      return result.result;
    };
  }

  try {
    await fsp.mkdir(env.WORKBENCH_CONTEXT);
    await fsp.writeFile(path.join(env.WORKBENCH_CONTEXT, "workspace.md"), "Private-workspace sentinel");
    const demo = await start(true);
    assert.equal((await fetch(new URL("files/context/workspace.md", baseUrl))).status, 404);
    let data = await demo("/api/bootstrap");
    assert.equal(data.jobs.length, 3);
    assert.equal(data.docs.filter(doc => doc.kind === "master").length, 1);
    assert.equal(data.actions.filter(action => action.state === "pending").length, 1);
    assert.equal((await demo("/api/library")).variants.length, 5);
    assert.equal((await demo("/api/jobs/seek-demo-platform/resume")).doc, "draft-demo-platform");
    const build = await demo("/api/tailor", { job: "linkedin-demo-api" });
    assert.equal(build.page_fit, "renderer-unavailable");
    assert.equal(build.one_page, null);
    assert.equal((await demo("/api/jobs/linkedin-demo-api/resume")).doc, build.doc);
    const edit = cli("--demo", "docs", "patch", build.doc, "--json",
      JSON.stringify([{ op: "set", field: "headline", value: "Edited example" }]), "--commit");
    assert.equal(edit.committed.doc.working.content.headline, "Edited example");
    const letter = cli("--demo", "letters", "generate", "--job", "linkedin-demo-api");
    const paragraph = letter.working.paragraphs[0];
    const ops = JSON.stringify([{ op: "set", id: paragraph.id, expect: paragraph.text, text: "Reviewed opening." }]);
    const goodPatch = cli("--demo", "letters", "patch", letter.id, "--expect-rev", String(letter.rev), "--json", ops);
    assert.equal(goodPatch.letter.working.paragraphs[0].text, "Reviewed opening.");
    const stale = spawnSync(process.execPath, [
      workspace("workbench/cli.ts"), "--demo", "letters", "patch", letter.id,
      "--expect-rev", String(letter.rev), "--json", JSON.stringify([{ op: "header", field: "date", value: "Stale edit" }]),
    ], { env, encoding: "utf8" });
    assert.equal(stale.status, 3, stale.stdout);
    const request = cli("--demo", "letters", "request", letter.id, "--instructions", "Review the opening.");
    assert.match(request.instructions, /skills\/cover-letter\/SKILL.md/);
    assert.equal((await fsp.readdir(tmp)).includes("local"), false);
    await stop();

    const reopened = await start(true);
    data = await reopened("/api/bootstrap");
    assert.equal(data.docs.length, 3);
    assert.equal(data.actions.length, 2);
    assert.equal((await reopened("/api/docs/" + build.doc)).working.content.headline, "Edited example");
    await stop();

    const local = await start();
    data = await local("/api/bootstrap");
    assert.equal(data.jobs.length, 0);
    cli("import", "jobs", workspace("demo/jobs.json"));
    assert.equal((await local("/api/jobs/seek-demo-platform/resume")).doc, null);
    cli("import", "master", "--input", workspace("demo/master.json"));
    assert.equal((await local("/api/jobs/seek-demo-platform/resume")).revision, "master@r1");
    cli("import", "library", workspace("demo/library.json"));
    assert.equal((await local("/api/library")).variants.length, 5);

    const reports = path.join(tmp, "board-reports");
    await fsp.mkdir(reports);
    const saveReport = (name, report) => fsp.writeFile(path.join(reports, name), JSON.stringify(report));
    await Promise.all([
      saveReport("seek.json", { board: "SEEK", jobs: [{ listing_id: "fixture-1", title: "Service Engineer" }] }),
      saveReport("indeed.json", { board: "Indeed", jobs: [{ listing_id: "fixture-1", title: "Design Engineer" }] }),
      saveReport("pay-research-seek.json", { jobs: [{ listing_id: "fixture-1", evidence_tier: "employer" }] }),
      saveReport("pay-research-indeed.json", { jobs: [{ listing_id: "fixture-1", evidence_tier: "market_benchmark" }] }),
      saveReport("pay-research-unqualified.json", { jobs: [{ listing_id: "fixture-1", evidence_tier: "unknown" }] }),
    ]);
    const result = cli("import", "report-dir", reports);
    assert.equal(result.pay_issues.length, 1);
    assert.equal((await local("/api/jobs/seek-fixture-1")).pay_research.record.evidence_tier, "employer");
    assert.equal((await local("/api/jobs/indeed-fixture-1")).pay_research.record.evidence_tier, "market_benchmark");
  } finally {
    await stop();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
