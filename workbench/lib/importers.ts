// Idempotent importers for the existing untracked data. Source files are only read, never modified.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import {
  p, REPO_ROOT, inputsRoot, contextDir, demoMode, readJson, writeJson, createExclusive, jsonText, withLock, ensureDir, exists, updateJson,
  WorkbenchError, nowIso, sha256, hashJson, slug, actorOf, profile,
} from "./store.ts";
import { paths, importLists } from "./core.ts";
import { parseResumeDocx, resumeLines } from "./docx.ts";
import { createMaster, createLibraryDoc, getDoc, MASTER, contentHash } from "./resumes.ts";

export const reportDir = () => path.resolve((!demoMode() && process.env.WORKBENCH_REPORT_DIR) || path.join(inputsRoot(), "reports", "2026-11-26"));
const libraryFile = () => path.resolve((!demoMode() && process.env.WORKBENCH_LIBRARY) || path.join(inputsRoot(), "resume-drafts", "bullet-library.json"));
const baselineFile = () => path.resolve((!demoMode() && process.env.WORKBENCH_BASELINE) || path.join(contextDir(), "sources", "baseline-page-1.txt"));
export const REFERENCE_PDF = () => (!demoMode() && process.env.WORKBENCH_REFERENCE_PDF) || profile().referencePdf;
const LAYOUT_DOCX = () => path.resolve(inputsRoot(), profile().layoutDocx || "resume-drafts/layout.docx");

export const REPORT_FILES = [
  { file: "seek.json", prefix: "seek", round: "Initial search", pay: "pay-research-seek.json" },
  { file: "linkedin.json", prefix: "linkedin", round: "Initial search", pay: "pay-research-linkedin.json" },
  { file: "indeed.json", prefix: "indeed", round: "Initial search", pay: "pay-research-indeed.json" },
  { file: "lead-staff-seek.json", prefix: "seek", round: "Lead / Staff follow-up" },
  { file: "lead-staff-linkedin.json", prefix: "linkedin", round: "Lead / Staff follow-up" },
  { file: "lead-staff-indeed.json", prefix: "indeed", round: "Lead / Staff follow-up" },
];

async function writeIfChanged(file: string, record: any, hashKey = "source_sha256") {
  return withLock(file, async () => {
    const cur = await readJson(file, null).catch(() => null);
    if (cur && cur[hashKey] === record[hashKey]) return "unchanged";
    const next = { ...record, rev: (cur?.rev || 0) + 1, imported_at: cur?.imported_at || nowIso(), updated_at: nowIso(),
      history: [...(cur?.history || []), ...(cur ? [{ at: nowIso(), change: "re-imported with changed source", previous: cur[hashKey] }] : [])] };
    await writeJson(file, next);
    return cur ? "updated" : "created";
  });
}

function unpackDashboard(html: string, id: string) {
  const m = html.match(new RegExp(`id="${id}">([^<]*)<`));
  if (!m) throw new WorkbenchError("import", "Dashboard block missing: " + id);
  return JSON.parse(zlib.gunzipSync(Buffer.from(m[1].trim(), "base64")).toString("utf8"));
}

