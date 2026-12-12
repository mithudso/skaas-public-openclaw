import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import {
  isMainModule,
  lineIndex,
  listTree,
  normalizeText,
  readJsonObject,
  USER_PATH,
} from "../scripts/lib.mjs";
import {
  checkMcpServer,
  DENYLIST,
  HOOK_EVENTS,
  lintPack,
  MAX_DESCRIPTION,
  MAX_NAME,
  MAX_PROMPT_CHARS,
  MAX_STANDING_PER_SKILL,
  MAX_STANDING_TOTAL,
  plainValueProblem,
  readFrontmatter,
  readMetadata,
  SKILL_PROMPT_OVERHEAD,
  unquote,
} from "../scripts/lint.mjs";
import { POSIX_ONLY, ROOT, tempDir, tree, writeTree } from "./helpers.mjs";

const LINT = join(ROOT, "scripts", "lint.mjs");
const GUIDE = "skills/one/alpha/references/guide.md";
const ALPHA_FILES = ["skills/one/alpha/SKILL.md", "skills/one/alpha/scripts/run.sh"];

/** Writes a small valid pack into a new directory and returns the directory. */
function pack(files = {}) {
  const base = {
    "openclaw.plugin.json": JSON.stringify({
      id: "demo",
      configSchema: { type: "object" },
      skills: ["./skills/one"],
      mcpServers: { demo: { command: "node", args: ["./server.mjs"] } },
      recommendedPrompts: ["Find a skill for this task."],
    }),
    "package.json": JSON.stringify({ openclaw: { extensions: ["./index.js"] } }),
    "index.js": "export default {};\n",
    "server.mjs": "",
    "skills/one/alpha/SKILL.md":
      "---\nname: alpha\ndescription: Does one thing well.\n---\n\n# Alpha\n\nRun `exec` with `{baseDir}/scripts/run.sh`.\n",
    "skills/one/alpha/scripts/run.sh": "#!/bin/sh\n",
    "hooks/package.json": JSON.stringify({ openclaw: { hooks: ["./greet"] } }),
    "hooks/greet/HOOK.md":
      '---\nname: greet\ndescription: "Says hello"\nmetadata: { "openclaw": { "events": ["command:new"] } }\n---\n\n# Greet\n',
    "hooks/greet/handler.js": "export default () => {};\n",
  };
  return tree("lint", { ...base, ...files });
}

/** The same pack without its one skill, for a test that brings its own. */
function packWithout(files) {
  return pack({ ...Object.fromEntries(ALPHA_FILES.map((file) => [file, null])), ...files });
}

const rules = (report) => report.failures.map((failure) => failure.rule);
const messages = (report) => report.failures.map((failure) => failure.message);
const located = (report) => report.failures.map((failure) => `${failure.file}: ${failure.message}`);
const skill = (front, body = "# Alpha\n") => `---\n${front}\n---\n\n${body}`;
const ALPHA = "name: alpha\ndescription: Does one thing.";
const manifest = (extra) =>
  JSON.stringify({ id: "demo", configSchema: {}, skills: ["./skills/one"], ...extra });
const server = (entry) => pack({ "openclaw.plugin.json": manifest({ mcpServers: { x: entry } }) });
const run = (args, options = {}) =>
  spawnSync(process.execPath, [LINT, ...args], { encoding: "utf8", ...options });

// --- this pack ------------------------------------------------------------------------------

test("this pack passes its own lint, and the README states its numbers", () => {
  const report = lintPack(ROOT);
  assert.deepEqual(report.failures, []);
  assert.equal(report.totals.hits, 0);
  assert.ok(report.totals.standing <= MAX_STANDING_TOTAL);
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const stated =
    /\*\*(\d+) skills\*\* written for OpenClaw: (\d+) for .*?, (\d+) deep optimizers, (\d+) for llms files and (\d+) for research/.exec(
      readme,
    );
  assert.notEqual(stated, null, "the README states how many skills the pack holds");
  const family = (name) => report.skills.filter((row) => row.family === name).length;
  assert.deepEqual(stated.slice(1).map(Number), [
    report.totals.skills,
    family("skaas"),
    family("deep-optimizer"),
    family("llms"),
    family("research"),
  ]);
  for (const row of report.skills) {
    assert.ok(readme.includes(`[\`${row.name}\`](${row.path}/SKILL.md)`), `${row.name} is listed`);
  }
  const cost = /add about ([\d,]+) characters/.exec(readme);
  assert.notEqual(cost, null, "the README states the prompt cost");
  const statedCost = Number(cost[1].replace(",", ""));
  assert.ok(Math.abs(statedCost - report.totals.standing) < 100, `README ${statedCost}`);
  const hookPackage = JSON.parse(readFileSync(join(ROOT, "hooks", "package.json"), "utf8"));
  assert.equal(report.hooks.length, hookPackage.openclaw.hooks.length);
});

test("a small valid pack passes", () => {
  const report = lintPack(pack());
  assert.deepEqual(report.failures, []);
  assert.deepEqual(
    report.skills.map((row) => `${row.family}/${row.name}`),
    ["one/alpha"],
  );
  assert.deepEqual(report.hooks, [
    { name: "greet", events: ["command:new"], handler: "handler.js" },
  ]);
});

// --- skills ---------------------------------------------------------------------------------

test("a description of 160 characters or more fails, and 159 passes", () => {
  const description = (length) =>
    pack({ "skills/one/alpha/SKILL.md": skill(`name: alpha\ndescription: ${"x".repeat(length)}`) });
  assert.deepEqual(rules(lintPack(description(MAX_DESCRIPTION + 1))), ["cost"]);
  assert.deepEqual(lintPack(description(MAX_DESCRIPTION)).failures, []);
  assert.deepEqual(
    messages(lintPack(pack({ "skills/one/alpha/SKILL.md": skill("name: alpha") }))),
    ["`description` is missing"],
  );
});

test("the name must equal the directory and a key must be one that OpenClaw reads", () => {
  const withFront = (front) =>
    messages(lintPack(pack({ "skills/one/alpha/SKILL.md": skill(front) })));
  assert.deepEqual(withFront("name: beta\ndescription: Does one thing."), [
    "`name` (beta) differs from the directory (alpha)",
  ]);
  assert.deepEqual(withFront(`${ALPHA}\nwhenToUse: often`), [
    "frontmatter key `whenToUse` is not one that OpenClaw reads",
  ]);
  assert.deepEqual(withFront(`${ALPHA}\nname: alpha`), ["frontmatter key `name` appears twice"]);
});

test("a name is lowercase letters, digits and hyphens, and not too long", () => {
  const named = (name) =>
    lintPack(
      packWithout({
        [`skills/one/${name}/SKILL.md`]: skill(`name: ${name}\ndescription: Does one thing.`),
      }),
    );
  assert.deepEqual(named("good-name-2").failures, []);
  for (const bad of ["Bad_Name", "trailing-", "x".repeat(MAX_NAME + 1)]) {
    assert.match(
      messages(named(bad))[0],
      /`name` must be 1 to 64 lowercase letters, digits and hyphens/,
      bad,
    );
  }
});

test("a skill, and all skills together, may add only so much to the system prompt", () => {
  const long = "n".repeat(MAX_NAME);
  const heavy = lintPack(
    packWithout({
      [`skills/one/${long}/SKILL.md`]: skill(
        `name: ${long}\ndescription: ${"d".repeat(MAX_DESCRIPTION)}`,
      ),
    }),
  );
  assert.deepEqual(rules(heavy), ["cost"]);
  assert.match(messages(heavy)[0], new RegExp(`the limit is ${MAX_STANDING_PER_SKILL}$`));
  // A character that OpenClaw escapes in the prompt costs more than one.
  const escaped = lintPack(
    pack({ "skills/one/alpha/SKILL.md": skill("name: alpha\ndescription: a & b") }),
  );
  assert.equal(
    escaped.skills[0].standing,
    SKILL_PROMPT_OVERHEAD + "alpha".length + "a &amp; b".length,
  );
  const many = {};
  for (let at = 0; at < 40; at += 1) {
    many[`skills/one/skill-${at}/SKILL.md`] = skill(
      `name: skill-${at}\ndescription: ${"d".repeat(150)}`,
    );
  }
  const total = lintPack(pack(many));
  assert.deepEqual(rules(total), ["cost"]);
  assert.match(messages(total)[0], new RegExp(`the limit is ${MAX_STANDING_TOTAL}$`));
});

test("every skill directory needs a SKILL.md, and two skills cannot share a name", () => {
  const empty = lintPack(pack({ "skills/one/beta/notes.md": "# Notes\n" }));
  assert.deepEqual(located(empty), ["skills/one/beta/SKILL.md: the skill has no SKILL.md"]);
  const twin = lintPack(
    pack({
      "openclaw.plugin.json": manifest({ skills: ["./skills/one", "./skills/two"] }),
      "skills/two/alpha/SKILL.md": skill(ALPHA),
    }),
  );
  assert.deepEqual(messages(twin), ["the name alpha is also used by skills/one/alpha"]);
});

