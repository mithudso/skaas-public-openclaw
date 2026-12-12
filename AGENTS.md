# Instructions for coding agents

This repository is one OpenClaw plugin: skills, hooks and the SKaaS MCP server entry. It is public.
OpenClaw's formats are in its documentation, https://docs.openclaw.ai. Read the page for the
format you change before you change it. Do not write a format from memory.

## Commands

| Command                  | Does                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`           | Checks every skill, hook, MCP entry and the manifest. Must pass.                                                                |
| `npm test`               | Runs the tests in `test/`. Must pass.                                                                                           |
| `npm run test:python`    | Runs the tests of the skills' helper scripts (`test_*.py` under `skills/`), one directory at a time. Must pass.                 |
| `npm run screen`         | Looks for secrets and personal data with the built-in rules. Must find nothing.                                                 |
| `npm run style`          | Checks the code style with Biome. `npm run format` applies it.                                                                  |
| `npm run check`          | Runs the five commands above, one after the other.                                                                              |
| `npm run release:screen` | The screen with the maintainer's private lists and everything that git stores for a push. The maintainer runs it before a push. |

No install step is needed: nothing here has a dependency. `npm run style` downloads Biome
through `npx`. The first five commands also run for every push and pull request.

Some skills ship tests of their own helper scripts. `npm run test:python` runs them all, and so
do `npm run check` and the check for a push; it needs Python 3 as `python3` or `python`. Run the
tests of one directory with `python3 -I -m unittest discover -s <directory> -p 'test_*.py' -q`.

## Rules

- **A skill is OpenClaw-optimized when the lint passes for it.** The frontmatter holds only keys
  that OpenClaw reads, each on one line. `name` equals the directory. `description` is one line
  under 160 characters. Use `{baseDir}` for the skill's own files.
- **No foreign dependency.** Do not name a tool, a home path or a variable of another harness in
  an instruction. Use the OpenClaw tool (`exec`, `read`, `write`, `edit`, `web_fetch`,
  `web_search`, `sessions_spawn`, `ask_user`) or plain words. A file whose subject is another
  harness gets an entry with a reason in `lint/allow.json`. Do not add an entry to silence a
  failure that you can fix in the text.
- **A skill this pack does not ship is optional.** When a guide names one, add the name to
  `lint/outside.json` and to the "Outside this pack" section of that skill's `SKILL.md`.
- **A hub is one skill.** Put its guides under `references/` as plain files. Never add a second
  `SKILL.md` below a skill.
- **Hooks never fail a turn.** A hook does nothing when the `skaas` tool is missing, slow or
  silent, and says once in the log why. Work hooks stay off by default. Text from the tool goes
  to the model inside the `<skaas-context>` block.
- **Nothing private.** No token, no organization name of a person, no path or host of one
  person's machine, no customer name. Use `example.com` and placeholders. Run the screen before
  you push.
- **A sample value that the screen reports** gets an entry in `lint/screen-allow.json`:
  `<file>::<rule>::<line key>` with the reason. `node scripts/screen.mjs --keys` prints the key
  of each finding. An entry covers every line of that file with the same text, so a changed
  line needs a new key. A file that is
  not text and a line of more than 20,000 characters are for a person to read: their entry
  holds a hash of the bytes. A private phrase, an excluded skill name and a link can never be
  allowed. A change to `lint/screen-allow.json` weakens the screen, so review each new entry
  as you review code.
- **Land a pull request without GitHub's merge button.** The repository is public. A squash
  merge writes its commit with the name and email that the merging account's settings hold. With
  email privacy off that is a personal name and address, not the no-reply identity of the commits
  in the branch, and it happened to the first two pull requests. A merge commit and a rebase
  merge make new commits as well. Commit as the maintainer's GitHub no-reply identity, push the
  branch and wait for the checks of the pushed head. Then fast-forward `main` to that head with
  `git push origin <branch>:main` (GitHub marks the pull request merged) and delete the branch.
  `npm run release:screen` reads the name and the email of every commit, so run it before a push
  and after a landing.
- Keep `openclaw.plugin.json`, `package.json`, `plugin.js` and the README in step: the tests
  compare them.
- After you change what a real OpenClaw loads, install the pack into a scratch state directory
  (`OPENCLAW_STATE_DIR`) and check it with `openclaw plugins inspect skaas --runtime --json` and
  `openclaw skills list`. The README says what was verified and with which version.
- `.cdo/ledger.json` is the record of the `code-deep-optimizer` skill that this pack ships: the
  files it reviewed, by hash. Leave it to that skill.
