# Browser setup for job searches

Use a fresh named browser for public job discovery. A named local launch has its own browser state. Multiple named sessions attached to the same Chrome share its profile and site state, even when each session controls a different tab.

## Install and check the CLI

With Node.js and npm available, install the CLI and its Chrome for Testing dependency.

```sh
npm install -g agent-browser
agent-browser install
agent-browser --version
agent-browser --help
agent-browser tab --help
agent-browser connect --help
```

A local npm install can use `npx agent-browser` in place of the global command. On supported Linux distributions, `agent-browser install --with-deps` also installs system packages and may require administrator privileges. Follow the upstream platform notes if browser installation fails. [Official installation guide](https://agent-browser.dev/installation)

Examples were checked against version 0.44.0. Use the installed help to check availability of newer options such as tab pinning, background tab modes and session diagnostics. [Command reference](https://agent-browser.dev/commands)

## Run an isolated public search

Use a unique name in place of `jobs-public`. Before starting, check trusted CLI configuration and environment overrides for CDP, auto-connect, persistent profiles, restore state or hosted providers. For a clean run, use an explicit empty JSON config with `--config` and a shell environment free of browser overrides. CLI flags and environment settings can override config.

```sh
agent-browser --session jobs-public open https://example.com/
agent-browser --session jobs-public snapshot -i
agent-browser --session jobs-public snapshot
agent-browser --session jobs-public close
```

Use interactive snapshots for controls and full snapshots for rendered text. Refresh refs after navigation, pane selection or page expansion. A session launched for the task can use `close` at cleanup. [Sessions](https://agent-browser.dev/sessions)

## Attach to an authorized Chrome instance

Attach only with explicit permission for the browser instance and task. Use a dedicated Chrome user-data directory and a debugging endpoint reachable only over loopback on a trusted machine. CDP grants broad control of the browser. Keep the endpoint private and disable debugging when finished. Use the browser's supported debugging setup and follow any browser approval prompt. If approval is pending, wait for the operator to resolve it before retrying. For public search, default to the isolated workflow above.

Replace `<local-port>` with the operator's approved local debugging port. Use a fresh session name and one labeled work tab per session.

```text
agent-browser --session jobs-attached --cdp <local-port> --pin-tab tab new --label jobs-work https://example.com/
agent-browser --session jobs-attached session info --json
agent-browser --session jobs-attached snapshot
agent-browser --session jobs-attached tab close jobs-work
agent-browser --session jobs-attached close
```

The attachment and strict pin are retained for routine commands. Use `session info --json` locally to inspect session state and avoid sharing diagnostics that expose connection details. The `close` command ends the CLI attachment. Close only tabs created for this task. [CDP mode](https://agent-browser.dev/cdp-mode)

- When the pinned tab closes unexpectedly, create a new owned tab after confirming the session. `tab_gone` indicates that the CLI avoided falling back to another tab.
- Chrome can throttle background tabs. If a public description stalls, `tab keep live jobs-work` can help where supported. Restore `tab keep throttled jobs-work` after checking the description.
- Site access prompts, rate limits and partially rendered ads constrain coverage. Stop at access challenges and use another public source or request a manual copy of the posting.
- Some options require a browser launched by the CLI. For example, saving a download to a chosen local path through the CLI is unavailable over CDP. Domain allowlisting also requires a fresh compatible session. [Command reference](https://agent-browser.dev/commands)
- If the CLI or a required attach feature is unavailable, use supported public browsing or manually collect postings and follow the [workbench import guide](../workbench/README.md). The skills support research and import. Site account changes and application submission require separate user authorization.