test("a skills directory holds skills and nothing else", () => {
  const loose = lintPack(
    pack({ "skills/one/NOTES.md": "Use `Read`.\n", "skills/one/SKILL.md": skill(ALPHA) }),
  );
  assert.deepEqual(located(loose), [
    "skills/one/NOTES.md: a file directly in a skills directory belongs to no skill: move it into a skill",
    "skills/one/SKILL.md: a file directly in a skills directory belongs to no skill: move it into a skill",
  ]);
  assert.deepEqual(messages(lintPack(packWithout({ "skills/one/README.md": null }))), [
    "the skill directory ./skills/one is missing",
    "`skills` names no directory",
  ]);
  assert.deepEqual(messages(lintPack(packWithout({ "skills/one/x.md": "text\n" }))).slice(-1), [
    "the skill directory skills/one holds no skill",
  ]);
  const outside = lintPack(
    pack({ "openclaw.plugin.json": manifest({ skills: ["../", "./skills/one"] }) }),
  );
  assert.deepEqual(messages(outside), ["an entry of `skills` is not a directory of this pack"]);
  assert.deepEqual(
    messages(lintPack(pack({ "openclaw.plugin.json": manifest({ skills: [7] }) }))),
    ["an entry of `skills` is not a directory name", "`skills` names no directory"],
  );
});

test("a description that spans lines fails, because one key sits on one line", () => {
  const report = lintPack(
    pack({
      "skills/one/alpha/SKILL.md": skill(
        "name: alpha\ndescription: >-\n  Folded text\n  on two lines.",
      ),
    }),
  );
  assert.ok(messages(report).some((message) => /not a `key: value` line/.test(message)));
  assert.equal(
    messages(report).some((message) => /`description` is missing/.test(message)),
    false,
    "broken frontmatter is reported once, not again for each field",
  );
});

test("frontmatter with a byte order mark and Windows line ends is read like any other", () => {
  const text = `\u{FEFF}${skill(ALPHA).replaceAll("\n", "\r\n")}`;
  assert.deepEqual(lintPack(pack({ "skills/one/alpha/SKILL.md": text })).failures, []);
  assert.deepEqual([...readFrontmatter(text).keys.keys()], ["name", "description"]);
  assert.equal(readFrontmatter("no frontmatter").errors.length, 1);
  assert.equal(readFrontmatter("---\nname: a\n----\n").errors.length, 1, "`----` closes nothing");
  assert.deepEqual(readFrontmatter("---\n---\n").errors, []);
  const folded = readFrontmatter('---\nmetadata:\n  { "openclaw":\n    { "emoji": "x" } }\n---\n');
  assert.equal(folded.keys.get("metadata"), '{ "openclaw": { "emoji": "x" } }');
});

test("a quoted frontmatter value is read without its quotes", () => {
  assert.equal(unquote('"Says \\"hello\\""'), 'Says "hello"');
  assert.equal(unquote("'It''s here'"), "It's here");
  assert.equal(unquote(" plain "), "plain");
});

test("metadata must be one JSON object with an openclaw object of known keys", () => {
  const withMetadata = (metadata) =>
    messages(
      lintPack(pack({ "skills/one/alpha/SKILL.md": skill(`${ALPHA}\nmetadata: ${metadata}`) })),
    );
  assert.deepEqual(withMetadata('{ "openclaw": { "needs": ["x"] } }'), [
    "`metadata.openclaw.needs` is not a key that OpenClaw reads",
  ]);
  assert.deepEqual(withMetadata('{ "openclaw": { "requires": { "bins": "uv" } } }'), [
    "`requires.bins` is not a list of names",
  ]);
  assert.deepEqual(withMetadata('{ "openclaw": { "requires": ["uv"] } }'), [
    "`requires` is not an object",
  ]);
  assert.deepEqual(withMetadata('{ "other": {} }'), ["`metadata` has no `openclaw` object"]);
  assert.deepEqual(withMetadata('{ "openclaw": { "requires": { "bins": ["uv"] } } }'), []);
  // OpenClaw also reads JSON5. The lint says that it does not, instead of a bare "not JSON".
  assert.match(
    withMetadata('{ openclaw: { "emoji": "x", }, }')[0],
    /^`metadata` is not strict JSON\. OpenClaw also reads JSON5/,
  );
  assert.deepEqual(readMetadata('{ "openclaw": { "requires": { "anyBins": ["a"] } } }').openclaw, {
    requires: { anyBins: ["a"] },
  });
  assert.match(readMetadata("[1]").error, /not a JSON object/);
});

test("a tool, path, variable or alias of another harness fails with the rule that names the fix", () => {
  const cases = [
    ["tool-name", "Use `Read` to open the file."],
    ["tool-phrase", "Call the Agent tool for that."],
    ["tool-id", "Call mcp__skaas__skill_search."],
    ["home-path", "Copy it to ~/.claude/skills/alpha."],
    ["home-path", "Copy it to $HOME/.codex/skills."],
    ["project-path", "Edit .claude/settings.json first."],
    ["project-path", "Edit ./.claude/settings.json first."],
    ["harness-variable", "Read ${CLAUDE_PLUGIN_ROOT}/x."],
    ["harness-key", "Set argument-hint in the frontmatter."],
    ["alias", "Then run /pdo on it."],
    ["alias", "Then hand it to /pdo."],
    ["user-path", "See /Users/alice/notes.md."],
    ["user-path", "It lives in /home/alice"],
    ["user-path", "Open C:\\Users\\alice\\notes.md."],
    ["tool-name", "Track the steps with TodoWrite."],
    ["tool-call", "Allow Bash(git status:*) only."],
    ["tool-call", 'Call Skill(skill: "x") for that.'],
    ["harness-file", "Add the server to .mcp.json."],
    ["harness-file", "Run claude mcp add for it."],
    ["harness-file", "The manifest is .claude-plugin/plugin.json."],
    ["harness-file", "Copy the rules to .cursorrules."],
  ];
  for (const [rule, line] of cases) {
    const report = lintPack(pack({ [GUIDE]: `# Guide\n\n${line}\n` }));
    assert.deepEqual(rules(report), [rule], line);
    assert.match(report.failures[0].message, /^1 hit \(line 3\): /, "the failure names the line");
  }
});

test("a failure names the first lines of many hits, and counts them all", () => {
  const lines = Array.from({ length: 30 }, (_, at) => (at % 2 === 0 ? "Use `Read`." : "Fine."));
  const report = lintPack(pack({ [GUIDE]: `${lines.join("\n")}\n` }));
  assert.match(messages(report)[0], /^15 hits \(line 1, 3, 5, 7, 9, 11, 13, 15, \.\.\.\): /);
  assert.equal(report.skills[0].hits, 15);
  const twice = lintPack(pack({ [GUIDE]: "Use `Read` and `Write`.\n" }));
  assert.match(messages(twice)[0], /^2 hits \(line 1\): /, "a line is named once");
});

test("text that only looks like another harness passes", () => {
  const lines = [
    "Use `read`, then run /alpha.",
    "See docs/path/dr.md and ~/.agents/skills.",
    "Run /pdo.sh or open https://example.com/pdo for more.",
    "The file my.claude/notes is not a harness path.",
    "Homes: /Users/example/x, /home/user, /Users/Shared and https://example.com/home/docs.",
    // The instruction files of a project are files of a repository, in any harness.
    "Read the project's AGENTS.md, CLAUDE.md or GEMINI.md first.",
    "A task(), a read() call, skill(x) and Bash scripts are plain words. So is my.mcp.json.",
  ];
  assert.deepEqual(lintPack(pack({ [GUIDE]: `# Guide\n\n${lines.join("\n")}\n` })).failures, []);
});

test("every file of a skill is read, whatever its name, unless it is not text", () => {
  const where = (files) => lintPack(pack(files)).failures.map((failure) => failure.file);
  const line = "Copy it to ~/.claude/skills/alpha.\n";
  assert.deepEqual(
    where({
      "skills/one/alpha/app.tsx": line,
      "skills/one/alpha/Makefile": line,
      "skills/one/alpha/tools/run.ps1": line,
    }),
    ["skills/one/alpha/Makefile", "skills/one/alpha/app.tsx", "skills/one/alpha/tools/run.ps1"],
  );
  assert.deepEqual(where({ "skills/one/alpha/data.bin": `\u0000${line}` }), []);
});

test("a sample input under evals/fixtures is not an instruction and is not checked", () => {
  const fixtures = "skills/one/alpha/evals/fixtures/case";
  const report = lintPack(
    pack({
      [`${fixtures}/input.md`]: "Use `Read` and ~/.claude/skills. See {baseDir}/missing.md.\n",
      [`${fixtures}/SKILL.md`]: skill("name: sample\ndescription: A skill that a test reads."),
    }),
  );
  assert.deepEqual(report.failures, []);
});

