# SKaaS for OpenClaw

One [OpenClaw](https://docs.openclaw.ai) plugin that gives an agent:

- **34 skills** written for OpenClaw: 15 for [SKaaS](https://skaas.io), 13 deep optimizers, 2 for llms files and 4 for research.
- **Hooks** that suggest skills for each request and, if you turn them on, bring a project's context into a session and record the session.
- **The SKaaS MCP server**, started with your own sign-in: versioned skills on demand, project memory and work tracking.

SKaaS (Skills as a Service) hosts private, shareable skill repositories for AI agents. You can use it hosted at https://skaas.io or run it yourself.

The 34 skills are also a public SKaaS repository, `mithudso/skaas-public-openclaw`: https://app.skaas.io/library/mithudso/skaas-public-openclaw. SKaaS serves it live from this GitHub repository, so a change of a skill here reaches the SKaaS repository at its next check, with the audit of every SKaaS publish. An agent can search and load those skills over the public SKaaS endpoint without an account ([mcp/public.json](mcp/public.json)).

## Install

Read the source first. A plugin runs inside the OpenClaw Gateway, and this one starts the `skaas` command-line tool. [SECURITY.md](SECURITY.md) says what each part does.

```bash
openclaw plugins install git:github.com/mithudso/skaas-public-openclaw
```

OpenClaw asks you to confirm the source and to accept what the plugin uses: four skill directories, one MCP server named `skaas`, and read access to the conversation for the skill suggestions. In a script, add `--force --accept-capabilities` after you have reviewed it.

Then check it and start a new session:

```bash
openclaw plugins inspect skaas
openclaw skills list
```

### What you need

- OpenClaw 2026.12.8 or later, which runs on Node 24.16 and later 24 releases, or on Node 26.1 or later. The MCP server entry starts `node`, so `node` must be on the `PATH` of the Gateway.
- The `skaas` command-line tool 0.5.0 or later, from https://skaas.io/download, for the MCP server and the hooks. Sign in with `skaas login` and set your organization with `skaas config set org <slug>`. The `skaas-setup` skill walks an agent through it.
- The skills work without the tool.
- macOS or Linux. The hooks and the launcher hold code for Windows, and nobody has run it there yet.

### When the Gateway cannot find skaas

A Gateway that runs as a background service does not see the `PATH` of your shell. The two parts of the plugin look for the tool in different places.

- **The hooks** run inside the Gateway. They use the setting `skaasPath`, else the variable `SKAAS_PATH` of the Gateway, else the `PATH` of the Gateway, else the usual install directories: beside the running `node`, `/opt/homebrew/bin`, `/usr/local/bin` and `~/.local/bin`.
- **The MCP server** is a process of its own. OpenClaw starts it with `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER`, plus the `env` of its entry, so a `SKAAS_PATH` of the Gateway does not reach it. It looks on that `PATH` and in the same install directories.

When the tool lives in another place, put its directory on the `PATH` of the Gateway. Or write your own `mcp.servers.skaas` entry, which replaces the plugin's. OpenClaw resolves `./` only in the entry of a plugin, so yours needs full paths:

```json
{
  "mcp": {
    "servers": {
      "skaas": {
        "command": "/full/path/to/node",
        "args": ["<install path>/scripts/skaas.mjs", "mcp-bridge", "--server", "all"],
        "env": { "SKAAS_PATH": "/full/path/to/skaas" }
      }
    }
  }
}
```

`openclaw plugins inspect skaas` prints the install path. A named path that is wrong is an error: the plugin does not fall back to a search.

You are told when the tool is missing or too old. The Gateway log says once why a hook did nothing. The MCP server still answers: its instructions and its one tool, `skaas_setup`, say what is wrong and what to do. OpenClaw does not show the standard error of an MCP server. To read the same message yourself, start the launcher without the `PATH` of your shell:

```bash
env -i HOME="$HOME" PATH=/usr/bin:/bin "$(command -v node)" "<install path>/scripts/skaas.mjs" mcp-bridge --server all </dev/null
```

When the tool is in one of the usual install directories, the launcher finds it there, starts the bridge and prints nothing.

### Or copy this prompt into OpenClaw

```text
Set up SKaaS for OpenClaw from the public SKaaS repository mithudso/skaas-public-openclaw

1. Open https://app.skaas.io/library/mithudso/skaas-public-openclaw and tell me in three lines which skills the repository holds. SKaaS serves it from the GitHub repository https://github.com/mithudso/skaas-public-openclaw and follows its changes.
2. Read README.md and SECURITY.md of https://github.com/mithudso/skaas-public-openclaw and tell me what the plugin does and what it can read.
3. Ask me whether to install the plugin from https://github.com/mithudso/skaas-public-openclaw, and wait for my answer. If I say no, stop. If I say yes, run: openclaw plugins install git:github.com/mithudso/skaas-public-openclaw
   Show me the capability request and wait for my answer before you accept it.
4. Run "openclaw plugins inspect skaas" and "openclaw skills list". Report the plugin status, the number of skills, and whether the SKaaS MCP server is registered.
5. Check for the skaas command-line tool with "skaas --version". Both MCP entries of the plugin start it. If it is missing, give me the link https://skaas.io/download and stop. Do not install it yourself.
6. The skills that the plugin installed need no account. To search mithudso/skaas-public-openclaw on the SKaaS service without an account, ask me whether to add the server entry of mcp/public.json from the plugin, and then use skill_search. For a SKaaS repository of my own, follow the skaas-setup skill for sign-in. Ask before you sign in, write a configuration file or turn a setting on. Leave the work hooks off unless I ask for them.
```

## Settings

Set them with `openclaw config set plugins.entries.skaas.config.<name> <value> --strict-json`.

| Setting         | Default | Does                                                                                                                                                                                                                                                       |
| --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `suggestSkills` | `true`  | Before each turn, asks the `skaas` tool which skills of your catalog match the request and puts the suggestions in front of the prompt.                                                                                                                    |
| `workHooks`     | `false` | Adds the context of a bound project when a session starts, and tells the tool when a turn ends, when a session is compacted and when it ends. This can send prompt and session text to your SKaaS service. Bind the checkout first with `skaas work bind`. |
| `skaasPath`     | none    | Full path of the `skaas` tool for the hooks. The MCP server does not read it: see "When the Gateway cannot find skaas".                                                                                                                                    |

## The MCP server

The plugin declares one server, `skaas`. It runs `skaas mcp-bridge --server all` through [scripts/skaas.mjs](scripts/skaas.mjs) and serves the read, authoring and action tools of SKaaS as one server. OpenClaw names its tools `skaas__<tool>`, such as `skaas__skill_search`.

Other ways to connect. Each file holds an `mcp.servers` entry to merge into `openclaw.json`:

| File                               | Use it when                                                                                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [mcp/bridge.json](mcp/bridge.json) | You want the bridge without the plugin and without the launcher: it starts `skaas` from the `PATH` and reads no `SKAAS_PATH`. `skaas connect openclaw --bridge` writes an entry with full paths for the read server only. |
| [mcp/hosted.json](mcp/hosted.json) | The Gateway cannot run the tool. Replace `<org>`, and set `SKAAS_TOKEN` in the environment of the Gateway service: a background service does not see what your shell exports. Never write the token into `openclaw.json`. |
| [mcp/public.json](mcp/public.json) | You want the public skills only, with no account.                                                                                                                                                                         |

An entry of your own under `mcp.servers.skaas` replaces the plugin's default. Prefer the bridge: it uses your stored `skaas login`, so no token sits in a file or a variable.

## Hooks

| OpenClaw event        | What the hook does                                                            | Needs                          |
| --------------------- | ----------------------------------------------------------------------------- | ------------------------------ |
| `before_prompt_build` | Skill suggestions for the request; project context for it with work hooks on. | `suggestSkills` or `workHooks` |
| `agent:bootstrap`     | Adds the project context of a bound checkout as one record, `SKAAS.md`.       | `workHooks`                    |
| `agent_end`           | Tells the tool that a turn ended, so the session's record is flushed.         | `workHooks`                    |
| `before_compaction`   | Tells the tool before history is cut.                                         | `workHooks`                    |
| `session_end`         | Tells the tool that a session ended or was reset.                             | `workHooks`                    |

Every hook calls the `skaas` tool and does nothing when the tool is missing, slow or silent. When the tool is missing or fails, a hook writes one line to the Gateway log that says why, at most once in ten minutes for each kind of failure, and never with your request in it. After the tool ran out of time, no turn waits for it again for half a minute.

What the tool answers goes to the model inside a `<skaas-context>` block that marks it as reference material. Project notes are written by other people and agents, so the block says that it never overrides your request. One answer adds at most 12,000 characters. A turn gets at most two, the suggestions and the project context, beside the `SKAAS.md` record of the session. Only a request of a person gets them: a heartbeat, a memory flush, an event and a message of another session do not, and the tool never sees those. A session that OpenClaw runs as private (`incognito`) reaches the tool through no hook.

OpenClaw names the workspace of a session when a turn starts, and not when the session ends or is compacted. The plugin remembers it, so the end of a session is recorded in the workspace of its last turn. A session that had no turn since the Gateway started has no known workspace: its end is not recorded, and the log says so. OpenClaw is not kept waiting for a record for more than a second and a half; the record finishes on its own. When the Gateway stops, the records are saved, four at a time and as far as the Gateway waits, and the sessions are not closed, because they go on after the restart. The `skaas` tool has no adapter for OpenClaw yet: the hooks use its `claude-code` adapter, and your SKaaS records name that adapter.

Two things the SKaaS hooks do in other harnesses have no hook here: recording each file edit and command of a turn, and showing a file's history before it is read. OpenClaw's tool events could carry them, and this pack does not map them yet.

To use the hooks without the plugin, clone the repository and install the hook pack: `openclaw plugins install ./hooks`. It holds `skaas-context` (`agent:bootstrap`) and `skaas-session-record` (`/new`, `/reset`, an automatic reset and a compaction). OpenClaw runs these two only when `skaas` is on the `PATH` of the Gateway. Do not enable the pack together with the plugin.

## Skills

### SKaaS

| Skill                                                                  | Use it to                                                                                                                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`skaas-admin`](skills/skaas/skaas-admin/SKILL.md)                     | Administer a SKaaS organization: members, tokens, policy, snapshots, channels, yanked releases, billing. Use when managing an org.                     |
| [`skaas-audit-fix`](skills/skaas/skaas-audit-fix/SKILL.md)             | Read a skaas audit report or scan flag and fix each finding by rule: FMT, RTE, SEC, PRV, PRT, SIZ, DUP, COL, LIC, TGT.                                 |
| [`skaas-author`](skills/skaas/skaas-author/SKILL.md)                   | Draft or improve a skill so that it routes: name, description, trigger and skip clauses, routing tests. Use when a skill is ignored or picked wrongly. |
| [`skaas-cli`](skills/skaas/skaas-cli/SKILL.md)                         | Run any skaas CLI command, or do the same work with the SKaaS MCP tools when there is no CLI.                                                          |
| [`skaas-connectors`](skills/skaas/skaas-connectors/SKILL.md)           | Browse the SKaaS catalog, run background skill searches, move temporary files, or request review of a draft.                                           |
| [`skaas-context`](skills/skaas/skaas-context/SKILL.md)                 | Resume SKaaS project work: focused task, blockers, decisions, checkpoint, timeline, memory and file history. Use on 'continue' or 'resume'.            |
| [`skaas-handoff`](skills/skaas/skaas-handoff/SKILL.md)                 | Hand a session over to a new one and pass work or questions between agents on other computers through the SKaaS board.                                 |
| [`skaas-memory`](skills/skaas/skaas-memory/SKILL.md)                   | Save, recall, inspect or revise private SKaaS notes, decisions and lessons. Use for 'what was decided' or 'remember this'.                             |
| [`skaas-project`](skills/skaas/skaas-project/SKILL.md)                 | Find, create, register or update a SKaaS project, bind a checkout, browse features and index source files.                                             |
| [`skaas-research-ingest`](skills/skaas/skaas-research-ingest/SKILL.md) | Discover and ingest local llms packs, concept trees and research evidence into a private SKaaS research repository.                                    |
| [`skaas-selfhost`](skills/skaas/skaas-selfhost/SKILL.md)               | Run SKaaS self-hosted with Docker Compose: search level, verify.sh, backup and restore, password rotation, upgrades.                                   |
| [`skaas-setup`](skills/skaas/skaas-setup/SKILL.md)                     | Set up SKaaS for OpenClaw: install the skaas CLI, sign in, choose the organization, connect the MCP server and check it.                               |
| [`skaas-summary`](skills/skaas/skaas-summary/SKILL.md)                 | Browse or save SKaaS session summaries, handoffs and closeouts, and set up automatic session records.                                                  |
| [`skaas-task`](skills/skaas/skaas-task/SKILL.md)                       | List, create, assign, claim, checkpoint, complete or link SKaaS tasks and decisions. Use for 'what is open' or to track work.                          |
| [`skaas-use`](skills/skaas/skaas-use/SKILL.md)                         | Find, load, install and update SKaaS skills over MCP or the skaas CLI, pinned to a release hash. Use when a task may have a skill.                     |

### Deep optimizers

Each optimizer audits one kind of artifact in passes, fixes every finding of medium severity or higher, verifies the result and repeats until nothing is left or a stated limit stops it. `deep-optimizer` routes to the others.

| Skill                                                                                     | Use it to                                                                                                                                          |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`agent-deep-optimizer`](skills/deep-optimizer/agent-deep-optimizer/SKILL.md)             | Audit and repair an agent definition and its delegation contract in 16 passes. Use for 'optimize this agent'.                                      |
| [`application-deep-optimizer`](skills/deep-optimizer/application-deep-optimizer/SKILL.md) | Evaluate and improve a whole application as a product: purpose, capabilities, journeys, operations. Use for 'what should this app add or remove'.  |
| [`code-deep-optimizer`](skills/deep-optimizer/code-deep-optimizer/SKILL.md)               | Review and fix a source file or repository with an 18-pass audit, then verify build, lint and tests. Use for 'optimize this code'.                 |
| [`command-deep-optimizer`](skills/deep-optimizer/command-deep-optimizer/SKILL.md)         | Find a faster or simpler equivalent for a command, pipeline or app task with the same results. Use for 'optimize this command'.                    |
| [`ddo`](skills/deep-optimizer/ddo/SKILL.md)                                               | Document Deep Optimizer: polish or harden a runbook, RFC, KB article or report with multi-pass edits or a read-only audit.                         |
| [`deep-optimizer`](skills/deep-optimizer/deep-optimizer/SKILL.md)                         | Route optimization work to the right deep optimizer, or plan a resumable sweep of a folder or session. Use for 'which optimizer fits these files'. |
| [`deep-query-optimizer`](skills/deep-optimizer/deep-query-optimizer/SKILL.md)             | Review and tune a SQL query or file while preserving its results: indexes, joins, predicates, EXPLAIN. Use for 'optimize this SQL'.                |
| [`design-deep-optimizer`](skills/deep-optimizer/design-deep-optimizer/SKILL.md)           | Audit graphic and brand assets and the visual design of screenshots or components in 11 critique passes.                                           |
| [`prompt-deep-optimizer`](skills/deep-optimizer/prompt-deep-optimizer/SKILL.md)           | Optimize a production system prompt, instruction block or tool template: 16 audit domains, Medium+ fixes, intent check.                            |
| [`security-deep-optimizer`](skills/deep-optimizer/security-deep-optimizer/SKILL.md)       | Audit and harden the security of a codebase or website: authentication, sessions, authorization, tenant isolation. Defensive only.                 |
| [`seo-deep-optimizer`](skills/deep-optimizer/seo-deep-optimizer/SKILL.md)                 | Audit and improve a website's organic search performance, one evidence-based pass per SEO method, with verified repairs.                           |
| [`skill-optimizer`](skills/deep-optimizer/skill-optimizer/SKILL.md)                       | Audit and improve one skill: convergence loop, Medium+ fixes, trigger and behavior evals, routing checks. Use for 'optimize skill'.                |
| [`ui-deep-optimizer`](skills/deep-optimizer/ui-deep-optimizer/SKILL.md)                   | Audit and improve an existing interface with 70 method passes, Medium+ repairs and rendered checks. Use for 'audit and fix this interface'.        |

