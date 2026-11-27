// Library assembly: build a job-specific résumé from the master's one-page structure using
// evidence-backed bullet variants, chosen by reviewed rank, role fit and the posting's own terms.
// No model is called; every choice and its reasons are recorded on the draft.
import path from "node:path";
import { p, readJson, updateJson, WorkbenchError, nowIso, actorOf } from "./store.ts";
import { getJob, getJobState, listLibrary } from "./core.ts";
import {
  MASTER, getDoc, listDocs, branchDoc, patchDoc, renderContent, lintContent, resolveRef, contentHash, type Resume,
} from "./resumes.ts";

export const ENGINE = "workbench/lib/tailor.ts v1";
export const LANE_LABEL: Record<string, string> = { "applied-ai": "Applied AI", "backend-api": "Backend/API", platform: "Platform", product: "Product", "tech-lead": "Tech lead", "developer-tools": "Developer tools" };

const STOP = new Set("the and for with you our are will that this from your have has work team role into across using about their they who can able not but all any also its use new more what such years year we us on in of to a an or as at by be is it".split(" "));
const toks = (t: string) => new Set((String(t || "").toLowerCase().match(/[a-z][a-z0-9+#.]{2,}/g) || []).map(w => w.replace(/\.$/, "")).filter(w => !STOP.has(w)));
const flat = (v: any): string => (v == null ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.map(flat).join(" ") : typeof v === "object" ? Object.values(v).map(flat).join(" ") : String(v));

/** Role types a posting reads as. Mirrors the browser's jobLanes(). */
export function jobLanes(job: any): string[] {
  const t = (job.normalized?.title || "").toLowerCase() + " ";
  const all = (t + " " + (job.description || "")).toLowerCase();
  const lanes = new Set<string>();
  if (/\b(ai|ml|llm|genai|agent|agentic|machine learning|applied ai|rag)\b/.test(t) || (all.match(/\b(llm|agents?|agentic|rag|evals?|genai|generative)\b/g) || []).length >= 4) lanes.add("applied-ai");
  if (/back[- ]?end|api|java|kotlin|go\b|python|distributed|integration/.test(t) || /\b(apis?|microservices|distributed systems|kafka)\b/.test(all)) lanes.add("backend-api");
  if (/platform|infrastructure|sre|devops|cloud|reliability/.test(t) || (all.match(/\b(kubernetes|terraform|infrastructure|platform|ci\/cd)\b/g) || []).length >= 3) lanes.add("platform");
  if (/developer (productivity|experience|tools)|tooling|dx\b|enablement|productivity/.test(all)) lanes.add("developer-tools");
  if (/\b(lead|staff|principal|head|manager|founding)\b/.test(t)) lanes.add("tech-lead");
  if (/product|full[- ]?stack|front[- ]?end/.test(t)) lanes.add("product");
  return [...lanes];
}

/** Slots in the master: each bullet list (entry or role) with the library experience its bullets belong to. */
function slotsOf(content: Resume) {
  const slots: any[] = [];
  for (const s of content.sections) for (const e of s.entries || []) {
    const lists = [{ parent: e.id, label: e.org, bullets: e.bullets }, ...(e.roles || []).map((r: any) => ({ parent: r.id, label: `${e.org} · ${r.title}`, bullets: r.bullets }))];
    for (const l of lists) {
      if (!l.bullets.length) continue;
      const exp = l.bullets.map((b: any) => (b.achievement || "").split("/")[0]).find(Boolean);
      if (exp) slots.push({ ...l, experience: exp, count: l.bullets.length });
    }
  }
  return slots;
}

function scoreVariant(v: any, lanes: string[], jt: Set<string>) {
  const r = v.ranking;
  const rankScore = r ? (r.of + 1 - r.rank) / r.of : 0.2;
  const fitLanes = (r?.role_lanes || []).filter((l: string) => lanes.includes(l));
  // "tech lead" matches almost every lead role, so it counts half; a specialist lane match counts fully
  const special = fitLanes.filter((l: string) => l !== "tech-lead").length;
  const fit = special ? 1 : fitLanes.length ? 0.5 : lanes.includes(v.target) ? 0.5 : 0;
  const vt = toks(v.text); const hits = [...vt].filter(w => jt.has(w));
  const overlap = Math.min(1.5, hits.length / Math.sqrt(vt.size || 1));
  return { score: 3 * rankScore + 2 * fit + overlap, rank: r?.rank ?? null, band: r?.band ?? "unranked", fit_lanes: fitLanes, hits: hits.slice(0, 8), words: String(v.text).split(/\s+/).length };
}

/** Choose bullets for every slot: best variant per achievement, top-N achievements per slot. */
export function chooseBullets(master: Resume, library: any, job: any, { exclude = new Set<string>(), shorter = new Set<string>() }: any = {}) {
  const lanes = jobLanes(job);
  const jt = toks([job.description, job.normalized?.title, flat(job.raw?.requirements), flat(job.raw?.responsibilities), flat(job.raw?.preferred_qualifications)].join(" "));
  const variants = library.variants.filter((v: any) => v.status !== "retired");
  const out: any[] = [];
  for (const slot of slotsOf(master)) {
    const exp = library.experiences.find((e: any) => e.id === slot.experience);
    if (!exp) continue;
    const perAch = exp.achievements.map((a: any) => {
      const cands = variants.filter((v: any) => v.experience === exp.id && v.achievement === a.id && !exclude.has(v.id))
        .map((v: any) => ({ v, ...scoreVariant(v, lanes, jt) }))
        .sort((x: any, y: any) => y.score - x.score);
      if (!cands.length) return null;
      // when trimming to one page, prefer the shortest wording within 1 point of the best
      const best = shorter.has(a.id) ? cands.filter((c: any) => c.score >= cands[0].score - 1).sort((x: any, y: any) => x.words - y.words)[0] : cands[0];
      return { achievement: `${exp.id}/${a.id}`, ...best, alternatives: cands.length - 1 };
    }).filter(Boolean).sort((x: any, y: any) => y.score - x.score);
    out.push({ ...slot, chosen: perAch.slice(0, slot.count), skipped: perAch.slice(slot.count).map((x: any) => ({ achievement: x.achievement, best: x.v.id, score: +x.score.toFixed(2) })) });
  }
  return { lanes, slots: out };
}

/** Headline + summary from an existing reviewed version (master or a saved résumé) that best fits the posting. */
async function chooseIntro(master: Resume, job: any, lanes: string[]) {
  const docs = (await listDocs()).filter(d => d.kind === "master" || d.kind === "library");
  const jt = toks([job.normalized?.title, job.description].join(" "));
  const titleT = toks(job.normalized?.title || "");
  let best: any = null;
  for (const d of docs) {
    const c = (await resolveRef(`${d.id}@head`)).content;
    const text = `${c.headline} ${c.summary}`;
    const introLanes = jobLanes({ normalized: { title: c.headline }, description: c.summary });
    const laneFit = introLanes.filter(l => lanes.includes(l)).length / Math.max(1, lanes.length);
    const ht = toks(c.headline); const titleHits = [...ht].filter(w => titleT.has(w)).length;
    const st = toks(text); const hits = [...st].filter(w => jt.has(w)).length / Math.sqrt(st.size || 1);
    const score = 2 * laneFit + 0.6 * titleHits + hits + (d.kind === "master" ? 0.4 : 0); // slight preference for the master's wording
    if (!best || score > best.score) best = { doc: d.id, revision: d.head_revision, headline: c.headline, summary: c.summary, score: +score.toFixed(2), lanes: introLanes };
  }
  return best;
}

function applyChoice(master: Resume, plan: any, intro: any): Resume {
  const c: Resume = structuredClone(master);
  c.headline = intro.headline; c.summary = intro.summary;
  const lists = new Map<string, any>();
  for (const s of c.sections) for (const e of s.entries || []) { lists.set(e.id, e); for (const r of e.roles || []) lists.set(r.id, r); }
  for (const slot of plan.slots) {
    const target = lists.get(slot.parent);
    target.bullets = slot.chosen.map((ch: any, i: number) => ({ id: `${slot.parent}.b${i + 1}`, text: ch.v.text, variant: ch.v.id, achievement: ch.achievement, achievement_basis: "library assembly" }));
  }
  return c;
}

/**
 * Build (or rebuild) the assembled résumé for one job: branch from the master, apply the chosen
 * intro and bullets, enforce one page with WordCraft, commit, and assign the job if it has no résumé yet.
 */
export async function buildForJob(jobId: string, { actor, rebuild = false, assign = "if-unassigned" }: any = {}) {
  const job = await getJob(jobId);
  const st = await getJobState(jobId);
  const existing = (await listDocs()).find(d => d.kind === "draft" && d.generation?.mode === "library-assembly" && (d.targets || []).includes(jobId) && d.status !== "archived");
  if (existing && !rebuild) return { job: jobId, doc: existing.id, revision: existing.head_revision, skipped: "already assembled (use rebuild to re-run)" };
  const masterDoc = await getDoc(MASTER);
  const master = (await resolveRef(`${MASTER}@head`)).content;
  const library = await listLibrary();
  const lanes = jobLanes(job);
  const intro = await chooseIntro(master, job, lanes);
  const shorter = new Set<string>();
  const exclude = new Set<string>();
  let plan, content, render, attempts = [];
  for (let i = 0; i < 8; i++) {
    plan = chooseBullets(master, library, job, { exclude, shorter });
    content = applyChoice(master, plan, intro);
    render = await renderContent(content);
    attempts.push({ attempt: i + 1, pages: render.page_count, shorter: [...shorter], dropped: plan.slots.filter((s: any) => s.chosen.length < s.count).map((s: any) => s.parent) });
    if (render.one_page) break;
    // trim: first prefer shorter wordings for the longest chosen bullets, then drop the weakest bullet in the largest slot
    const chosen = plan.slots.flatMap((s: any) => s.chosen.map((c: any) => ({ ...c, slot: s }))).sort((a: any, b: any) => b.words - a.words);
    const next = chosen.find((c: any) => !shorter.has(c.achievement.split("/")[1]) && c.alternatives > 0);
    if (next && i < 4) { shorter.add(next.achievement.split("/")[1]); continue; }
    const big = plan.slots.filter((s: any) => s.count > 3).sort((a: any, b: any) => b.count - a.count)[0];
    if (!big) break;
    big.count--; // reduce this slot by one for the next attempt
    for (const s of slotsOf(master)) if (s.parent === big.parent) { const lst = master.sections.flatMap((x: any) => x.entries || []).flatMap((e: any) => [e, ...(e.roles || [])]).find((x: any) => x.id === big.parent); lst.bullets = lst.bullets.slice(0, big.count); }
  }
  const lint = await lintContent(content);
  const generation = {
    mode: "library-assembly", engine: ENGINE, live_model_call: false, built_at: nowIso(), built_by: actorOf(actor),
    job: { id: job.id, description_sha256: job.description_sha256 }, job_lanes: lanes,
    intro: { from: intro.revision, score: intro.score },
    choices: plan.slots.map((s: any) => ({ slot: s.label, bullets: s.chosen.map((c: any) => ({ variant: c.v.id, status: c.v.status, rank: c.rank, band: c.band, fit: c.fit_lanes, matched_terms: c.hits, score: +c.score.toFixed(2) })), not_used: s.skipped })),
    proposed_variants_used: plan.slots.flatMap((s: any) => s.chosen.filter((c: any) => c.v.status === "proposed").map((c: any) => c.v.id)),
    one_page: render.one_page, page_attempts: attempts, lint: lint.map((i: any) => ({ rule: i.rule, severity: i.severity, key: i.key, message: i.message })),
    review: "Assembled from evidence-backed library wordings; review before use. Nothing was invented or sent anywhere.",
    note: "Assembled from library bullets by reviewed rank, role fit and the posting's terms. No model call.",
  };
  let docId: string;
  if (existing) docId = existing.id;
  else {
    const d = await branchDoc({ from: MASTER, forJob: jobId, actor, assign });
    docId = d.id;
  }
  const res = await patchDoc(docId, [{ op: "replaceContent", content }], { actor, commit: true, message: `Assembled for ${job.normalized.employer} – ${job.normalized.title} (${ENGINE})` });
  await updateJson(path.join(p("resumes", docId), "doc.json"), (d) => { d.generation = generation; d.status = "draft"; return d; }, { actor: actorOf(actor) });
  const after = await getJobState(jobId);
  return {
    job: jobId, employer: job.normalized.employer, title: job.normalized.title, doc: docId, revision: res.committed?.revision?.id || (await getDoc(docId)).head_revision,
    content_sha256: contentHash(content), one_page: render.one_page, pages: render.page_count, lanes, intro_from: intro.revision,
    assigned: after.assigned_doc === docId, assignment_note: after.assigned_doc && after.assigned_doc !== docId ? `job keeps ${after.assigned_doc}` : undefined,
    proposed_used: generation.proposed_variants_used, lint_warnings: lint.filter((i: any) => i.severity === "warn").length, master_revision: masterDoc.head_revision,
  };
}

/** Plain text of a revision for pasting into application forms. */
export function plainText(c: Resume) {
  const L: string[] = [c.name, c.headline, c.contact.map(x => x.text).join(" | "), "", c.summary, ""];
  for (const s of c.sections) {
    L.push(String(s.title).toUpperCase());
    for (const r of s.rows || []) L.push(s.kind === "skills" ? `${r.label}: ${r.text}` : `${r.text} (${r.dates})`);
    for (const e of s.entries || []) {
      L.push(`${e.org}${e.title ? " | " + e.title : ""}${e.dates ? " — " + e.dates : ""}`);
      if (e.description) L.push(e.description);
      for (const b of e.bullets) L.push("• " + b.text);
      for (const r of e.roles || []) { L.push(`${r.title} — ${r.dates}`); for (const b of r.bullets) L.push("• " + b.text); }
    }
    L.push("");
  }
  return L.join("\n").trim() + "\n";
}