test("an allow entry names its reason and its hits, for one file and one rule", () => {
  const files = { [GUIDE]: "Copy it to ~/.claude/skills/alpha. Use `Read`.\n" };
  const allow = (entry) => JSON.stringify({ [`${GUIDE}::home-path`]: entry });
  const good = { reason: "Documents a harness.", hits: 1 };
  const allowed = lintPack(pack({ ...files, "lint/allow.json": allow(good) }));
  assert.deepEqual(rules(allowed), ["tool-name"], "the entry covers its own rule only");
  assert.equal(allowed.totals.allowed, 1);
  assert.equal(allowed.totals.hits, 1);
  const bad = [
    "Documents a harness.",
    { reason: " ", hits: 1 },
    { reason: "Documents a harness." },
    { reason: "Documents a harness.", hits: 0 },
    { reason: "Documents a harness.", hits: 1.5 },
    { hits: 1 },
    null,
  ];
  for (const entry of bad) {
    const report = lintPack(pack({ ...files, "lint/allow.json": allow(entry) }));
    assert.deepEqual(
      rules(report).sort(),
      ["format", "home-path", "tool-name"],
      JSON.stringify(entry),
    );
    assert.match(messages(report)[0], /needs a `reason` and the number of `hits` that it allows$/);
  }
  const unused = lintPack(pack({ "lint/allow.json": allow(good) }));
  assert.deepEqual(located(unused), [
    `lint/allow.json: the entry ${GUIDE}::home-path allows nothing: remove it`,
  ]);
});

test("a new foreign reference in an allowed file does not pass with the old ones", () => {
  const allow = (hits) =>
    JSON.stringify({ [`${GUIDE}::home-path`]: { reason: "Documents a harness.", hits } });
  const two = { [GUIDE]: "Copy it to ~/.claude/skills/alpha.\nAnd to ~/.codex/skills.\n" };
  const grown = lintPack(pack({ ...two, "lint/allow.json": allow(1) }));
  assert.deepEqual(located(grown), [
    `${GUIDE}: 2 hits, and lint/allow.json allows 1: look at the change, then write the new number or remove the reference`,
  ]);
  assert.deepEqual([grown.totals.allowed, grown.totals.hits], [1, 1]);
  assert.deepEqual(lintPack(pack({ ...two, "lint/allow.json": allow(2) })).failures, []);
  // A number that is too high would leave room for the next reference.
  const shrunk = lintPack(pack({ ...two, "lint/allow.json": allow(3) }));
  assert.match(messages(shrunk)[0], /^2 hits, and lint\/allow\.json allows 3: /);
});

test("a skill that the pack does not ship must be listed under Outside this pack", () => {
  const outside = JSON.stringify({
    skills: ["writing-expert"],
    tools: [{ name: "big-index", pattern: "big_index\\(" }],
  });
  const body = "# Alpha\n\nFor prose use writing-expert. Query big_index(x) first.\n";
  const withBody = (text) =>
    lintPack(
      pack({ "lint/outside.json": outside, "skills/one/alpha/SKILL.md": skill(ALPHA, text) }),
    );
  assert.deepEqual(rules(withBody(body)), ["outside", "outside"]);
  const section = "\n## Outside this pack\n\nOptional: `writing-expert`, `big-index`.\n";
  assert.deepEqual(withBody(`${body}${section}`).failures, []);
  // A name under a later heading is not a declaration.
  const late = "\n## Outside this pack\n\nNothing.\n\n## More\n\n`writing-expert`, `big-index`.\n";
  assert.deepEqual(rules(withBody(`${body}${late}`)), ["outside", "outside"]);
});

test("a skill is also named when it is written as a command, and not as part of a path", () => {
  const outside = JSON.stringify({ skills: ["writing-expert"] });
  const named = (text) =>
    lintPack(pack({ "lint/outside.json": outside, [GUIDE]: `${text}\n` })).skills[0].external;
  for (const text of [
    "Run /writing-expert next.",
    "Use `/writing-expert`.",
    "(/writing-expert)",
    "writing-expert",
  ]) {
    assert.deepEqual(named(text), ["writing-expert"], text);
  }
  for (const text of [
    "see skills/writing-expert/x.md",
    "https://example.com/writing-expert",
    "a writing-expert-tool",
  ]) {
    assert.deepEqual(named(text), [], text);
  }
});

test("a wrong entry in lint/outside.json fails, and does not switch the check off", () => {
  const first = (outside) =>
    messages(lintPack(pack({ "lint/outside.json": JSON.stringify(outside) })))[0];
  assert.equal(first({ skills: "writing-expert" }), "`skills` is not a list");
  assert.equal(first({ tools: {} }), "`tools` is not a list");
  assert.equal(first({ skills: [7] }), "an entry of `skills` is not a name");
  assert.equal(first({ tools: [{ name: "t" }] }), "a tool needs a `name` and a `pattern`");
  assert.equal(
    first({ tools: [{ name: "t", pattern: "(" }] }),
    "the pattern of `t` is not a regular expression",
  );
});

test("a hub keeps its guides as plain files: a second SKILL.md below a skill fails", () => {
  const report = lintPack(
    pack({
      "skills/one/alpha/references/beta/SKILL.md": skill("name: beta\ndescription: Nested."),
    }),
  );
  assert.deepEqual(rules(report), ["cost"]);
});

test("a {baseDir} path must exist in the skill, in the same letters, and stay inside it", () => {
  const body = (path) => ({
    "skills/one/alpha/SKILL.md": skill(ALPHA, `# Alpha\n\nRun ${path}.\n`),
  });
  assert.deepEqual(messages(lintPack(pack({ "skills/one/alpha/scripts/run.sh": null }))), [
    "`{baseDir}/scripts/run.sh` does not exist in the skill",
  ]);
  assert.deepEqual(messages(lintPack(pack(body("`{baseDir}/Scripts/run.sh`")))), [
    "`{baseDir}/Scripts/run.sh` does not exist in the skill",
  ]);
  assert.deepEqual(messages(lintPack(pack(body("`{baseDir}/../alpha/scripts/run.sh`")))), [
    "a `{baseDir}` path leaves the skill with `..`",
  ]);
  const fine = body("`{baseDir}/scripts/`, written as `{baseDir}/...`");
  assert.deepEqual(lintPack(pack(fine)).failures, []);
});

test("a link fails wherever it stands, because a link is not checked", POSIX_ONLY, () => {
  const root = pack();
  symlinkSync(join(root, "index.js"), join(root, "skills", "one", "alpha", "linked.js"));
  symlinkSync(join(root, "skills", "one", "alpha"), join(root, "skills", "one", "linked"));
  symlinkSync(join(root, "index.js"), join(root, "hooks", "greet", "linked.js"));
  assert.deepEqual(located(lintPack(root)), [
    "skills/one/linked: a link is not followed or checked: use a directory",
    "skills/one/alpha/linked.js: a link inside a skill is not followed or checked: use a file",
    "hooks/greet/linked.js: a link is not followed or checked: use a file",
  ]);
});

// --- hooks ----------------------------------------------------------------------------------

test("a hook needs a known event, known keys and a handler", () => {
  const hook = (front) =>
    messages(lintPack(pack({ "hooks/greet/HOOK.md": `---\n${front}\n---\n` })));
  const events = (list) =>
    `name: greet\ndescription: "Says hello"\nmetadata: { "openclaw": { "events": ${JSON.stringify(list)} } }`;
  assert.deepEqual(hook(events(["command:nwe"])), ["OpenClaw emits no event `command:nwe`"]);
  assert.deepEqual(hook(events([])), ["`metadata.openclaw.events` names no event"]);
  assert.deepEqual(hook(`${events(["command:new"])}\nauthor: nobody`), [
    "frontmatter key `author` is not one that OpenClaw reads",
  ]);
  assert.deepEqual(hook(events(["command:new"]).replace("name: greet", "name: other")), [
    "`name` differs from the directory",
  ]);
  assert.deepEqual(hook(events(["command:new"]).replace('"Says hello"', '""')), [
    "`description` is missing",
  ]);
  assert.deepEqual(hook('name: greet\ndescription: "Says hello"'), [
    "`metadata.openclaw.events` is missing",
  ]);
  const requires =
    'name: greet\ndescription: "Says hello"\nmetadata: { "openclaw": { "events": ["command:new"], "requires": { "programs": ["x"] }, "color": "red" } }';
  assert.deepEqual(hook(requires), [
    "`metadata.openclaw.color` is not a key that OpenClaw reads",
    "`requires.programs` is not a key that OpenClaw reads",
  ]);
  assert.match(
    messages(lintPack(pack({ "hooks/greet/handler.js": null })))[0],
    /^the hook has none of handler\.ts, handler\.js, index\.ts, index\.js$/,
  );
});

