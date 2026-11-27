// Normalisation for jobs added after the 2026-11-26 report. Imported report jobs keep the
// dashboard's own normalised index values verbatim (see importers), so filters match exactly.

export const LEVELS = ["Senior", "Staff", "Principal", "Lead", "Manager / Director", "Mid-level", "Junior", "Graduate / Entry", "Distinguished", "Unspecified"];
export const BOARD_PREFIX = { SEEK: "seek", LinkedIn: "linkedin", Indeed: "indeed" };

export function boardName(b) {
  const s = String(b || "").toLowerCase();
  if (s.includes("seek")) return "SEEK";
  if (s.includes("linkedin")) return "LinkedIn";
  if (s.includes("indeed")) return "Indeed";
  return b ? String(b) : "Other";
}

function regions(loc, work) {
  const s = String(loc || "").toLowerCase();
  const out = [];
  if (/sydney|nsw|parramatta|north ryde|macquarie park/.test(s)) out.push("Sydney");
  if (/brisbane|qld|queensland/.test(s)) out.push("Brisbane");
  if (/melbourne|vic\b|victoria|hawthorn|docklands/.test(s)) out.push("Melbourne");
  if (!out.length && (/^australia\b|australia-wide|anywhere in australia|remote au|remote,? australia|\(remote\)/.test(s) || /remote/.test(String(work).toLowerCase()) && /australia/.test(s))) out.push("Australia-wide");
  if (!out.length) out.push("Other / unspecified");
  return out;
}

function types(emp, text) {
  const s = (String(emp || "") + " " + String(text || "").slice(0, 400)).toLowerCase();
  const out = [];
  if (/contract|temp|fixed[- ]term|daily rate|per day/.test(s)) out.push("Contract");
  if (/full[- ]?time/.test(s)) out.push("Full-time");
  if (/permanent/.test(s)) out.push("Permanent");
  if (/part[- ]?time/.test(s)) out.push("Part-time");
  if (/casual/.test(s)) out.push("Casual");
  return out.length ? out : ["Unspecified"];
}

function work(arr, desc) {
  const s = String(arr || "").toLowerCase();
  const d = String(desc || "").toLowerCase();
  let w = "Unclear";
  if (/fully[_ ]remote|^remote/.test(s)) w = "Remote";
  else if (/hybrid/.test(s)) w = "Hybrid";
  else if (/on[- ]?site|office/.test(s)) w = "On-site";
  else if (/remote/.test(s)) w = "Remote option";
  let policy = "";
  if (/remote[- ]first/.test(d) || /remote[- ]first/.test(s)) policy = "Remote-first";
  else if (/fully[ _-]remote/.test(d + " " + s)) policy = "Fully remote";
  return { work: w, remotePolicy: policy };
}

function levels(title, hint) {
  const t = (String(title || "") + " " + String(hint || "")).toLowerCase();
  const out = [];
  if (/\bsenior\b|\bsnr\b|\bsr\.?\b/.test(t)) out.push("Senior");
  if (/\bstaff\b/.test(t)) out.push("Staff");
  if (/\bprincipal\b/.test(t)) out.push("Principal");
  if (/\blead\b/.test(t)) out.push("Lead");
  if (/\bmanager\b|\bdirector\b|\bhead of\b/.test(t)) out.push("Manager / Director");
  if (/\bmid\b|intermediate/.test(t)) out.push("Mid-level");
  if (/\bjunior\b/.test(t)) out.push("Junior");
  if (/graduate|entry|intern/.test(t)) out.push("Graduate / Entry");
  if (/distinguished/.test(t)) out.push("Distinguished");
  return out.length ? out : ["Unspecified"];
}