/** Search metadata for an open-web round: window, counts, coverage, query ledger, checkpoints and the leads that were not imported. */
async function writeWebSearchSources(dir: string, date: string, data: any, resultsSha: string) {
  const fileInfo = async (name: string) => {
    const f = path.join(dir, name);
    if (!exists(f)) return null;
    const buf = await fsp.readFile(f);
    let entries: number | null = null;
    try { const j = JSON.parse(buf.toString("utf8")); entries = Array.isArray(j) ? j.length : Object.keys(j).length; } catch {}
    return { file: `reports/${date}/${name}`, sha256: sha256(buf), bytes: buf.length, entries };
  };
  let rawAds = 0; try { rawAds = (await fsp.readdir(path.join(dir, "web-search-raw-ads"))).length; } catch {}
  // every top-level array of postings in the results file is a group (names come from the report, not the code)
  const groups = Object.keys(data).filter(k => Array.isArray(data[k]) && data[k].length && typeof data[k][0] === "object" && ("title" in data[k][0] || "url" in data[k][0]));
  await writeJson(p("sources", `web-search-${date}.meta.json`), {
    round: "Worldwide web search", report_date: date, updated: data.updated, window: data.window, counts: data.counts, coverage: data.coverage,
    prior_report_inputs: data.prior_report_inputs, source_notes: data.source_notes,
    imported_as_jobs: Object.fromEntries(groups.map(g => [g, (data[g] || []).length])),
    files: { results: { file: `reports/${date}/web-search-results.json`, sha256: resultsSha }, query_ledger: await fileInfo("web-search-query-ledger.json"),
      detail_checkpoint: await fileInfo("web-search-detail-checkpoint.json"), discovery_checkpoint: await fileInfo("web-search-discovery-checkpoint.json"),
      raw_ads: { dir: `reports/${date}/web-search-raw-ads`, files: rawAds } },
  });
  const ledgerFile = path.join(dir, "web-search-query-ledger.json");
  if (exists(ledgerFile)) await writeJson(p("sources", `web-search-${date}.query-ledger.json`), { source_file: `reports/${date}/web-search-query-ledger.json`, queries: JSON.parse(await fsp.readFile(ledgerFile, "utf8")) });
  // Leads that were found but not verified/included: kept for review, never shown as postings.
  const leads = (data.pending_or_excluded || []).map((r: any) => ({ stable_id: r.stable_id, title: r.title, employer: r.employer, url: r.listing_url || r.discovery_url,
    status: r.status, geography: r.geography, date_posted: r.date_posted, salary_wording: r.salary_wording, raw_ad_file: r.raw_ad_file ? `reports/${date}/${r.raw_ad_file}` : null }));
  await writeJson(p("sources", `web-search-${date}.leads-not-imported.json`), { source_file: `reports/${date}/web-search-results.json`, note: "pending_or_excluded entries: unverified, out of window, closed, duplicates or errors. Not imported as postings.", count: leads.length, leads });
}

/** Raw open-web records from reports/<date>/web-search-results.json, keyed by the dashboard id ("web-" + stable_id). */
async function webRecords(reportsRoot: string) {
  const out = new Map<string, any>();
  let dirs: string[] = [];
  try { dirs = (await fsp.readdir(reportsRoot)).sort(); } catch {}
  for (const d of dirs) {
    const file = path.join(reportsRoot, d, "web-search-results.json");
    if (!exists(file)) continue;
    const text = await fsp.readFile(file);
    const data = JSON.parse(text.toString("utf8"));
    await writeWebSearchSources(path.join(reportsRoot, d), d, data, sha256(text));
    for (const [group, list] of Object.entries(data)) {
      if (!Array.isArray(list) || group === "pending_or_excluded" || group === "prior_report_inputs" || group === "source_notes") continue;
      for (const r of list as any[]) if (r && r.stable_id) out.set("web-" + r.stable_id, { file: `reports/${d}/web-search-results.json`, sha256: sha256(text), group, record: r });
    }
  }
  return out;
}

/**
 * Import every posting in the dashboard (job-search.html) with the dashboard's own normalisation:
 * the six board datasets (575 postings) plus any later rounds the dashboard embeds (e.g. the open-web search),
 * with raw source records, pay research and role tags attached. Nothing is dropped or merged.
 */