test("the hook pack lists its hooks, and a hook file may not depend on another harness", () => {
  const unlisted = lintPack(
    pack({
      "hooks/extra/HOOK.md": '---\nname: extra\ndescription: "Extra"\n---\n',
      "hooks/extra/handler.js": "export default () => {};\n",
    }),
  );
  assert.deepEqual(located(unlisted), [
    "hooks/extra: the hook directory is not listed in hooks/package.json",
  ]);
  assert.deepEqual(messages(lintPack(pack({ "hooks/package.json": "{}" }))), [
    "`openclaw.hooks` must list the hook directories",
  ]);
  const gone = pack({ "hooks/package.json": JSON.stringify({ openclaw: { hooks: ["./gone"] } }) });
  assert.ok(located(lintPack(gone)).includes("hooks/gone/HOOK.md: the hook has no HOOK.md"));
  const foreign = lintPack(
    pack({ "hooks/greet/handler.js": "// reads ~/.claude/settings.json\n" }),
  );
  assert.deepEqual(
    foreign.failures.map((failure) => `${failure.file} ${failure.rule}`),
    ["hooks/greet/handler.js home-path"],
  );
  assert.equal(foreign.totals.hits, 1, "the totals count the hook files too");
});

// --- the manifest and the MCP entries -------------------------------------------------------

test("an MCP entry names one transport", () => {
  const first = (entry) => lintPack(server(entry)).failures[0]?.message ?? "passes";
  assert.match(
    first({ command: "node", url: "https://example.com/mcp", transport: "sse" }),
    /exactly one of `command` and `url`/,
  );
  assert.match(first({}), /exactly one of `command` and `url`/);
  assert.match(
    first({ url: "https://example.com/mcp" }),
    /names the `transport` of a remote server/,
  );
  assert.match(first({ url: "ftp://example.com/mcp", transport: "sse" }), /only http and https/);
  assert.match(first({ command: "node", args: "--x" }), /`args` is not a list/);
  assert.match(first("node server.mjs"), /is not an object/);
  assert.equal(first({ url: "https://example.com/mcp", transport: "sse" }), "passes");
});

test("an MCP entry holds no credential: only a bare variable passes", () => {
  const remote = { url: "https://example.com/mcp", transport: "streamable-http" };
  const first = (entry) => lintPack(server(entry)).failures[0]?.message ?? "passes";
  const held = /holds a token or another credential; write only a variable such as `\$\{NAME\}`$/;
  const refused = [
    { ...remote, headers: { Authorization: "Bearer abcdefgh12345678" } },
    { ...remote, headers: { "X-Api-Key": "abcdefgh12345678" } },
    { ...remote, headers: { Authorization: "Bearer sk-live-abcdef${X}" } },
    { ...remote, headers: { Authorization: "${T:-sk-live-abcdef}" } },
    { ...remote, headers: { "X-Trace": "Basic dXNlcjpwYXNzd29yZA==" } },
    { command: "node", env: { DEMO_TOKEN: "abcdefgh12345678" } },
    { command: "node", env: { DATABASE: "postgres://app:hunter2secret@db.example.com/x" } },
    { ...remote, url: "https://user:hunter2x@example.com/mcp" },
    { ...remote, url: "https://example.com/mcp?api_key=abcdefgh123" },
    { ...remote, url: "https://example.com/mcp?api-key=abcdefgh123" },
    { ...remote, url: "https://example.com/mcp?x=1&access-token=abcdefgh123" },
    { command: "node", args: ["--token", "abcdefgh12345678"] },
    { command: "node", args: ["--api-key=abcdefgh12345678"] },
    { command: "npx", args: ["mcp-remote", "--header", "Authorization: Bearer abcdefgh12345678"] },
    { command: "npx", args: ["mcp-remote", "https://example.com/mcp?token=abcdefgh123"] },
    { command: "npx", args: ["mcp-remote", "https://user:hunter2x@example.com/mcp"] },
  ];
  for (const entry of refused) assert.match(first(entry), held, JSON.stringify(entry));
  assert.match(first(refused[0]), /`headers\.Authorization` holds/);
  assert.match(first(refused[5]), /`env\.DEMO_TOKEN` holds/);
  assert.match(first(refused[7]), /the address holds/);
  assert.match(first(refused[11]), /an argument holds/);
  const accepted = [
    { ...remote, headers: { Authorization: "Bearer ${DEMO_TOKEN}" } },
    { ...remote, headers: { "X-Api-Key": "${DEMO_KEY}" } },
    { ...remote, url: "https://${USER}:${PASSWORD}@example.com/mcp" },
    { ...remote, url: "https://example.com/mcp?token=${DEMO_TOKEN}&design=material" },
    { command: "node", args: ["--token", "${DEMO_TOKEN}"], env: { MODE: "fast" } },
    { command: "node", args: ["--token-file", "/run/secrets/demo", "--api-key-env", "DEMO_KEY"] },
    {
      command: "node",
      env: { KEY_FILE: "/run/secrets/demo", OAUTH_SCOPE: "read", AUTHOR: "nobody here" },
    },
  ];
  for (const entry of accepted) assert.equal(first(entry), "passes", JSON.stringify(entry));
});

test("the manifest's prompts follow OpenClaw's limits, and a named file must exist", () => {
  const withPrompts = (prompts) =>
    messages(lintPack(pack({ "openclaw.plugin.json": manifest({ recommendedPrompts: prompts }) })));
  assert.deepEqual(withPrompts(["a", "b", "c", "d"]), [
    "`recommendedPrompts` holds at most 3 prompts",
  ]);
  assert.deepEqual(withPrompts(["x".repeat(MAX_PROMPT_CHARS + 1)]), [
    "a recommended prompt has 129 characters; the limit is 128",
  ]);
  assert.deepEqual(withPrompts(["  "]), [
    "a recommended prompt has 0 characters; the limit is 128",
  ]);
  assert.deepEqual(withPrompts([{}]), ["a recommended prompt is not a text"]);
  // A character counts once, whatever it takes to store, and white space counts once.
  assert.deepEqual(withPrompts(["\u{1F600}".repeat(MAX_PROMPT_CHARS), `a${" ".repeat(300)}b`]), []);
  assert.deepEqual(messages(lintPack(server({ command: "node", args: ["./gone.mjs"] }))), [
    "MCP server `x` names a missing file: ./gone.mjs",
  ]);
  const ready = lintPack(
    pack({
      "mcp/remote.json": JSON.stringify({
        mcp: { servers: { x: { url: "https://example.com" } } },
      }),
    }),
  );
  assert.deepEqual(
    ready.failures.map((failure) => failure.file),
    ["mcp/remote.json"],
    "a ready entry under mcp/ is checked like the manifest's",
  );
  assert.deepEqual(messages(lintPack(pack({ "mcp/empty.json": "{}" }))), [
    "the file has no `mcp.servers` object",
  ]);
});

test("the manifest and the package name what OpenClaw needs to load the plugin", () => {
  const first = (files) => messages(lintPack(pack(files)))[0];
  assert.match(
    first({ "openclaw.plugin.json": manifest({ id: "Bad Id" }) }),
    /^`id` must be lowercase/,
  );
  assert.match(
    first({ "openclaw.plugin.json": JSON.stringify({ id: "demo", skills: ["./skills/one"] }) }),
    /^`configSchema` is required/,
  );
  assert.equal(first({ "package.json": null }), "package.json is missing");
  assert.match(first({ "package.json": "{}" }), /^`openclaw\.extensions` names no entry file/);
  assert.match(first({ "index.js": null }), /^the entry \.\/index\.js is missing/);
  assert.match(
    first({ "openclaw.plugin.json": manifest({ mcpServers: [] }) }),
    /^`mcpServers` is not an object/,
  );
});

test("a name with a control character is printed as a visible code", () => {
  const servers = { "x\u001b[2Jy": { command: "node", url: "https://example.com" } };
  const hostile = lintPack(pack({ "openclaw.plugin.json": manifest({ mcpServers: servers }) }));
  assert.match(hostile.failures[0].message, /^MCP server `x\\x1b\[2Jy` needs/);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for a control character.
  assert.equal(/[\u0000-\u001f]/.test(JSON.stringify(hostile.failures)), false);
});

test("a broken JSON file is one failure, never a crash", () => {
  assert.deepEqual(located(lintPack(pack({ "openclaw.plugin.json": "{ not json" }))), [
    "openclaw.plugin.json: the file is not valid JSON",
  ]);
  assert.deepEqual(located(lintPack(pack({ "openclaw.plugin.json": "[]" }))), [
    "openclaw.plugin.json: the file must hold one JSON object",
  ]);
  assert.deepEqual(located(lintPack(pack({ "openclaw.plugin.json": null }))), [
    "openclaw.plugin.json: the file is missing",
  ]);
  assert.deepEqual(located(lintPack(pack({ "lint/allow.json": "{ not json" }))), [
    "lint/allow.json: the file is not valid JSON",
  ]);
  assert.deepEqual(located(lintPack(pack({ "hooks/package.json": "{ not json" }))), [
    "hooks/package.json: the file is not valid JSON",
  ]);
  // A file where a directory belongs is a failure or nothing, never a crash.
  assert.deepEqual(lintPack(pack({ mcp: "not a directory" })).failures, []);
});

