# Agent skills

The public skill packages live in `skills/`. Use the workflow that matches the task and give the agent the inputs it needs for that run.

| Task | Skill |
| --- | --- |
| Plan a search, compare sources, and assemble verified results | `job-search` |
| Verify postings on a particular board or on employer sites | `job-search-seek`, `job-search-indeed`, `job-search-linkedin`, `job-search-web` |
| Normalize and import explicitly supplied posting data | `jobs-data-import` |
| Write or revise a résumé headline, summary, or evidence-backed bullets | `resume-intro`, `resume-bullets` |
| Draft a short cover letter from the posting and verified experience | `cover-letter` |
| Review an application draft against the posting and supplied evidence | `resume-evidence-review` |
| Work with drafts, proposals, revisions, exports, and the local queue | `jobs-workbench` |

Each package starts at `skills/<name>/SKILL.md`. An agent can read that file directly when asked. For automatic discovery in a local project, copy the entire `skills/<name>/` folder, including its supporting files, into the appropriate directory.

| Local agent | Project directory | Invoke after opening the project |
| --- | --- | --- |
| Codex | `.agents/skills/` | `$jobs-workbench` |
| Claude Code | `.claude/skills/` | `/jobs-workbench` |

Open a new session from the project and select the skill by name. Keep this checkout available so the agent can follow links to companion skills, workbench examples, and guides from the canonical package under `skills/`. Those links are relative to the source package. For other agents, consult their skill discovery documentation or point them directly to the relevant `SKILL.md`. See the [Codex skill guide](https://learn.chatgpt.com/docs/build-skills) and [Claude Code skill guide](https://code.claude.com/docs/en/skills).

If your GitHub CLI includes `gh skill`, you can install a package from this checkout. Run from the target project and use the source checkout path in place of `.` if it lives elsewhere. Use `--agent claude-code` for Claude Code. See the [GitHub CLI skill installation example](https://developers.openai.com/api/reference/cli#installation).

```sh
gh skill install . jobs-workbench --from-local --agent codex --scope project
```

Copy from the canonical packages again when you want to update a manual installation. Local CLI installation adds source-path metadata to installed copies. Keep those copies local.

## Inputs and tools

- **Search.** Supply the role criteria, locations, and filters for the run. Live board verification uses a browser available to the agent. See the [browser setup guide](agent-browser.md).
- **Import.** Supply the posting data explicitly. Use the fictional files in [demo](../demo) to explore the workbench without real postings.
- **Application writing.** Supply the relevant job ad, résumé revision, and supporting evidence. Keep personal evidence, browser profiles, and generated applications out of the repository. Use user-provided evidence locally and keep claims traceable to it.
- **Workbench.** Use the [local CLI or HTTP API](../workbench/README.md) with your chosen workspace. Follow the [agent workflow](../workbench/AGENTS.md) for concurrent writes and proposals. Rendered previews and exports require the renderer described in the workbench guide.