export async function importReports({ dir = reportDir(), actor }: any = {}) {
  const stem = "reports/" + path.basename(path.resolve(dir));
  const dashboard = stem + "/job-search.html";
  const html = await fsp.readFile(path.join(dir, "job-search.html"), "utf8");
  const index = unpackDashboard(html, "jobs-index");
  const detail = unpackDashboard(html, "jobs-detail-data");
  const tags = JSON.parse(await fsp.readFile(path.join(dir, "next-search-role-tags.json"), "utf8"));
  const tagById = new Map(tags.jobs.map((t: any) => [t.id, t]));
  const files: any = {};
  const raws = new Map<string, any>();
  for (const spec of REPORT_FILES) {
    const text = await fsp.readFile(path.join(dir, spec.file));
    const data = JSON.parse(text.toString("utf8"));
    const pay = new Map();
    for (const pf of spec.pay ? [spec.pay] : []) for (const r of JSON.parse(await fsp.readFile(path.join(dir, pf), "utf8")).jobs) pay.set(String(r.listing_id), { file: pf, record: r });
    const { jobs, ...meta } = data;
    files[spec.file] = { sha256: sha256(text), jobs: jobs.length };
    await writeJson(p("sources", spec.file.replace(/\.json$/, ".meta.json")), { source_file: stem + "/" + spec.file, sha256: sha256(text), round: spec.round, ...meta });
    for (const [i, raw] of jobs.entries()) {
      const id = `${spec.prefix}-${raw.listing_id}`;
      if (raws.has(id)) throw new WorkbenchError("import", "Duplicate source id " + id + " (no silent dedup)");
      const pr = pay.get(String(raw.listing_id)) || null;
      raws.set(id, { file: stem + "/" + spec.file, file_sha256: files[spec.file].sha256, index: i, round: spec.round, raw, pay_research: pr ? { file: stem + "/" + pr.file, record: pr.record } : null });
    }
  }
  const web = await webRecords(path.dirname(dir));
  for (const [id, w] of web) if (!raws.has(id)) raws.set(id, { file: w.file, file_sha256: w.sha256, group: w.group, round: "Worldwide web search", raw: w.record, pay_research: null });
  const counts = { created: 0, updated: 0, unchanged: 0, total: 0, board_files: 0, open_web: 0, without_raw: 0, with_pay_research: 0, with_role_tags: 0 };
  const seen = new Set();
  for (const [i, norm] of index.entries()) {
    const { id, ...normalized } = norm;
    if (seen.has(id)) throw new WorkbenchError("import", "Duplicate dashboard id " + id);
    seen.add(id);
    const src = raws.get(id) || null;
    const { description, ...det } = detail[i];
    // Repair text the dashboard generator split into one character per line (e.g. "U\nn\ns…"); keep the original for transparency.
    const detail_repairs: any[] = [];
    for (const [k, v] of Object.entries(det)) {
      if (typeof v === "string" && /^(?:[^\n]\n){2,}[^\n]$/.test(v)) { det[k] = v.split("\n").join(""); detail_repairs.push({ field: k, original: v, reason: "one character per line in the dashboard data" }); }
    }
    const tag = tagById.get(id) || null;
    const desc = description ?? src?.raw?.description ?? "";
    const rec: any = {
      schema: 1, id, board: normalized.board, listing_id: src?.raw?.listing_id != null ? String(src.raw.listing_id) : src?.raw?.source_listing_id || null,
      source: { kind: "report", report_date: normalized.round === "Worldwide web search" && src?.file ? src.file.split("/")[1] : path.basename(stem), file: src?.file || dashboard,
        index: src?.index ?? null, group: src?.group || null, raw_ad_file: src?.raw?.raw_ad_file && src.file.endsWith("web-search-results.json") ? src.file.replace(/web-search-results\.json$/, src.raw.raw_ad_file) : null, round: normalized.round, file_sha256: src?.file_sha256 || null, dashboard_index: i, raw_missing: !src },
      normalized, normalized_by: dashboard + " (embedded jobs-index)", detail: det, ...(detail_repairs.length ? { detail_repairs } : {}),
      description: desc, description_sha256: sha256(desc), raw: src?.raw ?? null,
      pay_research: src?.pay_research || null,
      role_tags: tag ? { file: stem + "/next-search-role-tags.json", record: tag } : null,
    };
    rec.source_sha256 = hashJson({ importer: 5, raw: rec.raw, normalized, det, desc, pr: rec.pay_research, tag: rec.role_tags, order: i, file: rec.source.file });
    const r = await writeIfChanged(paths.job(id), rec);
    counts[r]++; counts.total++;
    if (src && src.file.endsWith("web-search-results.json")) counts.open_web++; else if (src) counts.board_files++; else counts.without_raw++;
    if (rec.pay_research) counts.with_pay_research++;
    if (tag) counts.with_role_tags++;
  }
  const unused = [...raws.keys()].filter(id => !seen.has(id) && !web.has(id));
  const { jobs: _j, ...tagMeta } = tags;
  await writeJson(p("sources", "next-search-role-tags.meta.json"), { source_file: stem + "/next-search-role-tags.json", ...tagMeta });
  const ledger = { kind: "reports", report_dir: stem, dashboard_sha256: sha256(html), dashboard_jobs: index.length, files, open_web_records: web.size, counts,
    board_postings_not_in_dashboard: unused, missing_from_sources: index.filter((j: any) => !raws.has(j.id)).map((j: any) => j.id), imported_at: nowIso(), by: actorOf(actor) };
  await writeJson(paths.importLedger("reports-" + path.basename(stem)), ledger);
  return ledger;
}