// --- the command ----------------------------------------------------------------------------

test("the command exits with 0, 1 or 2 and prints what failed", () => {
  const good = run(["--root", pack()]);
  assert.equal(good.status, 0);
  assert.match(good.stdout, /All checks passed\./);
  const bad = run([`--root=${pack({ [GUIDE]: "Use `Read`.\n" })}`]);
  assert.equal(bad.status, 1);
  assert.match(
    bad.stdout,
    /^FAIL skills\/one\/alpha\/references\/guide\.md \[tool-name\] 1 hit \(line 1\)/m,
  );
  assert.match(bad.stdout, /Foreign references: 1 failing, 0 allowed with a reason\./);
  assert.match(bad.stdout, /1 check failed\./);
  const json = run(["--json", "--root", pack()]);
  assert.equal(JSON.parse(json.stdout).ok, true);
  assert.equal(run(["--nope"]).status, 2);
  assert.equal(run(["--root"]).status, 2);
  assert.equal(run(["--root", join(tempDir("none"), "missing")]).status, 2);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: node scripts\/lint\.mjs/);
});

test("importing the lint runs nothing, and a large report is not cut in a pipe", () => {
  const code = `await import(${JSON.stringify(LINT)});`;
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(
    imported.stdout,
    "",
    "a file that imports the lint must not print a report and exit",
  );
  assert.equal(isMainModule({ main: true }), true);
  assert.equal(isMainModule({ main: false }), false);
  assert.equal(
    isMainModule({ url: "file:///nowhere/else.mjs" }),
    false,
    "the fallback compares paths",
  );
  const many = {};
  for (let at = 0; at < 400; at += 1) {
    many[`skills/one/alpha/references/guide-${at}.md`] = "Use `Read`.\n";
  }
  const big = run(["--json", "--root", pack(many)]);
  assert.equal(big.status, 1);
  assert.equal(JSON.parse(big.stdout).failures.length, 400, "the whole report arrives");
});

test("the command still checks when it is started through a linked path", POSIX_ONLY, () => {
  const holder = tempDir("link");
  symlinkSync(ROOT, join(holder, "pack"));
  const bad = spawnSync(
    process.execPath,
    [join(holder, "pack", "scripts", "lint.mjs"), "--root", pack({ [GUIDE]: "Use `Read`.\n" })],
    { encoding: "utf8" },
  );
  assert.equal(bad.status, 1, "a run that prints nothing and exits 0 would pass a broken pack");
  assert.match(bad.stdout, /FAIL /);
});

// --- the shared helpers ---------------------------------------------------------------------

test("the shared helpers read text and JSON the same way everywhere", () => {
  assert.equal(normalizeText("\u{FEFF}a\r\nb\rc\n"), "a\nb\nc\n");
  const lineOf = lineIndex("a\nb\n\nd");
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(lineOf), [1, 1, 2, 2, 3, 4, 4]);
  assert.equal(lineIndex("")(0), 1);
  const root = tree("helpers", {
    "bad.json": "{",
    "list.json": "[]",
    "ok.json": '\u{FEFF}{"a":1}',
    "dir.json/x": "",
  });
  assert.deepEqual(readJsonObject(join(root, "ok.json")), { value: { a: 1 }, error: null });
  assert.deepEqual(readJsonObject(join(root, "missing.json")), { value: null, error: null });
  assert.equal(readJsonObject(join(root, "bad.json")).error, "the file is not valid JSON");
  assert.equal(readJsonObject(join(root, "list.json")).error, "the file must hold one JSON object");
  assert.equal(readJsonObject(join(root, "dir.json")).error, "the file could not be read (EISDIR)");
});

test("a tree is listed in order, with links apart and byte code left out", POSIX_ONLY, () => {
  const root = tree("helpers", {
    "b.txt": "",
    "a/z.md": "",
    "a/__pycache__/x.pyc": "",
    "skip/y.md": "",
  });
  symlinkSync(join(root, "b.txt"), join(root, "a", "link"));
  assert.deepEqual(listTree(root, { skipDirs: new Set(["skip"]) }), {
    files: ["a/z.md", "b.txt"],
    links: ["a/link"],
  });
  assert.ok(listTree(root, { byteCode: true }).files.includes("a/__pycache__/x.pyc"));
  assert.deepEqual(listTree(join(root, "missing")), { files: [], links: [] });
  assert.deepEqual(listTree(join(root, "b.txt")), { files: [], links: [] }, "a file is no tree");
});

test("the pattern for a home directory spares placeholders and web addresses", () => {
  const hit = (text) => USER_PATH.test(text);
  for (const text of [
    "/Users/alice",
    "cd /home/alice/x",
    "C:\\Users\\alice",
    "c:\\users\\alice",
    '"C:\\\\Users\\\\alice\\\\x"',
    "d:/Users/alice",
    "file:///Users/alice/x",
    "/mnt/c/Users/alice",
    "/c/Users/alice/x",
    "/Users/\u00e5lice/x",
  ]) {
    assert.equal(hit(text), true, text);
  }
  for (const text of [
    "/Users/example/x",
    "/home/user",
    "/home/<name>/x",
    "/Users/Shared/x",
    "C:\\Users\\Public",
    "/home/$USER",
    "https://example.com/home/docs",
    "/Users/%USERNAME%",
    "GET /users/alice",
  ]) {
    assert.equal(hit(text), false, text);
  }
});

// --- cases from the third review ------------------------------------------------------------

test("a credential is found under every usual way to write its name or pass it", () => {
  const remote = { url: "https://example.com/mcp", transport: "streamable-http" };
  const first = (entry) => lintPack(server(entry)).failures[0]?.message ?? "passes";
  const held = /holds a token or another credential/;
  // Put together here, so that no file of this repository holds a whole sample of a secret.
  const secret = ["abcdefgh", "12345678"].join("");
  const refused = {
    "a camelCase query name": { ...remote, url: `https://example.com/mcp?accessToken=${secret}` },
    "a query after a semicolon": { ...remote, url: `https://example.com/mcp?x=1;token=${secret}` },
    "a token as the user name": { ...remote, url: `https://${secret}abcd@example.com/mcp` },
    "a camelCase variable": { command: "node", env: { clientSecret: secret } },
    "a header without a hyphen": { ...remote, headers: { "X-AuthToken": secret } },
    "a camelCase option": { command: "node", args: ["--authToken", secret] },
    "an option with an underscore": { command: "node", args: [`--api_key=${secret}`] },
    "a variable for docker": { command: "docker", args: ["run", "-e", `SERVICE_TOKEN=${secret}`] },
    "a header for a proxy": {
      command: "npx",
      args: ["mcp-remote", "--header", `X-Api-Key: ${secret}`],
    },
    "a variable in a shell line": { command: "sh", args: ["-c", `API_KEY=${secret} node s.mjs`] },
    "an option inside the command": { command: `node server.mjs --token ${secret}` },
    "a number": { command: "node", env: { API_KEY: 123456789012 } },
    "a nested setting": { ...remote, oauth: { clientSecret: secret } },
  };
  for (const [what, entry] of Object.entries(refused)) assert.match(first(entry), held, what);
  assert.match(first(refused["a nested setting"]), /`oauth\.clientSecret` holds/);
  const accepted = {
    "a user name alone": { command: "git", args: ["clone", "git+ssh://git@example.com/x/y"] },
    "names that describe a credential": {
      command: "node",
      env: { AUTH_MODE: "bearer", TOKEN_LIMIT: "100000", TOKEN_URL: "https://example.com/token" },
    },
    "options that take no credential": {
      command: "node",
      args: ["--auth-type", "oauth2-device", "--no-token", "server.mjs"],
    },
    "a variable as the password": { ...remote, url: "https://app:${PASSWORD}@example.com/mcp" },
    "a variable in a nested setting": { ...remote, oauth: { clientSecret: "${CLIENT_SECRET}" } },
    "a short flag value": { ...remote, url: "https://example.com/mcp?token=on" },
  };
  for (const [what, entry] of Object.entries(accepted)) assert.equal(first(entry), "passes", what);
});

