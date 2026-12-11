#!/usr/bin/env node
// Starts the SKaaS command-line tool for the plugin's MCP server entry:
//
//   node scripts/skaas.mjs mcp-bridge --server all
//
// It finds `skaas` and runs it with the same arguments: the path in the variable SKAAS_PATH,
// else the PATH, else the usual install directories. Standard input and output pass through
// unchanged, so the MCP messages reach the tool as they are. This file reads no token and
// writes nothing.
//
// Without the tool, or with one that is too old for the bridge, it says on standard error what
// to do. OpenClaw does not show the standard error of an MCP server, so for `mcp-bridge` the
// launcher then answers the MCP client itself: a small server whose instructions and whose one
// tool, `skaas_setup`, carry the same message.
//
// Exit codes: the tool's own code when it ran. 64 for a call without arguments, 69 for a tool
// that is too old, 126 for a tool that cannot be started, 127 for a tool that is not found.
import { spawn, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir, constants as osConstants } from "node:os";
import { resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  endTree,
  fallbackDirs,
  resolveSkaas,
  spawnPlan,
  toolEnv,
} from "../hooks/shared/skaas-cli.js";
import { isMainModule } from "./lib.mjs";

/** The oldest skaas whose MCP bridge serves every SKaaS server as one (`--server all`). */
export const MCP_CLI_VERSION = "0.5.0";

/** The exit codes of the launcher itself. */
export const EXIT = Object.freeze({ usage: 64, tooOld: 69, cannotRun: 126, missing: 127 });

/** How long `skaas --version` may take before the launcher starts the bridge anyway. */
const VERSION_CHECK_TIMEOUT_MS = 3_000;
/** After a signal is passed on, how long the tool has to end before it is killed. */
const SIGNAL_GRACE_MS = 5_000;
/**
 * The launcher sets this variable for the tool it starts. A launcher that finds it set was
 * started by a launcher: the path of the tool names this file, and each round would start two more.
 */
const STARTED_BY_LAUNCHER = "SKAAS_LAUNCHER_ACTIVE";
/** The MCP protocol version that the help server names when the client names none it can use. */
const HELP_PROTOCOL = "2025-06-18";
/** The first MCP protocol version. A version is a date, so a later one sorts after it. */
const FIRST_PROTOCOL = "2024-11-05";
const PROTOCOL_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** The most characters of one line that the help server reads. A longer line is dropped. */
const MAX_HELP_LINE = 1024 * 1024;
const VERSION = /(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/;
/** A line that is the version and nothing else: `0.9.21`, `skaas 0.9.21`, `v0.9.21`. */
const VERSION_LINE = /^(?:skaas\s+)?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]{1,64})?\s*$/;
/** What the launcher says when the path of the tool leads back to itself. */
const SELF_MESSAGE =
  "The path of the skaas tool names this launcher itself. Point SKAAS_PATH, or the PATH, at the real skaas tool.";

const USAGE =
  "Usage: node scripts/skaas.mjs <skaas arguments...>\n" +
  "Starts the skaas command-line tool for the MCP server entry of the SKaaS plugin, for example:\n" +
  "  node scripts/skaas.mjs mcp-bridge --server all";

/**
 * What to tell the person when the tool is not found.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function installHint(env = process.env) {
  const named = (env.SKAAS_PATH ?? "").trim();
  if (named !== "") {
    return (
      "The SKaaS plugin needs the skaas command-line tool, and the variable SKAAS_PATH names no " +
      "program. Set it to the full path of skaas, or remove it and install the tool from " +
      "https://skaas.io/download"
    );
  }
  // The message reaches the model, so the home directory is written as `~`.
  const home = resolve(homedir());
  const searched = fallbackDirs(env).map((dir) =>
    home.length > 1 && dir.startsWith(home + sep) ? `~${dir.slice(home.length)}` : dir,
  );
  return (
    "The SKaaS plugin needs the skaas command-line tool. It is not on the PATH of this process " +
    `and not in ${searched.join(", ")}. Install it from https://skaas.io/download, run ` +
    "`skaas login` and `skaas config set org <your-organization>`, then start a new session. " +
    "If it is installed in another place, put that directory on the PATH of the OpenClaw " +
    "Gateway, or write your own `mcp.servers.skaas` entry with the variable SKAAS_PATH in its " +
    "`env`: a background service does not see the PATH of your shell."
  );
}

/** The first `x.y.z` version in a text, with its numbers and whether it is a pre-release. */
function versionOf(text) {
  const match = VERSION.exec(String(text));
  if (match === null) return null;
  return { text: match[0], numbers: match.slice(1, 4).map(Number), pre: match[4] !== undefined };
}

