// Filter/sort/view parity probe. Runs unchanged in the original dashboard (job-search.html) and in the workbench.
// Returns, per combination: result count, hash of the posting ids in order, hash of the pay text, hash of the chart.
export const COMBOS = [
  {}, { "job-work": "remote", "job-sort": "floor" }, { "job-work": "Remote-first" }, { levels: ["Staff", "Principal"], "job-role": "exclude-fde" },
  { "job-training": "skip", "job-evidence": "employer" }, { "job-basis": "Daily" }, { "job-contract-reduction": "0", "job-type": "Contract" },
  { "job-query": "python", "job-region": "Brisbane" }, { "job-round": "Lead / Staff follow-up", "job-sort": "floor" }, { "job-sort": "title", "job-board": "LinkedIn" },
  { "job-training": "strict", "job-role": "fde-all" }, { "job-evidence": "Market benchmark only", "job-basis": "Missing" }, { "job-basis": "Hourly", "job-sort": "floor" },
  { "job-training": "vendor" }, { "job-role": "exclude-related", "job-work": "Fully remote" }, { view: "hidden" }, { view: "shortlist" },
  { view: "unreviewed" }, { view: "stretch" }, { view: "unreviewed", "job-work": "remote", "job-sort": "floor" },
  { "job-board": "Open web" }, { "job-region": "International search", "job-sort": "floor" }, { "job-web-geo": "Australia or global" }, { "job-web-geo": "Worth asking", "job-web-date": "Date unverified" },
  { "job-web-date": "Verified in window", "job-sort": "title" }, { "job-round": "Worldwide web search", "job-basis": "Ranked" }, { "job-evidence": "Exact listing pay found" },
  { "job-basis": "Annual", "job-contract-reduction": "45" }, { "job-basis": "Check pay" },
];
export async function probe() {
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const ours = !!document.querySelector("#tabs");
  const $ = (s) => document.querySelector(s);
  const ids = () => ours ? [...document.querySelectorAll("#job-list [data-job]")].map(e => e.dataset.job) : [...document.querySelectorAll("#job-list [data-job-action=shortlist]")].map(e => e.dataset.jobId);
  const pays = () => [...document.querySelectorAll("#job-list .job-pay strong")].map(e => e.textContent);
  const h = (t) => { let x = 5381; for (const ch of t) x = ((x * 33) ^ ch.charCodeAt(0)) >>> 0; return x.toString(36); };
  const out = [];
  for (const c of COMBOS) {
    for (const id of ["job-query", "job-region", "job-type", "job-work", "job-role", "job-basis", "job-board", "job-round", "job-training", "job-evidence", "job-web-geo", "job-web-date"]) if ($("#" + id)) $("#" + id).value = "";
    if (ours && $("#job-status")) $("#job-status").value = "";
    $("#job-sort").value = "annual"; $("#job-contract-reduction").value = "30";
    document.querySelectorAll(ours ? "#job-level-options input" : "#job-level input").forEach(i => (i.checked = false));
    for (const [k, v] of Object.entries(c)) { if (k === "levels") v.forEach(l => document.querySelector(`${ours ? "#job-level-options" : "#job-level"} input[value="${l}"]`).checked = true); else if (k !== "view") $("#" + k).value = v; }
    document.querySelector(`[data-job-view="${c.view || "browse"}"]`).click(); await wait(80);
    $("#job-query").dispatchEvent(new Event("input", { bubbles: true })); await wait(80);
    while (!$("#job-previous").disabled) { $("#job-previous").click(); await wait(40); }
    const all = [], allPay = [];
    for (;;) { all.push(...ids()); allPay.push(...pays()); if ($("#job-next").disabled) break; $("#job-next").click(); await wait(60); }
    out.push([all.length, h(all.join()), h(allPay.join("|")), h($("#job-chart").innerText.replace(/\s+/g, " "))].join(" "));
  }
  out.push([...document.querySelectorAll("[data-job-view]")].map(b => b.textContent).join(","));
  return out;
}
