// Cover letters: one per job, stored as data/letters/<id>.json (working copy + immutable version list).
// The generator drafts from evidence only: the job's assigned résumé (its committed bullets and summary)
// and the posting's requirement themes (lib/fit.ts). It never invents facts; the "why this company"
// paragraph is left for the owner to write, clearly marked. Agents improve letters through queued actions.
// Rendering/export use the same WordCraft pipeline and visual identity as the résumé.
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { profile, p, rel, readJson, updateJson, listJson, jsonText, withLock, ensureDir, WorkbenchError, nowIso, demoMode, sha256, hashJson, randomId, slug, actorOf, writeJson } from "./store.ts";
import { buildLetterDocx } from "./docx.ts";
import { getJob, getJobState, createAction } from "./core.ts";
import { resolveRef, resolveJobResume, WORDCRAFT, wordcraftVersion } from "./resumes.ts";
import { adThemes, weightMap, bulletThemes, themeLabel, THEMES } from "./fit.ts";

const run = promisify(execFile);
export const LETTER_ENGINE = "workbench/lib/letters.ts v2 (short letter, cover-letter skill)";
const file = (id: string) => p("letters", safeId(id) + ".json");
const safeId = (id: string) => { if (!/^cl-[a-z0-9-]{1,90}$/.test(String(id || ""))) throw new WorkbenchError("bad_request", "Invalid letter id: " + id); return id; };
export const letterIdFor = (job: any) => `cl-${slug(job.normalized.employer, 24)}-${slug(job.normalized.title, 30)}-${sha256(job.id).slice(0, 6)}`.replace(/-+/g, "-");
const pid = () => "p" + randomId(3);
const company = (s: string) => String(s).replace(/\s+(pty\.?\s*(ltd\.?|limited)|limited|ltd\.?|inc\.?|llc|plc|group holdings)$/i, "").trim();
const titleCase = (s: string) => String(s).toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());