// ---------------- bullet library ----------------
export async function importBulletLibrary({ file = libraryFile() }: any = {}) {
  const relative = path.relative(inputsRoot(), file);
  const source = relative.startsWith("..") || path.isAbsolute(relative) ? path.basename(file) : relative.split(path.sep).join("/");
  const text = await fsp.readFile(file);
  const lib = JSON.parse(text.toString("utf8"));
  const out = { experiences: 0, variants: 0, variants_created: 0, presets: 0, historical_wordings: 0 };
  for (const [order, exp] of lib.experiences.entries()) {
    const achievements = exp.achievements.map((a: any) => ({ id: a.id, evidence: a.evidence, variant_ids: a.variants.map((v: any) => v.id), draft_wordings: a.draft_wordings || [] }));
    out.historical_wordings += achievements.reduce((n: number, a: any) => n + a.draft_wordings.length, 0);
    const rec = { id: exp.id, order, organisation_or_project: exp.organisation_or_project, title: exp.title, dates: exp.dates, achievements, source: source };
    (rec as any).source_sha256 = hashJson(rec);
    await writeIfChanged(paths.experience(exp.id), rec);
    out.experiences++;
    for (const a of exp.achievements) for (const v of a.variants) {
      out.variants++;
      const vrec = { id: v.id, experience: exp.id, achievement: a.id, evidence: a.evidence, text: v.text, target: v.target, status: "curated",
        provenance: { kind: "bullet-library", file: source, sha256: sha256(text) }, history: [], rev: 1, created_at: nowIso() };
      // create-only: later human/agent edits to a variant are never overwritten by a re-import
      if (await createExclusive(paths.variant(v.id), jsonText(vrec))) out.variants_created++;
    }
  }
  for (const pr of lib.shortlist_presets || []) {
    out.presets++;
    const rec = { id: slug(pr.target), ...pr, applied_automatically: false, note: "Reference only. Presets are never applied automatically; a user or agent may consult them when editing a draft.", source: source };
    (rec as any).source_sha256 = hashJson(rec);
    await writeIfChanged(paths.preset(slug(pr.target)), rec);
  }
  await writeJson(p("library", "evidence-sources.json"), lib.evidence_sources || {});
  await writeJson(p("library", "meta.json"), { usage: lib.usage, schema_version: lib.schema_version, documents: lib.documents, source: source, source_sha256: sha256(text) });
  if (!exists(p("library", "metric-rules.json"))) await writeJson(p("library", "metric-rules.json"), [
    ...profile().metricRules,
  ]);
  return out;
}

// ---------------- master ----------------
const DATE_RE = /\s((?:[A-Z][a-z]{2} )?\d{4}(?: – (?:[A-Z][a-z]{2} \d{4}|Present))?)$/;