test("a frontmatter value that YAML would not read as text must stand in quotes", () => {
  const described = (value) =>
    messages(
      lintPack(pack({ "skills/one/alpha/SKILL.md": skill(`name: alpha\ndescription: ${value}`) })),
    );
  const syntax = [
    "`description` holds a character that YAML reads as syntax: put the value in quotes",
  ];
  for (const value of [
    "Tool: does things",
    "Use it # with a note",
    "[a, b]",
    "{a: b}",
    "&anchor x",
  ]) {
    assert.deepEqual(described(value), syntax, value);
  }
  const other = [
    "`description` is a number, a truth value or nothing to YAML, not a text: put the value in quotes",
  ];
  for (const value of ["yes", "123", "null", "~", "1e3"])
    assert.deepEqual(described(value), other, value);
  assert.deepEqual(described('"Tool: does things # really"'), []);
  assert.deepEqual(described("Does one thing, then another; ends well."), []);
  const hook =
    '---\nname: greet\ndescription: Says: hello\nmetadata: { "openclaw": { "events": ["command:new"] } }\n---\n';
  assert.deepEqual(messages(lintPack(pack({ "hooks/greet/HOOK.md": hook }))), syntax);
  assert.equal(plainValueProblem("plain words"), null);
  assert.equal(plainValueProblem(""), null);
});

test("a link is reported wherever the pack could hide one", POSIX_ONLY, () => {
  const outside = tree("outside", {
    "ext/SKILL.md": skill("name: ext\ndescription: From outside."),
  });
  const linkedRoot = pack({
    "openclaw.plugin.json": manifest({ skills: ["./skills/one", "./linked"] }),
  });
  symlinkSync(outside, join(linkedRoot, "linked"));
  assert.deepEqual(messages(lintPack(linkedRoot)), [
    "an entry of `skills` is not a directory of this pack",
  ]);
  const onlyLinks = pack();
  mkdirSync(join(onlyLinks, "skills", "one", "gamma"));
  symlinkSync(
    join(outside, "ext", "SKILL.md"),
    join(onlyLinks, "skills", "one", "gamma", "SKILL.md"),
  );
  assert.deepEqual(located(lintPack(onlyLinks)), [
    "skills/one/gamma/SKILL.md: a link inside a skill is not followed or checked: use a file",
    "skills/one/gamma/SKILL.md: the skill has no SKILL.md",
  ]);
  const ready = pack();
  mkdirSync(join(ready, "mcp"));
  symlinkSync(join(ready, "package.json"), join(ready, "mcp", "link.json"));
  assert.deepEqual(located(lintPack(ready)), [
    "mcp/link.json: a link is not followed or checked: use a file",
  ]);
  const named = tree("links", { "real.md": "" });
  symlinkSync(join(named, "real.md"), join(named, "x.pyc"));
  symlinkSync(named, join(named, "__pycache__"));
  assert.deepEqual(listTree(named), { files: ["real.md"], links: ["__pycache__", "x.pyc"] });
});

test(
  "a file that cannot be read is a failure with its path, and the rest is still checked",
  POSIX_ONLY,
  (t) => {
    if (process.getuid?.() === 0) return t.skip("root reads every file");
    const root = pack({ [GUIDE]: "Use `Read`.\n", "skills/one/alpha/locked.md": "x\n" });
    chmodSync(join(root, "skills", "one", "alpha", "locked.md"), 0o000);
    assert.deepEqual(located(lintPack(root)), [
      "skills/one/alpha/locked.md: the file could not be read (EACCES)",
      `${GUIDE}: 1 hit (line 1): use the OpenClaw tool (\`exec\`, \`read\`, \`write\`, \`edit\`, \`web_fetch\`, \`web_search\`, \`sessions_spawn\`, \`ask_user\`) or plain words`,
    ]);
    const odd = lintPack(
      pack({ "openclaw.plugin.json": manifest({ skills: [`./a${String.fromCodePoint(0)}b`] }) }),
    );
    assert.deepEqual(messages(odd), [
      "an entry of `skills` is not a usable path",
      "`skills` names no directory",
    ]);
  },
);

test("a crash of the lint exits with 2 and names the place, never with a pass", POSIX_ONLY, (t) => {
  if (process.getuid?.() === 0) return t.skip("root reads every directory");
  const root = pack();
  const closed = join(root, "skills", "one", "alpha", "scripts");
  chmodSync(closed, 0o000);
  const crashed = run(["--root", root]);
  chmodSync(closed, 0o700);
  assert.equal(crashed.status, 2);
  assert.match(crashed.stderr, /^The lint crashed and checked nothing \(EACCES: .*scripts\)\.$/m);
  assert.equal(crashed.stdout, "");
});

test("details of the format that a careless edit would break", () => {
  const badHook = '---\nname: greet\ndescription: "Says hello"\nmetadata: { openclaw: }\n---\n';
  assert.match(
    messages(lintPack(pack({ "hooks/greet/HOOK.md": badHook })))[0],
    /^`metadata` is not strict JSON/,
  );
  const noName =
    '---\ndescription: "Says hello"\nmetadata: { "openclaw": { "events": ["command:new"] } }\n---\n';
  assert.deepEqual(messages(lintPack(pack({ "hooks/greet/HOOK.md": noName }))), [
    "`name` is missing",
  ]);
  assert.deepEqual(
    readFrontmatter("---\nname: a\n---  \t\nbody\n").errors,
    [],
    "white space after the closing line",
  );
  const remote = { url: "https://example.com/mcp", transport: "sse" };
  const first = (entry) => lintPack(server(entry)).failures[0]?.message ?? "passes";
  assert.equal(first({ ...remote, url: "https://example.com/mcp?token=abcde" }), "passes");
  assert.match(
    first({ ...remote, url: "https://example.com/mcp?token=abcdef" }),
    /the address holds/,
  );
  const withManifest = (extra) =>
    messages(lintPack(pack({ "openclaw.plugin.json": manifest(extra) })));
  assert.deepEqual(withManifest({ recommendedPrompts: "one prompt" }), [
    "`recommendedPrompts` is not a list",
  ]);
  assert.deepEqual(withManifest({ mcpServers: null }), ["`mcpServers` is not an object"]);
  const twice = withManifest({ skills: ["./skills/one", "./skills/one"] });
  assert.deepEqual(twice, [], "a directory that is listed twice is read once");
});

test("the entry file of the plugin must lie inside the pack", () => {
  const holder = tree("holder", { "index.js": "export default {};\n" });
  const root = writeTree(join(holder, "pack"), {});
  const inner = pack();
  const files = {
    "openclaw.plugin.json": manifest({}),
    "package.json": JSON.stringify({ openclaw: { extensions: ["../index.js"] } }),
    "skills/one/alpha/SKILL.md": skill(ALPHA),
  };
  assert.deepEqual(messages(lintPack(writeTree(root, files))), [
    "the entry ../index.js is outside this pack",
  ]);
  assert.deepEqual(lintPack(inner).failures, []);
});

test("another harness's project directory is found however the sentence goes on", () => {
  const hits = (line) => rules(lintPack(pack({ [GUIDE]: `${line}\n` })));
  for (const line of [
    "Look in the .claude/ directory.",
    "Look in `.gemini/`.",
    "Read .codex/_notes first.",
    "Copy it to .hermes/skills",
    "Open .cursor/.credentials.json",
    "It ends with .claude/",
  ]) {
    assert.deepEqual(hits(line), ["project-path"], line);
  }
  assert.deepEqual(hits("The files my.claude/x and a.codex/y are no harness paths."), []);
});

test("a name that a terminal would hide or act on is printed as a code", () => {
  const mark = String.fromCodePoint(0x202e);
  const servers = { [`x${mark}y`]: { command: "node", url: "https://example.com" } };
  const hostile = lintPack(pack({ "openclaw.plugin.json": manifest({ mcpServers: servers }) }));
  assert.match(hostile.failures[0].message, /^MCP server `x\\u202ey` needs/);
  const unknown = run([`--nope${mark}`]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^Unknown argument: --nope\\u202e\nUsage: /);
});

// --- cases from the fourth review -----------------------------------------------------------

/** What the check says about one MCP server entry. */
function mcpProblems(entry) {
  const problems = [];
  checkMcpServer("x", entry, "file.json", (_file, _rule, message) => problems.push(message));
  return problems;
}
const REMOTE = { url: "https://example.com/mcp", transport: "streamable-http" };
// Put together here, so that no file of this repository holds a whole sample of a secret.
const SAMPLE_SECRET = ["s3cr3t", "Value9x"].join("");

