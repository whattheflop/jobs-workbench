---
name: resume-intro
description: Write or review a role-specific résumé headline and summary using verified career evidence and the target posting.
---

Read the posting, current résumé, and relevant evidence. Identify the two or three responsibilities the employer will actually hire for. Check whether the résumé proves each at the advertised level of ownership, recency, and operating context. If evidence is adjacent or absent, lead with the strongest defensible overlap and flag the material gap in the review.

Use a short headline with a recognizable role identity and one or two specific areas of focus. A compact summary can move from career range to relevant capabilities to the level of ownership demonstrated. Keep the base career story and tailor the emphasis. Use a few plain sentences and leave tools, figures, and detailed examples to the experience section. Follow the applicant's established length, tone, and spelling.

Read the headline and summary against the first experience bullets. Ensure each promise gets evidence quickly. Check for inflated titles, ownership, production maturity, domain expertise, and apparent contradictions with the chronology. Keep an official past title intact unless the applicant has approved a truthful clarification.

When using Jobs Workbench, use `node workbench/cli.ts tailor fit --job JOB` as a prompt for reading the posting. Inspect the scoped draft with `node workbench/cli.ts docs show DRAFT@working`. Use proposal operations such as this synthetic example, taking `expect` from the actual working content.

```json
[{"op":"set","field":"headline","expect":"Software Engineer","value":"Software Engineer | Backend APIs and Data Integration"}]
```

Use the proposal and revision workflow in [resume-evidence-review](../resume-evidence-review/SKILL.md).
