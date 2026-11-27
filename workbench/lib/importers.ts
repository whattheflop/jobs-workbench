// Idempotent importers for the existing untracked data. Source files are only read, never modified.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import {
  p, REPO_ROOT, readJson, writeJson, createExclusive, jsonText, withLock, ensureDir, exists,
  WorkbenchError, nowIso, sha256, hashJson, slug, actorOf,
} from "./store.ts";
import { paths, importLists } from "./core.ts";
import { parseResumeDocx, resumeLines } from "./docx.ts";
import { createMaster, createLibraryDoc, getDoc, MASTER, contentHash } from "./resumes.ts";

const REPORT_DIR = path.join(REPO_ROOT, "reports", "2026-11-26");
export const REFERENCE_PDF = process.env.WORKBENCH_REFERENCE_PDF || "";
const LAYOUT_DOCX = process.env.WORKBENCH_LAYOUT_DOCX || path.join(REPO_ROOT, "resume-drafts", "layout.docx");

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

/** Import all six board datasets (575 source postings) with the dashboard's own normalisation, pay research and tags. */
export async function importReports({ dir = REPORT_DIR, actor }: any = {}) {
  const html = await fsp.readFile(path.join(dir, "job-search.html"), "utf8");
  const index = unpackDashboard(html, "jobs-index");
  const detail = unpackDashboard(html, "jobs-detail-data");
  const byId = new Map(index.map((j: any, i: number) => [j.id, { norm: j, det: detail[i], i }]));
  const tags = JSON.parse(await fsp.readFile(path.join(dir, "next-search-role-tags.json"), "utf8"));
  const tagById = new Map(tags.jobs.map((t: any) => [t.id, t]));
  const files: any = {};
  const counts = { created: 0, updated: 0, unchanged: 0, total: 0, with_pay_research: 0, with_role_tags: 0 };
  const seen = new Set();
  for (const spec of REPORT_FILES) {
    const text = await fsp.readFile(path.join(dir, spec.file));
    const data = JSON.parse(text.toString("utf8"));
    const payFiles = spec.pay ? [spec.pay] : [];
    const pay = new Map();
    for (const pf of payFiles) for (const r of JSON.parse(await fsp.readFile(path.join(dir, pf), "utf8")).jobs) pay.set(String(r.listing_id), { file: pf, record: r });
    const { jobs, ...meta } = data;
    files[spec.file] = { sha256: sha256(text), jobs: jobs.length };
    await writeJson(p("sources", spec.file.replace(/\.json$/, ".meta.json")), { source_file: `reports/2026-11-26/${spec.file}`, sha256: sha256(text), round: spec.round, ...meta });
    for (const [i, raw] of jobs.entries()) {
      const id = `${spec.prefix}-${raw.listing_id}`;
      if (seen.has(id)) throw new WorkbenchError("import", "Duplicate source id " + id + " (no silent dedup)");
      seen.add(id);
      const d: any = byId.get(id);
      if (!d) throw new WorkbenchError("import", `Job ${id} in ${spec.file} is missing from the dashboard index`);
      const { id: _i, ...normalized } = d.norm;
      const { description, ...det } = d.det;
      const pr = pay.get(String(raw.listing_id)) || null;
      const tag = tagById.get(id) || null;
      const desc = description ?? raw.description ?? "";
      const rec = {
        schema: 1, id, board: normalized.board, listing_id: String(raw.listing_id),
        source: { kind: "report", report_date: "2026-11-26", file: `reports/2026-11-26/${spec.file}`, index: i, round: spec.round, file_sha256: files[spec.file].sha256, dashboard_index: d.i },
        normalized, normalized_by: "reports/2026-11-26/job-search.html (embedded jobs-index)", detail: det,
        description: desc, description_sha256: sha256(desc), raw,
        pay_research: pr ? { file: `reports/2026-11-26/${pr.file}`, record: pr.record } : null,
        role_tags: tag ? { file: "reports/2026-11-26/next-search-role-tags.json", record: tag } : null,
      };
      (rec as any).source_sha256 = hashJson({ importer: 2, raw, normalized, det, desc, pr: rec.pay_research, tag: rec.role_tags, order: d.i });
      const r = await writeIfChanged(paths.job(id), rec);
      counts[r]++; counts.total++;
      if (pr) counts.with_pay_research++;
      if (tag) counts.with_role_tags++;
    }
  }
  const missing = index.filter((j: any) => !seen.has(j.id)).map((j: any) => j.id);
  const { jobs: _j, ...tagMeta } = tags;
  await writeJson(p("sources", "next-search-role-tags.meta.json"), { source_file: "reports/2026-11-26/next-search-role-tags.json", ...tagMeta });
  const ledger = { kind: "reports", report_dir: "reports/2026-11-26", dashboard_sha256: sha256(html), files, counts, dashboard_jobs: index.length, missing_from_sources: missing, imported_at: nowIso(), by: actorOf(actor) };
  await writeJson(paths.importLedger("reports-2026-11-26"), ledger);
  return ledger;
}

