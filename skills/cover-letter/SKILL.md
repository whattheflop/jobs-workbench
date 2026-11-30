---
name: cover-letter
description: Draft and review a concise job-specific cover letter grounded in the posting and the applicant's résumé.
---

Read the exact role title, posting, and résumé version intended for the application. Use three short paragraphs and roughly 120–170 body words as a starting point, adjusting to application instructions and the applicant's voice.

Open with the role and the applicant's relevant range and fit for the most important requirements. In the middle, turn two distinct résumé achievements into natural first-person evidence. Keep the scope of individual contribution, team results, metrics, and delivery context intact. Close with a brief invitation to talk. Include logistics, availability, location, or motivation when relevant and supported by the applicant's statements. Follow any employer prompts using verified information and flag a missing answer before export. Review the recipient, job title, spelling, confidentiality, and consistency with the chosen résumé.

## Jobs Workbench

From the repository root, generate a saved draft with `node workbench/cli.ts letters generate --job JOB --ref DRAFT@r3`, using the intended résumé reference. Omitting `--ref` uses the job's resolved résumé. For an existing letter, open it with `letters get LETTER` and use its paragraph IDs and source links. Preserve handwritten edits. A synthetic operation for `letters patch LETTER --input ops.json` is shown below. Substitute the actual paragraph ID and exact current text. The paragraph-level `expect` guards against concurrent text edits. Pass `--expect-rev N` with the letter record revision when the whole draft must match what you reviewed.

```json
[{"op":"set","id":"p-example","expect":"[Why this role?]","text":"I'd welcome the opportunity to discuss how my experience with batch imports could support your data integration work."}]
```

Use `letters text LETTER` to review the current prose. Resolve or remove placeholders and check the rendered page with `letters render LETTER`. Use `letters commit LETTER -m "Review cover letter"` to save the reviewed version and `letters export LETTER --formats pdf,docx` when requested. These subcommands use the same `node workbench/cli.ts` prefix. The export references a saved version when its content matches the working copy. Otherwise the manifest labels the export `@working` and records its content hash. For a versioned export, commit the reviewed text and verify the manifest and files.