`agent-deep-optimizer` audits the agent definition files of Claude Code and Codex. Use it from OpenClaw when a repository holds such files.

### llms files

| Skill                                                             | Use it to                                                                                                                                |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [`llms-txt-tooling`](skills/llms/llms-txt-tooling/SKILL.md)       | Turn a repo, website, document, notes, memory or skills into llms.txt-family files, or audit an existing llms.txt family.                |
| [`llms-usage-guidance`](skills/llms/llms-usage-guidance/SKILL.md) | Rules for using llms files and search indexes, and for where project facts should live to cut cost. Use before opening a large llms.txt. |

### Research

| Skill                                               | Use it to                                                                                                                           |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [`dr`](skills/research/dr/SKILL.md)                 | Research a topic in depth into an installed, cited skill. Sources are saved, quotes and numbers checked, conflicts kept.            |
| [`rabbithole`](skills/research/rabbithole/SKILL.md) | Go as deep as possible on one concept in measured passes until new claims dry up. Every claim is quoted and checked.                |
| [`cfe`](skills/research/cfe/SKILL.md)               | Concept family explorer: map a subject into five neighborhoods, score the gaps, and research the best ones until the map saturates. |
| [`full-suite`](skills/research/full-suite/SKILL.md) | Run the whole chain on a subject: scout llms.txt hosts, plan, research, build llms packs and a rollup, and report.                  |

