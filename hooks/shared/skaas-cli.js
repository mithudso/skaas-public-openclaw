// Finds and runs the `skaas` command-line tool for a hook and for the MCP launcher. A hook must
// never fail or slow an agent's turn, so nothing here throws: a missing tool, a timeout or bad
// output all end as "nothing to add", with a reason that the caller can log.
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, win32 } from "node:path";
import process from "node:process";

/** The most characters this file keeps from one run of the tool. A longer answer fails the run. */
export const MAX_OUTPUT_CHARS = 256 * 1024;
/** The most characters of context that one answer of the tool may add to a prompt. */
export const MAX_CONTEXT_CHARS = 12_000;
/** How many runs of the tool may be alive at once. */
export const MAX_ACTIVE_RUNS = 4;
/** How many runs may wait for a free place. A run beyond that is dropped as "busy". */
export const MAX_WAITING_RUNS = 32;
/** How long a found (or missing) tool is remembered before it is searched for again. */
const RESOLVE_TTL_MS = 60_000;
/** How many answers of that search are remembered, for different settings and PATHs. */
const MAX_REMEMBERED_LOOKUPS = 8;
/** How long a run may take when the caller names no limit. */
const DEFAULT_TIMEOUT_MS = 4000;
/** After the tool exits, how long its remaining output may still arrive. */
const EXIT_GRACE_MS = 100;
/** After a run is told to end, how long it has before it is killed. */
const KILL_AFTER_MS = 500;
/** The extensions that Windows can start as a program. */
const WINDOWS_PROGRAMS = new Set([".com", ".exe", ".bat", ".cmd"]);

/** @typedef {"spawn" | "timeout" | "exit" | "busy" | "too-large"} RunFailure */

function pathOf(env) {
  return env.PATH ?? env.Path ?? "";
}

/** The entries of a PATH, as the platform separates them. */
function pathEntries(env, platform) {
  return pathOf(env).split(platform === "win32" ? ";" : delimiter);
}

/** True for a full path of the platform: `/x` everywhere, and `C:\x` on Windows. */
function isFullPath(path, platform) {
  return platform === "win32" ? win32.isAbsolute(path) : isAbsolute(path);
}