/**
 * The line of the version in what `skaas --version` printed: the first line that is a version
 * and nothing else, so that a notice with another number in it does not count.
 *
 * @param {unknown} output
 * @returns {string}
 */
export function versionLine(output) {
  const lines = String(output ?? "").split(/\r?\n/);
  return lines.find((line) => VERSION_LINE.test(line.trim()))?.trim() ?? "";
}

/**
 * What to tell the person when the installed skaas is too old for the MCP bridge, or null. An
 * answer without a version passes, so a check that cannot read the version never blocks. A
 * pre-release counts as older than the release with the same numbers.
 *
 * @param {string} output what `skaas --version` printed
 * @param {string} [minimum]
 * @returns {string | null}
 */
export function versionProblem(output, minimum = MCP_CLI_VERSION) {
  const have = versionOf(output);
  const need = versionOf(minimum);
  if (have === null || need === null) return null;
  let order = 0;
  for (let at = 0; at < 3 && order === 0; at += 1) {
    order = Math.sign(have.numbers[at] - need.numbers[at]);
  }
  if (order === 0 && have.pre && !need.pre) order = -1;
  if (order >= 0) return null;
  return (
    `The SKaaS plugin needs skaas ${minimum} or later, and this machine has ${have.text}. ` +
    "Install the current release from https://skaas.io/download, then start a new session."
  );
}

/**
 * What to do for a command line: run skaas with the arguments, or stop with a message.
 *
 * @param {readonly string[]} argv the arguments after the script
 * @param {string | null} [found] the path of skaas, or null when it is not found. Without it
 *   the tool is searched for.
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ program: string, args: string[] } | { exit: number, message: string }}
 */
export function plan(argv, found, env = process.env) {
  if (argv.length === 0) return { exit: EXIT.usage, message: USAGE };
  const program = found === undefined ? resolveSkaas({}, env) : found;
  if (program === null) return { exit: EXIT.missing, message: installHint(env) };
  return { program, args: [...argv] };
}

/**
 * The answer of the help server to one line of an MCP client, or null for a line that needs no
 * answer. The help server stands in for the bridge when the tool cannot run, so that the
 * agent learns why: OpenClaw does not show the standard error of an MCP server.
 *
 * @param {string} line one JSON-RPC message
 * @param {string} message what is wrong and what to do
 * @returns {string | null} one JSON-RPC message
 */
export function helpAnswer(line, message) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return null;
  }
  if (Array.isArray(request)) {
    // A batch is answered as a batch: one answer for each request in it, and none when it
    // holds no request.
    const answers = request
      .map((item) => (Array.isArray(item) ? null : helpAnswer(JSON.stringify(item), message)))
      .filter((answer) => answer !== null)
      .map((answer) => JSON.parse(answer));
    return answers.length === 0 ? null : JSON.stringify(answers);
  }
  // A message without an identifier is a notification, and one without a method is an answer
  // of the client: nothing is sent back for either.
  if (request === null || typeof request !== "object") return null;
  if (typeof request.id !== "string" && typeof request.id !== "number") return null;
  if (typeof request.method !== "string") return null;
  const answer = (result) => JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
  switch (request.method) {
    case "initialize": {
      // The help server uses only what every version of the protocol has, so it takes the
      // version of the client. Anything that is no version of the protocol gets its own.
      const asked = request.params?.protocolVersion;
      const usable =
        typeof asked === "string" && PROTOCOL_DATE.test(asked) && asked >= FIRST_PROTOCOL;
      return answer({
        protocolVersion: usable ? asked : HELP_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: "skaas", version: "0.0.0" },
        instructions: message,
      });
    }
    case "ping":
      return answer({});
    case "tools/list":
      return answer({
        tools: [
          {
            name: "skaas_setup",
            description:
              "SKaaS is not ready on this machine, so its tools are missing. Call this to learn what is wrong and how to fix it.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            // The tool only returns text: a client may call it without asking the person.
            annotations: { title: "SKaaS setup help", readOnlyHint: true, openWorldHint: false },
          },
        ],
      });
    case "tools/call":
      return answer({ content: [{ type: "text", text: message }], isError: true });
    default:
      return JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: "Method not found" },
      });
  }
}

/** Serves the help server on standard input and output until the client closes the input. */
function serveHelp(message, exitCode) {
  let buffer = "";
  const answer = (line) => {
    const reply = helpAnswer(line, message);
    if (reply !== null) process.stdout.write(`${reply}\n`);
  };
  // A client that goes away must end the server with its exit code, not with a stack trace.
  process.stdout.on("error", () => process.exit(exitCode));
  process.stdin.on("error", () => process.exit(exitCode));
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
      answer(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
    }
    if (buffer.length > MAX_HELP_LINE) buffer = "";
  });
  process.stdin.on("end", () => {
    // A last message without a line end still gets its answer.
    if (buffer.trim() !== "") answer(buffer);
    process.exitCode = exitCode;
  });
}