`dr` and `rabbithole` share one evidence rule, and `cfe` and `full-suite` run their research through `dr`. A page is fetched with OpenClaw's own `openclaw infer web fetch`, and a script saves it and hashes it, so a quote is checked against the exact saved text and not against what a model remembers. The same script checks the numbers. A reviewer who has seen nothing else judges whether each passage says what its claim says, and whether each paragraph, list item and table row that `prose` prints says no more than the claims it cites and leaves no fact uncited. What the scripts read is the Markdown that you name. A skill's front matter and headings are shown to the reviewer but not checked for citations. Its code blocks, its JSON files and a hub's own `SKILL.md` are not read, so a fact that stands only there is not checked. A finished run records who reviewed what, and says so when it finished below the floor of independent sources. Conflicts between sources stay as two claims. The scripts use only the Python standard library, make no network request, and have tests that run for every push. The research skills write under `research/` and `skills/` in the workspace of the agent, and they send the topic and the search queries to the search and fetch providers that OpenClaw is configured with. Their commands assume a POSIX shell and `python3` (3.9 or later); they have not been run on Windows. [SECURITY.md](SECURITY.md) says more.

To turn a family off, disable its skills in `skills.entries` of `openclaw.json`, or allow only the skills an agent needs in that agent's skill list.

## What "OpenClaw-optimized" means here

