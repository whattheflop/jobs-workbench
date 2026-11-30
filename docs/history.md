# Development history

Jobs Workbench began as a standalone browser for comparing postings gathered from several sources. The public Git history preserves the sequence of the implementation checkpoints. The dashboard snapshots use fictional postings. Public commits reconstructed from earlier editions use the original checkpoint dates, while the public packaging and verification commits use their own dates. Source defaults referring to a specific workspace are replaced with generic configuration.

| Milestone | What changed |
| --- | --- |
| Standalone dashboard | Combined postings in a filterable report. Subsequent versions added seniority, remote-work distinctions, review lists, search rounds, and pay evidence. |
| File-backed foundation | Moved from a standalone report to granular job and résumé records. The initial JavaScript modules became a TypeScript server and CLI. |
| Collaborative review | Added file watching, conflict handling, immutable revisions, a claimable agent queue, and proposals with rendered previews. |
| Application workspace | Added evidence-backed draft assembly, a side-by-side job and document editor, requirement coverage, cover letters, and ranked wording alternatives. |
| Public release | Added configurable workspace and import paths, a synthetic demo, clean-checkout tests, CI, and screenshots captured from the demo. |

The [standalone prototype](../prototypes/dashboard.html) is preserved as a single HTML file. The [current workbench](../README.md) is the supported interface.