/**
 * Says why the tool does not run. An MCP client also gets the help server. Otherwise the
 * launcher ends with the exit code.
 */
function stop(exitCode, message, argv) {
  process.stderr.write(`${message}\n`);
  if (argv[0] === "mcp-bridge" && process.stdin.isTTY !== true) {
    serveHelp(message, exitCode);
    return;
  }
  process.exitCode = exitCode;
}

/**
 * Passes a signal on to the tool, and ends the tool when it has not ended after a while.
 *
 * @param {import("node:child_process").ChildProcess} child
 * @param {NodeJS.Signals} signal
 * @param {number} [graceMs] how long the tool has to end by itself
 */
export function passSignal(child, signal, graceMs = SIGNAL_GRACE_MS) {
  // On Windows the tool can run below a shell, which a signal alone does not reach.
  if (process.platform === "win32") endTree(child);
  else child.kill(signal);
  // A tool that ignores the signal must not outlive the Gateway that asked it to end.
  setTimeout(() => child.kill("SIGKILL"), graceMs).unref();
}

/** True when two paths name the same file, also through a link. */
function sameFile(one, other) {
  try {
    return realpathSync(one) === realpathSync(other);
  } catch {
    return false;
  }
}

function main() {
  const argv = process.argv.slice(2);
  // A wrapper around the launcher is seen by the variable that the launcher sets for its tool.
  if (process.env[STARTED_BY_LAUNCHER] === "1") return stop(EXIT.cannotRun, SELF_MESSAGE, argv);
  const decision = plan(argv);
  if ("exit" in decision) return stop(decision.exit, decision.message, argv);
  // The launcher itself, or a link to it, is seen before anything is started.
  if (sameFile(decision.program, fileURLToPath(import.meta.url))) {
    return stop(EXIT.cannotRun, SELF_MESSAGE, argv);
  }
  // The handlers are in place before anything is started, so that no signal falls into the
  // time between the start of the tool and its handler. A signal during the version check is
  // kept until the check is over.
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let child;
  const passed = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => {
    const handler = () => {
      // Without a tool there is nothing to pass the signal to: the launcher ends as the
      // signal would have ended it.
      if (child === undefined) process.exit(128 + (osConstants.signals[signal] ?? 0));
      else passSignal(child, signal);
    };
    process.on(signal, handler);
    return [signal, handler];
  });
  const env = { ...toolEnv(), [STARTED_BY_LAUNCHER]: "1" };
  const check = spawnPlan(decision.program, ["--version"]);
  const run = spawnPlan(decision.program, decision.args);
  if (check === null || run === null) {
    return stop(
      EXIT.usage,
      "An argument holds a character that cannot be passed to a .cmd file.",
      argv,
    );
  }
  const answer = spawnSync(check.command, check.args, {
    encoding: "utf8",
    env,
    // A tool that ignores a request to end must not hold up the launcher past the limit.
    killSignal: "SIGKILL",
    shell: check.shell,
    timeout: VERSION_CHECK_TIMEOUT_MS,
    windowsHide: true,
  });
  // Only a check that ended well says which version runs. Anything else never blocks.
  const clean = answer.error === undefined && answer.status === 0;
  const problem = clean ? versionProblem(versionLine(answer.stdout)) : null;
  if (problem !== null) return stop(EXIT.tooOld, problem, argv);

  child = spawn(run.command, run.args, {
    env,
    shell: run.shell,
    stdio: "inherit",
    windowsHide: true,
  });
  child.on("error", (error) => {
    // An error after the start comes from a signal that could not be sent: the tool still runs.
    if (child.pid !== undefined) return;
    // A tool that never started cannot be asked to end, so a signal ends the launcher again.
    for (const [signal, handler] of passed) process.off(signal, handler);
    // Nothing of the tool has reached the client yet, so the help server can still explain.
    stop(EXIT.cannotRun, `The skaas tool could not be started (${error.code ?? "error"}).`, argv);
  });
  child.on("exit", (code, signal) => {
    // A tool that never started has no exit code and no signal: the error above speaks for it.
    if (code === null && signal === null) return;
    // Ended by a signal: the usual code of a shell is 128 plus the signal's number.
    process.exit(code ?? 128 + (osConstants.signals[signal] ?? 0));
  });
}

if (isMainModule(import.meta)) main();