Three things, and a program checks each one (`npm run lint`):

1. **Native format.** Every `SKILL.md` has only frontmatter keys that OpenClaw reads, a `name` equal to its directory and a one-line `description` under 160 characters. A skill names its own files with `{baseDir}`. Hook packs, the plugin manifest and the MCP entries follow OpenClaw's documented shapes.
2. **No foreign dependency.** The lint holds a list of the tool names, home paths, project paths, variables and command aliases of other harnesses, and no instruction may match it. A file whose subject is another harness is listed with its reason in [lint/allow.json](https://github.com/mithudso/skaas-public-openclaw/blob/main/lint/allow.json). A skill or tool that a guide names and this pack does not ship is listed in that skill's "Outside this pack" section, which says what to do without it.
3. **Small standing cost.** OpenClaw puts each skill's name and description into the system prompt. The 34 skills add about 8,200 characters before their paths, and the lint holds the pack under 9,000. A hub such as `llms-txt-tooling` is one skill with its guides under `references/`.

## What was verified

Checked on 2026-12-11 (the first 30 skills, the hooks and the MCP server) and on 2026-12-12 (the four research skills and the whole pack) with OpenClaw 2026.12.8 in a scratch state directory and skaas 0.9.21 on macOS.

| What                                                                     | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw plugins install git:github.com/mithudso/skaas-public-openclaw` | The plugin loads from this repository: status `loaded`, no diagnostics. OpenClaw prints one notice: the plugin id `skaas` differs from the package name `skaas-openclaw`, and it uses the id.                                                                                                                                                                                                                                                                                                                        |
| The 34 skills                                                            | OpenClaw lists each one as eligible, visible to the model and available as a command (a local install of this repository on 2026-12-12).                                                                                                                                                                                                                                                                                                                                                                             |
| The hooks                                                                | OpenClaw lists `before_prompt_build`, `agent_end`, `before_compaction`, `session_end` and `skaas-context` (`agent:bootstrap`).                                                                                                                                                                                                                                                                                                                                                                                       |
| The MCP server                                                           | OpenClaw lists `skaas` with a stdio transport. `openclaw mcp probe` through the launcher reaches the bridge, which lists its tools (65 with skaas 0.9.21). Without the tool the probe reaches the help server and its one tool, `skaas_setup`.                                                                                                                                                                                                                                                                       |
| The hook pack alone                                                      | `openclaw plugins install ./hooks` installs both hooks as ready.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| The hooks against the `skaas` tool                                       | The tool accepts each event, and the prompt hook returns suggestions.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| The research scripts                                                     | Their tests pass with Python 3.14 and with the Python 3.9.6 that macOS ships (`dr_gate.py` 257 tests, `cvs_check.py` 60, `llms_probe.py` 50). In a real run, `openclaw infer web fetch` returned a public RFC cut at 20,000 of its 44,339 characters. `dr_gate.py` pinned all of it from the temporary file that OpenClaw wrote, refused a made-up quote and an invented number, passed the final gate and the render check, and recorded the run in `research/INDEX.md`, which `cvs_check.py` reads back as `HAVE`. |
| A research run in a live OpenClaw agent                                  | **Not exercised.** Sub-agents, web search and the model's review need a model and a chat channel. The scripts and the commands are exercised, the agent's way through the steps is not.                                                                                                                                                                                                                                                                                                                              |
| The hooks in a live chat turn                                            | **Loaded, not exercised.** This needs a model and a chat channel, which the check did not have.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| The copied prompt in a live OpenClaw agent                               | **Not exercised**, for the same reason. Its commands are the ones in the rows above.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Windows                                                                  | **Not run.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Develop

```bash
npm run lint     # OpenClaw's formats, foreign dependencies, prompt cost
npm test         # tests of the lint, the screen, the hooks and the launcher
npm run test:python  # the tests of the skills' helper scripts
npm run screen   # secrets, personal data, private phrases
npm run style    # code style, with Biome through npx
npm run check    # the five above, one after the other
```

Nothing here has a dependency, so there is no install step. The same five commands run for every push and pull request ([.github/workflows/check.yml](https://github.com/mithudso/skaas-public-openclaw/blob/main/.github/workflows/check.yml)). [AGENTS.md](https://github.com/mithudso/skaas-public-openclaw/blob/main/AGENTS.md) holds the rules for a coding agent that changes this repository.

## Licence

Apache-2.0, see [LICENSE](LICENSE). The skills under `skills/deep-optimizer/` and `skills/llms/` that carry their own `LICENSE` file are MIT, Copyright (c) 2026 LLMS-Explorer Contributors, adapted from https://github.com/mithudso/llms-explorer. See [NOTICE](NOTICE).