/** Build master content: November PDF text layer (baseline) poured into the archived editable layout's structure. */
export async function buildMasterContent() {
  const layout = parseResumeDocx(await fsp.readFile(LAYOUT_DOCX()));
  const baseline = (await fsp.readFile(baselineFile(), "utf8")).replace(/\r/g, "").split("\n").map(s => s.trimEnd()).filter(Boolean);
  // logical items
  const items: any[] = [];
  const skillLabels = layout.sections.find((s: any) => s.kind === "skills").rows.map((r: any) => r.label);
  let inSkills = false;
  for (const line of baseline) {
    if (/^([A-Z] ){2,}[A-Z]$/.test(line)) { items.push({ t: "heading", text: line.replace(/ /g, "") }); inSkills = line.replace(/ /g, "") === "SKILLS"; continue; }
    if (line.startsWith("• ")) { items.push({ t: "bullet", text: line.slice(2) }); continue; }
    if (inSkills) {
      const label = skillLabels.find((l: string) => line.startsWith(l + " "));
      if (label) items.push({ t: "skill", label, text: line.slice(label.length + 1) }); else items[items.length - 1].text += " " + line;
      continue;
    }
    if (DATE_RE.test(line) && items.length > 1) { const m = line.match(DATE_RE); items.push({ t: "header", text: line.slice(0, m.index).trim(), dates: m[1] }); continue; }
    const last = items[items.length - 1];
    if (last && (last.t === "bullet" || last.t === "summary")) last.text += " " + line;
    else if (!items.length) items.push({ t: "headline", text: line });
    else if (items.length === 1) items.push({ t: "summary", text: line });
    else items.push({ t: "plain", text: line });
  }
  const q = [...items];
  const take = (t: string) => { const it = q.shift(); if (!it || it.t !== t) throw new WorkbenchError("import", `Baseline structure mismatch: expected ${t}, got ${it?.t} (${it?.text})`); return it; };
  const c = structuredClone(layout);
  c.headline = take("headline").text;
  c.summary = take("summary").text;
  for (const s of c.sections) {
    take("heading");
    if (s.kind === "skills") { for (const r of s.rows) { const it = take("skill"); r.label = it.label; r.text = it.text; } continue; }
    if (s.kind === "education") { for (const r of s.rows) { const it = take("header"); r.text = it.text; r.dates = it.dates; } continue; }
    for (const e of s.entries) {
      const h = take("header"); const [org, title] = h.text.split(/\s{2,}\|\s{2,}/);
      e.org = org.trim(); e.title = (title || "").trim(); e.dates = h.dates;
      if (e.description) e.description = take("plain").text;
      e.bullets = e.bullets.map((b: any) => ({ id: b.id, text: take("bullet").text }));
      for (const r of e.roles) {
        const rh = take("header"); r.title = rh.text; r.dates = rh.dates;
        r.bullets = r.bullets.map((b: any) => ({ id: b.id, text: take("bullet").text }));
      }
    }
  }
  if (q.length) throw new WorkbenchError("import", "Unconsumed baseline lines: " + q.map(x => x.text).join(" | "));
  const norm = (s: string) => s.replace(/\s+/g, " ").replace(/\s*\|\s*/g, "|").trim();
  const rebuilt = norm(resumeLines(c).filter(l => !["name", "contact"].includes(l.key)).map(l => l.text.replace(/^•\t/, "• ").replace(/\t/g, " ")).join(" "));
  const original = norm(baseline.join(" ").replace(/E X P E R I E N C E|S K I L L S|P R O J E C T S|E D U C A T I O N/g, (m) => m.replace(/ /g, "")));
  if (rebuilt !== original) throw new WorkbenchError("import", "Master text does not reproduce the archived PDF text layer");
  for (const b of c.sections.flatMap((s: any) => (s.entries || []).flatMap((e: any) => [...e.bullets, ...e.roles.flatMap((r: any) => r.bullets)]))) delete b.source_paragraph;
  return c;
}

