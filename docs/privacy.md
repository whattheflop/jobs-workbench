# Publishing without private workspace data

The public repository holds the application, skills, and synthetic examples. Your working jobs, résumé, browser profiles, and generated applications belong in ignored workspace directories or outside the checkout. A private Git repository is separate from the workbench data directory and does not back it up automatically.

## Check what will be published

From the repository root, stage only the intended files, then check the index. Review the staged patch locally before committing.

```sh
git diff --cached --name-status
node scripts/check-public-privacy.mjs --staged
git diff --cached
```

After committing, check the exact branch you intend to publish.

```sh
node scripts/check-public-privacy.mjs --history main
```

The history check walks commits reachable from the supplied ref. Use a clean public clone for releases, separate from the private working checkout. Transfer only reviewed changes into that clone, scan its staged files and history, then push its public branch. A mirror push can publish unrelated branches, tags, and tool checkpoints alongside it.

The checker rejects private workspace paths, unexpected extensions and binary assets, common credential patterns, private workstation links, and email addresses outside the public examples and no-reply list. It pins the approved screenshots and decoded prototype data by hash so a changed asset requires a separate content review. It prints a reason and Git object prefix for any finding, without printing the path or matched text.

When local data is available, the check also reads the configured profile and master résumé for name and contact values. Use `WORKBENCH_PRIVACY_TERMS_FILE` to point to an untracked text file outside the checkout with extra terms, one per line. The terms stay in that local file. CI checks the published history with the shared rules and public demo; it has no access to those local inputs. Review screenshots and unfamiliar data manually, and use GitHub push protection as a separate check for supported credentials.
