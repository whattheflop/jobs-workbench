# Working on the jobs workbench as an agent

Use the [CLI or HTTP API](README.md) for workspace writes. They take locks and check revisions. Pass `--actor` to attribute a mutation and `--agent` for queue operations. Confirm which workspace the user wants to change. Pass `--demo` to each CLI command when working with the fictional demo.

## Choose a workflow

Read the relevant package from the [public skill catalog](../docs/skills.md). Use `jobs-workbench` for workbench operations, `jobs-data-import` for supplied posting data, and the `job-search` skills for discovery and verification. For application wording, use `resume-intro`, `resume-bullets`, or `cover-letter`.

Read the posting, its review notes, the assigned résumé or draft, and relevant library evidence. Use additional briefing, evidence, or rankings when the user supplies them. Keep claims traceable to those inputs and flag gaps for review. Use an explicit input path when importing a user-supplied ranking.

## Review and write

1. Keep the master and job assignments intact unless the user explicitly asks to change them. Unassigned jobs resolve to the master by reference. Branching with `--for-job` can bind an unassigned job, so check the assignment before branching.
2. Claim a queued action before working on it. Read its instructions, then return the result with the same agent identity. Release the claim with a reason if blocked.
3. For résumé tailoring, submit a proposal against the current draft. Include the exact current value as `expect` for text edits and cite the supporting evidence in the proposal message. Run `docs lint` and resolve or explain warnings. New library variants can be proposed separately from draft edits.
4. On a conflict, re-read the record and reconcile the intended change with the current text before retrying.
5. Preview the proposal with the renderer when configured. Confirm the requested page count from the actual render and report when rendering is unavailable. Mark a revision as used only when the user confirms it was used. Application preparation stays local.

For example, from the repository root, inspect a pending fictional action and identify the target and instructions.

```sh
node workbench/cli.ts --demo actions list --state pending
```

For syntax and additional operations, run `node workbench/cli.ts --help` or consult the [workbench guide](README.md).
