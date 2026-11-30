---
name: resume-evidence-review
description: Independently audit résumé claims and role fit, explain evidence gaps, and deliver reviewed Workbench proposals or revision exports when requested.
---

## Review the evidence

Read the actual posting and the exact résumé revision being reviewed. Build a requirement-to-evidence map before reading earlier reviewers' conclusions. When an independent second pass is requested, give the reviewer the posting, source evidence, and draft with minimal priming. Reconcile disagreements against the strongest available record.

For each material requirement, record direct evidence, transferable evidence with its limitations, or a gap. Check ownership, chronology, production versus prototype or personal work, operating scale, recency, and what the record actually supports. Read fit indicators as prompts and confirm their conclusions claim by claim. Separate screening blockers from missing details that the applicant can clarify. Distinguish a résumé omission from a capability with no supporting evidence in the available material.

Cross-check employment history, portfolio artifacts, achievement records, and applicant confirmations. Trace each disputed claim to a source that supports the specific action and result. Check approximate figures, units, baselines, denominators, attribution, and confidentiality. An artifact can demonstrate implementation while leaving adoption, production use, and customer impact unresolved. When accounts conflict, record the uncertainty and use narrower supported wording or omit the claim. A private review can cite sources by reference. Keep public examples synthetic.

Return the strongest defensible fit, consequential gaps, prioritized edits, and the evidence behind them. Offer a concrete question when an answer would change a claim. Keep unsupported requirements visible and avoid adding terms solely to improve a fit score.

## Jobs Workbench proposal and export

Use the following subcommands with the `node workbench/cli.ts` prefix. Resolve the assigned document with `jobs resume JOB`. If the job resolves to the master and the request calls for a tailored draft, branch from the intended source with `docs branch --from SOURCE --for-job JOB --assign if-unassigned`. Verify the assignment and scope before editing. For master-wide changes, use a proposal scoped explicitly to the master.

Read `docs show DRAFT@working` and prepare narrow operations with stable IDs and exact `expect` values wherever supported. Use `docs propose DRAFT --input ops.json --dry-run` to check the candidate diff and lint. Submit with `docs propose DRAFT --input ops.json -m "Explain edits and evidence"` and include `--action ACTION` when working from a linked request. Inspect `docs proposal-preview DRAFT PROP --render` for conflicts, staleness, lint and rendered layout. Check the candidate page count against the requested layout, typically one page for a one-page résumé. Re-read and reconcile intervening edits before presenting a stale proposal. Report warnings and renderer failures explicitly.

Report pending status and proposal ID for owner review. Once acceptance is authorized, `docs accept DRAFT PROP --commit` applies and saves the change. Confirm the resulting revision and lint with `docs revisions DRAFT` and `docs lint DRAFT@r3`, substituting the actual revision. For a requested export, render and inspect that committed revision, then use `docs export DRAFT@r3 --formats pdf,docx` with the approved reference and desired formats. Verify the manifest, revision, and output paths. Record usage only when actual use is confirmed. When a renderer is unavailable, report which layout and output checks remain pending.