/** Parse advertised pay text. Never invents a figure: unclear text → "Check pay"; none → "Missing". */
export function parsePay(raw) {
  const text = String(raw ?? "").trim();
  if (!text || text === "None") return { state: "Missing", raw: "" };
  const s = text.toLowerCase();
  const nums = [...text.matchAll(/(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s?([kK](?![a-z]))?/g)]
    .map(m => ({ v: parseFloat(m[1].replace(/,/g, "")), k: Boolean(m[2]), at: m.index }))
    .filter(x => x.v >= 20 || x.k);
  if (/wellbeing|home[- ]office|allowance|stipend|reimburse/.test(s) && !/salary|rate|per (day|hour|annum)|package|base|\d\s?k/.test(s)) return { state: "Missing", raw: "", note: "Only benefit amounts are stated." };
  if (!nums.length) return { state: "Check pay", raw: text, basis: "", note: "No amount could be read." };
  let [a, b] = nums;
  // "150 - 200K" / "90-200K": a trailing k applies to the whole range
  if (b && b.k && !a.k && a.v < 1000 && b.at - a.at < 12) a = { ...a, k: true };
  const vals = [a, b].filter(Boolean).map(x => (x.k ? x.v * 1000 : x.v));
  // ignore a second number that is clearly something else (e.g. "$800 per day ... 38 hours")
  const pair = vals.length === 2 && vals[1] >= vals[0] * 0.5 && vals[1] <= vals[0] * 6 && b.at - a.at < 25 ? vals : [vals[0]];
  const low = Math.min(...pair), high = Math.max(...pair);
  let basis = /per hour|\/hr\b|\/hour|\d\s*ph\b|\bp\/h\b|an hour|hourly/.test(s) ? "Hourly"
    : /per day|\/day|\bp\/d\b|\bp\.d\.?|\bpd\b|daily|a day/.test(s) ? "Daily"
    : /per annum|a year|\/yr|annual|\bp\.?a\.?\b|salary|package|base/.test(s) || a.k ? "Annual" : "";
  if (!basis) basis = low >= 20000 ? "Annual" : low >= 300 && low <= 3000 ? "Daily" : low >= 40 && low < 300 ? "Hourly" : "";
  if (!basis) return { state: "Check pay", raw: text, basis: "", note: "Pay period unclear." };
  if ((basis === "Annual" && low < 20000) || (basis === "Hourly" && low > 1000) || (basis === "Daily" && (low < 100 || low > 5000)))
    return { state: "Check pay", raw: text, basis, note: "Amount and period disagree." };
  if (basis === "Annual" && high > 600000) return { state: "Check pay", raw: text, basis, note: "Unusually high annual figure; confirm before ranking." };
  const bound = /up to|upto|max(imum)?\b/.test(s) ? "up to" : /\bfrom\b|starting at|minimum|lowest end/.test(s) && pair.length === 1 ? "from" : "";
  const mult = basis === "Daily" ? 220 : basis === "Hourly" ? 38 * 52 : 1;
  const mid = (low + high) / 2;
  return { state: "Ranked", raw: text, basis, low, high, mid, annual: mid * mult, annual_low: low * mult, annual_high: high * mult, bound, note: "" };
}

export function normalizeNewJob(raw, { board, round = "Agent import" }: any = {}) {
  const b = boardName(board || raw.board || raw.source_board);
  const desc = raw.description || "";
  const { work: w, remotePolicy } = work(raw.work_arrangement || raw.workplace || "", desc + " " + (raw.location || ""));
  const roleText = (raw.title || "") + " " + desc.slice(0, 2000);
  const role = /forward[- ]deployed/i.test(raw.title || "") ? "FDE" : /forward[- ]deployed|solutions engineer|customer engineer/i.test(roleText) ? "FDE-related" : "";
  return {
    board: b, title: raw.title || "(untitled)", employer: raw.employer || raw.company || "", location: raw.location || "",
    regions: regions(raw.location, raw.work_arrangement), work: w, remotePolicy,
    types: types(raw.employment_type, desc), tags: Array.isArray(raw.tags) ? raw.tags : [],
    training: "", vendor: false, round, payEvidence: "", levels: levels(raw.title, raw.level), role,
    pay: parsePay(raw.salary), url: raw.url || "", posted: raw.posted || raw.posted_display || raw.posted_age || "",
  };
}