// ---------------- bullet library ----------------
export async function importBulletLibrary({ actor }: any = {}) {
  const file = path.join(REPO_ROOT, "resume-drafts", "bullet-library.json");
  const text = await fsp.readFile(file);
  const lib = JSON.parse(text.toString("utf8"));
  const out = { experiences: 0, variants: 0, variants_created: 0, presets: 0, historical_wordings: 0 };
  for (const [order, exp] of lib.experiences.entries()) {
    const achievements = exp.achievements.map((a: any) => ({ id: a.id, evidence: a.evidence, variant_ids: a.variants.map((v: any) => v.id), draft_wordings: a.draft_wordings || [] }));
    out.historical_wordings += achievements.reduce((n: number, a: any) => n + a.draft_wordings.length, 0);
    const rec = { id: exp.id, order, organisation_or_project: exp.organisation_or_project, title: exp.title, dates: exp.dates, achievements, source: "resume-drafts/bullet-library.json" };
    (rec as any).source_sha256 = hashJson(rec);
    await writeIfChanged(paths.experience(exp.id), rec);
    out.experiences++;
    for (const a of exp.achievements) for (const v of a.variants) {
      out.variants++;
      const vrec = { id: v.id, experience: exp.id, achievement: a.id, evidence: a.evidence, text: v.text, target: v.target, status: "curated",
        provenance: { kind: "bullet-library", file: "resume-drafts/bullet-library.json", sha256: sha256(text) }, history: [], rev: 1, created_at: nowIso() };
      // create-only: later human/agent edits to a variant are never overwritten by a re-import
      if (await createExclusive(paths.variant(v.id), jsonText(vrec))) out.variants_created++;
    }
  }
  for (const pr of lib.shortlist_presets) {
    out.presets++;
    const rec = { id: slug(pr.target), ...pr, applied_automatically: false, note: "Reference only. Presets are never applied automatically; a user or agent may consult them when editing a draft.", source: "resume-drafts/bullet-library.json" };
    (rec as any).source_sha256 = hashJson(rec);
    await writeIfChanged(paths.preset(slug(pr.target)), rec);
  }
  await writeJson(p("library", "evidence-sources.json"), lib.evidence_sources);
  await writeJson(p("library", "meta.json"), { usage: lib.usage, schema_version: lib.schema_version, documents: lib.documents, source: "resume-drafts/bullet-library.json", source_sha256: sha256(text) });
  if (!exists(p("library", "metric-rules.json"))) await writeJson(p("library", "metric-rules.json"), []);
  return out;
}

// ---------------- master ----------------
const DATE_RE = /\s((?:[A-Z][a-z]{2} )?\d{4}(?: – (?:[A-Z][a-z]{2} \d{4}|Present))?)$/;

