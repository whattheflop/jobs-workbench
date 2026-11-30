# Report folders and archives

## New reports with pay sidecars

Use `import report-dir <directory> --round "Search round" --actor importer` for a dedicated folder of UTF-8 JSON report objects with a nonempty `jobs` array and a titled first row. Put the board on each report or each posting. The command skips bare arrays and nonmatching objects. Keep other JSON artifacts outside the import folder. Without a round flag it derives round labels from the directory and filename, which take precedence over row-level rounds.

Files beginning with `pay-research` can contain a `jobs` array of research records carrying `listing_id` and a board. The record or report can specify the board, or the filename can use a `pay-research-seek.json`, `pay-research-linkedin.json`, or `pay-research-indeed.json` suffix. The importer attaches these as `pay_research` and retains the advertised `salary` separately. It joins by board and listing ID. Check `pay_issues` for pay records with missing or ambiguous keys, and separate datasets if their board and listing IDs overlap. Verify the attachment with `jobs get <id>`. The generic importer does not populate the legacy normalized research tier from this sidecar. Review directory results against the expected file manifest because skipped files and unmatched pay rows are not reported.

## Legacy dashboard migration

`import reports <directory> --actor importer` expects a compatible archived dashboard with embedded index/detail blocks, named board and pay files, and a role-tag sidecar. It imports the dashboard's IDs, ordering, normalization and evidence tiers, attaches available raw records and tags, and can retain neighboring web-round metadata and excluded leads separately. Validate index/detail alignment and check the ledger's counts, missing sources, unused board records and evidence coverage. Reconcile those against the supplied archive, whose contents can evolve independently of the code.

Reserve `import all` for an explicitly requested compatible archive migration that includes résumé and library assets. It can also discover list attachments using local configuration. Use explicit commands for jobs-only imports. Set `WORKBENCH_INPUTS` for the archive root and use relevant documented overrides such as `WORKBENCH_REPORT_DIR`. Check the current workbench README for other optional source paths. Keep user-specific attribution and archive options in the target data root's `profile.json` and machine-specific environment values outside shared artifacts.

## Portable backup

Run `backup --out <directory>` to bundle authoritative data, including posting state and import ledgers, without the render cache. For a consistent snapshot, coordinate a pause on writes. Verify the returned SHA-256 and inspect archive members. Keep original source reports, evidence files, and any external configuration separately. A data backup does not include external files, and generic pay sidecars may record absolute source paths. Use relative paths and checksums in a separate source manifest for relocation.

To rehearse a restore, extract a trusted backup into a fresh directory, set `WORKBENCH_DATA` there, and check counts, sampled records, list flags, settings, and externally referenced sources. The CLI has no data-archive restore command. Treat backup copies and the source bundle as private if they contain real postings or personal material.
