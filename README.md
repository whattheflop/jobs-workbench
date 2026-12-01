# Agentic Job Search & Résumé Builder

Find jobs with a browser-enabled agent, match each posting against your résumé, and build a tailored résumé and cover letter you can inspect before you export.

[Try the demo](#try-the-demo) · [Find jobs with an agent](#find-jobs-with-an-agent) · [Build a targeted résumé](#build-a-targeted-résumé) · [CLI and API](workbench/README.md)

![Job description and evidence coverage beside an editable résumé in the application review workspace](docs/screenshots/application-review.png)

*An editable résumé beside the job it targets. Coverage indicators show which requirements have evidence and where the draft has gaps. The screenshot uses fictional data.*

## Try the demo

With **Node.js 22.18 or later**, clone and run. The demo starts with fictional jobs and a sample résumé. It needs no account, API key, or build step.

```sh
git clone https://github.com/whattheflop/job-search-resume-builder.git
cd job-search-resume-builder
node workbench/server.ts --demo
```

Open [http://127.0.0.1:4317](http://127.0.0.1:4317). In **Applications**, choose **Demo Relay** to review the posting, check requirement coverage, and edit its draft. Use **History** to compare a working copy with a saved version.

## Find jobs with an agent

Give an agent your role criteria, work arrangements, and résumé. The included skills guide it through discovery on SEEK, LinkedIn Jobs, Indeed, employer career pages, and the open web. The agent can verify individual ads, rank openings against your experience, flag gaps or unclear eligibility, and return records you can import into the local browser.

> Find remote backend and platform jobs I can do from Australia. Verify each original posting, rank openings against my supplied résumé, and record the strongest evidence and any eligibility or skill gaps. Prepare the shortlist for import.

Start with the [job-search skill](skills/job-search/SKILL.md) and the [agent-browser setup guide](docs/agent-browser.md). Live discovery runs when you invoke the skill in a browser-enabled agent. The local app handles imports, matching, and draft review. Applying or uploading documents is a separate action.

## Build a targeted résumé

1. **Start from a reusable master.** Branch an editable draft for the job and keep your master available for future applications.
2. **Match evidence to requirements.** **Build from library** selects evidence-backed bullets for the posting. Inspect the coverage report and swap or rewrite bullets in context. Use the same posting and résumé to draft a cover letter.
3. **Review and export.** Edit inline or queue an agent to propose changes. Compare revisions, preview proposals, and save the exact version you use. Export records link the document and job description by hash.

[WordCraft](workbench/README.md#rendering) enables rendered page previews and PDF/DOCX export. The editor, local draft assembly, and review queue work without it.

<details>
<summary>See the job browser, shortlist, and salary filters</summary>

![Job browser showing work arrangement filters, salary comparisons, and an expanded fictional posting](docs/screenshots/jobs-browser.png)

</details>

## Work with your own data

Run `node workbench/server.ts` for your own workspace. The [workbench guide](workbench/README.md) covers importing jobs, adding a master résumé and evidence library, and configuring your data directory. The browser and CLI share local files with revision checks and an agent queue. [Browse all 11 agent skills](docs/skills.md).

## Verify the project

```sh
npm --prefix workbench ci
npm --prefix workbench run typecheck
npm --prefix workbench test
```

The integration test uses synthetic data and runs on [Windows and Linux](https://github.com/whattheflop/job-search-resume-builder/actions/workflows/verify.yml). Publishing also runs a [privacy check](docs/privacy.md). See the [development history](docs/history.md) for the progression from standalone dashboard to local workspace.
