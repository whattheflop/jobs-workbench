# Jobs Workbench

A local job tracker and résumé editor that keeps the posting, supporting evidence, and exact application revision together.

[Run the demo](#run-the-demo) · [Agent skills](docs/skills.md) · [CLI and API](workbench/README.md) · [Development history](docs/history.md)

![Application review showing a fictional job description beside an editable résumé, with evidence coverage and review notes](docs/screenshots/application-review.png)

*Application review using the included fictional workspace.*

## Run the demo

You need **Node.js 22.18 or later**. The demo uses its own local data directory and runs without an account, an API key, or a build step.

```sh
git clone https://github.com/whattheflop/jobs-workbench.git
cd jobs-workbench
node workbench/server.ts --demo
```

Open [http://127.0.0.1:4317](http://127.0.0.1:4317). In **Applications**, select **Demo Relay** to read the posting beside an editable résumé. Edit a bullet and compare revisions in **History**. Open **Bullet library** to see alternate wording and **Agent queue** to see a pending request.

[WordCraft](workbench/README.md#rendering) enables rendered pages and PDF/DOCX export. You can browse, edit, assemble drafts, and review changes before installing it.

## What you can do

| Workflow | How it works |
| --- | --- |
| Review jobs | Filter by role, location, work arrangement and pay evidence. Shortlist postings and compare annualised figures with an adjustable contract discount. |
| Tailor a résumé | Build an editable draft from evidence-backed wording. Check which requirements each bullet covers and choose alternatives in context. |
| Review changes | Assign or branch drafts, compare revisions and preview agent proposals. Record the exact revision, job-description hash and exported file hashes when you use a document. |
| Work alongside agents | The browser and CLI share JSON files. Writes check revisions, live updates replay after reconnect, and agents claim requests from a file-backed queue. |

<details>
<summary>See the Jobs browser</summary>

![Job browser showing work arrangement filters, pay comparisons and the expanded details of a fictional job](docs/screenshots/jobs-browser.png)

</details>

## Use your own workspace

Run `node workbench/server.ts` to open your local workspace. The [workbench guide](workbench/README.md) covers data locations, imports, renderer setup, CLI commands, and HTTP routes. Use the [example inputs](demo) as a starting point.

The [agent skill catalog](docs/skills.md) covers verified job search, data import, résumé and cover-letter writing, and reviewable proposals. For live research with a browser, follow the [agent-browser setup](docs/agent-browser.md).

## Verify the project

```sh
npm --prefix workbench ci
npm --prefix workbench run typecheck
npm --prefix workbench test
```

Before publishing, use the [public release checks](docs/privacy.md) to inspect staged changes and Git history.

The integration test uses synthetic data and runs on [Windows and Linux](https://github.com/whattheflop/jobs-workbench/actions/workflows/verify.yml).
