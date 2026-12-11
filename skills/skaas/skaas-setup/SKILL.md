---
name: skaas-setup
description: "Set up SKaaS for OpenClaw: install the skaas CLI, sign in, choose the organization, connect the MCP server and check it."
homepage: https://skaas.io/docs
---

# Set up SKaaS in OpenClaw

The SKaaS plugin gives an OpenClaw agent three things: one MCP server named `skaas`, the skills of this pack, and hooks. All three use the `skaas` command-line tool with the person's own sign-in. Work through the steps in order. Ask before a step that signs in, writes a configuration file or turns a setting on.

## 1. Install the command-line tool

1. Run `skaas --version` with `exec`. If the tool is missing, send the person to https://skaas.io/download for the current release. The MCP bridge needs skaas 0.5.0 or later, and it says so when the installed tool is too old.
2. The Gateway runs as a background service, and its `PATH` can differ from the `PATH` of a shell. If `skaas` works in a shell and the `skaas` MCP server still does not start, do both of these:
   - Run `skaas connect openclaw --bridge`. It writes an entry named `skaas` with full paths under `mcp.servers` of OpenClaw's own configuration file, and that entry replaces the plugin's default. Add `--print` to see the change first.
   - Set the plugin setting `skaasPath` to the path that `command -v skaas` prints, so that the hooks find the tool: `openclaw config set plugins.entries.skaas.config.skaasPath <path>`.

## 2. Sign in and choose the organization

1. Run `skaas whoami`. If it reports no sign-in, or its scopes lack `memory:*` or `tracking:*`, sign in with the scopes the plugin uses: `skaas login --scope skills:read skills:search skills:write memory:read memory:write tracking:read tracking:write offline_access`. A plain `skaas login` asks for the `skills` scopes only, and the memory and tracking tools then answer `FORBIDDEN`. On a machine without a browser, add `--key` to sign in with an SSH key registered in the dashboard.
2. Run `skaas config show` to check the profile. Set the organization with `skaas config set org <slug>` when it is missing. Set `repo` only when the person wants one repository. For a self-hosted deployment, set `endpoint` to its API origin.
3. For public skills alone, no sign-in is needed: `skaas mcp-bridge --public` serves them, and `skaas connect openclaw --bridge --public` writes that entry.

## 3. Check the connection

1. Run `openclaw plugins inspect skaas`. It lists the MCP server `skaas`, the skill directories and the hooks.
2. Start a new session, so that the agent receives the tools. OpenClaw names an MCP tool `<server>__<tool>`, so the status tool is `skaas__skills_status`. It reports the scope, the counts and whether each search channel is ready.
3. Search for a task the person does often with `skaas__skill_search`. A hit of kind `skill` confirms that the read server routes that task.
4. `skaas doctor` checks the tool's configuration, sign-in, endpoint and installed skills. The bridge names any server it could not reach in its connection instructions.

## 4. Optional hooks

The plugin's hooks call the `skaas` tool and do nothing without it.

- **Skill suggestions** are on by default (plugin setting `suggestSkills`). Before each turn the plugin asks the tool which skills match the request and puts the suggestions in front of the prompt. The tool matches against a local catalog: run `skaas hook refresh` once to fill it, and `skaas hook status` to check it. Reading the request needs the conversation access that OpenClaw asks the person to accept when the plugin is installed.
- **Work hooks** are off by default (plugin setting `workHooks`). They add the context of a bound project when a session starts, and they tell the tool when a turn ends, when a session is compacted and when it ends, so that the tool can save the session's record. They can send prompt and session text to the person's SKaaS service. Turn them on only when the person asks: run `skaas work bind` in the Git checkout first, then `openclaw config set plugins.entries.skaas.config.workHooks true --strict-json`.
- A person who does not want the plugin can install the hook pack alone: `openclaw plugins install ./hooks` from a clone of the repository. Do not enable the pack together with the plugin, or both run.

## Without the command-line tool

A Gateway that cannot hold the tool can still read skills from the hosted endpoint. Add a server with the address `https://mcp.skaas.io/v1/<org>`, `transport` set to `streamable-http` and an `Authorization` header of `Bearer ${SKAAS_TOKEN}`, and put the token in the Gateway's environment. `skaas connect openclaw` on any machine with the tool prints that entry. The hooks and local installs need the tool.

Report what you checked and what is still missing, in that order.
