---

name: skaas-context
description: "Add the SKaaS project context of a bound checkout when a session starts"
homepage: https://github.com/mithudso/skaas-public-openclaw#hooks
metadata: { "openclaw": { "events": ["agent:bootstrap"], "requires": { "anyBins": ["skaas"] } } }
---

# SKaaS context

When OpenClaw prepares a session, this hook runs `skaas work run --event start` in the session's
workspace. If the workspace is a checkout that `skaas work bind` bound to a SKaaS project, the
tool prints that project's focused task, open blockers and recent decisions. The hook appends
them to the session's bootstrap files as one record named `SKAAS.md`, marked as reference
material. It writes no file.

The tool is asked once for a session. A call that failed is tried again after a minute, and
after the tool ran out of time no session waits for it for half a minute. A sub-agent and a
scheduled job get no record: OpenClaw gives them their own short list of bootstrap files.

## What it sends

The hook gives the `skaas` tool the session identifier and the workspace path. The tool reads the
project from your SKaaS service with your own `skaas login`. The hook reads no message.

## Requirements

- The `skaas` command-line tool on the `PATH` of the Gateway, signed in with `skaas login`. OpenClaw
  checks for it before it runs this hook.
- A workspace bound with `skaas work bind --project <id>`. Without a binding the tool prints
  nothing and the hook adds nothing.

## Check it

```bash
openclaw hooks info skaas-context
```

Start a new session in a bound workspace and ask the agent what `SKAAS.md` says.

## Turn it off

```bash
openclaw hooks disable skaas-context
```

Do not enable this hook pack together with the SKaaS plugin of the same repository: the plugin
registers the same hook, and both would run.