test("every name of a tool, an alias and a variable of another harness is found", () => {
  const hits = (line) => rules(lintPack(pack({ [GUIDE]: `# Guide\n\n${line}\n` })));
  const words = ["Read", "Edit", "Write", "Bash", "Glob", "Grep", "Agent", "Task", "Skill"];
  for (const tool of words) {
    assert.deepEqual(hits(`Use \`${tool}\` here.`), ["tool-name"], tool);
    assert.deepEqual(hits(`Call the ${tool} tool.`), ["tool-phrase"], tool);
    assert.deepEqual(hits(`${tool} the file, then stop.`), [], `${tool} as a word`);
  }
  const named = [
    "TodoWrite",
    "TaskCreate",
    "TaskUpdate",
    "TaskList",
    "AskUserQuestion",
    "WebFetch",
    "WebSearch",
    "NotebookEdit",
    "MultiEdit",
    "ExitPlanMode",
    "EnterPlanMode",
    "ToolSearch",
  ];
  for (const tool of named) {
    assert.deepEqual(hits(`Then ${tool} is called.`), ["tool-name"], tool);
    assert.deepEqual(
      hits(`Use \`${tool}\` or the ${tool} tool.`),
      ["tool-name"],
      `${tool}, once each`,
    );
  }
  const aliases = "pdo cdo sko ado deo dqo deso dso ldo lca ph phe ce dmqo taa".split(" ");
  for (const alias of aliases)
    assert.deepEqual(hits(`Then run /${alias} on it.`), ["alias"], alias);
  // `dr` and `cfe` are skills of this pack: OpenClaw's command for each is the skill's own name.
  for (const own of ["dr", "cfe"]) assert.deepEqual(hits(`Then run /${own} on it.`), [], own);
  for (const variable of ["CLAUDE_X", "CODEX_HOME", "CURSOR_Y", "GEMINI_KEY", "$PLUGIN_ROOT/x"]) {
    assert.deepEqual(hits(`Read ${variable} first.`), ["harness-variable"], variable);
  }
  for (const home of ["~/.claude", "$HOME/.codex", "${HOME}/.gemini", "~/.cursor", "~/.hermes"]) {
    assert.deepEqual(hits(`Copy it to ${home}/skills.`), ["home-path"], home);
  }
  for (const dir of [".claude/", ".codex/", ".cursor/", ".gemini/", ".hermes/"]) {
    assert.deepEqual(hits(`Edit ${dir}settings.json first.`), ["project-path"], dir);
  }
  assert.deepEqual(
    DENYLIST.map((rule) => rule.id),
    [
      "tool-name",
      "tool-phrase",
      "tool-call",
      "tool-id",
      "home-path",
      "project-path",
      "harness-file",
      "harness-variable",
      "harness-key",
      "alias",
      "user-path",
    ],
  );
});

test("a placeholder home is no path of a person, and a real one is, in every form", () => {
  const hit = (text) => USER_PATH.test(text);
  const placeholders =
    "example you user me name runner shared guest public default username yourname".split(" ");
  for (const name of placeholders) {
    assert.equal(hit(`/Users/${name}/x`), false, name);
    assert.equal(hit(`/home/${name}`), false, name);
    assert.equal(hit(`/Users/${name}son/x`), true, `${name}son is a name of a person`);
  }
  for (const text of ["/Users/<name>/x", "/home/$USER", "/home/{user}/x", "/Users/%USERNAME%"]) {
    assert.equal(hit(text), false, text);
  }
  for (const text of [
    "/Users/al-ice",
    "/Users/al.ice",
    "/Users/al_ice",
    "C:/Users/alice",
    "c:\\Users\\alice",
  ]) {
    assert.equal(hit(text), true, text);
  }
  for (const before of ["%", "-", ".", "~", "_", "7", "x"]) {
    assert.equal(
      hit(`${before}/Users/alice`),
      false,
      `after ${before} it is part of a longer path`,
    );
  }
});

test("the events that a hook may name are the ones that OpenClaw emits", () => {
  assert.deepEqual(HOOK_EVENTS, [
    "command",
    "command:new",
    "command:reset",
    "command:stop",
    "session",
    "session:auto-reset",
    "session:compact:before",
    "session:compact:after",
    "session:patch",
    "agent",
    "agent:bootstrap",
    "gateway",
    "gateway:startup",
    "gateway:shutdown",
    "gateway:pre-restart",
    "message",
    "message:received",
    "message:transcribed",
    "message:preprocessed",
    "message:sent",
  ]);
  const hook = (event) =>
    `---\nname: greet\ndescription: "Says hello"\nmetadata: { "openclaw": { "events": ["${event}"] } }\n---\n`;
  for (const event of HOOK_EVENTS) {
    assert.deepEqual(lintPack(pack({ "hooks/greet/HOOK.md": hook(event) })).failures, [], event);
  }
  assert.deepEqual(messages(lintPack(pack({ "hooks/greet/HOOK.md": hook("session:end") }))), [
    "OpenClaw emits no event `session:end`",
  ]);
});

test("the limits are the documented numbers, and the cost counts what OpenClaw writes", () => {
  assert.deepEqual(
    [MAX_NAME, MAX_DESCRIPTION, SKILL_PROMPT_OVERHEAD, MAX_STANDING_PER_SKILL, MAX_STANDING_TOTAL],
    [64, 159, 97, 300, 9000],
  );
  // OpenClaw writes these five characters as entities in the skill list of the system prompt.
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
  for (const [char, entity] of Object.entries(entities)) {
    const description = `Reads a ${char} b and c`;
    const report = lintPack(
      pack({
        "skills/one/alpha/SKILL.md": skill(
          `name: alpha\ndescription: '${description.replaceAll("'", "''")}'`,
        ),
      }),
    );
    assert.deepEqual(report.failures, [], char);
    const written = description.replaceAll(char, entity);
    assert.equal(report.skills[0].standing, 97 + "alpha".length + written.length, char);
  }
  // A character outside the basic plane is one character, not two.
  const wide = lintPack(
    pack({
      "skills/one/alpha/SKILL.md": skill(
        `name: alpha\ndescription: Does ${String.fromCodePoint(0x1f600)} well.`,
      ),
    }),
  );
  assert.equal(wide.skills[0].description, "Does x well.".length);
});

test("a description is one line also after its quotes are read", () => {
  const front = (description) => skill(`name: alpha\ndescription: ${description}`);
  const said = (description) =>
    messages(lintPack(pack({ "skills/one/alpha/SKILL.md": front(description) })));
  assert.deepEqual(said('"line one\\nline two"'), [
    "`description` holds a line end or a control character",
  ]);
  assert.deepEqual(said('"   "'), ["`description` is missing"]);
  assert.deepEqual(said('"One line."'), []);
});

test("YAML syntax at the start of a plain value is reported, for every such character", () => {
  for (const char of ["#", "[", "]", "{", "}", "&", "*", "!", "|", ">", "%", "@", "`", ","]) {
    assert.match(plainValueProblem(`${char}value`) ?? "", /reads as syntax/, char);
  }
  for (const value of ["a #b", "a\t#b", "Tool: does", "ends with:"]) {
    assert.match(plainValueProblem(value) ?? "", /reads as syntax/, value);
  }
  for (const value of [
    "~",
    "null",
    "true",
    "No",
    "on",
    "12",
    "-1.5",
    ".5",
    "1e3",
    "0x1F",
    "0o17",
    ".inf",
    "-.Inf",
    ".NaN",
  ]) {
    assert.match(plainValueProblem(value) ?? "", /a number, a truth value or nothing/, value);
  }
  for (const value of [
    "Does one thing.",
    "a#b",
    "version 2",
    "http://example.com/x",
    '"#quoted"',
    "'[quoted]'",
    "",
  ]) {
    assert.equal(plainValueProblem(value), null, value);
  }
});

test("a credential is found under every name that holds one, and no name that only describes", () => {
  const held = /holds a token or another credential/;
  const names = [
    "key",
    "apikey",
    "API_KEY",
    "token",
    "secret",
    "password",
    "passwd",
    "pwd",
    "pass",
    "passphrase",
    "auth",
    "authorization",
    "credential",
    "credentials",
    "cookie",
    "jwt",
    "sig",
    "signature",
    "bearer",
    "pat",
    "clientSecret",
    "X-Api-Key",
  ];
  for (const name of names) {
    assert.match(
      mcpProblems({ command: "node", env: { [name]: SAMPLE_SECRET } })[0] ?? "",
      held,
      name,
    );
    assert.deepEqual(mcpProblems({ command: "node", env: { [name]: "${VALUE}" } }), [], name);
  }
  const suffixes =
    "file path dir env name id ids mode type method scheme url uri endpoint sock socket limit count length budget ttl timeout expiry scope scopes header prefix policy manager ring enabled required".split(
      " ",
    );
  for (const suffix of suffixes) {
    const name = `TOKEN_${suffix.toUpperCase()}`;
    assert.deepEqual(
      mcpProblems({ command: "node", env: { [name]: "written-out-value" } }),
      [],
      name,
    );
  }
  // Fields that OpenClaw documents, with the values that it documents.
  const documented = {
    ...REMOTE,
    auth: "oauth",
    oauth: { authProfileId: "docs:mcp", scope: "docs.read" },
    clientCert: "/etc/ssl/client.crt",
    clientKey: "/etc/ssl/client.key",
  };
  assert.deepEqual(mcpProblems(documented), []);
  assert.match(mcpProblems({ ...REMOTE, auth: SAMPLE_SECRET })[0], held, "another value of auth");
  for (const harmless of ["PATH", "PASSAGE", "SIGNAL_NAME", "AUTHOR", "KEYBOARD", "TOKENIZER"]) {
    assert.deepEqual(
      mcpProblems({ command: "node", env: { [harmless]: "written-out-value" } }),
      [],
      harmless,
    );
  }
});

