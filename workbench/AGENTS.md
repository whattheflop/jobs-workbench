# Working on the jobs workbench as an agent

You share these files with the owner and with other agents working at the same time. Every write goes through the CLI or the HTTP API. Both take locks and check revisions. Never edit `data/` by hand while working as an agent.

```powershell
node workbench/cli.ts <group> <command> ... --actor <your-agent-name>
```

Output is JSON: `{"ok":true,"result":…}`, or `{"ok":false,"error":{code,message,details}}`. Exit codes: 2 bad request, 3 conflict, 4 not found. Always pass `--actor` so your work is attributed to you.

## Ground rules

1. **The master résumé belongs to the owner.** Never patch or propose changes to `master` unless an action explicitly asks for it.
2. **Never bind a résumé to a job implicitly.** Don't run `jobs assign` or `docs branch --for-job … --assign replace` unless the action tells you to. `docs branch --for-job` only binds a job that has no résumé yet; check `assignment` in the result.
3. **Tailoring goes through proposals.** The owner previews the rendered page and accepts or rejects. Don't `docs patch` a draft you were asked to tailor.
4. **Use evidence-backed text only.** Use library variants, historical wordings (`library list`), or new wording whose evidence you cite in the proposal message. Never invent metrics. Run `docs lint` and resolve every warning, or explain it in the proposal message. Read `resume-context/BRIEFING.md` and `resume-context/EVIDENCE.md` first. Read the evidence caveats in the local archive.
5. **Keep one page.** Run `docs render <draft>@working` (or check a proposal with `docs proposal-preview … --render`) and confirm `one_page: true`.
6. **Treat conflicts as normal.** Exit code 3 means someone changed the same field or record. Re-read the record, rebuild your op with the new `expect` value, and retry. Never retry blindly without `expect`.
7. **Never submit anything externally.** Nothing in this workflow applies for jobs or uploads files.

## Writing guides (required reading for any résumé wording)

- **Intros (headline + summary):** `.claude/skills/resume-intro/SKILL.md`. Three sentences: range, capabilities, ownership. Tailor only the headline focus and the capability sentence. No numbers in the intro.
- **Cover letters:** `.claude/skills/cover-letter/SKILL.md`. Short (120–170 words, three paragraphs): role + range + top two requirements; two résumé bullets in first person; location line (use the owner?s stated preferences) + friendly close. No invented motivation, no work-rights claims.
- **Bullets (selection, order, wording):** `.claude/skills/resume-bullets/SKILL.md`. Cover the ad's distinct requirements. Each bullet is verb + what you owned + what it enabled. Use honest verbs, keep qualifiers exact, and never name a client's location or industry.

## Queue workflow

```powershell
node workbench/cli.ts actions list --state pending
node workbench/cli.ts actions claim-next --agent scout-1 --type tailor-resume   # exclusive, 60-min lease; re-claiming extends it
node workbench/cli.ts actions complete <act-id> --agent scout-1 --input result.json
node workbench/cli.ts actions release <act-id> --agent scout-1 --reason "blocked: …"
```

Claims are exclusive. If another agent holds an action, `claim` fails with a conflict; move on to the next one. Completing an action twice with the same result is a no-op.

## Tailoring a draft (action type `tailor-resume`)

```powershell
node workbench/cli.ts jobs get <job-id>                    # posting, description hash, notes, résumé resolution
node workbench/cli.ts notes list --target <job-id>         # The owner?s instructions for this job
# if the action has no draft yet:
node workbench/cli.ts docs branch --from master --for-job <job-id> --actor scout-1
node workbench/cli.ts docs get <draft>                     # bullet ids and current text (for expect)
node workbench/cli.ts library list                         # variants, historical wordings, evidence keys, presets (reference only)
node workbench/cli.ts docs propose <draft> --input ops.json --dry-run     # diff + metric lint, nothing saved
node workbench/cli.ts docs propose <draft> --input ops.json -m "why, with evidence" --action <act-id> --actor scout-1
node workbench/cli.ts actions complete <act-id> --agent scout-1 --json '{"proposal":"<prop-id>","summary":"…"}'
```

