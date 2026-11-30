// In-page UI smoke test. Served only when the server runs with WORKBENCH_TEST=1, against an isolated data dir.
// It clicks through every control of the workbench UI and checks the resulting files through the API.
// Usage (in the page): const m = await import("/__test/ui-smoke.js"); await m.run();
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const api = async (method, url, body, actor = "ui-test") => {
  const r = await fetch(url, { method, headers: { "content-type": "application/json", "x-actor": actor }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json(); if (!j.ok) { const e = new Error(j.error.message); e.code = j.error.code; throw e; } return j.result;
};
async function until(fn, ms = 8000, label = "condition") {
  const t = Date.now();
  for (;;) { let v; try { v = await fn(); } catch {} if (v) return v; if (Date.now() - t > ms) throw new Error("Timed out waiting for " + label); await wait(50); }
}
const click = (el) => { if (!el) throw new Error("element missing"); el.click(); };
async function clickSel(sel, root = document) { const el = await until(() => $(sel, root), 6000, sel); el.click(); return el; }
/** Answer the next in-page ask() dialog. */
async function answer(values = {}, ok = true) {
  const dlg = await until(() => ($("#ask").open ? $("#ask") : null), 6000, "dialog");
  for (const [k, v] of Object.entries(values)) {
    const el = dlg.querySelector(`[name="${k}"]`); if (!el) throw new Error("dialog field " + k + " missing");
    if (el.type === "checkbox") el.checked = Boolean(v);
    else if (el.type === "file") { const dt = new DataTransfer(); dt.items.add(v); el.files = dt.files; }
    else el.value = v;
  }
  click(dlg.querySelector(ok ? "[data-ask=ok]" : "[data-ask=cancel]"));
  await until(() => !$("#ask").open, 3000, "dialog close");
}
const closeModal = async () => { if ($("#modal").open) { $("#modal").close(); await wait(50); } };
const tab = async (name) => { click($(`#tabs [data-tab="${name}"]`)); await wait(120); };
const S = () => window.__wb.S, UI = () => window.__wb.UI;

export async function run(only) {
  const results = [];
  const step = async (name, fn) => {
    if (only && !name.startsWith(only)) return;
    const t = Date.now();
    try { const info = await fn(); results.push({ name, ok: true, ms: Date.now() - t, info }); }
    catch (e) { results.push({ name, ok: false, ms: Date.now() - t, error: String(e.message || e) }); }
    await closeModal(); if ($("#ask").open) $("#ask").close();
  };
  await until(() => S().jobs.size > 500, 15000, "bootstrap");
  if (only) UI().libFilter = { q: "", lane: "", status: "" };
  // reset any filter values the browser restored from a previous visit
  for (const el of $$("#job-form input, #job-form select")) { if (el.type === "checkbox") el.checked = false; else if (el.id === "job-contract-reduction") continue; else el.value = el.tagName === "SELECT" ? el.options[0].value : ""; }
  $("#job-form").dispatchEvent(new Event("input", { bubbles: true }));

  // ---------------- jobs ----------------
  let jobId;
  await step("jobs: list renders 50 rows per page, counts views", async () => {
    await tab("jobs");
    await until(() => $$("#job-list [data-job]").length === 50, 5000, "50 rows");
    const views = $$("[data-job-view]").map(b => b.textContent);
    if (!views.some(v => v.startsWith("Unreviewed")) || !views.some(v => v.startsWith("Stretch"))) throw new Error("views missing");
    return views;
  });
  await step("jobs: opening a row writes nothing", async () => {
    const before = (await api("GET", "/api/health")).seq;
    const row = $("#job-list [data-job]"); jobId = row.dataset.job;
    click($(".job-company", row));
    await until(() => $(`[data-detail="${CSS.escape(jobId)}"] .desc`), 8000, "detail");
    await wait(400);
    const after = (await api("GET", "/api/health")).seq;
    const res = await api("GET", `/api/jobs/${jobId}/resume`);
    if (after !== before) throw new Error(`seq changed ${before}→${after}`);
    if (!res.implicit || res.doc !== "master") throw new Error("not master by reference");
    return { jobId };
  });
  const row = () => $(`#job-list [data-job="${CSS.escape(jobId)}"]`);
  await step("jobs: shortlist, stretch, hide and restore", async () => {
    click($('[data-act="shortlist"]', row())); await until(async () => (await api("GET", `/api/jobs/${jobId}`)).state.shortlisted, 4000, "shortlisted");
    click($('[data-act="stretch"]', row())); await until(async () => (await api("GET", `/api/jobs/${jobId}`)).state.stretch, 4000, "stretch");
    click($('[data-act="hide"]', row())); await until(async () => (await api("GET", `/api/jobs/${jobId}`)).state.hidden, 4000, "hidden");
    click($('[data-job-view="hidden"]')); await until(() => row(), 4000, "row in hidden view");
    click($('[data-act="hide"]', row())); await until(async () => !(await api("GET", `/api/jobs/${jobId}`)).state.hidden, 4000, "restored");
    click($('[data-job-view="browse"]')); await wait(150);
    // bring the job onto the current page by searching for it
    $("#job-query").value = jobId; $("#job-query").dispatchEvent(new Event("input", { bubbles: true })); await wait(150);
    if (!row()) throw new Error("row not visible after restore");
    if (!row().querySelector(".job-detail")) click($(".job-company", row()));
    await until(() => $(".desc", row()), 6000, "detail again");
  });
  await step("jobs: status select", async () => {
    const sel = $(`[data-job-status="${CSS.escape(jobId)}"]`, row()); sel.value = "interested"; sel.dispatchEvent(new Event("change", { bubbles: true }));
    await until(async () => (await api("GET", `/api/jobs/${jobId}`)).state.status === "interested", 4000, "status");
  });
  await step("notes: add, reply, edit, resolve", async () => {
    const ta = $("[data-note-draft]", row()); ta.value = "UI note"; ta.dispatchEvent(new Event("input", { bubbles: true }));
    click($("[data-note-add]", row()));
    const n = await until(async () => (await api("GET", `/api/bootstrap`)).notes.find(x => x.target.id === jobId && x.body === "UI note"), 4000, "note");
    await until(() => $(`[data-note-reply="${n.id}"]`, row()), 4000, "reply button");
    click($(`[data-note-reply="${n.id}"]`, row())); await answer({ body: "UI reply" });
    await until(async () => (await api("GET", "/api/bootstrap")).notes.find(x => x.parent === n.id && x.body === "UI reply"), 4000, "reply");
    click(await until(() => $(`[data-note-edit="${n.id}"]`, row()), 4000, "edit btn")); await answer({ body: "UI note (edited)" });
    await until(async () => (await api("GET", "/api/bootstrap")).notes.find(x => x.id === n.id && x.body === "UI note (edited)" && x.edits?.length === 1), 4000, "edited");
    click(await until(() => $(`[data-note-resolve="${n.id}"]`, row()), 4000, "resolve btn"));
    await until(async () => (await api("GET", "/api/bootstrap")).notes.find(x => x.id === n.id && x.resolved), 4000, "resolved");
  });
  await step("lists: import dialog (paste, merge) and export button", async () => {
    click($("#job-import-open"));
    const id = [...S().jobs.keys()].find(id => !S().jobState.get(id)?.shortlisted && id !== jobId);
    $("#import-text").value = JSON.stringify({ shortlist: [id], hidden: [] }); $("#import-mode").value = "merge";
    click($("#import-go"));
    await until(async () => (await api("GET", `/api/jobs/${encodeURIComponent(id)}`)).state.shortlisted, 4000, "imported shortlist");
    click($("#job-export")); await wait(200);
  });
  await step("jobs: batch import dialog (file)", async () => {
    click($("#job-batch-open"));
    const file = new File([JSON.stringify({ board: "SEEK", jobs: [{ listing_id: "ui-test-1", title: "UI Test Engineer", employer: "Test Co", location: "Brisbane QLD", url: "https://example.invalid/1", salary: "$150k - $170k + super", description: "Python and AWS" }] })], "jobs.json", { type: "application/json" });
    await answer({ file, round: "UI test" });
    await until(() => $("#modal").open && /Imported 1 posting/.test($("#modal").textContent), 6000, "result modal");
    const j = await api("GET", "/api/jobs/seek-ui-test-1");
    if (j.normalized.pay.annual !== 160000) throw new Error("pay " + JSON.stringify(j.normalized.pay));
    await until(() => S().jobs.has("seek-ui-test-1"), 4000, "live list");
  });
  await step("jobs: assign saved résumé, clear", async () => {
    const sel = $(`[data-assign-select="${CSS.escape(jobId)}"]`, row());
    sel.value = [...sel.options].find(o => o.value.startsWith("saved-")).value;
    click($(`[data-assign="${CSS.escape(jobId)}"]`, row()));
    await until(async () => (await api("GET", `/api/jobs/${jobId}/resume`)).doc.startsWith("saved-"), 4000, "assigned");
    click(await until(() => $(`[data-unassign="${CSS.escape(jobId)}"]`, row()), 4000, "clear btn"));
    await until(async () => (await api("GET", `/api/jobs/${jobId}/resume`)).implicit, 4000, "cleared");
  });
  let draftId;
  await step("jobs: start draft (assigns), second draft keeps assignment", async () => {
    await until(() => $(`[data-start-draft="${CSS.escape(jobId)}"]`, row()), 4000, "start btn");
    click($(`[data-start-draft="${CSS.escape(jobId)}"]`, row()));
    await until(() => UI().tab === "resumes" && UI().doc.startsWith("draft-"), 6000, "editor open");
    draftId = UI().doc;
    if ((await api("GET", `/api/jobs/${jobId}/resume`)).doc !== draftId) throw new Error("first draft not assigned");
    await tab("jobs"); await wait(200);
    if (!row().querySelector(".job-detail")) click($(".job-company", row()));
    click(await until(() => $(`[data-start-draft="${CSS.escape(jobId)}"]`, row()), 6000, "start btn 2"));
    await answer({ assign: "none" });
    await until(() => UI().tab === "resumes" && UI().doc !== draftId, 6000, "second editor");
    const second = UI().doc;
    if ((await api("GET", `/api/jobs/${jobId}/resume`)).doc !== draftId) throw new Error("assignment was replaced");
    const d2 = await api("GET", "/api/docs/" + second);
    await api("POST", `/api/docs/${second}/meta`, { status: "archived", expectRev: d2.rev });
    window.__wb.UI.doc = draftId; await tab("resumes");
    return { draftId, second };
  });
  const doc = () => S().docs.get(draftId);
  await step("editor: headline autosave", async () => {
    await until(() => $('[data-field="top|headline"]'), 4000, "headline field");
    const el = $('[data-field="top|headline"]'); el.focus(); el.value = "UI Test Headline"; el.dispatchEvent(new Event("input", { bubbles: true }));
    await until(async () => (await api("GET", "/api/docs/" + draftId)).working.content.headline === "UI Test Headline", 6000, "saved");
  });
  await step("editor: move bullet, move entry, add and delete bullet", async () => {
    const first = () => doc().working.content.sections[0].entries[0].bullets.map(b => b.id);
    const before = first();
    click($(`[data-move="${CSS.escape(before[0])}"][data-delta="1"]`));
    await until(() => first()[1] === before[0], 4000, "moved bullet");
    const entries = () => doc().working.content.sections[0].entries.map(e => e.id);
    const e0 = entries();
    click($(`[data-move-entry="${CSS.escape(e0[0])}"][data-delta="1"]`)); await until(() => entries()[1] === e0[0], 4000, "moved entry");
    click($(`[data-move-entry="${CSS.escape(e0[0])}"][data-delta="-1"]`)); await until(() => entries()[0] === e0[0], 4000, "moved back");
    click($(`[data-add-bullet="${CSS.escape(e0[0])}"]`));
    const added = await until(() => first().find(id => !before.includes(id)), 4000, "added bullet");
    click(await until(() => $(`[data-del="${CSS.escape(added)}"]`), 4000, "del btn")); await answer({});
    await until(() => !first().includes(added), 4000, "deleted");
  });
  await step("editor: library swap preview + apply", async () => {
    const b = doc().working.content.sections[0].entries[1].bullets[0];
    click($(`[data-swap="${CSS.escape(b.id)}"]`));
    // the shared chooser: expand the first option, then preview the rendered page
    const row = await until(() => $("#modal-body [data-chooser] .ch-row"), 4000, "picker");
    const text = UI().ch.get("modal")._flat[0].text;
    click($(".ch-text", row));
    const pick = await until(() => $('#modal-body .ch-row.open [data-ch-act="preview"]'), 4000, "expanded option"); click(pick);
    await until(() => $("[data-apply-preview]") && $("#preview-panel img"), 60000, "preview render");
    click($("[data-apply-preview]"));
    await until(() => doc().working.content.sections[0].entries[1].bullets[0].text === text, 4000, "applied");
  });
  await step("editor: job context suggestions (preview + use)", async () => {
    click(await until(() => $("[data-suggest]"), 8000, "suggest btn"));
    const sugg = await until(() => $('[data-chooser^="sugg:"] [data-ch-act="use"]'), 8000, "suggestions");
    const vid = UI().ch.get(sugg.closest("[data-chooser]").dataset.chooser)._flat[Number(sugg.dataset.i)].variant; click(sugg);
    await until(() => JSON.stringify(doc().working.content).includes(`"variant":"${vid}"`), 4000, "suggestion applied");
    return { vid };
  });
  await step("editor: render working copy", async () => {
    click($(`[data-render="${CSS.escape(draftId)}@working"]`));
    const img = await until(() => { const i = $("#preview-panel img"); return i && i.complete && i.naturalWidth > 100 && /Working copy/.test($("#preview-panel").textContent) ? i : null; }, 60000, "render");
    return { width: img.naturalWidth };
  });
  await step("editor: commit, compare, restore, discard", async () => {
    const m = $("[data-commit-msg]"); m.value = "UI test commit"; m.dispatchEvent(new Event("input", { bubbles: true }));
    click($("[data-commit]"));
    await until(() => doc().head === 2, 6000, "committed r2");
    click(await until(() => $("[data-compare]"), 3000, "compare btn")); await until(() => $("#modal").open && $("#modal .diff"), 4000, "diff modal"); await closeModal();
    click(await until(() => $(`[data-restore="${CSS.escape(draftId)}@r1"]`), 3000, "restore btn")); await answer({});
    await until(() => doc().working.content_sha256 !== doc().head_sha256, 4000, "restored r1 into working");
    click(await until(() => $("[data-reset]:not([disabled])"), 3000, "discard btn")); await answer({});
    await until(() => doc().working.content_sha256 === doc().head_sha256, 4000, "discarded");
  });
  await step("editor: export, mark used (status untouched), review", async () => {
    const statusBefore = (await api("GET", `/api/jobs/${jobId}`)).state.status;
    click($(`[data-export="${CSS.escape(draftId)}@r2"]`));
    await until(() => $("#modal").open && /Exported/.test($("#modal").textContent), 60000, "export modal");
    const name = $("#modal a").textContent; await closeModal();
    const sel = $(`[data-use-job="${CSS.escape(draftId)}@r2"]`); sel.value = jobId; sel.dispatchEvent(new Event("change", { bubbles: true }));
    await answer({ note: "ui", setStatus: false });
    await until(async () => (await api("GET", "/api/bootstrap")).usage.some(u => u.revision === draftId + "@r2"), 6000, "usage");
    const statusAfter = (await api("GET", `/api/jobs/${jobId}`)).state.status;
    if (statusAfter !== statusBefore) throw new Error(`status changed ${statusBefore}→${statusAfter}`);
    click($(`[data-review="${CSS.escape(draftId)}@r2"]`)); await answer({ verdict: "approve", body: "Looks right" });
    await until(async () => (await api("GET", "/api/bootstrap")).notes.some(n => n.target.id === draftId + "@r2" && n.verdict === "approve"), 4000, "review");
    return { exportName: name };
  });
  await step("editor: section notes, rename, branch, new draft, archive", async () => {
    const e0 = doc().working.content.sections[0].entries[0].id;
    click($(`[data-section-notes="${CSS.escape(e0)}"]`));
    const ta = await until(() => $(`[data-note-draft="section:${draftId}:${e0}"]`), 3000, "section note box");
    ta.value = "Section note"; ta.dispatchEvent(new Event("input", { bubbles: true }));
    click($(`[data-note-add="section:${draftId}:${e0}"]`));
    await until(async () => (await api("GET", "/api/bootstrap")).notes.some(n => n.target.type === "section" && n.target.section === e0), 4000, "section note");
    $("[data-doc-title]").value = "UI renamed draft"; click($("[data-save-title]"));
    await until(() => doc().title === "UI renamed draft", 4000, "renamed");
    click($("[data-branch-from]")); await answer({ title: "UI branch" });
    await until(() => [...S().docs.values()].some(d => d.title === "UI branch" && d.base?.doc === draftId), 4000, "branch");
    const br = UI().doc;
    click($("[data-new-draft]")); await answer({ title: "UI new draft" });
    await until(() => [...S().docs.values()].some(d => d.title === "UI new draft"), 4000, "new draft");
    window.__wb.UI.doc = br; await tab("resumes");
    click(await until(() => $("[data-archive]"), 3000, "archive btn"));
    await until(() => S().docs.get(br).status === "archived", 4000, "archived");
    click(await until(() => $("[data-archive]"), 3000, "unarchive btn"));
    await until(() => S().docs.get(br).status === "draft", 4000, "unarchived");
    window.__wb.UI.doc = draftId; await tab("resumes");
  });
  await step("proposals: agent proposal → preview → accept & commit; another → reject", async () => {
    const d = await api("GET", "/api/docs/" + draftId);
    const b = d.working.content.sections[0].entries[0].bullets[1];
    const p1 = await api("POST", `/api/docs/${draftId}/proposals`, { ops: [{ op: "setBullet", bullet: b.id, text: "Proposed by agent.", expect: b.text }], message: "agent wording" }, "agent-p");
    const p2 = await api("POST", `/api/docs/${draftId}/proposals`, { ops: [{ op: "set", field: "summary", value: "Agent summary", expect: d.working.content.summary }], message: "agent summary" }, "agent-p");
    click(await until(() => $(`[data-prop="preview"][data-id="${p1.id}"]`), 6000, "proposal card"));
    await until(() => $("#modal").open && $("#modal .diff"), 60000, "proposal diff"); await closeModal();
    await until(() => $("#preview-panel img") && /Proposal/.test($("#preview-panel").textContent), 60000, "proposal render");
    click($(`[data-prop="accept-commit"][data-id="${p1.id}"]`));
    await until(async () => (await api("GET", "/api/proposals?doc=" + draftId)).find(p => p.id === p1.id).status === "accepted", 6000, "accepted");
    click(await until(() => $(`[data-prop="reject"][data-id="${p2.id}"]`), 4000, "reject btn")); await answer({ reason: "Keep my summary" });
    await until(async () => (await api("GET", "/api/proposals?doc=" + draftId)).find(p => p.id === p2.id).status === "rejected", 6000, "rejected");
    const after = await api("GET", "/api/docs/" + draftId);
    if (after.working.content.summary === "Agent summary") throw new Error("rejected proposal applied");
    if (after.head !== 3) throw new Error("expected r3 after accept & commit, got r" + after.head);
  });
  await step("stale master: banner + compare buttons", async () => {
    const m = await api("GET", "/api/docs/master");
    await api("POST", "/api/docs/master/patch", { ops: [{ op: "set", field: "summary", value: m.working.content.summary + " (UI test)", expect: m.working.content.summary }], commit: true, message: "UI test master change" });
    await until(() => $("[data-cmp-master]"), 6000, "stale banner");
    click($('[data-cmp-master="base"]')); await until(() => $("#modal").open && /UI test/.test($("#modal").textContent), 4000, "base diff"); await closeModal();
    click($('[data-cmp-master="draft"]')); await until(() => $("#modal").open && $("#modal .diff"), 4000, "draft diff");
    if (!(await api("GET", "/api/stale-drafts")).some(x => x.id === draftId)) throw new Error("not reported stale");
  });
  await step("tailoring: request from draft (dialog) → queue claim/complete; instruction cancel/reopen/release", async () => {
    click($(`[data-tailor-doc-req="${CSS.escape(draftId)}"]`)); await answer({ instr: "UI tailoring" });
    const a = await until(async () => (await api("GET", "/api/actions")).find(x => x.type === "tailor-resume" && /UI tailoring/.test(x.instructions)), 4000, "action");
    if (!/propose/.test(a.instructions)) throw new Error("instructions do not ask for a proposal");
    await tab("queue");
    click(await until(() => $(`[data-q="claim"][data-id="${a.id}"]`), 4000, "claim btn"));
    click(await until(() => $(`[data-q="complete"][data-id="${a.id}"]`), 4000, "complete btn")); await answer({ summary: "done in UI" });
    await until(async () => (await api("GET", "/api/actions")).find(x => x.id === a.id).state === "completed", 4000, "completed");
    const ta = $("[data-qnew]"); ta.value = "UI instruction"; ta.dispatchEvent(new Event("input", { bubbles: true })); click($("[data-qcreate]"));
    const ins = await until(async () => (await api("GET", "/api/actions")).find(x => x.title === "UI instruction"), 4000, "instruction");
    click(await until(() => $(`[data-q="cancel"][data-id="${ins.id}"]`), 4000, "cancel btn")); await answer({ reason: "test" });
    click(await until(() => $(`[data-q="reopen"][data-id="${ins.id}"]`), 4000, "reopen btn"));
    click(await until(() => $(`[data-q="claim"][data-id="${ins.id}"]`), 4000, "claim btn 2"));
    click(await until(() => $(`[data-q="release"][data-id="${ins.id}"]`), 4000, "release btn")); await answer({ reason: "" });
    await until(async () => (await api("GET", "/api/actions")).find(x => x.id === ins.id).state === "pending", 4000, "released");
  });
  await step("library: filter, usage, edit with conflict resolution, add, status", async () => {
    await tab("library");
    const setLane = async (v) => { const el = $('[data-libf="lane"]'); el.value = v; el.dispatchEvent(new Event("change", { bubbles: true })); await wait(150); };
    await setLane("platform");
    const shown = $$(".variant [data-vsave]").length; if (!shown || shown >= 42) throw new Error("lane filter did nothing: " + shown);
    await setLane("");
    if ($$(".variant [data-vsave]").length < 42) throw new Error("lane filter did not reset");
    if (!/used in/.test($("#library").textContent)) throw new Error("no usage shown");
    const VID = $('[data-field^="variant|"]').dataset.field.slice(8); // any variant in the library
    const field = $(`[data-field="variant|${CSS.escape(VID)}"]`); field.value = "My edited library wording."; field.dispatchEvent(new Event("input", { bubbles: true }));
    const v = (await api("GET", "/api/library")).variants.find(x => x.id === VID);
    await api("POST", `/api/library/variants/${VID}`, { changes: { text: "Their edited library wording." }, expectRev: v.rev }, "other-writer");
    click($(`[data-vsave="${CSS.escape(VID)}"]`)); await answer({ choice: "mine" });
    await until(async () => (await api("GET", "/api/library")).variants.find(x => x.id === VID).text === "My edited library wording.", 4000, "mine saved");
    const det = $$("#library details").find(d => /Add a variant for/.test(d.textContent)); det.open = true;
    const ta = $('[data-newv]', det); const achKey = ta.dataset.newv; ta.value = "UI-added variant."; click($(`[data-addv="${CSS.escape(achKey)}"]`));
    await until(async () => (await api("GET", "/api/library")).variants.some(x => x.text === "UI-added variant."), 4000, "added");
    const RID = [...$$('[data-vstatus]')].map(x => x.dataset.vstatus).find(x => x !== VID); const st = $(`[data-vstatus="${CSS.escape(RID)}"]`); st.value = "retired"; st.dispatchEvent(new Event("change", { bubbles: true }));
    await until(async () => (await api("GET", "/api/library")).variants.find(x => x.id === RID).status === "retired", 4000, "retired");
  });
  await step("applications: side-by-side review, document view + hover card, edit, AI suggestion, proposal, downloads, approve, used, build missing", async () => {
    await tab("applications");
    const pick = async (id) => { click(await until(() => $(`[data-app-pick="${CSS.escape(id)}"]`), 6000, "sidebar item")); await until(() => $("[data-app-ad]").dataset.job === id, 4000, "selected"); };
    await pick(jobId);
    const docId = S().jobState.get(jobId).assigned_doc;
    // left: the job ad; right: the rendered page of the working copy
    await until(() => $("[data-app-ad] .ad-desc")?.textContent.length > 50, 8000, "job description in left pane");
    // right: the Document view (editable page); hover card explains a bullet and lists alternatives
    click(await until(() => $('[data-app-mode="doc"]'), 4000, "document mode"));
    const sb = await until(() => $("[data-docview] [data-ed^='bullet|']"), 8000, "document view");
    const sbKey = sb.dataset.ed;
    sb.closest("li").querySelector("[data-pin]").click();
    await until(() => !$(".dv-pop").hidden && /Why this bullet/.test($(".dv-pop").textContent), 4000, "hover card");
    const altEl = $(".dv-pop [data-ghost]");
    if (altEl) { altEl.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); await until(() => $("[data-docview] ins"), 2000, "inline ghost"); altEl.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); }
    $('.dv-pop [data-pa="close"]').click(); await until(() => $(".dv-pop").hidden, 2000, "card closed");
    const sbEl = $(`[data-docview] [data-ed="${CSS.escape(sbKey)}"]`); sbEl.focus();
    const rg = document.createRange(); rg.selectNodeContents(sbEl); rg.collapse(false); getSelection().removeAllRanges(); getSelection().addRange(rg);
    document.execCommand("insertText", false, " Typed in the document."); sbEl.blur();
    await until(async () => { const d = await api("GET", `/api/docs/${docId}`); return JSON.stringify(d.working.content).includes("Typed in the document."); }, 6000, "document edit saved");
    click($('[data-app-mode="page"]'));
    await until(() => $("[data-app-res] .app-pages img"), 60000, "rendered page in right pane");
    // inline edit in the right pane saves to the file
    click($('[data-app-mode="edit"]'));
    const field = await until(() => $('[data-app-res] [data-field="top|headline"]'), 4000, "headline field");
    field.focus(); field.value = "Senior Engineer | Applications test"; field.dispatchEvent(new Event("input", { bubbles: true })); field.blur();
    await until(async () => (await api("GET", `/api/docs/${docId}`)).working.content.headline === "Senior Engineer | Applications test", 6000, "edit saved");
    // ✨ on a bullet scopes the suggestion; sending queues an agent action with that bullet
    const spark = await until(() => $("[data-app-res] [data-suggest-bullet]"), 4000, "bullet suggest button"); const bid = spark.dataset.suggestBullet; click(spark);
    await until(() => $(".app-composer .scope"), 3000, "scope shown");
    const ta = $("[data-app-sugg]"); ta.value = "Make this bullet shorter."; ta.dispatchEvent(new Event("input", { bubbles: true }));
    click($('[data-app-act="ai-send"]'));
    await until(async () => (await api("GET", "/api/bootstrap")).actions.some(x => x.type === "tailor-resume" && x.inputs.doc === docId && x.instructions.includes(bid) && x.instructions.includes("Make this bullet shorter.")), 6000, "agent request queued");
    // an agent's proposal shows in the right pane; preview renders it, accept applies it
    const cur = (await api("GET", `/api/docs/${docId}`)).working.content.headline;
    const prop = await api("POST", `/api/docs/${docId}/proposals`, { ops: [{ op: "set", field: "headline", value: "Senior Engineer | Proposed", expect: cur }], message: "test proposal" }, "agent-test");
    click(await until(() => $(`[data-app-res] [data-prop="preview"][data-id="${prop.id}"]`), 6000, "proposal in pane")); await until(() => $("#modal").open, 60000, "diff modal"); await closeModal();
    await until(() => $("[data-app-res] [data-prop=accept]") && $("[data-app-res] .banner") && $("[data-app-res] .app-pages img"), 60000, "proposal page preview");
    click($(`[data-app-res] .banner [data-prop="accept"]`));
    await until(async () => (await api("GET", `/api/docs/${docId}`)).working.content.headline === "Senior Engineer | Proposed", 6000, "proposal accepted");
    // commit from the pane, then downloads use the new head
    await until(() => $("[data-app-res] [data-commit]"), 4000, "commit bar");
    $("[data-app-res] [data-commit-msg]").value = "Applications test edit"; click($("[data-app-res] [data-commit]"));
    await until(async () => { const d = await api("GET", `/api/docs/${docId}`); return d.working.content_sha256 === d.head_sha256; }, 6000, "committed");
    click(await until(() => $('[data-app-act="pdf"]'), 4000, "pdf btn"));
    await until(async () => (await api("GET", "/api/bootstrap")).exports.some(x => x.jobs.some(y => y.id === jobId) && /-Resume-/.test(x.files[0].file) && x.files[0].format === "pdf"), 60000, "pdf export");
    click($('[data-app-act="text"]'));
    await until(() => /Copied/.test($("#toast").textContent) || ($("#modal").open && /EXPERIENCE/.test($("#modal textarea")?.value || "")), 6000, "text"); await closeModal();
    const head = S().docs.get(docId).head_revision;
    click(await until(() => $('[data-app-act="approve"]'), 4000, "approve btn")); await answer({ body: "ok" });
    await until(async () => (await api("GET", "/api/bootstrap")).notes.some(n => n.target.id === head && n.verdict === "approve"), 4000, "approved");
    click(await until(() => $('[data-app-act="used"]'), 4000, "used btn")); await answer({ note: "applied via test", setStatus: true });
    await until(async () => (await api("GET", `/api/jobs/${jobId}`)).state.status === "used", 6000, "status used");
    // shortlist a job without a résumé and build it from the Applications tab
    const other = [...S().jobs.values()].find(j => !S().jobState.get(j.id)?.shortlisted && j.board === "SEEK" && !S().jobState.get(j.id)?.assigned_doc);
    await api("POST", `/api/jobs/${encodeURIComponent(other.id)}/state`, { changes: { shortlisted: true } });
    click(await until(() => $('[data-app-filter="no-resume"]'), 4000, "filter")); await wait(200);
    await pick(other.id);
    click(await until(() => $('[data-app-res] [data-app-act="build"]'), 6000, "build btn"));
    await until(async () => { const r = await api("GET", `/api/jobs/${encodeURIComponent(other.id)}/resume`); return !r.implicit; }, 60000, "built + assigned");
    click($('[data-app-filter="all"]'));
  });
  await step("cover letter: generate short letter, edit, save a version, export PDF; coverage strip", async () => {
    await tab("applications");
    click(await until(() => $(`[data-app-pick="${CSS.escape(jobId)}"]`), 6000, "job")); await wait(100);
    click($('[data-app-kind="resume"]')); click(await until(() => $('[data-app-mode="doc"]'), 4000, "doc mode"));
    await until(() => $$(".cov-chip").length > 0, 15000, "coverage chips");
    click($('[data-app-kind="letter"]'));
    click(await until(() => $('[data-letter-act="generate"]'), 4000, "generate button"));
    // short letter (cover-letter skill): no placeholder, so PDF is available straight away
    const close = await until(() => $(".cl-p.closing [data-led]"), 15000, "short letter generated");
    if ($('[data-letter-act="pdf"]').disabled) throw new Error("PDF should be enabled: the short letter has no placeholder");
    if (!/welcome a chat/.test(close.textContent)) throw new Error("closing line missing");
    const ev = $(".cl-p.evidence [data-led]"); ev.focus(); const rg = document.createRange(); rg.selectNodeContents(ev); rg.collapse(false); getSelection().removeAllRanges(); getSelection().addRange(rg);
    document.execCommand("insertText", false, " Edited in the letter view."); ev.blur();
    const L0 = () => [...S().letters.values()].find(l => l.job === jobId);
    await until(async () => { const L = await api("GET", "/api/letters/" + L0().id); return L.working.paragraphs.some(x => x.text.endsWith("Edited in the letter view.")); }, 6000, "letter edit saved");
    click(await until(() => $('[data-letter-act="commit"]'), 4000, "save version"));
    await until(async () => (await api("GET", "/api/letters/" + L0().id)).versions.length === 2, 6000, "version saved");
    click(await until(() => $('[data-letter-act="pdf"]:not([disabled])'), 4000, "pdf enabled"));
    await until(async () => (await api("GET", "/api/bootstrap")).exports.some(x => x.kind === "cover-letter" && x.jobs[0].id === jobId && /-Cover-Letter-/.test(x.files[0].file)), 60000, "letter pdf export");
    click($('[data-app-kind="resume"]'));
  });
  await step("chooser: ranked options with chips, preview in place, use + undo, keyboard select + undo, page fit, proposed flagged, retired hidden", async () => {
    await tab("applications");
    // a job with a résumé (the main flow's job, or build one when run alone)
    let jid = [...S().jobState.values()].find(s => s.assigned_doc && s.shortlisted && !s.hidden)?.id;
    if (!jid) { jid = [...S().jobState.values()].find(s => s.shortlisted && !s.hidden).id; await api("POST", "/api/tailor", { job: jid }); await until(() => S().jobState.get(jid)?.assigned_doc, 20000, "built"); }
    const docId = () => S().jobState.get(jid).assigned_doc;
    click(await until(() => $(`[data-app-pick="${CSS.escape(jid)}"]`), 6000, "job")); await until(() => $("[data-app-ad]").dataset.job === jid, 4000, "selected");
    click($('[data-app-kind="resume"]')); click(await until(() => $('[data-app-mode="doc"]'), 4000, "doc mode"));
    await until(() => $$(".cov-chip").length > 0, 20000, "coverage chips");
    // pick a library-linked bullet that answers at least one of the ad's requirements
    const fit = await api("GET", `/api/fit?job=${encodeURIComponent(jid)}&ref=${encodeURIComponent(docId() + "@working")}`);
    const doc0 = await api("GET", "/api/docs/" + docId());
    const bullets = doc0.working.content.sections.flatMap(s => (s.entries || []).flatMap(e => [...e.bullets, ...(e.roles || []).flatMap(r => r.bullets)]));
    const b = bullets.find(x => x.achievement && (fit.coverage.bullets[x.id] || []).some(t => fit.themes.some(y => y.id === t))) || bullets.find(x => x.achievement);
    const [exp, ach] = b.achievement.split("/");
    // a proposed (uncurated) wording and a retired one for the same achievement
    const tag = `chooser test ${Date.now() % 1000000}`;
    const proposedText = `Instrumented the agent workflows with tracing and evaluation checks (${tag}).`;
    await api("POST", "/api/library/variants", { experience: exp, achievement: ach, text: proposedText, target: "chooser-test" });
    const ret = await api("POST", "/api/library/variants", { experience: exp, achievement: ach, text: "Retired wording that must never be offered.", target: "chooser-retired" });
    await api("POST", `/api/library/variants/${ret.id}`, { changes: { status: "retired" }, expectRev: ret.rev });
    await until(() => [...S().variants.values()].some(v => v.text === proposedText) && S().variants.get(ret.id)?.status === "retired", 6000, "library live update");
    // open the chooser on the bullet (pin with ⋮): ranked rows with requirement chips
    const li = await until(() => $(`[data-docview] [data-pop="bullet:${CSS.escape(b.id)}"]`), 6000, "bullet in document view");
    li.scrollIntoView({ block: "center" }); click($("[data-pin]", li));
    const pop = await until(() => (!$(".dv-pop").hidden && $(".dv-pop [data-chooser] .ch-row") ? $(".dv-pop") : null), 6000, "chooser in hover card");
    await until(() => $(".ch-chip", pop), 8000, "requirement chips");
    const st = UI().ch.get("pop");
    if (!$(".ch-row.best", pop) || !/★/.test($(".ch-row.best", pop).textContent)) throw new Error("best option not marked");
    for (const g of ["same", "other"]) { const nets = st._flat.filter(o => o.group === g).map(o => o.net); if (nets.some((n, i) => i && n > nets[i - 1])) throw new Error("not ranked by relevance in " + g + ": " + nets); }
    if (!$$(".ch-row", pop).every(r => $(".ch-why", r)?.textContent.trim() && $(".ch-delta", r))) throw new Error("row without why / delta");
    // the popover never covers the bullet
    const overlap = () => { const a = li.getBoundingClientRect(), p = pop.getBoundingClientRect(); return a.bottom > p.top + 1 && a.top < p.bottom - 1; };
    if (overlap()) throw new Error("popover covers the bullet");
    // proposed wording is flagged; retired wording never appears (also with historical wordings included)
    const propRow = () => $$(".ch-row", pop).find(r => $(".ch-text", r).textContent === proposedText);
    const pr = await until(propRow, 4000, "proposed option");
    if (!pr.classList.contains("proposed") || !$(".pill.proposed", pr)) throw new Error("proposed wording not flagged");
    const retiredTexts = [...S().variants.values()].filter(v => v.status === "retired").map(v => v.text);
    const hist = $("[data-ch-hist]", pop); if (hist) { hist.checked = true; hist.dispatchEvent(new Event("change", { bubbles: true })); await wait(100); }
    const offered = () => $$(".dv-pop .ch-text").map(x => x.textContent);
    if (offered().some(t => retiredTexts.includes(t))) throw new Error("a retired variant was offered");
    // hover previews in place as a tracked change, and the card still doesn't cover the bullet
    const before = b.text;
    propRow().dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    await until(() => $(`[data-docview] [data-ed="bullet|${CSS.escape(b.id)}"] ins`)?.textContent === proposedText, 2000, "in-place preview");
    if (overlap()) throw new Error("popover covers the previewed bullet");
    propRow().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
    await until(() => !$("[data-docview] ins"), 2000, "preview cleared");
    // page fit before applying (WordCraft render of the change, nothing saved)
    click($(".ch-text", propRow())); click(await until(() => $('.ch-row.open [data-ch-act="fit"]', pop), 3000, "expanded row"));
    await until(() => propRow() && /fits 1 page|\d pages/.test($(".ch-line", propRow()).textContent), 60000, "page fit result");
    if ((await api("GET", "/api/docs/" + docId())).working.content_sha256 !== doc0.working.content_sha256) throw new Error("page-fit check changed the draft");
    // Use (click) → replaced; Undo → restored
    click($('[data-ch-act="use"]', propRow()));
    await until(async () => JSON.stringify((await api("GET", "/api/docs/" + docId())).working.content).includes(proposedText), 6000, "replaced");
    click(await until(() => $("#toast [data-undo]"), 3000, "undo offer"));
    await until(async () => { const d = await api("GET", "/api/docs/" + docId()); return JSON.stringify(d.working.content).includes(JSON.stringify(before)) && !JSON.stringify(d.working.content).includes(proposedText); }, 6000, "undone");
    // keyboard: ↓ moves (and previews in place), filter narrows, Enter uses, Esc closes
    const li2 = await until(() => $(`[data-docview] [data-pop="bullet:${CSS.escape(b.id)}"]`), 6000, "bullet again");
    click($("[data-pin]", li2));
    const q = await until(() => (!$(".dv-pop").hidden ? $(".dv-pop [data-ch-q]") : null), 4000, "filter box");
    if (document.activeElement !== q) throw new Error("filter box not focused when pinned");
    const key = (k, o = {}) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...o }));
    const s2 = UI().ch.get("pop");
    if (s2._flat.length > 1) {
      key("ArrowDown"); if (s2.sel !== 1) throw new Error("ArrowDown did not move");
      await until(() => $(`[data-docview] [data-ed="bullet|${CSS.escape(b.id)}"] ins`)?.textContent === s2._flat[1].text, 2000, "keyboard preview");
      key("ArrowUp"); if (s2.sel !== 0) throw new Error("ArrowUp did not move");
    }
    q.value = tag; q.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => s2._flat.length === 1 && s2._flat[0].text === proposedText, 2000, "filtered to one");
    key("Enter");
    await until(async () => JSON.stringify((await api("GET", "/api/docs/" + docId())).working.content).includes(proposedText), 6000, "keyboard use");
    click(await until(() => $("#toast [data-undo]"), 3000, "undo offer (keyboard)"));
    await until(async () => !JSON.stringify((await api("GET", "/api/docs/" + docId())).working.content).includes(proposedText), 6000, "keyboard use undone");
    const li3 = await until(() => $(`[data-docview] [data-pop="bullet:${CSS.escape(b.id)}"]`), 6000, "bullet once more");
    click($("[data-pin]", li3)); await until(() => !$(".dv-pop").hidden, 3000, "reopened");
    key("Escape");
    await until(() => $(".dv-pop").hidden, 2000, "Esc closes");
    return { bullet: b.id, options: st._flat.length, best: st._flat[0]?.variant || st._flat[0]?.kind };
  });
  await step("jobs: build an evidence-backed draft from the detail row", async () => {
    await tab("jobs");
    click($('[data-job-view="browse"]'));
    const id = [...S().jobs.keys()].find(key => !S().jobState.get(key)?.assigned_doc && !S().jobState.get(key)?.hidden);
    $("#job-query").value = id;
    $("#job-query").dispatchEvent(new Event("input", { bubbles: true }));
    const row = await until(() => $$("#job-list [data-job]").find(r => r.dataset.job === id), 4000, "unassigned row");
    if (!$("[data-build-draft]", row)) click($(".job-company", row));
    const build = await until(() => $$("[data-build-draft]").find(b => b.dataset.buildDraft === id), 4000, "library build button");
    click(build);
    await until(() => {
      const doc = S().docs.get(UI().doc);
      return UI().tab === "resumes" && doc?.targets.includes(id) && doc.generation?.mode === "library-assembly" && doc.generation.live_model_call === false;
    }, 60000, "local draft opened");
  });
  await step("activity: persisted history + backup", async () => {
    await tab("activity");
    await until(() => /History/.test($("#activity").textContent) && $$("#activity table")[1]?.rows.length > 5, 6000, "history rows");
    click($("#backup")); await until(() => /Backup written/.test($("#toast").textContent), 15000, "backup toast");
  });
  await step("no prompt()/confirm() left", async () => {
    const src = await (await fetch("/app.js")).text();
    if (/\bprompt\(|\bconfirm\(/.test(src)) throw new Error("native dialog still used");
  });
  await tab("jobs");
  return { passed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, results };
}
