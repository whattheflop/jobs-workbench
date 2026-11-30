# Operations and UI QA

## Commands and revision checks

Confirm current flags in CLI help and pass the actor on writes.

| Task | Entry point and check |
| --- | --- |
| Save instructions or a verdict | Use `notes add` with the precise target and kind. Use a revision review to tie the verdict to a committed snapshot. |
| Queue and claim | Use `actions request-tailoring`, then `actions claim` or `actions claim-next` with the agent identity. Saving a note and queueing are separate controls. The request creates a local action for an agent to claim. |
| Review a proposal | Use `docs propose` with `--dry-run`, then submit with `--action`. Use `docs proposal-preview` with `--render` for the saved changes. |
| Compare drafts or revisions | Use `docs diff` with two references. Use committed revisions for reproducibility or working references to inspect in-progress edits. Check additions, removals, wording and order. |
| Export | Use `docs export` on the exact committed revision with the intended formats and job associations. Confirm the manifest revision, content hash and file hashes. |
| Record use | Use `docs mark-used` on a committed revision. Pass the matching export ID when applicable. Set job status only when requested. Verify with `docs usage`. |

The Applications view pairs a posting with its résumé. Use the Résumés revision picker for a diff between any two loaded draft or master references, or use the CLI or diff API. For a visual comparison, render both references and inspect the pages individually. Applications download and text copy use the committed head. Export and usage are separate operations, and both require rendering support.

## Verify interactive editing

- Exercise the Document view bullet card, Library picker and Library suggestions. Check ranked groups, search, status and historical labels, requirement coverage, and suppression of retired or duplicate wording. Verify current-text context, diffs, in-place preview and page-fit feedback. Check that a missing scoring response leaves the chooser usable.
- Check apply and undo against the persisted working copy. Verify the intended replacement or insertion and neighboring order. Check stale-value conflicts, preview and dismissal, dirty versus committed state, and persistence after reload.
- Use Up and Down to move, Left and Right to collapse or expand, Enter to apply and Shift+Enter to add where supported. Check Escape for popup and dialog dismissal and inline search clearing. Check focus, selection and caret across refresh and editing. Verify Applications J/K navigation outside editable controls and dialogs. Confirm J and K type normally in the inline document editor as well as in form fields.
- Use a disposable synthetic workspace and loopback server. Isolate data, demo data, inputs and context. Use the public test for the renderer-free baseline. For browser QA, use a clean browser context against the isolated server and a supported renderer for page-dependent checks. Cover light, dark and narrow layouts for chooser changes. Report unverified renderer, pagination and browser checks.
