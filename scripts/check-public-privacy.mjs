import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

const reviewedImages = new Map([
  ["docs/screenshots/application-review.png", "d8beeb4714a8854aa970c4f1e3181d49870db4ec2674868587d7e62e15250d8f"],
  ["docs/screenshots/jobs-browser.png", "643b98a79da4f073a32208f6be96de5d4addd897cad4ccfd348162940aa1028c"],
]);
const reviewedDashboard = new Map([
  ["jobs-index", "1123ae058966057e8b012977a8beb53ea528011afc5b0d53cd571d46d5a5defe"],
  ["jobs-detail-data", "e4dec3565d7704916277c33b7ea00777b0c86ac83f5cd8501b49f7b84722f51b"],
]);

// Only paths intended for the portfolio are eligible for publication. Restrict
// binary and encoded media to the exact fixtures reviewed for the demo.
const privatePath = /(?:^|\/)(?:data(?:-backups)?|reports|resume-(?:context|drafts)|applications|node_modules|\.claude|\.agents|\.workbench-demo)(?:\/|$)/i;
const publicRoot = /^(?:assets|demo|docs|prototypes|scripts|skills|workbench|\.github)\//;
const rootFiles = /^(?:README\.md|AGENTS\.md|LICENSE(?:\.md)?|\.gitignore)$/;
const sourceFile = /(?:\.(?:[cm]?js|[cm]?ts|json|md|html|css|svg|xml|rels|ya?ml)|(?:^|\/)\.gitignore)$/i;
const secrets = [
  /\b(?:github_pat_[\w]{20,}|gh[pousr]_[\w]{20,}|sk-(?:proj-)?[\w-]{24,}|AKIA[A-Z0-9]{16}|AIza[\w-]{35}|xox[baprs]-[\w-]{12,})\b/,
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
];
const email = /\b[A-Z0-9.!#$%&'*+/=?^_{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}\b/gi;
const publicEmail = /(?:@example\.(?:com|org|net|invalid)|@users\.noreply\.github\.com|^noreply@anthropic\.com)$/i;
const workstationPath = /(?:[A-Z]:[\\/]+Users[\\/]+[\w.-]|\/(?:Users|home)\/[\w.-]|t3-(?:thread|context|citation):\/\/)/i;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const decode = new TextDecoder("utf-8", { fatal: true });

function git(args, cwd = process.cwd()) {
  return execFileSync("git", args, { cwd, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function readJsonIfPresent(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return {};
  }
}

function localTerms(root) {
  const data = resolve(process.env.WORKBENCH_DATA || join(root, "data"));
  const profile = readJsonIfPresent(join(data, "profile.json"));
  const master = readJsonIfPresent(join(data, "resumes", "master", "doc.json")).working?.content;
  const terms = [profile.name, profile.fileStem, master?.name];
  for (const item of master?.contact ?? []) {
    if (item.url) terms.push(item.url);
    if (typeof item.text === "string" && (item.text.includes("@") || /\d[\d ()+.-]{6,}\d/.test(item.text))) {
      terms.push(item.text);
    }
  }
  if (process.env.WORKBENCH_PRIVACY_TERMS_FILE) {
    terms.push(...readFileSync(process.env.WORKBENCH_PRIVACY_TERMS_FILE, "utf8").split(/\r?\n/));
  }
  const placeholders = new Set(["your name", "your-name", "resume", "morgan example", "morgan-example", "morgan@example.invalid", "mailto:morgan@example.invalid"]);
  return [...new Set(terms.filter(t => typeof t === "string").map(t => t.trim().toLowerCase())
    .filter(t => t.length >= 4 && !placeholders.has(t)))];
}

function inspectText(text, terms) {
  if (secrets.some(pattern => pattern.test(text))) return "credential-like text";
  if ([...text.matchAll(email)].some(([address]) => !publicEmail.test(address))) return "email address outside the public allowlist";
  if (workstationPath.test(text)) return "local workstation path or private conversation link";
  const folded = text.toLowerCase();
  if (terms.some(term => folded.includes(term))) return "configured private term";
  if (/[A-Z0-9+/]{512,}={0,2}/i.test(text)) return "unreviewed encoded content";
  return null;
}

function inspectBlob(file, bytes, terms) {
  if (reviewedImages.has(file)) {
    return sha256(bytes) === reviewedImages.get(file) ? null : "screenshot changed since privacy review";
  }
  let text;
  try {
    text = decode.decode(bytes);
  } catch {
    return "non-UTF-8 content outside the reviewed assets";
  }
  if (text.includes("\0")) return "binary content outside the reviewed assets";
  if (file === "prototypes/dashboard.html") {
    const blocks = [...text.matchAll(/id="(jobs-index|jobs-detail-data)">([^<]*)</g)];
    if (blocks.length !== reviewedDashboard.size || new Set(blocks.map(block => block[1])).size !== reviewedDashboard.size) {
      return "unexpected dashboard payload";
    }
    for (const [, name, encoded] of blocks) {
      try {
        const raw = gunzipSync(Buffer.from(encoded.trim(), "base64"), { maxOutputLength: 64 * 1024 });
        if (sha256(raw) !== reviewedDashboard.get(name)) return "dashboard payload changed since privacy review";
      } catch {
        return "invalid dashboard payload";
      }
    }
    text = text.replace(/id="(jobs-index|jobs-detail-data)">[^<]*</g, "");
  }
  return inspectText(text, terms);
}

function main() {
  const [mode, ref, extra] = process.argv.slice(2);
  if (!["--staged", "--history"].includes(mode) || extra || (mode === "--staged" && ref)) {
    console.error("Usage: node scripts/check-public-privacy.mjs --staged | --history [ref]");
    return 2;
  }
  const root = git(["rev-parse", "--show-toplevel"]).toString().trim();
  const run = (...args) => git(args, root);
  const terms = localTerms(root);
  const nul = (data) => data.toString("utf8").split("\0").filter(Boolean);
  const seen = new Set();
  let problems = 0;
  let commits = 0;

  function report(reason, object) {
    // A leaked value may appear in a filename as well as in content.
    console.error(`Privacy check: ${reason} (${object.slice(0, 12)}).`);
    problems++;
  }

  function inspectEntry(entry) {
    const tab = entry.indexOf("\t");
    const [permissions, typeOrObject, objectOrStage] = entry.slice(0, tab).split(" ");
    const object = mode === "--staged" ? typeOrObject : objectOrStage;
    const file = entry.slice(tab + 1);
    const key = file + "\0" + object;
    if (seen.has(key)) return;
    seen.add(key);
    const regular = permissions === "100644" || permissions === "100755";
    const permitted = rootFiles.test(file) || (publicRoot.test(file) && sourceFile.test(file)) || reviewedImages.has(file);
    if (!regular || privatePath.test(file) || !permitted || inspectText(file, terms)) {
      report("non-public path or file type", object);
      return;
    }
    const reason = inspectBlob(file, run("cat-file", "blob", object), terms);
    if (reason) report(reason, object);
  }

  if (mode === "--staged") {
    const changed = new Set(nul(run("diff", "--cached", "--name-only", "--no-renames", "--diff-filter=ACMRT", "-z")));
    for (const entry of nul(run("ls-files", "--stage", "-z"))) {
      if (changed.has(entry.slice(entry.indexOf("\t") + 1))) inspectEntry(entry);
    }
  } else {
    const tip = run("rev-parse", "--verify", "--end-of-options", (ref || "HEAD") + "^{commit}").toString().trim();
    for (const commit of run("rev-list", tip).toString().trim().split("\n")) {
      commits++;
      const metadata = run("show", "-s", "--format=%an%n%ae%n%cn%n%ce%n%B", commit).toString("utf8");
      const reason = inspectText(metadata, terms);
      if (reason) report(reason, commit);
      for (const entry of nul(run("ls-tree", "-r", "-z", commit))) inspectEntry(entry);
    }
  }
  console.log(`Privacy check ${problems ? "failed" : "passed"}: ${seen.size} file versions${commits ? ` across ${commits} commits` : " in the staged changes"}, ${problems} findings.`);
  return problems ? 1 : 0;
}

try {
  process.exitCode = main();
} catch {
  console.error("Privacy check could not finish. Verify the Git ref and that local privacy inputs are readable.");
  process.exitCode = 2;
}