test("a credential in an address is found in its path, its query and after its #", () => {
  const held = /the address holds a token or another credential/;
  const refused = [
    `https://example.com/api/mcp/s/${"Zm9vYmFy".repeat(3)}12/mcp`,
    "https://example.com/mcp/server/8f14e45fceea167a5a36dedd4bea2543/sse",
    "https://example.com/mcp/6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f/sse",
    `https://example.com/mcp#token=${SAMPLE_SECRET}`,
    `https://example.com/mcp?x=1#access_token=${SAMPLE_SECRET}`,
    `https://example.com/mcp?sig=${SAMPLE_SECRET}`,
    `https://example.com/mcp?pwd=${SAMPLE_SECRET}`,
    `https://example.com/mcp?jwt=${SAMPLE_SECRET}`,
    `https://example.com/mcp?x=1;token=${SAMPLE_SECRET}`,
    `https://user:${SAMPLE_SECRET}@example.com/mcp`,
  ];
  for (const url of refused)
    assert.match(mcpProblems({ ...REMOTE, url })[0] ?? "", held, url.slice(0, 44));
  const accepted = [
    "https://mcp.example.com/v1/<org>",
    "https://mcp.example.com/v1/${SKAAS_ORG}/mcp",
    "https://example.com/downloads/tool-1.2.3-darwin-arm64.tgz",
    "https://example.com/a/short-part-7/mcp?mode=fast&limit=10#section-2",
    "https://example.com/mcp?token=${TOKEN}",
    "https://git@example.com/x/y",
  ];
  for (const url of accepted) assert.deepEqual(mcpProblems({ ...REMOTE, url }), [], url);
});

test("a credential in a line for a shell, or inside an option, is found once", () => {
  const held = /an argument holds a token or another credential/;
  const refused = [
    ["sh", ["-c", `export API_TOKEN=${SAMPLE_SECRET}; node a.js`]],
    ["sh", ["-c", `cd /x && API_TOKEN=${SAMPLE_SECRET} node a.js`]],
    ["sh", ["-c", `env API_TOKEN=${SAMPLE_SECRET} node a.js`]],
    ["sh", ["-c", `node a.js --token ${SAMPLE_SECRET}`]],
    ["sh", ["-c", `node a.js|API_KEY="${SAMPLE_SECRET}" tee log`]],
    ["docker", ["run", `--env=API_TOKEN=${SAMPLE_SECRET}`, "image"]],
    ["docker", ["run", "-e", `API_TOKEN=${SAMPLE_SECRET}`, "image"]],
  ];
  for (const [command, args] of refused) {
    const problems = mcpProblems({ command, args });
    assert.equal(problems.length, 1, args.join(" ").slice(0, 30));
    assert.match(problems[0], held);
  }
  const accepted = [
    ["sh", ["-c", "export API_TOKEN=${API_TOKEN}; node a.js"]],
    ["sh", ["-c", "cd /x && node a.js --no-token --mode fast"]],
    ["docker", ["run", "--env=LOG_LEVEL=verbose", "--env=TOKEN_LIMIT=100000", "image"]],
    ["node", ["server.mjs", "--token"]],
  ];
  for (const [command, args] of accepted)
    assert.deepEqual(mcpProblems({ command, args }), [], args.join(" "));
  // A list under a name that holds a credential is read as that name's values.
  assert.match(
    mcpProblems({ ...REMOTE, headers: { "X-Api-Key": [SAMPLE_SECRET] } })[0],
    /`headers\.X-Api-Key` holds/,
  );
  assert.match(
    mcpProblems({ command: "node", env: { token: [SAMPLE_SECRET] } })[0],
    /`env\.token` holds/,
  );
});

test("a directory of skills that the manifest does not list is reported", () => {
  const report = lintPack(
    pack({
      "skills/hidden/zzz/SKILL.md": skill(
        "name: zzz\ndescription: Not listed.",
        "Copy it to ~/.claude/x.\n",
      ),
      "skills/loose.md": "notes\n",
    }),
  );
  assert.deepEqual(located(report), [
    "skills/hidden: a directory of `skills` that openclaw.plugin.json does not list: list it or remove it",
    "skills/loose.md: a file directly in `skills` belongs to no skill: move it into a skill",
  ]);
  const whole = pack({
    "openclaw.plugin.json": manifest({ skills: ["./skills"] }),
    "skills/one/alpha/SKILL.md": null,
    "skills/one/alpha/scripts/run.sh": null,
    "skills/alpha/SKILL.md": skill(ALPHA),
  });
  assert.deepEqual(
    lintPack(whole).failures,
    [],
    "a manifest that lists `skills` itself lists all of it",
  );
});

test("a link in place of a file or a directory that the lint reads is reported", POSIX_ONLY, () => {
  const outside = tree("outside", {
    "hooks/package.json": JSON.stringify({ openclaw: { hooks: [] } }),
    "allow.json": "{}",
    "mcp/x.json": JSON.stringify({ mcp: { servers: {} } }),
    "manifest.json": manifest({}),
  });
  const links = {
    hooks: "hooks",
    mcp: "mcp",
    "lint/allow.json": "allow.json",
    "openclaw.plugin.json": "manifest.json",
  };
  for (const [path, target] of Object.entries(links)) {
    const gone = {
      "hooks/package.json": null,
      "hooks/greet/HOOK.md": null,
      "hooks/greet/handler.js": null,
    };
    if (path === "openclaw.plugin.json") gone[path] = null;
    const root = pack(path === "hooks" || path === "openclaw.plugin.json" ? gone : {});
    mkdirSync(join(root, "lint"), { recursive: true });
    symlinkSync(join(outside, target), join(root, path));
    const report = lintPack(root);
    assert.ok(
      located(report).includes(
        `${path}: a link is not followed or checked: use a file or a directory`,
      ),
      `${path}: ${located(report).join(" | ")}`,
    );
  }
});

test("an entry file must be a file of this pack, and so must a file that a server names", () => {
  const dir = lintPack(
    pack({ "package.json": JSON.stringify({ openclaw: { extensions: ["./skills"] } }) }),
  );
  assert.deepEqual(messages(dir), ["the entry ./skills is missing or is no file"]);
  const root = pack({
    "openclaw.plugin.json": manifest({
      mcpServers: { demo: { command: "node", args: ["./../outside.mjs"] } },
    }),
  });
  writeTree(join(root, ".."), { "outside.mjs": "" });
  assert.deepEqual(messages(lintPack(root)), [
    "MCP server `demo` names a file outside this pack: ./../outside.mjs",
  ]);
});

test("the report never sends a control character of a name to the terminal", POSIX_ONLY, () => {
  const esc = String.fromCodePoint(27);
  const root = packWithout({
    [`skills/one/al${esc}[31mpha/SKILL.md`]: skill(
      `name: al${esc}[31mpha\ndescription: Does one thing.`,
    ),
  });
  const result = run(["--root", root]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout.includes(esc), false, "no raw escape in the table or a failure");
  assert.match(result.stdout, /al\\x1b\[31mpha/);
});

test("a root that cannot be looked at is a crash, not a failed check", POSIX_ONLY, (t) => {
  if (process.getuid?.() === 0) return t.skip("root reads every directory");
  const closed = tree("closed", { "inner/x.md": "x\n" });
  chmodSync(closed, 0o000);
  const result = run(["--root", join(closed, "inner")]);
  chmodSync(closed, 0o700);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^(?:Not a directory|The lint crashed and checked nothing)/);
  assert.doesNotMatch(result.stderr, /\n\s+at /, "no stack trace");
});

test("the fixture exemption covers evals/fixtures of a skill or of a guide, and nothing else", () => {
  const line = "Copy it to ~/.claude/skills/alpha.\n";
  const where = (files) => lintPack(pack(files)).failures.map((failure) => failure.file);
  assert.deepEqual(
    where({
      "skills/one/alpha/evals/fixtures/a.md": line,
      "skills/one/alpha/references/guide/evals/fixtures/b.md": line,
    }),
    [],
  );
  assert.deepEqual(
    where({
      "skills/one/alpha/scripts/evals/fixtures/c.md": line,
      "skills/one/alpha/references/a/b/evals/fixtures/d.md": line,
      "skills/one/alpha/evals/fixtures.md": line,
    }),
    [
      "skills/one/alpha/evals/fixtures.md",
      "skills/one/alpha/references/a/b/evals/fixtures/d.md",
      "skills/one/alpha/scripts/evals/fixtures/c.md",
    ],
  );
});

test("the command prints its usage on request and refuses a root without a name", () => {
  const help = run(["-h"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: node scripts\/lint\.mjs/);
  for (const args of [["--root="], ["--root"], ["--nope"]]) {
    const result = run(args);
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /^Unknown argument: /);
  }
});
