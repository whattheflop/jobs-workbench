// Library assembly: build a job-specific résumé from the master's one-page structure using
// evidence-backed bullet variants. v2 chooses by the posting's requirement themes (lib/fit.ts):
// each pick is the bullet that best answers what the ad asks for and is not yet covered on the page,
// with your reviewed rank as a tie-breaker. Bullets are allocated across employers by relevance
// (within limits), skills the ad mentions move first, and coverage and gaps are recorded.
// No model is called; every choice and its reasons are recorded on the draft.
import path from "node:path";
import { p, readJson, updateJson, WorkbenchError, nowIso, actorOf } from "./store.ts";
import { getJob, getJobState, listLibrary } from "./core.ts";
import { adThemes, weightMap, bulletThemes, coverage, reorderSkills, relevance } from "./fit.ts";
import {
  MASTER, getDoc, listDocs, branchDoc, patchDoc, renderContent, lintContent, resolveRef, contentHash, type Resume,
} from "./resumes.ts";

export const ENGINE = "workbench/lib/tailor.ts v2 (requirement themes)";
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

/**
 * Choose bullets for the whole page at once. Every achievement offers its best wording for this posting;
 * picks are made greedily by marginal value: themes already answered on the page count for less
 * (diminishing returns), so the page covers the ad's different requirements instead of repeating one.
 * Each employer keeps at least one bullet (two for the two most recent roles) and at most two more than
 * the master has; the total stays at the master's count unless trimming for one page.
 */
export function chooseBullets(master: Resume, library: any, job: any, { exclude = new Set<string>(), shorter = new Set<string>(), budgetCut = 0 }: any = {}) {
  const lanes = jobLanes(job);
  const themes = adThemes(job);
  const W0 = weightMap(themes);
  const jt = toks([job.description, job.normalized?.title, flat(job.raw?.requirements), flat(job.raw?.responsibilities), flat(job.raw?.preferred_qualifications)].join(" "));
  const variants = library.variants.filter((v: any) => v.status !== "retired");
  const slots = slotsOf(master);
  const expSlots = slots.filter((s: any) => !/example-project/.test(s.experience));
  const cands: any[] = [];
  slots.forEach((slot: any, si: number) => {
    const exp = library.experiences.find((e: any) => e.id === slot.experience);
    if (!exp) return;
    const recent = expSlots.indexOf(slot);
    slot.min = recent >= 0 && recent < 2 ? Math.min(2, slot.count) : 1;
    slot.max = /example-project/.test(slot.experience) ? slot.count : slot.count + 2;
    for (const a of exp.achievements) {
      const vs = variants.filter((v: any) => v.experience === exp.id && v.achievement === a.id && !exclude.has(v.id));
      if (!vs.length) continue;
      cands.push({ slot: si, achievement: `${exp.id}/${a.id}`, short: a.id, vs: vs.map((v: any) => ({ v, themes: bulletThemes(v.text), ...scoreVariant(v, lanes, jt) })) });
    }
  });
  const W = { ...W0 } as Record<string, number>;
  const value = (c: any) => {
    // best wording for the posting given what the page already covers
    const opts = c.vs.map((x: any) => {
      const rel = x.themes.reduce((s: number, t: string) => s + (W[t] || 0), 0);
      const rankScore = x.rank ? (x.v.ranking.of + 1 - x.rank) / x.v.ranking.of : 0.2;
      return { ...x, rel: +rel.toFixed(3), value: 3 * rel + 0.8 * rankScore + 0.25 * Math.min(1.5, x.hits.length / 3) };
    }).sort((p: any, q: any) => q.value - p.value);
    const best = shorter.has(c.short) ? opts.filter((o: any) => o.value >= opts[0].value - 0.6).sort((p: any, q: any) => p.words - q.words)[0] : opts[0];
    return { ...best, alternatives: opts.length - 1 };
  };
  const total = Math.max(slots.length, slots.reduce((n: number, s: any) => n + s.count, 0) - budgetCut);
  const taken = new Map<number, any[]>(slots.map((_: any, i: number) => [i, []]));
  const pool = new Set(cands);
  let order = 0;
  const take = (c: any) => {
    const v = value(c); pool.delete(c);
    taken.get(c.slot)!.push({ achievement: c.achievement, ...v, picked: ++order });
    for (const t of v.themes) if (W[t] != null) W[t] = Math.max(W0[t] * 0.3, W[t] * 0.7);
  };
  // every place beyond an employer's minimum is competed for on relevance: each additional bullet from the
  // same employer costs a little more, and going past the master's count needs real relevance
  const extra = (c: any) => Math.max(0, taken.get(c.slot)!.length + 1 - (slots[c.slot].min || 1));
  const over = (c: any) => taken.get(c.slot)!.length + 1 > slots[c.slot].count;
  const best = (pred: (c: any) => boolean) => [...pool].filter(pred).map(c => { const v = value(c); return { c, v: v.value - 0.08 * extra(c), ok: !over(c) || v.rel > 0.2 }; }).filter(x => x.ok).sort((p, q) => q.v - p.v)[0]?.c;
  // minimums first (most valuable slot first), then the rest of the budget by marginal value
  let guard = 0;
  while (guard++ < 100) {
    const need = slots.map((s: any, i: number) => ({ s, i })).filter(({ s, i }) => taken.get(i)!.length < (s.min || 1) && [...pool].some(c => c.slot === i));
    if (!need.length) break;
    const c = best(c => need.some(n => n.i === c.slot)); if (!c) break; take(c);
  }
  while ([...taken.values()].flat().length < total) {
    const c = best(c => taken.get(c.slot)!.length < (slots[c.slot].max ?? slots[c.slot].count)); if (!c) break; take(c);
  }
  const out = slots.map((slot: any, i: number) => {
    const chosen = taken.get(i)!.sort((p: any, q: any) => q.rel - p.rel || q.value - p.value);
    const skipped = [...pool].filter(c => c.slot === i).map(c => { const v = value(c); return { achievement: c.achievement, best: v.v.id, score: +v.value.toFixed(2), themes: v.themes }; }).sort((p, q) => q.score - p.score);
    return { ...slot, count: chosen.length, chosen: chosen.map((c: any) => ({ ...c, score: c.value })), skipped };
  });
  return { lanes, themes, slots: out };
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
    const W = weightMap(adThemes(job));
    const themeFit = bulletThemes(text).reduce((s, t) => s + (W[t] || 0), 0);
    // a senior or lead posting needs a senior headline; a mid-level framing undersells it
    const seniorJob = /\b(senior|sr\.?|lead|staff|principal|head|manager)\b/i.test(job.normalized?.title || "");
    const seniorIntro = /\b(senior|lead|staff|principal)\b/i.test(c.headline) && /\bsenior\b/i.test(c.summary);
    const score = 2 * themeFit + 1 * laneFit + 0.6 * titleHits + 0.5 * hits + (d.kind === "master" ? 0.3 : 0) - (seniorJob && !seniorIntro ? 100 : 0); // slight preference for the master's wording; senior roles never get a mid-level intro
    if (!best || score > best.score) best = { doc: d.id, revision: d.head_revision, headline: c.headline, summary: c.summary, score: +score.toFixed(2), lanes: introLanes };
  }
  return best;
}