/** Seed a fresh workspace with a structured r?sum? or a DOCX produced by this workbench. */
export async function importMaster({ content, docx, actor }: any = {}) {
  if (docx) content = parseResumeDocx(await fsp.readFile(docx));
  const nonempty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  const arrayOf = (value: any, valid: (item: any) => boolean) => Array.isArray(value) && value.every(valid);
  const ids = new Set<string>();
  const record = (item: any) => {
    if (!item || !nonempty(item.id) || ids.has(item.id)) return false;
    ids.add(item.id);
    return true;
  };
  const bullet = b => record(b) && nonempty(b.text);
  const role = r => record(r) && nonempty(r.title) && arrayOf(r.bullets, bullet);
  const entry = e => record(e) && nonempty(e.org) && arrayOf(e.bullets, bullet) && arrayOf(e.roles, role);
  const section = s => record(s) && nonempty(s.kind) && nonempty(s.title) &&
    (["skills", "education"].includes(s.kind)
      ? arrayOf(s.rows, r => record(r) && nonempty(r.text))
      : arrayOf(s.entries, entry));
  if (!content || content.schema !== 1 || !nonempty(content.name) || !nonempty(content.headline) ||
      typeof content.summary !== "string" || !arrayOf(content.contact, c => c && nonempty(c.text)) ||
      !arrayOf(content.sections, section) || !content.sections.length) {
    throw new WorkbenchError("bad_request", "Provide a structured r?sum? with unique record IDs, or a DOCX exported by the workbench. See the example in demo/master.json.");
  }
  return createMaster(content, { message: "Imported the master r?sum?" }, actor || "import");
}

export async function seedMaster({ actor }: any = {}) {
  if (exists(p("resumes", MASTER, "doc.json"))) return { created: false, master: (await getDoc(MASTER)).head_revision };
  const content = await buildMasterContent();
  await annotateAchievements(content, null);
  const refDir = p("resumes", MASTER, "reference");
  ensureDir(refDir);
  let reference: any = { original_path: REFERENCE_PDF(), available: false };
  if (exists(REFERENCE_PDF())) {
    const buf = await fsp.readFile(REFERENCE_PDF());
    await fsp.writeFile(path.join(refDir, `${profile().fileStem}-Resume.pdf`), buf);
    reference = { original_path: REFERENCE_PDF(), file: `reference/${profile().fileStem}-Resume.pdf`, sha256: sha256(buf), bytes: buf.length, available: true };
  }
  const layoutBuf = await fsp.readFile(LAYOUT_DOCX());
  const doc = await createMaster(content, {
    title: "Master résumé (November 2026)",
    reference,
    origin: {
      text: { file: path.relative(inputsRoot(), baselineFile()).split(path.sep).join("/"), note: "Archived text layer of the one-page reference PDF." },
      layout: { file: profile().layoutDocx, sha256: sha256(layoutBuf), note: "Editable DOCX layout (Arial, navy headings, right-tab dates); contact line taken from it." },
    },
    message: "Seeded from the reference PDF text in the archived editable layout",
  }, actor || "import");
  return { created: true, master: doc.head_revision, content_sha256: doc.head_sha256 };
}

// ---------------- the ten saved résumés (unassigned library) ----------------
const words = (s: string) => new Set(String(s).toLowerCase().match(/[a-z0-9$%+]+/g) || []);
const jaccard = (a: Set<string>, b: Set<string>) => { let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i || 1); };

/** Annotate bullets with the library achievement they express: exact historical paragraph provenance when known, otherwise text similarity (≥0.35). */
async function annotateAchievements(content: any, documentName: string | null) {
  const lib = JSON.parse(await fsp.readFile(libraryFile(), "utf8"));
  const cands: any[] = [];
  for (const e of lib.experiences) for (const a of e.achievements) {
    const texts = [...a.variants.map((v: any) => v.text), ...(a.draft_wordings || []).map((w: any) => w.text)];
    cands.push({ key: `${e.id}/${a.id}`, exp: e, a, texts: texts.map(words) });
    for (const w of a.draft_wordings || []) for (const s of w.sources || []) if (documentName && s.document === documentName) cands[cands.length - 1].para = [...(cands[cands.length - 1].para || []), s.paragraph];
  }
  for (const s of content.sections) for (const e of s.entries || []) for (const b of [...e.bullets, ...(e.roles || []).flatMap((r: any) => r.bullets)]) {
    const exact = cands.find(c => (c.para || []).includes(b.source_paragraph));
    if (exact) { b.achievement = exact.key; b.achievement_basis = "historical paragraph provenance"; }
    else {
      const w = words(b.text);
      let best = null, score = 0;
      for (const c of cands) for (const t of c.texts) { const j = jaccard(w, t); if (j > score) { score = j; best = c; } }
      if (best && score >= 0.35) { b.achievement = best.key; b.achievement_basis = `text similarity ${score.toFixed(2)}`; }
    }
    const variant = cands.flatMap(c => c.a.variants.map((v: any) => ({ ...v, key: c.key }))).find((v: any) => v.text === b.text);
    if (variant) b.variant = variant.id;
  }
}

