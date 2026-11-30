// Requirement themes: what a posting asks for, and which résumé bullets answer it.
// Used by library assembly (lib/tailor.ts), the cover-letter generator and the UI's coverage strip.
import { profile } from "./store.ts";
// Deterministic and explainable: every theme has visible patterns, weights come from how often and
// where (title vs body) the posting mentions it. No model is called.

export type Theme = { id: string; short?: string; label: string; phrase: string; ad: RegExp; b: RegExp; generic?: boolean };

export const THEMES: Theme[] = [
  { id: "agents", short: "agentic systems", label: "Agentic & multi-agent systems", phrase: "agentic systems and multi-agent workflows",
    ad: /\b(agents?|agentic|multi-agent|autonomous)\b/gi, b: /\b(agents?|agentic|agent harness\w*|sandbox|mcp)\b/i },
  { id: "llm", short: "LLM orchestration", label: "LLMs, orchestration & tool calling", phrase: "LLM orchestration and tool calling",
    ad: /\b(llms?|orchestrat\w*|tool[- ]calling|function[- ]calling|structured outputs?|prompt\w*|genai|generative ai|openai|anthropic|gpt\w*|foundation models?|ai models?|language models?)\b/gi,
    b: /\b(genai|generative ai|ocr|structured (outputs?|data|records|cargo)|extract\w*|tool calls?|tool arguments?|arguments agents|tools for ai agents|prompts?|models?|llms?|agent harness\w*|mcp|retrieval-augmented|llm judging|extraction)\b/i },
  { id: "evals", short: "evaluation", label: "Evaluation & testing", phrase: "evaluation and testing",
    ad: /\b(evals?|evaluations?|benchmark\w*|testing|test suites?|quality assurance|accuracy)\b/gi,
    b: /\b(eval\w*|benchmark\w*|test set|llm judging|judg\w*|playwright|tool arguments?)\b|\b(tests?|tested|scoring|check\w*)\b[^.]{0,80}\b(agents?|models?|tools?|prompts?|workflows?|real cases|production cases)\b/i },
  { id: "observability", short: "observability", label: "Observability & tracing", phrase: "observability",
    ad: /\b(observability|monitoring|tracing|logging|telemetry|instrumentation)\b/gi,
    b: /\b(logging|trac(e|ed|eable|ing)|instrument(ed|ation)?|telemetry|profil\w*)\b/i },
  { id: "reliability", short: "reliability safeguards", label: "Reliability & safeguards", phrase: "reliability safeguards",
    ad: /\b(reliab\w*|safeguards?|guardrails?|incidents?|resilien\w*|uptime|secure|security|governance|compliance|error handling)\b/gi,
    b: /\b(reliab\w*|verification|permissions?|access controls?|security|failover|checkpoints?|idempoten\w*|exception handling|error handling|recover\w*|stack traces|incidents?)\b/i },
  { id: "integrations", short: "APIs and integrations", generic: true, label: "Backend services, APIs & integrations", phrase: "backend services, APIs and enterprise integrations",
    ad: /\b(apis?|integrations?|enterprise|back[- ]?end|microservices?|rest(ful)?|graphql|services)\b/gi, b: /\b(apis?|integrations?|gateway|crm|services|endpoints|wrappers|spring)\b/i },
  { id: "rag", short: "retrieval", label: "Retrieval & knowledge (RAG)", phrase: "retrieval-augmented systems",
    ad: /\b(rag|retrieval|vector|embeddings?|knowledge bases?|semantic search)\b/gi, b: /\b(retrieval\w*|chatbot)\b/i },
  { id: "delivery", short: "customer delivery", generic: true, label: "Customer discovery to production", phrase: "taking work from customer discovery to production",
    ad: /\b(customers?|discovery|stakeholders?|clients?|end[- ]to[- ]end|production|ship\w*|deliver\w*|outcomes?)\b/gi,
    b: /\b(customers?|customer meetings|scoping|requirements|delivered|managers could|staff)\b/i },
  { id: "leadership", short: "technical leadership", generic: true, label: "Technical leadership", phrase: "technical leadership",
    ad: /\b(lead|leads|leading|leadership|mentor\w*|tech(nical)? lead|principal|staff|architect\w*|ownership|own the)\b/gi, b: /(?<![-\w])(led|leading|mentor\w*|coach\w*|aligned (six|two|three|engineers)|architect\w*)\b/i },
  { id: "platform", short: "cloud platforms", generic: true, label: "Cloud & platform", phrase: "cloud and platform engineering",
    ad: /\b(kubernetes|k8s|terraform|infrastructure|ci\/cd|devops|cloud|aws|gcp|azure|docker)\b/gi, b: /\b(ci|kafka|provision\w*|openshift|jenkins|infrastructure|nix|docker|regions)\b/i },
  { id: "streaming", short: "event streaming", label: "Event streaming & data", phrase: "event streaming and data pipelines",
    ad: /\b(kafka|streaming|event[- ]driven|data pipelines?|etl|real[- ]time)\b/gi, b: /\b(kafka|events?|streams?|sqs|protobuf)\b/i },
  { id: "devtools", short: "developer tooling", generic: true, label: "Developer tooling & productivity", phrase: "developer tooling",
    ad: /\b(developer (experience|productivity|tools?|platform)|tooling|internal tools|dx)\b/gi, b: /\b(tools?|developers?|ci|environments?|builds?)\b/i },
  { id: "python", short: "Python", label: "Python", phrase: "Python", ad: /\bpython\b/gi, b: /\bpython\b/i },
  { id: "java", short: "Java and Kotlin", label: "Java / Kotlin / Spring", phrase: "Java and Kotlin services", ad: /\b(java|kotlin|spring( boot)?|jvm)\b/gi, b: /\b(java|kotlin|spring)\b/i },
  { id: "typescript", short: "TypeScript", label: "TypeScript / Node.js", phrase: "TypeScript and Node.js", ad: /\b(typescript|node\.?js|react|next\.?js)\b/gi, b: /\b(typescript|node\.?js|react|next\.?js)\b/i },
  { id: "product", short: "product work", generic: true, label: "Product & users", phrase: "product work with real users",
    ad: /\b(product|end users?|user experience|ux)\b/gi, b: /\b(product|users?|staff|managers)\b/i },
];
const BY_ID = new Map(THEMES.map(t => [t.id, t]));
export const themeLabel = (id: string) => BY_ID.get(id)?.label || id;

