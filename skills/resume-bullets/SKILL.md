---
name: resume-bullets
description: Select, order, rewrite, and audit evidence-backed résumé bullets for a target role.
---

Map the posting's distinct requirements to actual achievements. Look across employment and project history before choosing. Prefer direct, relevant, recent evidence where available. Adjacent or personal project work can show a transferable capability when its context is clear. Track any important unmet requirement in the review.

Choose one wording per achievement. Start each relevant role with its strongest shipped work for this audience, then add bullets that prove distinct requirements. Preserve employer, role, chronology, and useful career context. Follow the résumé's established layout and space constraints. Tighten long bullets before removing distinct evidence to fit.

Start with the candidate's action, name what they owned or contributed, and explain what it enabled where supported. Calibrate verbs to individual contribution, shared ownership, or leadership. Preserve qualifiers, units, time windows, denominators, and rollout scope. When a team result has broader scope than the personal contribution, describe the result separately and identify its scope. Prefer an evidenced qualitative result when a figure or causal link is uncertain. Keep confidential identifiers and identifying combinations out of applicant-facing copy.

For a synthetic example, where records support individual implementation and a separate team result: “Implemented validation for batch imports so support staff could identify malformed records before processing. Across the rollout, the team reduced failed imports from 12% to 8%.” Keep the second sentence only if the comparison and scope are verified.

In Jobs Workbench, `node workbench/cli.ts library list` shows variants and evidence context. Prefer a current variant that fits and keep its attribution only with the exact matching text. For newly grounded wording, record its evidence in the proposal rationale. Use a `setBullet` operation with the stable bullet ID, current text as `expect`, and replacement `text`. Free-text replacement clears the variant link unless supplied. Keep the achievement link only if it still describes the same achievement. Use `insertBullet` with a role or entry ID as `parent`, and `moveBullet` with a stable bullet ID and an `index` or `delta`. Keep retired variants out of drafts. Library additions and retirement are separate from applying changes to one draft.

Use the proposal and revision workflow in [resume-evidence-review](../resume-evidence-review/SKILL.md). Read the rendered page in order to check repeated achievements, gaps, orphaned claims, and layout.