export async function importSavedResumes({ actor, directory = path.join(inputsRoot(), "resume-drafts") }: any = {}) {
  const results = [];
  for (const family of ["chronological", "engineering-stories"]) {
    const dir = path.join(directory, family);
    for (const f of (await fsp.readdir(dir)).filter(f => f.endsWith(".docx")).sort()) {
      const stem = f.replace(/\.docx$/, "");
      const label = stem.replace(new RegExp(`^${profile().fileStem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-`), "");
      const id = `saved-${family === "chronological" ? "chrono" : "stories"}-${slug(label, 40)}`;
      if (exists(p("resumes", id, "doc.json"))) { results.push({ id, created: false }); continue; }
      const docx = await fsp.readFile(path.join(dir, f));
      const pdfPath = path.join(dir, stem + ".pdf");
      const pdf = exists(pdfPath) ? await fsp.readFile(pdfPath) : null;
      const content = parseResumeDocx(docx);
      await annotateAchievements(content, label);
      const odir = p("resumes", id, "originals");
      ensureDir(odir);
      await fsp.writeFile(path.join(odir, f), docx);
      if (pdf) await fsp.writeFile(path.join(odir, stem + ".pdf"), pdf);
      const origin = {
        family, document_name: label,
        docx: { original_path: `resume-drafts/${family}/${f}`, archived: `originals/${f}`, sha256: sha256(docx) },
        pdf: pdf ? { original_path: `resume-drafts/${family}/${stem}.pdf`, archived: `originals/${stem}.pdf`, sha256: sha256(pdf) } : null,
        fidelity: "Parsed paragraph-by-paragraph; rebuilding gives identical WordCraft text and a pixel-identical page render.",
      };
      await createLibraryDoc(id, content, { title: `${content.headline} (${family === "chronological" ? "chronological" : "engineering stories"} · ${label})`, family, origin, message: `Imported from resume-drafts/${family}/${f}`, revision_extra: { origin } }, actor || "import");
      results.push({ id, created: true, content_sha256: contentHash(content) });
    }
  }
  return results;
}

/** Import an existing lists export (dashboard JSON) through the repeatable ledger. */
export async function importListsFile(file: string, opts: any = {}) {
  const text = await fsp.readFile(file, "utf8");
  return importLists(JSON.parse(text), { ...opts, source: path.basename(file) });
}

export function findAttachmentLists() {
  const match = profile().listAttachmentMatch;
  if (demoMode()) return [];
  if (!match) return [];
  const dir = process.env.WORKBENCH_ATTACHMENTS || path.join(process.env.USERPROFILE || "", ".t3", "userdata", "attachments");
  try { return fs.readdirSync(dir).filter(f => f.includes(match)).map(f => path.join(dir, f)); } catch { return []; }
}

export const rankingFile = () => path.resolve((!demoMode() && process.env.WORKBENCH_RANKING) || path.join(contextDir(), "BULLET-RANKING.md"));
export const ROLE_LANES: Record<string, string> = { "applied ai": "applied-ai", "backend/api": "backend-api", "backend": "backend-api", "platform": "platform", "product": "product", "tech lead": "tech-lead", "developer tools": "developer-tools" };
const bandFor = (rank: number) => (rank <= 15 ? "lead" : rank <= 40 ? "supporting" : "selective");