`ops.json` is an array of patch operations. Every op that changes existing text should carry `expect`, the exact current value:

```json
[
  {"op": "setBullet", "bullet": "prior-role.b2", "text": "Designed checkpoint-based recovery to limit event replay.", "expect": "<current text>", "variant": "replay.platform", "achievement": "prior-role/replay"},
  {"op": "set", "field": "headline", "value": "Senior Software Engineer | Backend & Platform", "expect": "<current headline>"},
  {"op": "moveBullet", "bullet": "current-role.b3", "delta": -1},
  {"op": "insertBullet", "parent": "prior-role", "after": "prior-role.b1", "text": "…", "variant": "writes.platform", "achievement": "prior-role/writes"}
]
```

Other ops: `setContact`, `setEntry` (org/title/dates/description), `setRole` (title/dates), `setRow` (skills/education), `deleteBullet`, `moveEntry`.

## Cover letters (action type `write-cover-letter`)

```powershell
node workbench/cli.ts letters get <letter-id>          # paragraphs with ids, sources and kinds; versions
node workbench/cli.ts jobs get <job-id>                # the posting
node workbench/cli.ts tailor fit --job <job-id> --ref <draft>@head   # what the ad asks for and what the résumé covers
node workbench/cli.ts letters patch <letter-id> --json '[{"op":"set","id":"p1a2b3","text":"…","expect":"<current text>"}]' --actor scout-1
node workbench/cli.ts letters commit <letter-id> -m "what changed and why" --actor scout-1
node workbench/cli.ts actions complete <act-id> --agent scout-1 --json '{"letter":"<letter-id>","summary":"…"}'
```

- **Ops:** `set` (id, text, expect), `insert` (after, text), `delete` (id, expect), `move` (id, delta), `header` (field `recipient` or `date`).
- **Facts:** use only facts from the assigned résumé and `resume-context/EVIDENCE.md`.
- **Motivation:** never write the owner?s reason for wanting the job unless the action gives it. Leave the `[Why …]` placeholder.
- **Length:** keep to one page, about 250–350 words, in Australian English.

## Adding bullets to the library

```powershell
node workbench/cli.ts library variant-add --json '{"experience":"prior-role","achievement":"replay","text":"…","target":"platform","evidence_note":"engineering design notes"}' --actor writer-1
node workbench/cli.ts library achievement-add --json '{"experience":"current-role","id":"ci-vps","evidence":"documented owner interview","summary":"low-cost VPS CI"}'
```

New variants start as `proposed`; The owner curates them. Additions never touch existing variants or drafts.

**Ranking.** The ranking lives in `resume-context/BULLET-RANKING.md`, one table row per variant: ``| rank | role · `variant-id` | exact wording | role-fit tags | assessment |``. After editing it, run `node workbench/cli.ts import ranking --actor <you>`. The import reports unknown ids, variants left unranked, and variants whose text no longer matches the ranked wording. Prefer higher-ranked variants that fit the posting's role when tailoring.

## Discovering and importing jobs

```powershell
node workbench/cli.ts jobs add --input job.json --actor scout-1             # one posting
node workbench/cli.ts import jobs postings.json --board SEEK --round "2026-12 Brisbane" --actor scout-1
node workbench/cli.ts import report-dir reports/2026-12-03 --actor scout-1  # board files + pay-research-*.json
```

A posting's id is `<board>-<listing_id>` (open-web postings: `web-<host>:<id>`), and it stays stable. Re-importing identical content is a no-op. Postings that look like duplicates are reported in `possible_duplicates` but kept separate. Never invent pay: put the advertised text in `salary`, and let the parser rank it or mark it "Check pay".