// ---------- drafting ----------
const PAST = /^(Built|Designed|Delivered|Led|Made|Ran|Set|Cut|Gave|Took|Won|Used|Turned|Moved|Shipped|Fixed|Aligned|Agreed|Coached|Mentored|Benchmarked|Investigated|Paired|Migrated|Enabled|Replaced|Automated|Measured|Modelled|Generated|Deployed|Freed|Combined|Reorganised|Decoupled|Checkpointed|Implemented|Standardised|Tested|Created|Introduced|Defined|Reduced|Improved|Scaled|Launched|Owned|Drove|Wrote)\b/;
/** "Built X. Used Y." -> "built X, and used Y" (first sentence continues "I ..."). */
function asClause(text: string) {
  const sentences = String(text).trim().replace(/\.$/, "").split(/\.\s+(?=[A-Z])/);
  const lower = (s: string) => (PAST.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
  const [first, ...rest] = sentences;
  return [lower(first), ...rest.map(r => (PAST.test(r) ? "I " + lower(r) : r))].join(". ");
}
const joinList = (xs: string[]) => (xs.length <= 1 ? xs.join("") : xs.slice(0, -1).join(", ") + " and " + xs[xs.length - 1]);
function introSentence(summary: string) {
  const s1 = String(summary || "").split(/(?<=\.)\s+/)[0].replace(/\.$/, "");
  if (!s1) return "";
  if (/^(senior |lead |staff )?(software|backend|ai|full[- ]stack|platform)/i.test(s1)) return `I'm a ${s1[0].toLowerCase() + s1.slice(1)}.`;
  return s1 + ".";
}
/** Short company description from the entry's italic line: "Seed-stage startup building X (Go, GCP)" -> "a seed-stage startup building X". */
function entryContext(desc: string) {
  const d = String(desc || "").replace(/\s*\(.*?\)\s*\.?$/, "").trim();
  // only when the italic line describes the company itself ("Seed-stage startup building …")
  if (!d || d.length > 110 || !/^[\w-]*\s*(startup|company|scale-?up|consultancy|agency|business|fintech|saas)\b/i.test(d)) return "";
  return (/^[aeiou]/i.test(d) ? "an " : "a ") + d[0].toLowerCase() + d.slice(1);
}
/** Lines in the ad that read like reasons to join (under "why / offer / benefits / about" headings). */
function attractions(description: string) {
  const lines = String(description || "").split(/\n+/).map(l => l.trim()).filter(Boolean);
  const out: string[] = [];
  let on = false;
  for (const l of lines) {
    if (/^(why|what we offer|what's in it|benefits|perks|about (us|the (company|team))|why join|why consider)/i.test(l) && l.length < 60) { on = true; continue; }
    if (on && l.length < 60 && /[?:]$|^(what|about|requirements|responsibilities|you|the role)/i.test(l) && !/^[-•*]/.test(l)) { if (out.length) break; else continue; }
    if (on && l.length > 15 && l.length < 220) out.push(l.replace(/^[-•*]\s*/, ""));
    if (out.length >= 3) break;
  }
  return out;
}

/** The role as a person would say it: drop ad-title noise such as "Fully Remote", pay, location or "Must be … based". */
export function cleanTitle(t: string) {
  const parts = String(t || "").split(/\s+[-–|]\s+/);
  const keep = parts.filter((x, i) => i === 0 || !/remote|hybrid|\$|per (day|hour|annum)|up ?to|australia|nz|based|must be|contract|permanent|full[- ]time|part[- ]time|immediate|urgent/i.test(x));
  return keep.join(" - ").replace(/\s*\((remote|hybrid|contract)\)\s*$/i, "").trim();
}
/** The owner's base city for the location line comes from profile.json (homeCity); empty omits the line. */
const HOME_CITY = () => profile().homeCity;
const CITIES = ["Sydney", "Melbourne", "Brisbane", "Perth", "Adelaide", "Canberra", "Hobart", "Darwin", "Gold Coast", "Auckland", "Wellington"];
const SUBURBS: Record<string, string> = { "surry hills": "Sydney", "north sydney": "Sydney", "parramatta": "Sydney", "southbank": "Melbourne", "docklands": "Melbourne", "fortitude valley": "Brisbane" };
function locationLine(job: any) {
  if (!HOME_CITY()) return "";
  const loc = `${job.normalized?.location || ""} ${job.normalized?.work || ""}`;
  const remote = /\bremote\b/i.test(loc) && !/\bhybrid\b/i.test(job.normalized?.location || "") || /fully remote/i.test(job.normalized?.title || "");
  const low = loc.toLowerCase();
  const city = CITIES.find(c => low.includes(c.toLowerCase())) || Object.entries(SUBURBS).find(([k]) => low.includes(k))?.[1];
  if (remote || !city) return `I'm based in ${HOME_CITY()}, so a remote setup suits me well.`;
  if (city === HOME_CITY()) return `I'm based in ${HOME_CITY()}.`;
  return `I'm based in ${HOME_CITY()} and open to relocating to ${city}.`;
}

/**
 * Short cover letter per .claude/skills/cover-letter/SKILL.md: about 120–170 words in three paragraphs.
 * 1) role + range sentence + the ad's top two specific requirements; 2) two résumé bullets in first person
 * answering different requirements; 3) location line + friendly close. No invented motivation, no placeholders.
 */
export async function draftLetter(jobId: string, { ref }: any = {}) {
  const job = await getJob(jobId);
  const resolved = ref ? await resolveRef(ref) : await (async () => { const r = await resolveJobResume(jobId); return resolveRef(r.revision); })();
  const c = resolved.content;
  const themes = adThemes(job);
  const W = weightMap(themes);
  const emp = company(job.normalized.employer);
  const items: any[] = [];
  for (const s of c.sections) for (const e of s.entries || []) {
    for (const b of [...e.bullets, ...(e.roles || []).flatMap((r: any) => r.bullets)]) {
      const th = bulletThemes(b.text).filter(t => W[t]);
      items.push({ org: e.org, kind: s.kind, b, themes: th, rel: th.reduce((n, t) => n + W[t], 0), words: b.text.split(/\s+/).length });
    }
  }
  const order = [...new Set(items.map(x => x.org))];
  // evidence 1: the most relevant bullet (shorter wins within 0.2), evidence 2: best bullet from another org covering a different requirement
  const pick1 = [...items].sort((x, y) => (y.rel - x.rel) || (x.words - y.words))[0];
  const shorter1 = items.filter(x => x.org === pick1?.org && x.rel >= pick1.rel - 0.2).sort((x, y) => x.words - y.words)[0] || pick1;
  const covered = new Set(shorter1?.themes || []);
  const pick2 = items.filter(x => x.org !== shorter1?.org).map(x => ({ ...x, gain: x.themes.filter((t: string) => !covered.has(t)).reduce((n: number, t: string) => n + W[t], 0) + 0.2 * x.rel }))
    .sort((x, y) => (y.gain - x.gain) || (x.words - y.words))[0];
  const top = themes.filter(t => !THEMES.find(x => x.id === t.id)?.generic).slice(0, 2);
  const focus = (top.length >= 2 ? top : themes.slice(0, 2)).map(t => t.short || t.phrase);
  const at = (x: any, first: boolean) => {
    if (x.kind === "projects") return `On ${x.org}`;
    if (first) return `At ${x.org}`;
    return order.indexOf(x.org) > order.indexOf(shorter1.org) ? `Before that, at ${x.org}` : `At ${x.org}`;
  };
  const ev = [shorter1, pick2].filter(Boolean).map((x, i) => `${at(x, i === 0)}, I ${asClause(x.b.text)}.`).join(" ");
  const src = (x: any) => ({ bullet: x.b.id, variant: x.b.variant || null, achievement: x.b.achievement || null, org: x.org, text: x.b.text, themes: x.themes });
  const P: any[] = [
    { id: pid(), kind: "salutation", text: `Dear ${emp} hiring team,` },
    { id: pid(), kind: "opening", themes: top.map(t => t.id), sources: [{ summary: true, text: c.summary }],
      text: `I'm applying for the ${cleanTitle(job.normalized.title)} role. ${introSentence(c.summary).replace(/\.$/, "")}, and the role's focus on ${focus.length === 2 && focus.some(f => / and /.test(f)) ? focus[0] + ", plus " + focus[1] : joinList(focus)} lines up closely with my recent work.` },
    { id: pid(), kind: "evidence", themes: [...new Set([shorter1, pick2].filter(Boolean).flatMap((x: any) => x.themes))], sources: [shorter1, pick2].filter(Boolean).map(src), text: ev },
    { id: pid(), kind: "closing", text: `${locationLine(job) ? locationLine(job) + " " : ""}I'd welcome a chat about how I could help ${emp}.` },
    { id: pid(), kind: "signoff", text: `Kind regards,\n${titleCase(c.name || profile().name)}` },
  ];
  const words = P.slice(1, 4).map(p => p.text).join(" ").split(/\s+/).length;
  return {
    header: { name: titleCase(c.name || profile().name), contact: c.contact, recipient: `Hiring Team\n${emp}` },
    paragraphs: P,
    generation: { engine: LETTER_ENGINE, skill: "cover-letter", built_at: nowIso(), job: { id: job.id, description_sha256: job.description_sha256 }, resume_ref: resolved.revision || resolved.ref,
      themes: themes.map(t => ({ id: t.id, weight: t.weight })), body_words: words, live_model_call: false,
      note: "Short letter per the cover-letter skill: role + range + top requirements, two résumé bullets, location and close. No model call, no invented motivation." },
  };
}

// ---------- storage ----------
const strip = (ps: any[]) => ps.map(({ id, kind, text, needs_input }) => ({ id, kind, text, ...(needs_input ? { needs_input } : {}) }));
const contentSha = (L: any) => hashJson({ header: L.header, paragraphs: strip(L.working.paragraphs) });

export async function getLetter(id: string) { const l = await readJson(file(id), null); if (!l) throw new WorkbenchError("not_found", "No letter " + id); return l; }
export async function listLetters() {
  const out = [];
  for (const f of await listJson(p("letters"))) { const l = await readJson(p("letters", f), null); if (l) out.push(l); }
  return out;
}
export async function letterForJob(jobId: string) { const job = await getJob(jobId); return readJson(file(letterIdFor(job)), null); }

/** Generate (or regenerate) the job's letter. Unsaved edits are kept as a version before being replaced. */
export async function generateLetter(jobId: string, { actor, ref, message }: any = {}) {
  const job = await getJob(jobId);
  const d = await draftLetter(jobId, { ref });
  const id = letterIdFor(job);
  const who = actorOf(actor);
  const { record } = await updateJson(file(id), (L: any) => {
    const now = nowIso();
    if (!L.id) Object.assign(L, { id, job: job.id, employer: job.normalized.employer, title: job.normalized.title, created_at: now, created_by: who, versions: [] });
    if (L.working && L.versions.length && contentSha(L) !== L.versions[L.versions.length - 1].sha) L.versions.push(version(L, who, "Your edits before regenerating"));
    L.header = d.header; L.date = new Date().toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric" });
    L.working = { paragraphs: d.paragraphs, edited_by: who, edited_at: now };
    L.generation = d.generation;
    L.versions.push(version(L, who, message || (L.versions.length ? "Regenerated from the résumé and ad" : "Generated from the résumé and ad")));
    return L;
  }, { create: {}, actor: who });
  return record;
}
function version(L: any, by: string, message: string) {
  return { n: (L.versions?.length || 0) + 1, at: nowIso(), by, message, sha: contentSha(L), paragraphs: strip(L.working.paragraphs) };
}

/** Paragraph ops: set {id,text,expect}, insert {after,text}, delete {id,expect}, move {id,delta}, header {field,value}. */
export async function patchLetter(id: string, ops: any[], { actor, expectRev }: any = {}) {
  const who = actorOf(actor);
  const { record } = await updateJson(file(id), (L: any) => {
    const ps = L.working.paragraphs;
    const at = (pid: string) => { const i = ps.findIndex((x: any) => x.id === pid); if (i < 0) throw new WorkbenchError("conflict", "Paragraph " + pid + " no longer exists", { op: pid }); return i; };
    for (const op of ops) {
      if (op.op === "set") { const i = at(op.id); if (op.expect !== undefined && ps[i].text !== op.expect) throw new WorkbenchError("conflict", "Paragraph changed elsewhere", { current: ps[i].text, op }); ps[i] = { ...ps[i], text: String(op.text), needs_input: /^\[.*\]$/s.test(String(op.text).trim()) || undefined, edited: true }; }
      else if (op.op === "insert") { const i = op.after ? at(op.after) + 1 : ps.length; const np = { id: pid(), kind: op.kind || "body", text: String(op.text || "") }; ps.splice(i, 0, np); op.created_id = np.id; }
      else if (op.op === "delete") { const i = ps.findIndex((x: any) => x.id === op.id); if (i >= 0) { if (op.expect !== undefined && ps[i].text !== op.expect) throw new WorkbenchError("conflict", "Paragraph changed elsewhere", { current: ps[i].text, op }); ps.splice(i, 1); } }
      else if (op.op === "move") { const i = at(op.id); const j = Math.max(0, Math.min(ps.length - 1, i + Number(op.delta))); const [x] = ps.splice(i, 1); ps.splice(j, 0, x); }
      else if (op.op === "replace") { L.working.paragraphs = (op.paragraphs || []).map((x: any) => ({ id: x.id || pid(), kind: x.kind || "body", text: String(x.text || "") })); }
      else if (op.op === "header") { if (!["recipient", "date"].includes(op.field)) throw new WorkbenchError("bad_request", "header field: recipient, date"); if (op.field === "date") L.date = String(op.value); else L.header[op.field] = String(op.value); }
      else throw new WorkbenchError("bad_request", "Unknown letter op " + op.op);
    }
    L.working.edited_by = who; L.working.edited_at = nowIso();
    return L;
  }, { expectRev, actor: who });
  return { letter: record, created_ids: ops.filter(o => o.created_id).map(o => o.created_id) };
}
export async function commitLetter(id: string, { actor, message }: any = {}) {
  const who = actorOf(actor);
  const { record } = await updateJson(file(id), (L: any) => {
    if (L.versions.length && L.versions[L.versions.length - 1].sha === contentSha(L)) return undefined;
    L.versions.push(version(L, who, message || "Edited")); return L;
  }, { actor: who });
  return record;
}
export async function restoreLetter(id: string, n: number, { actor }: any = {}) {
  const who = actorOf(actor);
  const { record } = await updateJson(file(id), (L: any) => {
    const v = L.versions.find((x: any) => x.n === Number(n)); if (!v) throw new WorkbenchError("not_found", "No version " + n);
    if (contentSha(L) !== L.versions[L.versions.length - 1].sha) L.versions.push(version(L, who, "Your edits before restoring v" + n));
    L.working = { paragraphs: structuredClone(v.paragraphs), edited_by: who, edited_at: nowIso() };
    return L;
  }, { actor: who });
  return record;
}
export function letterText(L: any) {
  return [L.header.name, (L.header.contact || []).map((c: any) => c.text).join(" | "), "", L.date, L.header.recipient, "", ...L.working.paragraphs.map((x: any) => x.text + "\n")].join("\n").trim() + "\n";
}

// ---------- render & export ----------
const letterDoc = (L: any) => ({ name: L.header.name, contact: L.header.contact, date: L.date, recipient: L.header.recipient, paragraphs: L.working.paragraphs });
export async function renderLetter(id: string) {
  return renderLetterSnapshot(await getLetter(id));
}

async function renderLetterSnapshot(L: any) {
  const doc = letterDoc(L);
  const sha = hashJson({ kind: "letter", doc: { ...doc, paragraphs: strip(doc.paragraphs) } });
  const dir = p("renders", "cl-" + sha.slice(0, 21));
  const mf = path.join(dir, "manifest.json");
  const existing = await readJson(mf, null);
  if (existing) return existing;
  return withLock(dir, async () => {
    const again = await readJson(mf, null); if (again) return again;
    const tmp = dir + ".tmp-" + randomId(3); ensureDir(tmp);
    try {
      const docx = buildLetterDocx(doc);
      await fsp.writeFile(path.join(tmp, "letter.docx"), docx);
      await run(WORDCRAFT, ["convert", path.join(tmp, "letter.docx"), path.join(tmp, "letter.pdf")], { timeout: 120000 });
      const info = JSON.parse((await run(WORDCRAFT, ["info", path.join(tmp, "letter.docx")], { timeout: 60000 })).stdout);
      const pages = [];
      for (let pg = 1; pg <= Math.min(info.pages || 1, 3); pg++) {
        await run(WORDCRAFT, ["render", path.join(tmp, "letter.docx"), path.join(tmp, `page-${pg}.png`), "--page", String(pg), "--scale", "1.5"], { timeout: 60000 });
        pages.push({ page: pg, file: `page-${pg}.png` });
      }
      const manifest = { content_sha256: sha, rendered_at: nowIso(), renderer: { tool: "wordcraft-cli", version: await wordcraftVersion() }, page_count: info.pages, one_page: info.pages === 1, words: info.words,
        files: { docx: { file: "letter.docx", sha256: sha256(docx) }, pdf: { file: "letter.pdf", sha256: sha256(await fsp.readFile(path.join(tmp, "letter.pdf"))) }, pages }, dir: rel(dir) };
      await fsp.writeFile(path.join(tmp, "manifest.json"), jsonText(manifest));
      await fsp.rename(tmp, dir);
      return manifest;
    } catch (e) { await fsp.rm(tmp, { recursive: true, force: true }); throw new WorkbenchError("render_failed", "WordCraft render failed: " + (e.stderr || e.message)); }
  });
}
export async function exportLetter(id: string, { formats = ["pdf"], actor }: any = {}) {
  const L = await getLetter(id);
  const open = L.working.paragraphs.filter((x: any) => x.needs_input);
  if (open.length) throw new WorkbenchError("bad_request", "Fill in the marked paragraph first (the [Why …] placeholder), or delete it.", { paragraphs: open.map((x: any) => x.id) });
  const m = await renderLetterSnapshot(L);
  const head = L.versions.at(-1);
  const savedVersion = head?.sha === contentSha(L) ? head.n : null;
  const eid = `exp-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomId(2)}`;
  const dir = p("exports", eid); ensureDir(dir);
  const emp = String(L.employer).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  const files = [];
  for (const f of formats) {
    if (!["pdf", "docx"].includes(f)) throw new WorkbenchError("bad_request", "formats: pdf, docx");
    const name = `${profile().fileStem}-Cover-Letter-${emp}.${f}`;
    await fsp.copyFile(path.join(p(m.dir), m.files[f].file), path.join(dir, name));
    files.push({ format: f, file: name, sha256: sha256(await fsp.readFile(path.join(dir, name))) });
  }
  const job = await getJob(L.job);
  const record = { id: eid, kind: "cover-letter", letter: id, version: savedVersion, ref: id + (savedVersion === null ? "@working" : "@v" + savedVersion), content_sha256: m.content_sha256, render_dir: m.dir, page_count: m.page_count, files,
    jobs: [{ id: job.id, description_sha256: job.description_sha256 }], created_at: nowIso(), created_by: actorOf(actor), note: "Local export only. Nothing was uploaded or submitted." };
  await writeJson(path.join(dir, "manifest.json"), record);
  return record;
}

/** Queue an agent rewrite. The agent edits through `letters patch` (expect values) and commits with a message. */
export async function requestLetterRewrite(id: string, { instructions, paragraph, actor }: any = {}) {
  const L = await getLetter(id);
  const cli = "node workbench/cli.ts" + (demoMode() ? " --demo" : "");
  const para = paragraph ? L.working.paragraphs.find((x: any) => x.id === paragraph) : null;
  return createAction({
    type: "write-cover-letter", title: `Cover letter for ${L.employer} – ${L.title}`, target: { type: "letter", id }, inputs: { letter: id, job: L.job, paragraph: paragraph || null }, priority: 3, actor,
    instructions: [
      (para ? `Paragraph ${para.id} (currently: "${para.text}"):\n` : "") + (instructions || "Improve this cover letter for the posting."),
      "",
      "Read skills/cover-letter/SKILL.md and use the posting, the intended résumé revision, and evidence supplied for this task. Keep it to one page and use roughly 120–170 body words unless the employer asks otherwise. Match the applicant’s voice and preferred spelling. Flag unsupported metrics, employers, motivation, or logistics.",
      `1. Read: ${cli} letters get ${id}  and  ${cli} jobs get ${L.job}`,
      `2. Edit: ${cli} letters patch ${id} --json '[{"op":"set","id":"<paragraph id>","text":"…","expect":"<current text>"}]' --actor <agent>`,
      `3. Save a version: ${cli} letters commit ${id} -m "what changed and why" --actor <agent>`,
      `4. Complete: ${cli} actions complete <action> --agent <agent> --json '{"letter":"${id}","summary":"…"}'`,
    ].join("\n"),
  });
}
