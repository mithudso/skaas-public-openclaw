import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { HOOK_TIMEOUTS } from "../hooks/shared/events.js";
import { fence } from "../hooks/shared/handlers.js";
import { plugin } from "../plugin.js";
import { listTree } from "../scripts/lib.mjs";
import {
  EXIT,
  helpAnswer,
  installHint,
  MCP_CLI_VERSION,
  passSignal,
  plan,
  versionLine,
  versionProblem,
} from "../scripts/skaas.mjs";
import { POSIX_ONLY, ROOT, script, sleep, tempDir } from "./helpers.mjs";

const read = (file) => readFileSync(join(ROOT, file), "utf8");
const manifest = JSON.parse(read("openclaw.plugin.json"));
const pkg = JSON.parse(read("package.json"));
const hookPkg = JSON.parse(read("hooks/package.json"));
const LAUNCHER = join(ROOT, "scripts", "skaas.mjs");

/** Registers the plugin against a stand-in for OpenClaw's plugin API. */
function register(api = {}) {
  const typed = [];
  const internal = [];
  plugin.register({
    pluginConfig: {},
    on: (name, handler, options) => typed.push({ name, handler, options }),
    registerHook: (events, handler, options) => internal.push({ events, handler, options }),
    ...api,
  });
  return { typed, internal };
}

/** A stand-in for the tool that answers `--version` and then runs the given commands. */
function fakeTool(version, body) {
  return script(
    tempDir("tool"),
    "skaas",
    `if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\n${body}`,
  );
}

