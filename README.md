# Jobs Workbench

A local-first job tracker and résumé editor. Review a posting beside its working résumé, assemble a draft from an evidence library, and record exactly which revision was used.

## Try it

Install Node.js 22.18 or later, then run from the repository root.

```sh
node workbench/server.ts --demo
```

Open [127.0.0.1:4317](http://127.0.0.1:4317/). The demo contains fictional postings, a résumé, evidence variants, and an agent request. It uses its own local directory and needs no account or external service.

1. Open the **Demo Relay** job and read the posting and review note.
2. Open **Applications** to edit the draft beside the posting. Compare changes and save a revision.
3. Visit **Bullet library** to browse evidence and alternate wording, then **Agent queue** to see a pending tailoring request.

[WordCraft](workbench/README.md#rendering) enables rendered page previews and PDF/DOCX exports. Browsing, editing, local draft assembly, and agent requests work without it.

## Screenshots

**Application review** pairs the job description and review notes with an editable r?sum?, evidence coverage, and actions for proposals and exports.

![Application review with a fictional posting and sample r?sum?](docs/screenshots/application-review.png)

**Job browser** combines searchable postings, work-arrangement filters, pay comparisons, and review state.

![Job browser with fictional postings, pay comparisons, and an expanded job](docs/screenshots/jobs-browser.png)

## How it works

- **Shared files.** The CLI and loopback server use the same JSON records. Atomic writes and per-record revision checks handle concurrent changes. The site watches the files and replays missed events after reconnect.
- **Review before applying.** Working copies, immutable revisions, and agent proposals have distinct files and actions. Export and usage records bind an exact revision to content, artifact, and posting hashes.
- **Explainable drafting.** Local assembly selects evidence-backed wording by the posting's requirements and records coverage and gaps. Agent tailoring is a separate queue that returns proposals for review.

## Work with your own data

Start with `node workbench/server.ts` for a local workspace. Import your own job JSON, a structured master résumé, and an optional evidence library. The sample inputs in [demo](demo) show each format. The [workbench guide](workbench/README.md) covers configuration, the CLI, the HTTP API, and rendering.

## Development

```sh
npm --prefix workbench ci
npm --prefix workbench run typecheck
npm --prefix workbench test
```

The public integration test uses isolated synthetic data. See the [development history](docs/history.md) for the progression from standalone dashboard to the local workbench.