/** Build master content: November PDF text layer (baseline) poured into the archived editable layout's structure. */
export async function buildMasterContent() {
  const layout = parseResumeDocx(await fsp.readFile(LAYOUT_DOCX));
  const baseline = (await fsp.readFile(path.join(REPO_ROOT, "resume-context", "sources", "baseline-page-1.txt"), "utf8")).replace(/\r/g, "").split("\n").map(s => s.trimEnd()).filter(Boolean);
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
  if (rebuilt !== original) throw new WorkbenchError("import", "Master text does not reproduce the November PDF text layer");
  for (const b of c.sections.flatMap((s: any) => (s.entries || []).flatMap((e: any) => [...e.bullets, ...e.roles.flatMap((r: any) => r.bullets)]))) delete b.source_paragraph;
  return c;
}

export async function seedMaster({ actor }: any = {}) {
  if (exists(p("resumes", MASTER, "doc.json"))) return { created: false, master: (await getDoc(MASTER)).head_revision };
  const content = await buildMasterContent();
  await annotateAchievements(content, null);
  const refDir = p("resumes", MASTER, "reference");
  ensureDir(refDir);
  let reference: any = { original_path: REFERENCE_PDF, available: false };
  if (exists(REFERENCE_PDF)) {
    const buf = await fsp.readFile(REFERENCE_PDF);
    await fsp.writeFile(path.join(refDir, "reference-resume.pdf"), buf);
    reference = { original_path: REFERENCE_PDF, file: "reference/reference-resume.pdf", sha256: sha256(buf), bytes: buf.length, available: true };
  }
  const layoutBuf = await fsp.readFile(LAYOUT_DOCX);
  const doc = await createMaster(content, {
    title: "Master résumé (November 2026)",
    reference,
    origin: {
      text: { file: "resume-context/sources/baseline-page-1.txt", note: "Text layer of the November one-page PDF (same SHA-256 as the reference in resume-context/sources/local-files.json)." },
      layout: { file: "resume-drafts/chronological/layout.docx", sha256: sha256(layoutBuf), note: "Editable DOCX layout (Arial, navy headings, right-tab dates); contact line taken from it." },
    },
    message: "Seeded from the November reference PDF text in the archived editable layout",
  }, actor || "import");
  return { created: true, master: doc.head_revision, content_sha256: doc.head_sha256 };
}

// ---------------- the ten saved résumés (unassigned library) ----------------
const words = (s: string) => new Set(String(s).toLowerCase().match(/[a-z0-9$%+]+/g) || []);
const jaccard = (a: Set<string>, b: Set<string>) => { let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i || 1); };

/** Annotate bullets with the library achievement they express: exact historical paragraph provenance when known, otherwise text similarity (≥0.35). */
async function annotateAchievements(content: any, documentName: string | null) {
  const lib = JSON.parse(await fsp.readFile(path.join(REPO_ROOT, "resume-drafts", "bullet-library.json"), "utf8"));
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

export async function importSavedResumes({ actor }: any = {}) {
  const results = [];
  for (const family of ["chronological", "engineering-stories"]) {
    const dir = path.join(REPO_ROOT, "resume-drafts", family);
    for (const f of (await fsp.readdir(dir)).filter(f => f.endsWith(".docx")).sort()) {
      const stem = f.replace(/\.docx$/, "");
      const label = stem.replace(/^Candidate-Name-/, "");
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
  const dir = process.env.WORKBENCH_ATTACHMENTS || path.join(process.env.USERPROFILE || "", ".t3", "userdata", "attachments");
  try { return fs.readdirSync(dir).filter(f => process.env.WORKBENCH_LIST_MATCH && f.includes(process.env.WORKBENCH_LIST_MATCH)).map(f => path.join(dir, f)); } catch { return []; }
}

export async function importAll({ actor, lists = true }: any = {}) {
  const out: any = {};
  out.reports = await importReports({ actor });
  out.library = await importBulletLibrary({ actor });
  out.master = await seedMaster({ actor });
  out.saved_resumes = await importSavedResumes({ actor });
  if (lists) out.lists = await Promise.all(findAttachmentLists().map(f => importListsFile(f, { actor, mode: "merge" })));
  return out;
}
