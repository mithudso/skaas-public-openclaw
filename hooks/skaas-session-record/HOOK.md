---

name: skaas-session-record
description: "Tell SKaaS that a session ended or is about to be compacted, so its record is saved"
homepage: https://github.com/mithudso/skaas-public-openclaw#hooks
metadata: { "openclaw": { "events": ["command:new", "command:reset", "session:auto-reset", "session:compact:before"], "requires": { "anyBins": ["skaas"] } } }
---

# SKaaS session record

On `/new`, `/reset`, an automatic reset and before a compaction, this hook runs
`skaas work run --event end` (or `--event compact`) for the session that ends. The `skaas` tool
then saves that session's record to the SKaaS project of the bound workspace, as your
`skaas config` allows.

OpenClaw waits for this hook, so the hook waits at most a second and a half for the tool and
lets the record finish on its own. A compaction names no workspace: it is recorded for a
session that the `skaas-context` hook of this pack has seen start.

## What it sends

The hook gives the tool the identifier of the ended session, the workspace path and the reason.
It sends no message text itself. What the tool uploads depends on your own settings:
`skaas config show` lists them, and session records are off until you turn them on.

## Requirements

- The `skaas` command-line tool on the `PATH` of the Gateway, signed in with `skaas login`. OpenClaw
  checks for it before it runs this hook.
- A workspace bound with `skaas work bind --project <id>`.

## Check it

```bash
openclaw hooks info skaas-session-record
```

Send `/new` in a chat channel, then run `skaas work status` in the workspace.

## Turn it off

```bash
openclaw hooks disable skaas-session-record
```

Do not enable this hook pack together with the SKaaS plugin of the same repository: the plugin
records the end of a session itself.