/** Starts the launcher with a clean environment that names the tool. */
function launch(args, env, input = "") {
  return spawnSync(process.execPath, [LAUNCHER, ...args], {
    encoding: "utf8",
    env: { PATH: "/bin:/usr/bin", ...env },
    input,
    // A launcher that never ends fails its test here, and does not hang the suite.
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
}

// --- the plugin -----------------------------------------------------------------------------

test("the plugin registers its hooks, each with a time budget, and nothing else", () => {
  const { typed, internal } = register();
  assert.deepEqual(
    typed.map((hook) => hook.name),
    ["before_prompt_build", "agent_end", "before_compaction", "session_end"],
  );
  for (const hook of typed) {
    assert.deepEqual(hook.options, { timeoutMs: HOOK_TIMEOUTS[hook.name] }, hook.name);
    assert.ok(hook.options.timeoutMs > 0);
  }
  assert.deepEqual(
    internal.map((hook) => hook.events),
    [["agent:bootstrap"]],
  );
  assert.equal(internal[0].options.name, "skaas-context");
  for (const hook of [...typed, ...internal]) assert.equal(typeof hook.handler, "function");
});

test("the plugin reads its settings when a hook runs, not when it loads", POSIX_ONLY, async () => {
  const tool = script(
    tempDir("settings"),
    "skaas",
    `cat >/dev/null\necho '{"hookSpecificOutput":{"additionalContext":"suggestion"}}'`,
  );
  const api = { pluginConfig: { suggestSkills: false, skaasPath: tool } };
  const typed = {};
  plugin.register({
    get pluginConfig() {
      return api.pluginConfig;
    },
    on: (name, handler) => {
      typed[name] = handler;
    },
    registerHook: () => {},
  });
  assert.equal(await typed.before_prompt_build({ prompt: "p" }, {}), undefined);
  api.pluginConfig = { suggestSkills: true, skaasPath: tool };
  assert.deepEqual(await typed.before_prompt_build({ prompt: "p" }, {}), {
    prependContext: fence("suggestion"),
  });
});

test("each lifecycle hook of the plugin hands the tool its own event", POSIX_ONLY, async () => {
  const dir = tempDir("events");
  const seen = join(dir, "calls.log");
  const tool = script(dir, "skaas", `echo "$*" >> "${seen}"\ncat >/dev/null`);
  const { typed } = register({
    pluginConfig: { workHooks: true, suggestSkills: false, skaasPath: tool },
  });
  const hook = (name) => typed.find((entry) => entry.name === name).handler;
  const context = { sessionId: "s1", workspaceDir: dir };
  await hook("agent_end")({}, context);
  await hook("before_compaction")({}, context);
  await hook("session_end")({ sessionId: "s1", reason: "new" }, { sessionId: "s1" });
  const calls = () => (existsSync(seen) ? readFileSync(seen, "utf8").trim().split("\n") : []);
  for (let waited = 0; calls().length < 3 && waited < 5000; waited += 50) await sleep(50);
  assert.deepEqual(calls(), [
    "work run --agent claude-code --event flush",
    "work run --agent claude-code --event compact",
    "work run --agent claude-code --event end",
  ]);
});

test("the plugin tells OpenClaw's log once why a hook did nothing", async () => {
  const warnings = [];
  const { typed } = register({
    pluginConfig: { skaasPath: "/nonexistent/skaas" },
    logger: { warn: (message) => warnings.push(message) },
  });
  const prompt = typed.find((hook) => hook.name === "before_prompt_build").handler;
  assert.equal(await prompt({ prompt: "p" }, {}), undefined);
  assert.equal(await prompt({ prompt: "p" }, {}), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /skaas tool was not found/);
  const silent = register({ pluginConfig: { skaasPath: "/nonexistent/skaas" } });
  const noLogger = silent.typed.find((hook) => hook.name === "before_prompt_build").handler;
  assert.equal(await noLogger({ prompt: "p" }, {}), undefined, "a host without a logger is fine");
});

// --- the files that describe the plugin -----------------------------------------------------

test("the manifest, the package and the entry agree", () => {
  assert.equal(manifest.id, plugin.id);
  assert.equal(manifest.name, plugin.name);
  assert.equal(manifest.description, plugin.description);
  assert.equal(pkg.description, plugin.description);
  assert.equal(manifest.version, pkg.version);
  assert.equal(hookPkg.version, pkg.version);
  assert.deepEqual(pkg.openclaw.extensions, ["./index.js"]);
  assert.match(read("index.js"), /definePluginEntry\(plugin\)/);
  for (const dir of manifest.skills) assert.ok(statSync(join(ROOT, dir)).isDirectory(), dir);
  // Reading the request needs the conversation access that the person accepts at install.
  assert.deepEqual(manifest.contracts.conversationAccess, ["read"]);
  assert.deepEqual(Object.keys(manifest.configSchema.properties).sort(), [
    "skaasPath",
    "suggestSkills",
    "workHooks",
  ]);
  assert.equal(manifest.configSchema.properties.suggestSkills.default, true);
  assert.equal(manifest.configSchema.properties.workHooks.default, false);
  assert.deepEqual(
    Object.keys(manifest.uiHints).sort(),
    Object.keys(manifest.configSchema.properties).sort(),
  );
});

test("the MCP server entry starts the bridge through the launcher of this pack", () => {
  const server = manifest.mcpServers.skaas;
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["./scripts/skaas.mjs", "mcp-bridge", "--server", "all"]);
  assert.ok(existsSync(join(ROOT, server.args[0])));
  assert.equal(
    JSON.stringify(manifest).includes("mithudso/"),
    false,
    "the pack names no organization of its owner",
  );
});

/** True when the `files` list of package.json ships a path of the repository. */
function shipped(path) {
  const name = path.split(sep).join("/");
  return pkg.files.some((entry) => name === entry || name.startsWith(`${entry}/`));
}

// The `files` list counts when the pack is published as a package. An install from git or from
// a folder copies the whole repository, so nothing can be missing there.
test("everything that the installed plugin loads is in the packed files", () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    assert.ok(shipped(relative(ROOT, file)), `${relative(ROOT, file)} is loaded and not packed`);
    const imports = /(?:\bfrom|\bimport)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g;
    for (const match of readFileSync(file, "utf8").matchAll(imports)) {
      visit(join(dirname(file), match[1]));
    }
  };
  visit(join(ROOT, "index.js"));
  visit(LAUNCHER);
  for (const dir of hookPkg.openclaw.hooks) visit(join(ROOT, "hooks", dir, "handler.js"));
  for (const dir of manifest.skills) assert.ok(shipped(dir.replace(/^\.\//, "")), dir);
  assert.ok(seen.size >= 8, "the walk followed the imports");
});

test("the README names the oldest skaas that the launcher accepts", () => {
  assert.ok(
    read("README.md").includes(`command-line tool ${MCP_CLI_VERSION} or later`),
    "the README and MCP_CLI_VERSION of scripts/skaas.mjs must name the same version",
  );
});

test("no file of the pack's own code and documents holds a character that cannot be seen", () => {
  // A mark that changes the direction of text, or a character without width, can hide what a
  // line does from the person who reviews it. The skills are text of their authors and are
  // checked by the lint.
  const unseen = /(?![\t\n])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
  const own = listTree(ROOT, { skipDirs: new Set([".git", "node_modules", "skills"]) }).files;
  assert.ok(own.length > 20, "the walk found the files");
  for (const file of own) {
    const at = readFileSync(join(ROOT, file), "utf8").search(unseen);
    assert.equal(at, -1, `${file} holds an invisible character at index ${at}`);
  }
});

test("every link of the README leads to a file of this repository that is packed with it", () => {
  const links = [
    ...read("README.md").matchAll(/\]\((?!https?:|#|mailto:)([^)#]+)(?:#[^)]*)?\)/g),
  ].map((match) => match[1]);
  assert.ok(links.length > 30, "the README links its skills");
  for (const link of new Set(links)) {
    assert.ok(existsSync(join(ROOT, link)), `${link} does not exist`);
    assert.ok(shipped(link), `${link} is linked and not packed`);
  }
});

test("the README names every setting and every hook that the plugin registers", () => {
  const text = read("README.md");
  // The first cell of a table row, whatever the width of the column.
  const rowOf = (name) => new RegExp(`^\\| \`${name}\` +\\|`, "m");
  for (const setting of Object.keys(manifest.configSchema.properties)) {
    assert.match(text, rowOf(setting), setting);
  }
  const { typed, internal } = register();
  for (const name of [
    ...typed.map((hook) => hook.name),
    ...internal.flatMap((hook) => hook.events),
  ]) {
    assert.match(text, rowOf(name), name);
  }
  assert.ok(
    text.includes("openclaw plugins install git:github.com/mithudso/skaas-public-openclaw"),
  );
});

// --- the launcher ---------------------------------------------------------------------------

test("the launcher runs skaas, or says what to do", () => {
  assert.deepEqual(plan(["mcp-bridge", "--server", "all"], "/usr/local/bin/skaas"), {
    program: "/usr/local/bin/skaas",
    args: ["mcp-bridge", "--server", "all"],
  });
  const missing = plan(["mcp-bridge"], null, { PATH: "/usr/bin" });
  assert.equal(missing.exit, EXIT.missing);
  assert.match(missing.message, /https:\/\/skaas\.io\/download/);
  assert.match(
    missing.message,
    /SKAAS_PATH/,
    "the hint names the way out for a background service",
  );
  const usage = plan([], "/usr/local/bin/skaas");
  assert.equal(usage.exit, EXIT.usage);
  assert.match(usage.message, /mcp-bridge --server all/);
  // The header of the launcher and the README of a caller name these numbers.
  assert.deepEqual({ ...EXIT }, { usage: 64, tooOld: 69, cannotRun: 126, missing: 127 });
});

test("a wrong SKAAS_PATH is named as the problem", () => {
  assert.match(installHint({ SKAAS_PATH: "/nonexistent/skaas" }), /SKAAS_PATH names no program/);
  assert.doesNotMatch(installHint({}), /names no program/);
});

test("the install hint reaches the model, so it writes the home directory as ~", POSIX_ONLY, () => {
  const hint = installHint({});
  assert.match(hint, /~\/\.local\/bin/);
  assert.equal(hint.includes(homedir()), false);
  assert.doesNotMatch(installHint({ SKAAS_PATH: "   " }), /names no program/, "blank is unset");
  // A home directory that is written with a slash at its end is the same directory.
  const home = process.env.HOME;
  process.env.HOME = `${homedir()}/`;
  try {
    assert.match(installHint({}), /~\/\.local\/bin/);
    assert.equal(installHint({}).includes(`${home}/.local`), false);
  } finally {
    process.env.HOME = home;
  }
});

test("the launcher refuses a skaas that is too old for the bridge", () => {
  assert.equal(versionProblem("0.9.21"), null);
  assert.equal(versionProblem("0.10.0"), null, "numbers are compared as numbers");
  assert.equal(versionProblem("1.0.0-beta.2"), null);
  assert.equal(versionProblem(MCP_CLI_VERSION), null);
  assert.match(
    versionProblem("skaas 0.4.9"),
    /needs skaas 0\.5\.0 or later, and this machine has 0\.4\.9/,
  );
  assert.match(versionProblem("skaas 0.5.0-beta.1"), /this machine has 0\.5\.0-beta\.1/);
  assert.equal(versionProblem("no version here"), null, "an unreadable version never blocks");
});

test("the version is read from the first line that is a version and nothing else", () => {
  assert.equal(versionLine("update available: 0.1.0 -> 0.9.22\nskaas 0.9.21\n"), "skaas 0.9.21");
  assert.equal(versionLine("0.9.21\nrequires node >= 24.16.0\n"), "0.9.21");
  assert.equal(versionLine("skaas 0.9.21\r\n"), "skaas 0.9.21");
  assert.equal(versionLine("v1.2.3-beta.1"), "v1.2.3-beta.1");
  assert.equal(
    versionLine("0.5.0-darwin-arm64"),
    "",
    "a line with more than a version is not read",
  );
  assert.equal(versionLine("no version"), "");
  assert.equal(versionLine(undefined), "");
});

test("the help server tells an MCP client what is wrong", () => {
  const ask = (message) => JSON.parse(helpAnswer(JSON.stringify(message), "Install skaas."));
  const started = ask({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assert.equal(started.id, 1);
  assert.equal(started.result.protocolVersion, "2025-03-26", "the client's version is answered");
  assert.equal(started.result.instructions, "Install skaas.");
  assert.deepEqual(started.result.capabilities, { tools: {} });
  assert.equal(typeof ask({ id: 2, method: "initialize" }).result.protocolVersion, "string");
  const tools = ask({ jsonrpc: "2.0", id: "a", method: "tools/list" }).result.tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["skaas_setup"],
  );
  assert.equal(tools[0].inputSchema.type, "object");
  const called = ask({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "skaas_setup" },
  });
  assert.deepEqual(called.result, {
    content: [{ type: "text", text: "Install skaas." }],
    isError: true,
  });
  assert.deepEqual(ask({ id: 4, method: "ping" }).result, {});
  assert.equal(ask({ id: 5, method: "resources/list" }).error.code, -32601);
  assert.equal(tools[0].annotations.readOnlyHint, true, "a client may call it without asking");
  for (const junk of ["1999-01-01", "latest", 7]) {
    const reply = ask({ id: 6, method: "initialize", params: { protocolVersion: junk } });
    assert.equal(reply.result.protocolVersion, "2025-06-18", String(junk));
  }
  const later = ask({ id: 7, method: "initialize", params: { protocolVersion: "2027-01-01" } });
  assert.equal(later.result.protocolVersion, "2027-01-01");
  const first = ask({ id: 10, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.equal(first.result.protocolVersion, "2024-11-05", "the first version of the protocol");
  // A batch is answered as a batch: one answer for each request, none for a notification.
  const batch = ask([
    { jsonrpc: "2.0", id: 8, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: "b", method: "tools/list" },
    [{ jsonrpc: "2.0", id: 9, method: "ping" }],
  ]);
  assert.deepEqual(
    batch.map((answer) => answer.id),
    [8, "b"],
  );
  assert.deepEqual(batch[0].result, {});
  assert.equal(helpAnswer('[{"jsonrpc":"2.0","method":"notifications/initialized"}]', "x"), null);
  assert.equal(helpAnswer("[]", "x"), null);
  for (const silent of [
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    "not json",
    "null",
    "7",
    '{"id":null,"method":"ping"}',
    '{"jsonrpc":"2.0","id":9,"result":{}}',
  ]) {
    assert.equal(helpAnswer(silent, "x"), null, silent);
  }
});

test("the launcher passes standard input and output through unchanged", POSIX_ONLY, () => {
  const tool = fakeTool("skaas 0.9.21", "cat");
  const message = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
  const run = launch(["mcp-bridge", "--server", "all"], { SKAAS_PATH: tool }, message);
  assert.equal(run.stdout, message);
  assert.equal(run.stderr, "");
  assert.equal(run.status, 0);
});

test(
  "the launcher passes the arguments in order and ends with the tool's exit code",
  POSIX_ONLY,
  () => {
    const tool = fakeTool("0.9.21", 'echo "$@"; exit 7');
    const run = launch(["mcp-bridge", "--server", "all"], { SKAAS_PATH: tool });
    assert.equal(run.stdout.trim(), "mcp-bridge --server all");
    assert.equal(run.status, 7);
  },
);

test("a tool that is too old never starts the bridge", POSIX_ONLY, () => {
  const run = launch(["mcp-bridge"], { SKAAS_PATH: fakeTool("skaas 0.4.9", "echo STARTED") });
  assert.equal(run.status, EXIT.tooOld);
  assert.equal(run.stdout, "", "nothing reaches the MCP client");
  assert.match(run.stderr, /needs skaas 0\.5\.0 or later, and this machine has 0\.4\.9/);
});

test("only a version check that ended well can block the bridge", POSIX_ONLY, () => {
  // A check that fails says nothing about the version, whatever number it prints.
  const failing = script(
    tempDir("tool"),
    "skaas",
    'if [ "$1" = "--version" ]; then echo "module foo-0.2.1 not found" >&2; echo 0.1.0; exit 1; fi\necho STARTED',
  );
  const run = launch(["mcp-bridge"], { SKAAS_PATH: failing });
  assert.equal(run.stdout.trim(), "STARTED");
  assert.equal(run.status, 0);
  const notice = script(
    tempDir("tool"),
    "skaas",
    'if [ "$1" = "--version" ]; then echo "update available: 0.1.0 -> 0.9.22"; echo "skaas 0.9.21"; exit 0; fi\necho STARTED',
  );
  assert.equal(launch(["mcp-bridge"], { SKAAS_PATH: notice }).stdout.trim(), "STARTED");
});

test("a missing tool ends with the install hint on standard error", () => {
  const run = launch(["mcp-bridge"], { SKAAS_PATH: join(tempDir("none"), "skaas") });
  assert.equal(run.status, EXIT.missing);
  assert.equal(run.stdout, "", "a client that asks nothing gets nothing");
  assert.match(run.stderr, /SKAAS_PATH names no program/);
  const ping = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`;
  const other = launch(["--version"], { SKAAS_PATH: join(tempDir("none"), "skaas") }, ping);
  assert.equal(other.status, EXIT.missing);
  assert.equal(other.stdout, "", "only the bridge is an MCP server");
  const usage = launch([], {});
  assert.equal(usage.status, EXIT.usage);
  assert.match(usage.stderr, /^Usage: node scripts\/skaas\.mjs/);
});

test("without the tool the launcher answers an MCP client with what to do", () => {
  const messages = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {} },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "skaas_setup", arguments: {} } },
  ];
  const input = `${messages.map((message) => JSON.stringify(message)).join("\n")}\n`;
  const run = launch(
    ["mcp-bridge", "--server", "all"],
    { SKAAS_PATH: join(tempDir("none"), "skaas") },
    input,
  );
  const answers = run.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    answers.map((answer) => answer.id),
    [1, 2, 3],
    "every request is answered, and the notification is not",
  );
  assert.match(answers[0].result.instructions, /https:\/\/skaas\.io\/download/);
  assert.equal(answers[1].result.tools[0].name, "skaas_setup");
  assert.match(answers[2].result.content[0].text, /SKAAS_PATH names no program/);
  assert.equal(run.status, EXIT.missing, "the exit code still says why");
});

test("a tool that is too old is explained to the MCP client too", POSIX_ONLY, () => {
  const input = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`;
  const run = launch(
    ["mcp-bridge"],
    { SKAAS_PATH: fakeTool("skaas 0.4.9", "echo STARTED") },
    input,
  );
  assert.match(JSON.parse(run.stdout).result.instructions, /needs skaas 0\.5\.0 or later/);
  assert.equal(run.status, EXIT.tooOld);
});

test("a tool that cannot be started is explained to the MCP client too", POSIX_ONLY, () => {
  const broken = script(tempDir("tool"), "skaas", "exit 0");
  writeFileSync(broken, "#!/nonexistent/interpreter\n");
  const silent = launch(["mcp-bridge"], { SKAAS_PATH: broken });
  assert.equal(silent.status, EXIT.cannotRun);
  assert.match(silent.stderr, /could not be started \(ENOENT\)/);
  assert.equal(silent.stdout, "", "a client that asks nothing gets nothing");
  const asked = launch(
    ["mcp-bridge"],
    { SKAAS_PATH: broken },
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`,
  );
  assert.match(JSON.parse(asked.stdout).result.instructions, /could not be started \(ENOENT\)/);
  assert.equal(asked.status, EXIT.cannotRun);
  const other = launch(["whoami"], { SKAAS_PATH: broken });
  assert.equal(other.status, EXIT.cannotRun);
  assert.equal(other.stdout, "");
});

test("a path of the tool that leads back to this launcher stops at once", POSIX_ONLY, () => {
  const dir = tempDir("self");
  symlinkSync(LAUNCHER, join(dir, "skaas"));
  const wrapper = script(
    tempDir("wrapper"),
    "skaas",
    `exec "${process.execPath}" "${LAUNCHER}" "$@"`,
  );
  const ask = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`;
  const paths = {
    "the launcher": LAUNCHER,
    "a link to it": join(dir, "skaas"),
    "a wrapper": wrapper,
  };
  for (const [what, path] of Object.entries(paths)) {
    const started = Date.now();
    const run = launch(
      ["mcp-bridge"],
      { SKAAS_PATH: path, PATH: `/bin:/usr/bin:${dirname(process.execPath)}` },
      ask,
    );
    assert.equal(run.status, EXIT.cannotRun, what);
    assert.match(run.stderr, /names this launcher itself/, what);
    assert.match(JSON.parse(run.stdout).result.instructions, /names this launcher itself/, what);
    assert.ok(Date.now() - started < 10_000, `${what}: no chain of launchers`);
  }
});

test("the help server passes over a line that is too long and answers the next one", () => {
  const long = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${"x".repeat(1_500_000)}"}}`;
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
  const run = launch(
    ["mcp-bridge"],
    { SKAAS_PATH: join(tempDir("none"), "skaas") },
    `${long}\n${ping}\n`,
  );
  assert.deepEqual(JSON.parse(run.stdout), { jsonrpc: "2.0", id: 2, result: {} });
  assert.equal(run.status, EXIT.missing);
});

test(
  "a client that stops reading ends the help server with its exit code",
  POSIX_ONLY,
  async () => {
    const child = spawn(process.execPath, [LAUNCHER, "mcp-bridge"], {
      env: { PATH: "/bin:/usr/bin", SKAAS_PATH: join(tempDir("none"), "skaas") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const ended = new Promise((resolve) => child.on("close", (code) => resolve(code)));
    child.stdin.on("error", () => {});
    child.stdout.destroy();
    const ping = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`;
    for (let sent = 0; sent < 50 && child.exitCode === null; sent += 1) {
      child.stdin.write(ping.repeat(200));
      await sleep(20);
    }
    child.stdin.end();
    assert.equal(await ended, EXIT.missing);
    assert.doesNotMatch(stderr, /EPIPE|node:internal|^\s+at /m, "no stack trace");
  },
);

test(
  "a signal ends the help server after a tool that could not be started",
  POSIX_ONLY,
  async () => {
    const broken = script(tempDir("tool"), "skaas", "exit 0");
    writeFileSync(broken, "#!/nonexistent/interpreter\n");
    const child = spawn(process.execPath, [LAUNCHER, "mcp-bridge"], {
      env: { PATH: "/bin:/usr/bin", SKAAS_PATH: broken },
      // The input stays open, as the input of a server does.
      stdio: ["pipe", "pipe", "pipe"],
    });
    const ended = new Promise((resolve) =>
      child.on("close", (code, signal) => resolve({ code, signal })),
    );
    child.stderr.setEncoding("utf8");
    await new Promise((resolve) => {
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (stderr.includes("could not be started")) resolve();
      });
    });
    child.kill("SIGTERM");
    // A launcher that swallows the signal is ended here, so that the test fails and does not hang.
    const late = setTimeout(() => child.kill("SIGKILL"), 2000);
    const result = await ended;
    clearTimeout(late);
    assert.deepEqual(result, { code: null, signal: "SIGTERM" }, "the signal is not swallowed");
  },
);

test("the help server answers a last message without a line end, and survives a client that leaves", () => {
  const run = launch(
    ["mcp-bridge"],
    { SKAAS_PATH: join(tempDir("none"), "skaas") },
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  );
  assert.deepEqual(JSON.parse(run.stdout), { jsonrpc: "2.0", id: 1, result: {} });
  assert.equal(run.status, EXIT.missing);
});

test("the launcher starts the real tool behind a directory named skaas", POSIX_ONLY, () => {
  const root = tempDir("path");
  mkdirSync(join(root, "a", "skaas"), { recursive: true });
  script(
    join(root, "b"),
    "skaas",
    'if [ "$1" = "--version" ]; then echo 0.9.21; exit 0; fi\necho STARTED',
  );
  const run = launch(["mcp-bridge"], {
    PATH: `${join(root, "a")}:${join(root, "b")}:/bin:/usr/bin`,
  });
  assert.equal(run.stdout.trim(), "STARTED");
  assert.equal(run.status, 0);
});

test(
  "a version check that hangs, even one that ignores the request to end, is cut off",
  POSIX_ONLY,
  () => {
    // `exec` keeps the ignored signal and leaves no process behind when the check is killed.
    const tool = script(
      tempDir("tool"),
      "skaas",
      'if [ "$1" = "--version" ]; then trap "" TERM; exec sleep 30; fi\necho STARTED',
    );
    const started = Date.now();
    const run = launch(["mcp-bridge"], { SKAAS_PATH: tool });
    assert.ok(Date.now() - started < 6000, `startup took ${Date.now() - started} ms`);
    assert.equal(
      run.stdout.trim(),
      "STARTED",
      "a check that cannot finish never blocks the bridge",
    );
  },
);

test(
  "each signal reaches the tool, and the launcher ends as the tool does",
  POSIX_ONLY,
  async () => {
    const tool = fakeTool(
      "0.9.21",
      [
        'trap "echo GOT-TERM; exit 0" TERM',
        'trap "echo GOT-INT; exit 0" INT',
        'trap "echo GOT-HUP; exit 0" HUP',
        "echo READY $$",
        "while :; do sleep 0.1; done",
      ].join("\n"),
    );
    for (const name of ["TERM", "INT", "HUP"]) {
      const child = spawn(process.execPath, [LAUNCHER, "mcp-bridge"], {
        env: { PATH: "/bin:/usr/bin", SKAAS_PATH: tool },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      child.stdout.setEncoding("utf8");
      // `close` comes after the output is read to its end. `exit` can come before that.
      const ended = new Promise((resolve) =>
        child.on("close", (code, signal) => resolve({ code, signal })),
      );
      await new Promise((resolve) => {
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
          if (/READY \d+\n/.test(stdout)) resolve();
        });
      });
      child.kill(`SIG${name}`);
      // A signal that is not passed on leaves the tool running: it is ended here, so that the
      // test fails and does not hang.
      const toolPid = Number(/READY (\d+)/.exec(stdout)[1]);
      const late = setTimeout(() => {
        try {
          process.kill(toolPid, "SIGKILL");
        } catch {
          // The tool is gone already.
        }
      }, 3000);
      const result = await ended;
      clearTimeout(late);
      assert.deepEqual(result, { code: 0, signal: null }, name);
      assert.match(stdout, new RegExp(`GOT-${name}`), name);
    }
  },
);

test(
  "a signal that comes before the tool runs is kept for it, and ends the launcher",
  POSIX_ONLY,
  async () => {
    // The version check takes a while, and the signal arrives in the middle of it.
    const tool = script(
      tempDir("tool"),
      "skaas",
      [
        'if [ "$1" = "--version" ]; then sleep 0.6; echo 0.9.21; exit 0; fi',
        'trap "echo GOT-TERM; exit 0" TERM',
        "echo READY $$",
        "while :; do sleep 0.1; done",
      ].join("\n"),
    );
    const child = spawn(process.execPath, [LAUNCHER, "mcp-bridge"], {
      env: { PATH: "/bin:/usr/bin", SKAAS_PATH: tool },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    const ended = new Promise((resolve) =>
      child.on("close", (code, signal) => resolve({ code, signal })),
    );
    await sleep(250);
    child.kill("SIGTERM");
    // A tool that was left running is ended here, so that the test fails and does not hang.
    const late = setTimeout(() => {
      const pid = Number(/READY (\d+)/.exec(stdout)?.[1]);
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The tool is gone already.
        }
      }
    }, 4000);
    const result = await ended;
    clearTimeout(late);
    // The tool gets the signal as soon as it runs: with its handler in place it ends by itself
    // (0), and before that the signal ends it (143). The launcher is never ended by the signal
    // while a tool that it started runs on.
    assert.equal(result.signal, null, JSON.stringify(result));
    assert.ok([0, 143].includes(result.code), JSON.stringify(result));
  },
);

test("a tool that ignores a signal is killed when its time is over", POSIX_ONLY, async () => {
  const child = spawn("/bin/sh", ["-c", 'trap "" TERM; echo READY; while :; do sleep 0.1; done'], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const ended = new Promise((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.stdout.destroy();
  const started = Date.now();
  passSignal(child, "SIGTERM", 150);
  // Without the kill of the launcher the tool would run on: it is stopped here, with another
  // signal, so that the test fails and does not hang.
  const late = setTimeout(() => child.kill("SIGINT"), 3000);
  const result = await ended;
  clearTimeout(late);
  assert.deepEqual(result, { code: null, signal: "SIGKILL" });
  const took = Date.now() - started;
  assert.ok(took >= 100 && took < 3000, `killed after ${took} ms`);
});

test(
  "a tool that a signal ends gives the launcher the shell's exit code for it",
  POSIX_ONLY,
  () => {
    const run = launch(["mcp-bridge"], { SKAAS_PATH: fakeTool("0.9.21", "kill -KILL $$") });
    assert.equal(run.status, 137);
  },
);