function applyChoice(master: Resume, plan: any, intro: any, job?: any): Resume {
  const c: Resume = structuredClone(master);
  c.headline = intro.headline; c.summary = intro.summary;
  if (job) plan.skills = reorderSkills(c, job);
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
  let plan, content, render, attempts = [], budgetCut = 0;
  for (let i = 0; i < 9; i++) {
    plan = chooseBullets(master, library, job, { exclude, shorter, budgetCut });
    content = applyChoice(master, plan, intro, job);
    render = await renderContent(content);
    attempts.push({ attempt: i + 1, pages: render.page_count, shorter: [...shorter], bullets: plan.slots.reduce((n: number, s: any) => n + s.chosen.length, 0) });
    if (render.one_page) break;
    // trim: first prefer shorter wordings for the longest chosen bullets, then drop the weakest bullet in the largest slot
    const chosen = plan.slots.flatMap((s: any) => s.chosen.map((c: any) => ({ ...c, slot: s }))).sort((a: any, b: any) => b.words - a.words);
    const next = chosen.find((c: any) => !shorter.has(c.achievement.split("/")[1]) && c.alternatives > 0);
    if (next && i < 4) { shorter.add(next.achievement.split("/")[1]); continue; }
    budgetCut++; // one bullet fewer on the page; the least valuable pick drops out
  }
  const lint = await lintContent(content);
  const generation = {
    mode: "library-assembly", engine: ENGINE, live_model_call: false, built_at: nowIso(), built_by: actorOf(actor),
    job: { id: job.id, description_sha256: job.description_sha256 }, job_lanes: lanes,
    themes: plan.themes, coverage: (() => { const cv = coverage(content, plan.themes); return { gaps: cv.gaps, themes: cv.themes.map((t: any) => ({ id: t.id, weight: t.weight, status: t.status, covered_by: t.covered_by })) }; })(),
    skills_reordered: plan.skills,
    intro: { from: intro.revision, score: intro.score },
    choices: plan.slots.map((s: any) => ({ slot: s.label, bullets: s.chosen.map((c: any) => ({ variant: c.v.id, status: c.v.status, rank: c.rank, band: c.band, fit: c.fit_lanes, themes: c.themes, relevance: c.rel, matched_terms: c.hits, score: +c.score.toFixed(2) })), not_used: s.skipped })),
    proposed_variants_used: plan.slots.flatMap((s: any) => s.chosen.filter((c: any) => c.v.status === "proposed").map((c: any) => c.v.id)),
    one_page: render.one_page, page_attempts: attempts, lint: lint.map((i: any) => ({ rule: i.rule, severity: i.severity, key: i.key, message: i.message })),
    review: "Assembled from evidence-backed library wordings; review before use. Nothing was invented or sent anywhere.",
    note: "Assembled from library bullets by the posting's requirement themes (coverage first, then reviewed rank). No model call.",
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

/** Live fit report: the posting's themes, what a résumé ref covers (per bullet) and every variant's relevance. */
export async function fitReport(jobId: string, ref?: string) {
  const job = await getJob(jobId);
  const themes = adThemes(job);
  const W = weightMap(themes);
  const content = ref ? (await resolveRef(ref)).content : null;
  const lib = await listLibrary();
  const variants = Object.fromEntries(lib.variants.filter((v: any) => v.status !== "retired").map((v: any) => [v.id, { themes: bulletThemes(v.text).filter(t => W[t]), relevance: +relevance(v.text, W).toFixed(3) }]));
  return { job: jobId, ref: ref || null, themes, coverage: content ? coverage(content, themes) : null, variants };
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