function isProgram(file, platform) {
  try {
    accessSync(file, platform === "win32" ? constants.F_OK : constants.X_OK);
    // A directory also passes the access check, and it is not a program.
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function findInDirs(name, dirs, env, platform) {
  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter((extension) => WINDOWS_PROGRAMS.has(extension.toLowerCase()))
      : [""];
  for (const dir of dirs) {
    // A relative entry would be read against the directory the tool starts in: a workspace.
    if (dir === "" || !isFullPath(dir, platform)) continue;
    for (const extension of extensions) {
      const candidate = join(dir, `${name}${extension}`);
      if (isProgram(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * The full path of a program on the PATH, or null. Only absolute PATH entries count. On Windows
 * only program extensions count, because npm also installs a POSIX shell shim that Windows
 * cannot run.
 *
 * @param {string} name the program, such as `skaas`
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @returns {string | null}
 */
export function findOnPath(name, env = process.env, platform = process.platform) {
  return findInDirs(name, pathEntries(env, platform), env, platform);
}

/**
 * Where the tool is usually installed, for a Gateway that runs as a background service and does
 * not see the PATH of the person's shell: beside the running node, and the common directories of
 * the platform.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @returns {string[]}
 */
export function fallbackDirs(env = process.env, platform = process.platform) {
  const beside = dirname(process.execPath);
  if (platform === "win32") {
    return typeof env.APPDATA === "string" && env.APPDATA !== ""
      ? [beside, join(env.APPDATA, "npm")]
      : [beside];
  }
  return [beside, "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")];
}

/** @type {Map<string, { program: string | null, at: number }>} */
const resolved = new Map();

/** Forgets every remembered location of the tool, so that the next call searches again. */
export function forgetResolved() {
  resolved.clear();
}

/**
 * The program to run, or null. A named path wins: the plugin setting `skaasPath`, else the
 * environment variable `SKAAS_PATH`. It must be absolute and name a program, and a wrong one
 * does not fall back to a search. Without a named path the tool is searched on the PATH and
 * then in {@link fallbackDirs}. The answer is remembered for a minute.
 *
 * @param {{ skaasPath?: unknown }} [settings]
 * @param {Record<string, string | undefined>} [env]
 * @param {number} [now] the current time in milliseconds, for a test
 * @returns {string | null}
 */
export function resolveSkaas(settings = {}, env = process.env, now = Date.now()) {
  const setting = typeof settings.skaasPath === "string" ? settings.skaasPath.trim() : "";
  const named = setting !== "" ? setting : (env.SKAAS_PATH ?? "").trim();
  const key = `${named}\0${pathOf(env)}`;
  const hit = resolved.get(key);
  if (hit !== undefined && now - hit.at < RESOLVE_TTL_MS) return hit.program;
  let program;
  if (named !== "") {
    program = isAbsolute(named) && isProgram(named, process.platform) ? named : null;
  } else {
    program =
      findOnPath("skaas", env) ?? findInDirs("skaas", fallbackDirs(env), env, process.platform);
  }
  resolved.set(key, { program, at: now });
  if (resolved.size > MAX_REMEMBERED_LOOKUPS) resolved.delete(resolved.keys().next().value);
  return program;
}

/**
 * The environment for the tool. Its PATH keeps only full paths, and gets the directory of the
 * running node at its end. The tool starts in a workspace and is a node program: an empty or
 * relative PATH entry would let a file of that workspace run as `node`, and a background
 * service can lack node on its PATH. On Windows the shell is also told not to look in the
 * current directory.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @returns {Record<string, string | undefined>}
 */
export function toolEnv(env = process.env, platform = process.platform) {
  const dirs = pathEntries(env, platform).filter((dir) => dir !== "" && isFullPath(dir, platform));
  const beside = dirname(process.execPath);
  if (!dirs.includes(beside)) dirs.push(beside);
  const name = env.PATH === undefined && env.Path !== undefined ? "Path" : "PATH";
  const rest = { ...env };
  // Windows reads the name in any case. A second spelling would carry the unclean value.
  if (platform === "win32") {
    for (const key of Object.keys(rest)) if (/^path$/i.test(key)) delete rest[key];
  }
  return {
    ...rest,
    [name]: dirs.join(platform === "win32" ? ";" : delimiter),
    ...(platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
  };
}

/**
 * How to start a program. Node runs a `.cmd` or `.bat` file only through a shell, and a shell
 * takes one command line, so each part is quoted. The arguments that this pack passes are fixed
 * words; an argument with a quote or a shell character is refused there.
 *
 * @param {string} program
 * @param {readonly string[]} args
 * @param {string} [platform]
 * @returns {{ command: string, args: string[], shell: boolean } | null} null when an argument
 *   cannot be passed safely through the Windows shell
 */
export function spawnPlan(program, args, platform = process.platform) {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(program)) {
    if (args.some((arg) => /["&|<>^%\r\n]/.test(String(arg)))) return null;
    const line = [program, ...args].map((part) => `"${String(part)}"`).join(" ");
    return { command: line, args: [], shell: true };
  }
  return { command: program, args: [...args], shell: false };
}

function signalTree(child, signal) {
  try {
    // A POSIX child leads its own process group, so the signal reaches what it started too.
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // The process is gone already.
  }
}

/**
 * Ends a child process and everything it started: a wrapper script must not leave the tool
 * running. It asks first and kills after a short wait.
 *
 * @param {import("node:child_process").ChildProcess} child
 */
export function endTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => child.kill());
    return;
  }
  signalTree(child, "SIGTERM");
  setTimeout(() => signalTree(child, "SIGKILL"), KILL_AFTER_MS).unref();
}

let active = 0;
/** @type {((granted: boolean) => void)[]} */
const waiting = [];

function takePlace(wait) {
  if (active < MAX_ACTIVE_RUNS) {
    active += 1;
    return Promise.resolve(true);
  }
  if (!wait || waiting.length >= MAX_WAITING_RUNS) return Promise.resolve(false);
  return new Promise((resolve) => waiting.push(resolve));
}

function givePlace() {
  const next = waiting.shift();
  // The place passes straight to the run that waited longest.
  if (next !== undefined) next(true);
  else active -= 1;
}

/**
 * Runs the tool with a JSON payload on standard input.
 *
 * @param {string} program the path that {@link resolveSkaas} returned
 * @param {readonly string[]} args the arguments, such as `["hook", "run", "--agent", "claude-code"]`
 * @param {unknown} payload the event, written as one JSON document
 * @param {{ timeoutMs?: number, cwd?: string, env?: Record<string, string | undefined>, wait?: boolean }} [options]
 *   `wait` makes a run wait for a free place instead of being dropped as "busy" when
 *   {@link MAX_ACTIVE_RUNS} runs are alive. `timeoutMs` counts from the start of the run.
 * @returns {Promise<{ ok: boolean, stdout: string, reason?: RunFailure, code?: number | null }>}
 *   `ok` is true when the tool exited with 0 inside the time limit. Otherwise `reason` says why,
 *   `stdout` is empty, and `code` holds the exit code of a tool that ended with an error.
 */
export async function runSkaas(program, args, payload, options = {}) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, cwd, env = toolEnv(), wait = false } = options;
  if (!(await takePlace(wait))) return { ok: false, stdout: "", reason: "busy" };
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let child;
    let timer;
    let grace;
    const finish = (reason, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      // Stop reading: a process that the tool left behind may hold the output open for long.
      child?.stdout?.destroy();
      givePlace();
      if (reason === undefined) resolve({ ok: true, stdout });
      else resolve({ ok: false, stdout: "", reason, ...(reason === "exit" ? { code } : {}) });
    };
    const ended = (code) => finish(code === 0 ? undefined : "exit", code);
    const plan = spawnPlan(program, args);
    let body;
    try {
      body = JSON.stringify(payload);
    } catch {
      // A payload that cannot be written as JSON must not leave the place taken.
      body = undefined;
    }
    if (plan === null || body === undefined) {
      finish("spawn");
      return;
    }
    try {
      child = spawn(plan.command, plan.args, {
        cwd,
        env,
        shell: plan.shell,
        // Its own process group, so that a timeout can end a wrapper together with the tool.
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      forgetResolved();
      finish("spawn");
      return;
    }
    timer = setTimeout(() => {
      endTree(child);
      finish("timeout");
    }, timeoutMs);
    child.on("error", () => {
      // The program is gone or cannot start: search for it again next time.
      forgetResolved();
      finish("spawn");
    });
    // `close` waits for the output to end, and a process that the tool left behind can hold the
    // output open. So `exit` decides, after a short wait for output that is still on its way.
    child.on("exit", (code) => {
      if (settled) return;
      grace = setTimeout(() => ended(code), EXIT_GRACE_MS);
    });
    child.on("close", ended);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT_CHARS) {
        endTree(child);
        finish("too-large");
      }
    });
    child.stdin.on("error", () => {
      // The tool closed its input early. Its exit code still decides the result.
    });
    child.stdin.end(body);
  });
}

/**
 * Characters that a reader cannot see, except tab and line end: control characters, format
 * characters such as the marks that change the direction of text, and line and paragraph
 * separators. The two joiners stay (U+200C and U+200D) where emoji and scripts need them.
 */
const UNSEEN = /(?![\t\n\u{200C}\u{200D}])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/**
 * A joiner next to a plain character joins nothing: scripts and emoji that need one have it
 * between their own characters. There it could only hide in a word, as in a mark of a block.
 */
const STRAY_JOINER = /(?<=\p{ASCII})[\u{200C}\u{200D}]|[\u{200C}\u{200D}](?=\p{ASCII})/gu;

/**
 * The context text in the tool's answer, or an empty string. The tool answers a hook with
 * `{"hookSpecificOutput": {"additionalContext": "..."}}`, or with nothing. Characters that a
 * reader cannot see are removed, and a text longer than {@link MAX_CONTEXT_CHARS} is cut and
 * says so.
 *
 * @param {string} stdout
 * @returns {string}
 */
export function additionalContext(stdout) {
  const text = String(stdout ?? "").trim();
  if (text === "") return "";
  let context;
  try {
    context = JSON.parse(text)?.hookSpecificOutput?.additionalContext;
  } catch {
    return "";
  }
  if (typeof context !== "string") return "";
  const clean = context.replace(UNSEEN, "").replace(STRAY_JOINER, "").trim();
  if (clean.length <= MAX_CONTEXT_CHARS) return clean;
  // A cut can split a character that takes two code units. Such a half is replaced.
  const cut = clean.slice(0, MAX_CONTEXT_CHARS).toWellFormed();
  return `${cut}\n[SKaaS context cut at ${MAX_CONTEXT_CHARS} characters.]`;
}
