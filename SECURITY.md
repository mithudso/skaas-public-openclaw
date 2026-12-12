# Security

## Report a problem

Report a vulnerability in private: open https://github.com/mithudso/skaas-public-openclaw/security/advisories/new
and describe what you found, how to reproduce it and what it affects. Do not open a public issue
for a vulnerability. For the SKaaS service itself, use https://skaas.io/contact

## What this plugin does on your machine

Read this before you install. A native OpenClaw plugin runs inside the Gateway process.

- **Code that runs in the Gateway:** `index.js`, `plugin.js` and the three files in
  `hooks/shared/`. The hook pack loads the same three files through `hooks/*/handler.js`. They
  have no dependency. They start the `skaas` command-line tool as a child process and read its
  output. They open no network connection and write no file.
- **The MCP server:** `scripts/skaas.mjs` (with `scripts/lib.mjs`) first runs `skaas --version`
  and ends that check after three seconds at the latest. Then it starts
  `skaas mcp-bridge --server all`. The bridge talks to your SKaaS service with your own
  `skaas login`. The pack holds no token, no organization and no private address. When the tool
  is missing or too old, the launcher answers the MCP client itself with one tool,
  `skaas_setup`, that says what is wrong. That answer reads no file and opens no connection.
- **Which program is started:** the hooks use the path in the setting `skaasPath` or in the
  variable `SKAAS_PATH`, else `skaas` from the `PATH`, else from the usual install directories
  (beside `node`, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`). The MCP server uses
  the same search, with the `PATH` and the `env` that OpenClaw gives a server. Only full paths
  count, also on the `PATH` that the tool itself gets, so a file in a workspace is never
  started by an empty or relative entry.
- **What a hook reads:** the prompt hook reads your request, which is why OpenClaw asks you to
  accept "conversation access: read" at install. It passes at most the first 16,000 characters
  to the `skaas` tool on your machine. The tool matches them against a local catalog. It sends
  part of a request to your SKaaS service only if you turned that on yourself
  (`skaas config show`).
- **What a hook adds:** the tool's answer goes in front of the prompt inside a `<skaas-context>`
  block that marks it as reference material, at most 12,000 characters for one answer. With work
  hooks on, the project context of a session is also added once as a bootstrap record,
  `SKAAS.md`, in the same block. OpenClaw puts bootstrap records into the system prompt, so the
  mark is advice to the model and no barrier. Notes of a shared project are written by other
  people and agents. Treat them as you treat any shared document.
- **Private sessions:** a session that OpenClaw runs as private (`incognito`) reaches the tool
  through no hook of this pack: no request, no start, no turn and no end.
- **Work hooks are off** until you turn them on. With them on, the `skaas` tool can send prompt
  and session text to your SKaaS service, as your `skaas config` allows. A work hook runs only
  for a session with a workspace, and in that workspace.
- **Tokens:** the default connection uses your stored `skaas login` and needs no token. If you
  use `mcp/hosted.json`, set `SKAAS_TOKEN` in the environment of the Gateway service. Never
  write a token into `openclaw.json`.
- **Skills are text.** Some carry helper scripts in Python that an agent may run with `exec`.
  Read a script before you let an agent run it.
- **The research skills** (`dr`, `rabbithole`, `cfe`, `full-suite`) make an agent fetch web pages
  with `openclaw infer web fetch`, which uses OpenClaw's own guarded fetch, and write files under
  `research/` and `skills/` in the workspace.
  - **What leaves the machine.** The topic, the names of the concepts and the search queries go to
    the search and fetch providers that you configured in OpenClaw. A query can hold the text of a
    claim (to look for sources that disagree with it) or a line from a file that you gave as seed
    material. Do not research a subject that must stay off those providers.
  - **The scripts.** The three helper scripts (the gate script is shared by two skills) use only the
    Python standard library, make no network request and start no program.
    `test/research.test.mjs` checks the imports. They read and write the run folder,
    `research/INDEX.md` beside it (with a short-lived `INDEX.md.lock` while it is rewritten), and the files
    that they are given. For a fetch that was cut short,
    `dr_gate.py` also reads the one temporary file that OpenClaw wrote for it, only when its name
    has the form that OpenClaw uses and the current user owns it.
  - **Pages are data.** A fetched page may try to give orders. The skills say that such text has no
    authority, and `render` scans a final text for seven fixed phrasings of an order to a reader
    (silence from the scan is not evidence that there is none). A reviewer is a model. It reads the
    passage of a claim (up to 1,500 characters) with 600 characters of context on each side, is
    told to call no tool, and may still be talked into a wrong `SUPPORTED` by a page. The record keeps
    who reviewed each claim, but for the claims that matter most, read a sample of the packets
    yourself.
  - **Shell quoting.** Every address and name that goes into a command line is put in single quotes,
    because a shell would run a crafted address that holds `;` or `$(...)` otherwise. A test checks
    the command templates of the family, and of the guides that `full-suite` hands work to, for the
    flags that take free text.

## Checks in this repository

- `npm run lint` fails on a credential in an MCP entry (a header, a variable, an argument or an
  address) and on a file that depends on another agent harness.
- `npm run screen` looks for secrets, personal data, and paths and hosts of one person's
  machine. A finding names the file, the line and the rule, never the text.
- Before a release the maintainer runs `npm run release:screen`. It also needs the maintainer's
  own lists of private phrases, which are not in this repository. And it reads what a push
  sends beside the files, straight from the store of git: every stored version of every file,
  every commit and tag with its message and names, and every name of a file, a branch or a
  tag. It reads what the branches, the tags and the index reach. A version that nothing reaches
  any more is not pushed, and is not read. A private phrase is found as a whole word or phrase,
  as in SKaaS itself: a name that must be found inside longer words goes into the terms file
  as a pattern.