const flat = (v: any): string => (v == null ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.map(flat).join(" ") : typeof v === "object" ? Object.values(v).map(flat).join(" ") : String(v));
const norm = (s: string) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
/** The posting's text, with structured excerpts appended only when the description doesn't already contain them. */
export const jobText = (job: any) => {
  const body = String(job.description || ""); const nb = norm(body);
  const extra = [job.raw?.requirements, job.raw?.responsibilities, job.raw?.preferred_qualifications].flatMap((v: any) => Array.isArray(v) ? v : v ? [v] : [])
    .map(flat).filter(x => x && !nb.includes(norm(x)));
  return [body, ...extra].join("\n");
};

/** Weighted themes for a posting: log-scaled mention counts, title mentions count triple. Max weight is 1. */
export function adThemes(job: any) {
  const title = job.normalized?.title || job.title || "";
  const body = jobText(job);
  const raw: any[] = [];
  for (const t of THEMES) {
    const m = body.match(t.ad) || [];
    const tm = title.match(new RegExp(t.ad.source, "gi")) || [];
    const count = m.length + tm.length;
    if (!count) continue;
    // generic engineering themes (delivery, leadership, APIs...) appear in almost every ad and match many
    // bullets, so they weigh less than the posting's specific technical themes
    const w = (Math.log2(1 + m.length) + 2.5 * Math.min(1, tm.length)) * (t.generic ? 0.6 : 1);
    raw.push({ id: t.id, label: t.label, phrase: t.phrase, short: t.short || t.phrase, count, in_title: tm.length > 0, terms: [...new Set([...m, ...tm].map(x => x.toLowerCase()))].slice(0, 8), w });
  }
  const max = Math.max(1e-9, ...raw.map(x => x.w));
  return raw.map(x => ({ ...x, weight: +(x.w / max).toFixed(3) })).map(({ w, ...x }) => x).sort((a, b) => b.weight - a.weight);
}
/** Extra per-theme words from the profile (e.g. names of the owner's own systems), as word-boundary regexes. */
const extraCache = new Map<string, RegExp | null>();
const extra = (id: string) => {
  const terms = profile().themeTerms?.[id] || [];
  const key = id + "|" + terms.join("|");
  if (!extraCache.has(key)) extraCache.set(key, terms.length ? new RegExp(`\\b(${terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "i") : null);
  return extraCache.get(key);
};
export const bulletThemes = (text: string) => THEMES.filter(t => t.b.test(text) || extra(t.id)?.test(text)).map(t => t.id);
/** Language/stack themes named on an entry's italic stack line, e.g. "(Python, Django, OpenShift, AWS)". */
export const STACK_THEMES = ["python", "java", "typescript"];
export const stackThemes = (entryDescription: string) => STACK_THEMES.filter(id => BY_ID.get(id)!.b.test(String(entryDescription || "")));

/** Relevance of one wording to the posting's weighted themes (0..~3). */
export function relevance(text: string, weights: Record<string, number>) {
  return bulletThemes(text).reduce((s, id) => s + (weights[id] || 0), 0);
}
export const weightMap = (themes: any[]) => Object.fromEntries(themes.map(t => [t.id, t.weight]));

/** Which of the posting's themes a résumé covers, by which bullets, and what is missing. */
export function coverage(content: any, themes: any[]) {
  const bullets: Record<string, string[]> = {};
  for (const s of content.sections || []) for (const e of s.entries || []) {
    const stack = stackThemes(e.description);
    for (const b of [...(e.bullets || []), ...(e.roles || []).flatMap((r: any) => r.bullets || [])]) bullets[b.id] = [...new Set([...bulletThemes(b.text), ...stack])];
  }
  const skills = (content.sections || []).filter((s: any) => s.kind === "skills").flatMap((s: any) => s.rows || []).map((r: any) => r.text).join(" ");
  const cov = themes.map(t => {
    const by = Object.entries(bullets).filter(([, ts]) => ts.includes(t.id)).map(([id]) => id);
    const inSkills = BY_ID.get(t.id)!.b.test(skills) || new RegExp(BY_ID.get(t.id)!.ad.source, "i").test(skills);
    return { ...t, covered_by: by, in_skills: inSkills, status: by.length ? "covered" : inSkills ? "skills-only" : "gap" };
  });
  return { themes: cov, bullets, gaps: cov.filter(t => t.status !== "covered" && t.weight >= 0.4).map(t => t.id) };
}

/** Put skills the posting mentions first within each row (reordering only; no skill is added or removed). */
export function reorderSkills(content: any, job: any) {
  const text = (jobText(job) + " " + (job.normalized?.title || "")).toLowerCase();
  const mentioned = (item: string) => { const k = item.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); return k && new RegExp(`(^|[^a-z0-9])${k}([^a-z0-9]|$)`).test(text); };
  const changes: any[] = [];
  for (const s of content.sections || []) if (s.kind === "skills") for (const r of s.rows || []) {
    const items = String(r.text).split(/,\s*/);
    const hit = items.filter(mentioned), rest = items.filter(i => !mentioned(i));
    const next = [...hit, ...rest].join(", ");
    if (next !== r.text) { changes.push({ row: r.id, moved_first: hit }); r.text = next; }
  }
  return changes;
}
