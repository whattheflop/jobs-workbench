# Workbench guide

The browser listens on loopback. Your data directory holds the authoritative JSON records. Keep backups and exports in ignored workspace directories or outside the checkout.

## Start a workspace

| Command | Data |
| --- | --- |
| `node workbench/server.ts --demo` | Fictional jobs, résumé, evidence and an agent request. Changes persist in `.workbench-demo/`. |
| `node workbench/server.ts` | Your local workspace in `data/`. A fresh source checkout starts empty. |
| `node workbench/server.ts --import` | Explicitly import a compatible archived workbench bundle on startup. |

Run from the repository root and open [127.0.0.1:4317](http://127.0.0.1:4317/). Set `PORT` to select another loopback port. Pass `--demo` with CLI commands to operate on the demo files.

```sh
node workbench/cli.ts --demo jobs list --shortlisted
node workbench/cli.ts --demo docs revisions master
node workbench/cli.ts --demo actions list --state pending
```

### Bring your own data

Save your files outside the tracked source tree. Use the files in [demo](../demo) as schema examples.

```sh
node workbench/cli.ts import jobs /path/to/jobs.json
node workbench/cli.ts import master --input /path/to/master.json
node workbench/cli.ts import library /path/to/library.json
node workbench/cli.ts import lists /path/to/lists.json --mode merge
```

Jobs accept a JSON array or a report object with `board` and `jobs`. Each posting needs a title and a URL or listing ID. Include employer, description, pay wording, location and work arrangement when known. Stable source IDs keep separate postings distinct. A report directory can also be imported with `import report-dir <directory>`.

The master accepts structured JSON or a DOCX exported by this workbench using `import master --docx <file>`. The DOCX reader understands this project's layout. For a résumé from a different layout, transfer the content into the structured schema first. After seeding, edit and version the master inside the workbench.

### Configuration

| Setting | Default or behavior |
| --- | --- |
| `WORKBENCH_DATA` | Storage for your working data. Defaults to `data/`. |
| `WORKBENCH_DEMO_DATA` | Separate demo workspace. Defaults to `.workbench-demo/`. Demo initialization requires an empty directory and then records a marker. |
| `WORKBENCH_ACTOR` | Default attribution. An explicit CLI `--actor` or HTTP `X-Actor` takes precedence. |
| `PORT` or `WORKBENCH_PORT` | Loopback port. Defaults to 4317. |
| `WORDCRAFT_CLI` | WordCraft executable path. The server also checks the standard Windows install and the system path. |
| `WORKBENCH_INPUTS` | Parent directory of optional archive sources. Defaults to the repository root for existing local workspaces. |
| `WORKBENCH_REPORT_DIR`, `WORKBENCH_CONTEXT`, `WORKBENCH_LIBRARY`, `WORKBENCH_RANKING`, `WORKBENCH_BASELINE` | Optional paths to override individual sources in an archived workbench bundle. |
| `WORKBENCH_REFERENCE_PDF`, `WORKBENCH_ATTACHMENTS` | Optional archive reference PDF and attachment directory. |

Copy [profile.example.json](../demo/profile.example.json) to `profile.json` inside your data directory to configure attribution, export filenames, cover-letter location, and optional drafting rules. Restart the server after changing this file. The optional legacy migration also reads `layoutDocx`, `referencePdf`, and `listAttachmentMatch` from it. A relative `layoutDocx` is resolved under `WORKBENCH_INPUTS`. Archive mode expects the original date-based report structure and layout. Use the individual manual import commands for new data.

## Rendering

Install WordCraft and set `WORDCRAFT_CLI` if the executable is outside the usual Windows location or system path. Run `node workbench/cli.ts info` to check detection.

```sh
node workbench/cli.ts --demo docs render master@r1
node workbench/cli.ts --demo docs export master@r1 --out /path/to/output
```

WordCraft produces the preview pages and keeps the DOCX/PDF formatting consistent. If it is unavailable, draft assembly records page fit as unverified. A render or export request needs the renderer.

## Review workflow

1. **Jobs** provides filters for work arrangement, seniority, role focus, pay evidence and search rounds. Shortlist, hide and restore jobs, and import or export those lists.
2. **Résumés** provides a structured editor, the evidence library, revision comparisons, and rendered previews. A job initially resolves to the master by reference when a master exists. Explicit actions can branch a draft or assign an existing document.
3. **Applications** combines the posting, document editor, fit report, review notes, and cover letter. **Build from library** creates a draft using local requirement matching. **Request agent tailoring** creates a file-backed action.
4. **Agent queue** tracks claims and completion. A proposal previews the changes before acceptance. Actions can be scoped to a job, a document, or part of a document.

```sh
node workbench/cli.ts --demo notes add --target-type job --target seek-demo-platform --body "Review the deployment evidence"
node workbench/cli.ts --demo actions claim-next --agent reviewer --type tailor-resume
node workbench/cli.ts --demo docs diff master@r1 draft-demo-platform@working
node workbench/cli.ts help
```

CLI commands use `--input file.json`, `--input -` for stdin, or `--json` for inline structured input. They print a JSON result or structured error. Exit codes 2, 3, and 4 mean bad request, conflict, and missing record. See [agent workflows](AGENTS.md) for queue and proposal examples.

## HTTP API

Responses use `{ok,result,seq}` or `{ok:false,error}`. Writes accept `X-Actor`. Stale revisions return HTTP 409.

| Method and route | Purpose |
| --- | --- |
| `GET /api/bootstrap`, `GET /api/events?since=<epoch>:<seq>` | Load summaries and subscribe to changes, replay, or resync. |
| `GET /api/jobs/:id`, `POST /api/jobs`, `POST /api/jobs/batch` | Read posting detail and import postings. |
| `GET /api/jobs/:id/resume`, `POST /api/jobs/:id/{state,assign}` | Resolve a document, update status or assign a draft. |
| `GET /api/lists/export`, `POST /api/lists/import` | Export or merge/replace job lists. |
| `GET/POST /api/docs`, `GET /api/docs/:id/revisions`, `GET /api/refs/:ref` | List or branch documents and read revisions. |
| `POST /api/docs/:id/{patch,commit,reset,meta}`, `GET /api/diff?a=&b=` | Edit, commit, restore, rename or compare. |
| `POST /api/preview-ops`, `POST /api/render`, `POST /api/exports`, `POST /api/usage` | Preview, render, export and record a revision used for a job. |
| `POST /api/tailor`, `GET /api/fit?job=&ref=`, `GET /api/library` | Assemble a draft, inspect coverage or read the evidence library. |
| `POST /api/library/variants[/:id]`, `POST /api/library/achievements` | Add and edit evidence records. |
| `GET/POST /api/actions`, `POST /api/actions/claim-next`, `POST /api/tailoring-requests` | Find, create or claim agent work. |
| `POST /api/actions/:id/{claim,complete,release,cancel,reopen}` | Advance an action's state. |
| `POST /api/docs/:id/proposals`, `GET /api/docs/:id/proposals/:pid/preview?render=1`, `POST /api/docs/:id/proposals/:pid/decide` | Submit, preview and decide on proposals. |
| `POST /api/notes`, `POST /api/notes/:id`, `POST /api/backup`, `GET /api/health` | Review notes, backups and workspace health. |

## Storage and verification

Each job, note, action, variant and revision has a stable ID and its own file or record. Document edits use exact previous field values or a whole-record revision check. Immutable résumé revisions and export artifacts carry content hashes. Read [server.ts](server.ts) for API registration and [store.ts](lib/store.ts) for atomic writes and locking.

Run `npm --prefix workbench test` for the public integration test. It verifies clean startup, demo isolation and persistence, public import formats, and draft assembly without WordCraft. The optional archive suite requires the original private input formats and WordCraft.

Pay normalization and claim checks are heuristic. Review salary evidence and suggested wording before use. The prototype dashboard snapshots document earlier behavior, while the current workbench is the supported interface.