/**
 * Import the bullet ranking (resume-context/BULLET-RANKING.md, maintained by the résumé research thread)
 * into each variant's `ranking` field. Idempotent; reports unknown ids, unranked variants and wording drift.
 */
export async function importBulletRanking({ file = rankingFile(), actor }: any = {}) {
  const text = await fsp.readFile(file, "utf8");
  const fileSha = sha256(text);
  const rows: any[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\|\s*(\d+)\s*\|\s*([^|]*?)·\s*`([^`]+)`\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|\s*$/);
    if (!m) continue;
    const role_tags = m[5].split(/\s*,\s*/).filter(Boolean);
    rows.push({ rank: Number(m[1]), experience_label: m[2].trim(), id: m[3].trim(), wording: m[4].trim(), role_tags,
      role_lanes: [...new Set(role_tags.map(t => ROLE_LANES[t.toLowerCase()]).filter(Boolean))], assessment: m[6].trim() });
  }
  if (!rows.length) throw new WorkbenchError("import", "No ranking rows found in " + file);
  const dupes = rows.map(r => r.id).filter((id, i, a) => a.indexOf(id) !== i);
  if (dupes.length) throw new WorkbenchError("import", "Variant ranked twice: " + dupes.join(", "));
  const out = { file: path.relative(REPO_ROOT, file).split(path.sep).join("/"), sha256: fileSha, rows: rows.length, updated: 0, unchanged: 0,
    unknown_variants: [] as string[], wording_differs: [] as string[], unranked_variants: [] as string[] };
  const ranked = new Set();
  for (const r of rows) {
    const vf = p("library", "variants", r.id + ".json");
    if (!exists(vf)) { out.unknown_variants.push(r.id); continue; }
    ranked.add(r.id);
    const res = await updateJson(vf, (v) => {
      const ranking = { rank: r.rank, band: bandFor(r.rank), of: rows.length, role_tags: r.role_tags, role_lanes: r.role_lanes, assessment: r.assessment,
        ranked_wording_matches: r.wording === v.text, ranked_wording: r.wording === v.text ? undefined : r.wording, source: out.file };
      if (hashJson(ranking) === hashJson(v.ranking ? { ...v.ranking, source_sha256: undefined, imported_at: undefined } : null)) return undefined;
      v.history = [...(v.history || []), ...(v.ranking ? [{ at: nowIso(), by: actorOf(actor), previous_ranking: { rank: v.ranking.rank, band: v.ranking.band } }] : [])];
      v.ranking = { ...ranking, source_sha256: fileSha, imported_at: nowIso() };
      return v;
    }, { actor: actorOf(actor) });
    if (res.changed) out.updated++; else out.unchanged++;
    if (r.wording !== res.record.text) out.wording_differs.push(r.id);
  }
  for (const f of (await fsp.readdir(p("library", "variants"))).filter(f => f.endsWith(".json"))) {
    const id = f.slice(0, -5); if (ranked.has(id)) continue;
    const v = await readJson(p("library", "variants", f), null).catch(() => null);
    if (v?.ranking) await updateJson(p("library", "variants", f), (x) => { x.history = [...(x.history || []), { at: nowIso(), by: actorOf(actor), previous_ranking: { rank: x.ranking.rank, band: x.ranking.band }, note: "no longer in the ranking" }]; delete x.ranking; return x; }, { actor: actorOf(actor) });
    if (v?.status !== "retired") out.unranked_variants.push(id);
  }
  await writeJson(paths.importLedger("bullet-ranking"), { ...out, imported_at: nowIso(), by: actorOf(actor) });
  return out;
}

export async function importAll({ actor, lists = true }: any = {}) {
  const out: any = {};
  out.reports = await importReports({ actor });
  out.library = await importBulletLibrary({ actor });
  if (exists(rankingFile())) out.ranking = await importBulletRanking({ actor });
  out.master = await seedMaster({ actor });
  out.saved_resumes = await importSavedResumes({ actor });
  if (lists) out.lists = await Promise.all(findAttachmentLists().map(f => importListsFile(f, { actor, mode: "merge" })));
  return out;
}
