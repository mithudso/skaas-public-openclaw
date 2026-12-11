#!/usr/bin/env node
// Checks that the skills, the hooks, the MCP entries and the manifest of this pack are
// OpenClaw-optimized. It measures three things:
//
//   1. Native format: SKILL.md frontmatter, hook packs, the plugin manifest and the MCP entries
//      follow the formats in OpenClaw's documentation (https://docs.openclaw.ai).
//   2. No foreign dependency: no instruction depends on a tool, path or variable that only
//      another agent harness has, or on a skill that this pack does not ship.
//   3. Small standing cost: OpenClaw puts every skill's name and description into the system
//      prompt, so each description stays short and a hub stays one skill.
//
// Usage: node scripts/lint.mjs [--root <dir>] [--json]
// Exit code 0 when nothing fails, 1 when a check fails, 2 on a usage error or a crash.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  escapeRegExp,
  isMainModule,
  lineIndex,
  listTree,
  normalizeText,
  printable,
  readJsonObject,
  USER_PATH,
} from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE =
  "Usage: node scripts/lint.mjs [--root <dir>] [--json]\n" +
  "Checks the skills, hooks, MCP entries and manifest of an OpenClaw pack.\n" +
  "Exit code 0: nothing fails. 1: a check fails. 2: a usage error or a crash.\n";

/** Frontmatter keys that OpenClaw reads from a SKILL.md, plus `version` and `license`. */
export const SKILL_KEYS = [
  "name",
  "description",
  "version",
  "license",
  "homepage",
  "user-invocable",
  "disable-model-invocation",
  "command-dispatch",
  "command-tool",
  "command-arg-mode",
  "metadata",
];

/** Keys that `metadata.openclaw` may hold in a SKILL.md. */
export const SKILL_METADATA_KEYS = [
  "requires",
  "os",
  "emoji",
  "homepage",
  "primaryEnv",
  "always",
  "install",
  "envVars",
  "skillKey",
];

/** Frontmatter keys that OpenClaw reads from a HOOK.md. */
export const HOOK_KEYS = ["name", "description", "homepage", "metadata"];

/** Keys that `metadata.openclaw` may hold in a HOOK.md. */
export const HOOK_METADATA_KEYS = [
  "events",
  "export",
  "hookKey",
  "emoji",
  "homepage",
  "os",
  "requires",
  "always",
  "install",
];

/** The file names that OpenClaw accepts as a hook's handler, in its order of preference. */
export const HOOK_HANDLERS = ["handler.ts", "handler.js", "index.ts", "index.js"];

/** The internal hook events that OpenClaw emits (docs: automation/hooks/event-types). */
export const HOOK_EVENTS = [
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
];

/** A skill name has at most this many characters. */
export const MAX_NAME = 64;
/** A one-line description has at most this many characters: it must stay under 160. */
export const MAX_DESCRIPTION = 159;
/** OpenClaw's fixed cost of one skill in the system prompt, before its own fields. */
export const SKILL_PROMPT_OVERHEAD = 97;
/** The most characters one skill may add to the system prompt (overhead, name, description). */
export const MAX_STANDING_PER_SKILL = 300;
/** The most characters the whole pack may add to the system prompt, locations not counted. */
export const MAX_STANDING_TOTAL = 9000;
/** A manifest holds at most this many recommended prompts. */
export const MAX_PROMPTS = 3;
/** A recommended prompt has at most this many characters after white space is collapsed. */
export const MAX_PROMPT_CHARS = 128;
/** A failure names at most this many lines of a file. */
const MAX_LINES_NAMED = 8;

/** Tool names of another harness that are also words: they count in code marks or before "tool". */
const WORD_TOOLS = "Read|Edit|Write|Bash|Glob|Grep|Agent|Task|Skill";
/** Tool names of another harness that are no words: they count wherever they stand. */
const NAMED_TOOLS =
  "TodoWrite|TaskCreate|TaskUpdate|TaskList|AskUserQuestion|WebFetch|WebSearch|NotebookEdit|" +
  "MultiEdit|ExitPlanMode|EnterPlanMode|ToolSearch";
const ALIASES = "pdo|cdo|sko|ado|deo|dqo|deso|dso|ldo|lca|ph|phe|ce|dr|cfe|dmqo|taa";

/**
 * Text that makes an instruction depend on another harness. Each rule names what to write
 * instead. A file that must quote one of these as its subject (a skill that audits another
 * harness's files, for example) is listed in lint/allow.json with its reason.
 *
 * The instruction files of a project (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) are not counted:
 * they are files of the repository that an agent of any harness reads, and several skills of
 * this pack are about them.
 */
export const DENYLIST = [
  {
    id: "tool-name",
    pattern: new RegExp(`\`(?:${WORD_TOOLS})\`|\\b(?:${NAMED_TOOLS})\\b`, "g"),
    fix: "use the OpenClaw tool (`exec`, `read`, `write`, `edit`, `web_fetch`, `web_search`, `sessions_spawn`, `ask_user`) or plain words",
  },
  {
    id: "tool-phrase",
    pattern: new RegExp(`\\b(?:${WORD_TOOLS}) tool\\b`, "g"),
    fix: "name the OpenClaw tool or describe the action",
  },
  {
    // A permission rule or a call of another harness, such as `Bash(git status)`.
    id: "tool-call",
    pattern: /\b(?:Bash|Skill)\((?=\S)/g,
    fix: "OpenClaw has no such rule or call: name the command, or the skill, in words",
  },
  {
    id: "tool-id",
    pattern: /\bmcp__[A-Za-z0-9_-]+/g,
    fix: "OpenClaw names an MCP tool `<server>__<tool>`; or name the server and the tool in words",
  },
  {
    id: "home-path",
    pattern: /(?:~|\$HOME|\$\{HOME\})\/\.(?:claude|codex|gemini|cursor|hermes)\b/g,
    fix: "use `{baseDir}` for the skill's own files, or the OpenClaw path",
  },
  {
    // `~/.claude/` and `$HOME/.claude/` belong to the home-path rule and are not counted twice.
    id: "project-path",
    pattern:
      /(?<![\w.-])(?<!(?:~|\$HOME|\$\{HOME\})\/)\.(?:claude|codex|cursor|gemini|hermes)\/(?=[\w.*`'")\s]|$)/gm,
    fix: "OpenClaw reads a project's `skills/` and `.agents/skills/`; name those or say it in general words",
  },
  {
    id: "harness-file",
    pattern:
      /\.claude-plugin\/|(?<![\w/-])\.mcp\.json\b|\bclaude mcp\b|(?<![\w/-])\.cursorrules\b/g,
    fix: "OpenClaw keeps MCP servers in `mcp.servers` (`openclaw mcp set`) and a plugin's manifest in `openclaw.plugin.json`",
  },
  {
    id: "harness-variable",
    pattern: /\b(?:CLAUDE|CODEX|CURSOR|GEMINI)_[A-Z][A-Z0-9_]*\b|\$\{?PLUGIN_ROOT\b/g,
    fix: "use `{baseDir}`; a hook reads the environment that OpenClaw gives it",
  },
  {
    id: "harness-key",
    pattern: /\b(?:allowed-tools|argument-hint|subagent_type)\b/g,
    fix: "OpenClaw has no such key: use `metadata.openclaw` or describe the delegation in words",
  },
  {
    // A period that ends a sentence may follow; a file extension or a path may not.
    id: "alias",
    pattern: new RegExp(`(?<![\\w/.:-])/(?:${ALIASES})(?![\\w/-]|\\.\\w)`, "g"),
    fix: "OpenClaw's command is the skill's own name, such as `/prompt-deep-optimizer`",
  },
  {
    id: "user-path",
    // The flags of the shared pattern are kept: it names letters by their Unicode class.
    pattern: new RegExp(USER_PATH.source, `${USER_PATH.flags}g`),
    fix: "no path of one person's machine: use `{baseDir}`, `~` or a placeholder",
  },
];

/** A header, variable, option or query name that holds a credential: the word stands alone. */
const SENSITIVE_NAME =
  /(?:^|[^a-z])(?:key|apikey|token|secret|password|passwd|pwd|pass|passphrase|auth|authorization|credentials?|cookie|jwt|sig|signature|bearer|pat)(?:$|[^a-z])/i;
/** A name that says where or how a credential is used, and holds none itself. */
const REFERENCE_NAME =
  /[-_](?:file|path|dir|env|name|id|ids|mode|type|method|scheme|url|uri|endpoint|sock|socket|limit|count|length|budget|ttl|timeout|expiry|scope|scopes|header|prefix|policy|manager|ring|enabled|required)$/i;
/** Fields that name the file of a key or a certificate, as OpenClaw documents `clientKey`. */
const KEY_FILE_NAME = /^client[_-]?(?:key|cert)$/i;
/** A part of the path of an address that is as long and as mixed as a token. */
const OPAQUE_PART = /^(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A value that is nothing but a variable, with or without the word of an HTTP scheme. */
const PLACEHOLDER = /^(?:(?:bearer|basic)\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i;
/** A token that is written out after the word of an HTTP scheme. */
const WRITTEN_TOKEN = /(?:bearer|basic)\s+(?!\$\{[A-Za-z_][A-Za-z0-9_]*\}(?:\s|$))\S{8,}/i;
/** The fewest characters of a value that count as a credential and not as a flag. */
const MIN_CREDENTIAL_CHARS = 6;
/** A user name in an address that is this long is a token, as in `https://<token>@host`. */
const MIN_TOKEN_USER_CHARS = 16;

/** True for a name that holds a credential, such as `token`, `API_KEY` or `clientSecret`. */
function credentialName(name) {
  // A capital after a small letter starts a new word: `accessToken` reads as `access_Token`.
  const words = String(name).replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  if (KEY_FILE_NAME.test(String(name))) return false;
  return SENSITIVE_NAME.test(words) && !REFERENCE_NAME.test(words);
}

/** True for a text or a number that is written out where only a variable may stand. */
function writtenOut(value) {
  if (typeof value !== "string" && typeof value !== "number") return false;
  const text = String(value);
  return text.length >= MIN_CREDENTIAL_CHARS && !PLACEHOLDER.test(text);
}

/** The number of characters as a person counts them, not UTF-16 units. */
function charCount(text) {
  return [...text].length;
}

/** The length of a text after OpenClaw escapes it for the skill list in the system prompt. */
function promptLength(text) {
  const extra = { "&": 4, "<": 3, ">": 3, '"': 5, "'": 5 };
  let length = 0;
  for (const char of text) length += 1 + (extra[char] ?? 0);
  return length;
}

/**
 * True when an address holds a password, a token as its user name, a token as a part of its
 * path, or a credential in its query or after its `#`.
 */
function addressHoldsCredential(text) {
  const userinfo = /:\/\/([^/?#@\s]*)@/.exec(text);
  if (userinfo !== null) {
    const variable = /^\$\{\w+\}$/;
    const colon = userinfo[1].indexOf(":");
    const user = colon === -1 ? userinfo[1] : userinfo[1].slice(0, colon);
    // A user name alone, as in `git@host`, is no credential unless it is as long as a token.
    if (colon !== -1 && !variable.test(userinfo[1].slice(colon + 1))) return true;
    if (colon === -1 && user.length >= MIN_TOKEN_USER_CHARS && !variable.test(user)) return true;
  }
  // A hosted service often puts the token of an account into the path of its address.
  const address = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*([^?#\s]*)/i.exec(text);
  if (address?.[1].split("/").some((part) => OPAQUE_PART.test(part) || UUID.test(part))) {
    return true;
  }
  const query = text.search(/[?#]/);
  if (query === -1) return false;
  for (const pair of text.slice(query + 1).split(/[&;#?]/)) {
    const cut = pair.indexOf("=");
    if (cut !== -1 && credentialName(pair.slice(0, cut)) && writtenOut(pair.slice(cut + 1))) {
      return true;
    }
  }
  return false;
}

/**
 * What YAML makes of a frontmatter value that is written without quotes, when that is not the
 * text itself, or null. OpenClaw reads YAML, so such a value would reach it as a number, a
 * list or nothing at all, or as an error that makes it pass over the skill. The check is
 * stricter than YAML on purpose: it also refuses what only some YAML readers take as a truth
 * value, so that a file reads the same everywhere.
 *
 * @param {string} value the text after `key: `
 * @returns {string | null}
 */
export function plainValueProblem(value) {
  const text = value.trim();
  if (text === "" || /^["']/.test(text)) return null;
  if (/^[#[\]{}&*!|>%@`,]/.test(text) || /\s#/.test(text) || /:(?:\s|$)/.test(text)) {
    return "holds a character that YAML reads as syntax: put the value in quotes";
  }
  if (
    /^(?:~|null|true|false|yes|no|on|off|y|n|[-+]?\.?\d[\d_.]*(?:e[-+]?\d+)?|0x[\da-f]+|0o[0-7]+|[-+]?\.(?:inf|nan))$/i.test(
      text,
    )
  ) {
    return "is a number, a truth value or nothing to YAML, not a text: put the value in quotes";
  }
  return null;
}

/**
 * Reads the frontmatter of a SKILL.md or HOOK.md. Every key must sit on one line. That is
 * stricter than YAML on purpose: a file in this form is read the same way by a YAML reader
 * and by a reader that takes one line for each key. `metadata` may instead be `metadata:`
 * followed by indented lines that together hold one JSON object.
 *
 * @param {string} source the file's text; a byte order mark and `\r\n` line ends are accepted
 * @returns {{ keys: Map<string, string>, errors: string[] }}
 */
export function readFrontmatter(source) {
  const text = normalizeText(source);
  const keys = new Map();
  if (!text.startsWith("---\n")) {
    return { keys, errors: ["the file does not start with a `---` frontmatter line"] };
  }
  // The closing line is `---` alone on a line; `----` or `---x` is not one.
  const closer = /\n---[ \t]*(?=\n|$)/g;
  closer.lastIndex = 3;
  const close = closer.exec(text);
  if (close === null) return { keys, errors: ["the frontmatter has no closing `---` line"] };
  const errors = [];
  const lines = text.slice(4, close.index).split("\n");
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    if (line.trim() === "") continue;
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?: (.*)|)$/.exec(line);
    if (match === null) {
      errors.push(
        `frontmatter line ${at + 1} is not a \`key: value\` line: ${JSON.stringify(line.slice(0, 60))}`,
      );
      continue;
    }
    const key = match[1];
    let value = match[2] ?? "";
    if (key === "metadata" && value.trim() === "") {
      const parts = [];
      while (at + 1 < lines.length && /^\s+\S/.test(lines[at + 1])) {
        at += 1;
        parts.push(lines[at].trim());
      }
      value = parts.join(" ");
    }
    if (keys.has(key)) errors.push(`frontmatter key \`${key}\` appears twice`);
    keys.set(key, value);
  }
  return { keys, errors };
}

/** A frontmatter scalar without its quotes. */
export function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

/** The `openclaw` object of a `metadata` value, or an error text. */
export function readMetadata(value) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return {
      error:
        "`metadata` is not strict JSON. OpenClaw also reads JSON5, and this lint reads JSON only: quote every key and leave out a comma after the last entry",
    };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "`metadata` is not a JSON object" };
  }
  const openclaw = parsed.openclaw;
  if (openclaw === null || typeof openclaw !== "object" || Array.isArray(openclaw)) {
    return { error: "`metadata` has no `openclaw` object" };
  }
  return { openclaw };
}

function checkRequires(requires, where, fail) {
  if (requires === undefined) return;
  if (requires === null || typeof requires !== "object" || Array.isArray(requires)) {
    fail(where, "format", "`requires` is not an object");
    return;
  }
  for (const [key, list] of Object.entries(requires)) {
    if (!["bins", "anyBins", "env", "config"].includes(key)) {
      fail(where, "format", `\`requires.${key}\` is not a key that OpenClaw reads`);
    } else if (
      !Array.isArray(list) ||
      list.some((item) => typeof item !== "string" || item === "")
    ) {
      fail(where, "format", `\`requires.${key}\` is not a list of names`);
    }
  }
}

/**
 * Checks one MCP server entry in OpenClaw's `mcp.servers` shape: its transport, and that no
 * credential is written out in it. Under a name that holds a credential (`token`, `API_KEY`,
 * `clientSecret`), anywhere in the entry, only a variable such as `${NAME}` or `Bearer ${NAME}`
 * may stand: text around a variable and a default inside one are written out. An address with
 * a password and a token after `Bearer` fail under any name.
 */
export function checkMcpServer(name, entry, where, fail) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    fail(where, "format", `MCP server \`${name}\` is not an object`);
    return;
  }
  const reported = new Set();
  const credential = (what) => {
    // An argument can match as a whole and again as one of its words: it is said once.
    if (reported.has(what)) return;
    reported.add(what);
    fail(
      where,
      "format",
      `MCP server \`${name}\`: ${what} holds a token or another credential; write only a variable such as \`\${NAME}\``,
    );
  };
  const hasCommand = typeof entry.command === "string" && entry.command !== "";
  const hasUrl = typeof entry.url === "string" && entry.url !== "";
  if (hasCommand === hasUrl) {
    fail(where, "format", `MCP server \`${name}\` needs exactly one of \`command\` and \`url\``);
  }
  if (hasUrl) {
    if (!/^https?:\/\//.test(entry.url)) {
      fail(where, "format", `MCP server \`${name}\`: only http and https addresses are allowed`);
    }
    if (!["streamable-http", "sse"].includes(entry.transport)) {
      fail(
        where,
        "format",
        `MCP server \`${name}\`: this pack names the \`transport\` of a remote server (\`streamable-http\` or \`sse\`), so that a reader need not know OpenClaw's default`,
      );
    }
    if (addressHoldsCredential(entry.url)) credential("the address");
  }
  if (entry.args !== undefined && !Array.isArray(entry.args)) {
    fail(where, "format", `MCP server \`${name}\`: \`args\` is not a list`);
  }

  // The words of the command line: what follows the program in `command`, then `args`.
  const words = hasCommand ? entry.command.trim().split(/\s+/).slice(1) : [];
  const given = [...words, ...(Array.isArray(entry.args) ? entry.args.map(String) : [])];
  // An argument with spaces in it is a line for a shell: its words are arguments too.
  const args = given.flatMap((arg) =>
    /\s/.test(arg) ? [arg, ...arg.split(/[\s;&|]+/).filter((word) => word !== "")] : [arg],
  );
  const assignment = /^["']?([A-Za-z_][\w.-]*)=([\s\S]+)$/;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (addressHoldsCredential(arg) || WRITTEN_TOKEN.test(arg)) {
      credential("an argument");
      continue;
    }
    // `NAME=value`, as after `docker run -e`, and `Header: value`, as after `--header`.
    const assigned = /^([A-Za-z_][\w.-]*)(?:=|:\s+)([\s\S]+)$/.exec(arg);
    if (assigned !== null && credentialName(assigned[1]) && writtenOut(assigned[2])) {
      credential("an argument");
      continue;
    }
    // `--token=value`, or `--token` followed by its value. `--no-token` takes no value.
    const option = /^(--?[A-Za-z][\w-]*)(?:=(.*))?$/.exec(arg);
    if (option === null || !credentialName(option[1]) || /^--?no-/.test(option[1])) continue;
    const value = option[2] ?? args[at + 1];
    if (value !== undefined && !value.startsWith("-") && writtenOut(value)) {
      credential("an argument");
    }
  }
  // `--env=NAME=value`: the option holds an assignment.
  for (const arg of args) {
    const held = assignment.exec(/^--?[A-Za-z][\w-]*=(.*)$/.exec(arg)?.[1] ?? "");
    if (held !== null && credentialName(held[1]) && writtenOut(held[2])) credential("an argument");
  }

  // Every other value of the entry, however deep: headers, env, oauth settings and the rest.
  const walk = (value, path, key) => {
    if (value !== null && typeof value === "object") {
      for (const [inner, child] of Object.entries(value)) {
        // An item of a list stands under the name of the list.
        const listed = Array.isArray(value);
        walk(child, listed ? path : `${path}.${inner}`, listed ? key : inner);
      }
      return;
    }
    if (typeof value !== "string" && typeof value !== "number") return;
    const text = String(value);
    if (text === "" || PLACEHOLDER.test(text)) return;
    // `auth: "oauth"` says how OpenClaw signs in, and holds nothing.
    if (path === ".auth" && text === "oauth") return;
    const named = credentialName(key) && writtenOut(value);
    if (named || WRITTEN_TOKEN.test(text) || addressHoldsCredential(text)) {
      credential(`\`${path.slice(1)}\``);
    }
  };
  for (const [key, value] of Object.entries(entry)) {
    if (!["command", "args", "url", "transport"].includes(key)) walk(value, `.${key}`, key);
  }
}

/** The directories on the way to each file, such as `a` and `a/b` for `a/b/c.md`. */
function directoriesOf(files) {
  const dirs = new Set();
  for (const file of files) {
    const parts = file.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) dirs.add(parts.slice(0, depth).join("/"));
  }
  return dirs;
}

/**
 * Lints a pack.
 *
 * @param {string} root the directory that holds `openclaw.plugin.json`
 * @returns the report: `ok`, the failures, one row per skill, the hooks and the totals
 */
export function lintPack(root) {
  const failures = [];
  // A name of a file or of an entry can hold a control character, which must not reach a terminal.
  const fail = (file, rule, message) => {
    failures.push({ file: printable(file), rule, message: printable(message) });
  };
  const skills = [];
  const hooks = [];
  // Foreign references in the hook files, which belong to no skill.
  const hookCounts = { hits: 0, allowed: 0 };
  const report = () => {
    const standing = skills.reduce((sum, row) => sum + row.standing, 0);
    return {
      ok: failures.length === 0,
      failures,
      skills,
      hooks,
      totals: {
        skills: skills.length,
        files: skills.reduce((sum, row) => sum + row.files, 0),
        hits: skills.reduce((sum, row) => sum + row.hits, hookCounts.hits),
        allowed: skills.reduce((sum, row) => sum + row.allowed, hookCounts.allowed),
        standing,
      },
    };
  };
  /** Reads a file of the pack. A file that cannot be read is a failure, and null comes back. */
  const read = (file) => {
    try {
      return readFileSync(join(root, file));
    } catch (error) {
      fail(file, "format", `the file could not be read (${error?.code ?? "error"})`);
      return null;
    }
  };
  /** Reads a JSON object and reports a file that is missing, broken or not an object. */
  const load = (file, required) => {
    const { value, error } = readJsonObject(join(root, file));
    if (error !== null) fail(file, "format", error);
    else if (value === null && required) fail(file, "format", "the file is missing");
    return value;
  };

  // A link in place of a file or a directory that the lint reads would be followed without a
  // word, and what a person publishes would not be what was checked.
  const linked = new Set();
  for (const path of ROOT_PATHS) {
    let isLink = false;
    try {
      isLink = lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink() === true;
    } catch {
      // A path that cannot be read is reported where it is read.
    }
    if (!isLink) continue;
    linked.add(path);
    fail(path, "format", "a link is not followed or checked: use a file or a directory");
  }

  const manifest = linked.has("openclaw.plugin.json") ? null : load("openclaw.plugin.json", true);
  // Without a manifest nothing else can be located: one failure says so, not a cascade.
  if (manifest === null) return report();

  const allow = (linked.has("lint/allow.json") ? null : load("lint/allow.json", false)) ?? {};
  const outside = (linked.has("lint/outside.json") ? null : load("lint/outside.json", false)) ?? {};
  const usedAllow = new Set();
  // An entry names its reason and how many hits it allows, so that a new foreign reference in
  // an allowed file does not pass with the old ones.
  for (const [key, entry] of Object.entries(allow)) {
    const reason = typeof entry?.reason === "string" && entry.reason.trim() !== "";
    if (!reason || !Number.isInteger(entry?.hits) || entry.hits < 1) {
      fail(
        "lint/allow.json",
        "format",
        `the entry ${key} needs a \`reason\` and the number of \`hits\` that it allows`,
      );
      delete allow[key];
    }
  }
  // Skills and tools that the text names and the pack does not ship (see "Outside this pack").
  for (const list of ["skills", "tools"]) {
    if (outside[list] !== undefined && !Array.isArray(outside[list])) {
      fail("lint/outside.json", "format", `\`${list}\` is not a list`);
    }
  }
  const outsideSkills = [];
  for (const name of Array.isArray(outside.skills) ? outside.skills : []) {
    if (typeof name !== "string" || name === "") {
      fail("lint/outside.json", "format", "an entry of `skills` is not a name");
      continue;
    }
    // The bare name, or the name as a command: `/name` at the start of a word.
    const pattern = new RegExp(
      `(?:(?<![\\w/.-])|(?<=(?:^|[\\s\`'"(\\[])/))${escapeRegExp(name)}(?![\\w-])`,
      "m",
    );
    outsideSkills.push({ name, pattern });
  }
  const outsideTools = [];
  for (const tool of Array.isArray(outside.tools) ? outside.tools : []) {
    if (
      typeof tool?.name !== "string" ||
      typeof tool?.pattern !== "string" ||
      tool.pattern === ""
    ) {
      fail("lint/outside.json", "format", "a tool needs a `name` and a `pattern`");
      continue;
    }
    try {
      outsideTools.push({ name: tool.name, pattern: new RegExp(tool.pattern) });
    } catch {
      fail(
        "lint/outside.json",
        "format",
        `the pattern of \`${tool.name}\` is not a regular expression`,
      );
    }
  }

  /**
   * Counts the foreign references of one text file and records each rule that hits, unless
   * lint/allow.json allows that rule in that file with a reason.
   *
   * @returns {{ hits: number, allowed: number }}
   */
  const scanForeign = (where, content) => {
    let hits = 0;
    let allowed = 0;
    let lineOf;
    for (const rule of DENYLIST) {
      const matches = [...content.matchAll(rule.pattern)];
      if (matches.length === 0) continue;
      const key = `${where}::${rule.id}`;
      const entry = allow[key];
      if (entry !== undefined) {
        usedAllow.add(key);
        if (matches.length === entry.hits) {
          allowed += matches.length;
          continue;
        }
        const few = Math.min(matches.length, entry.hits);
        allowed += few;
        hits += matches.length - few;
        fail(
          where,
          rule.id,
          `${matches.length} hit${matches.length === 1 ? "" : "s"}, and lint/allow.json allows ${entry.hits}: look at the change, then write the new number or remove the reference`,
        );
        continue;
      }
      hits += matches.length;
      // The first lines are enough to find the place. The matches come in the order of the text.
      lineOf ??= lineIndex(content);
      const lines = [];
      for (const match of matches) {
        const line = lineOf(match.index);
        if (lines.at(-1) !== line) lines.push(line);
        if (lines.length > MAX_LINES_NAMED) break;
      }
      const named =
        lines.slice(0, MAX_LINES_NAMED).join(", ") +
        (lines.length > MAX_LINES_NAMED ? ", ..." : "");
      fail(
        where,
        rule.id,
        `${matches.length} hit${matches.length === 1 ? "" : "s"} (line ${named}): ${rule.fix}`,
      );
    }
    return { hits, allowed };
  };

  checkManifest(root, manifest, fail, linked);
  checkSkills(root, manifest, { fail, read, skills, scanForeign, outsideSkills, outsideTools });
  if (!linked.has("hooks") && !linked.has("hooks/package.json")) {
    checkHooks(root, { fail, read, hooks, hookCounts, scanForeign, load });
  }

  const totals = report().totals;
  if (totals.standing > MAX_STANDING_TOTAL) {
    fail(
      "skills",
      "cost",
      `the pack adds ${totals.standing} characters to the system prompt; the limit is ${MAX_STANDING_TOTAL}`,
    );
  }
  for (const key of Object.keys(allow)) {
    if (!usedAllow.has(key))
      fail("lint/allow.json", "format", `the entry ${key} allows nothing: remove it`);
  }
  return report();
}

/** The files and directories at fixed places that the lint reads. None may be a link. */
const ROOT_PATHS = [
  "openclaw.plugin.json",
  "package.json",
  "skills",
  "hooks",
  "hooks/package.json",
  "mcp",
  "lint",
  "lint/allow.json",
  "lint/outside.json",
];

/** The manifest's own fields, the package's entry files and the ready MCP entries. */
function checkManifest(root, manifest, fail, linked) {
  if (typeof manifest.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(manifest.id)) {
    fail("openclaw.plugin.json", "format", "`id` must be lowercase letters, digits and hyphens");
  }
  if (
    manifest.configSchema === null ||
    typeof manifest.configSchema !== "object" ||
    Array.isArray(manifest.configSchema)
  ) {
    fail("openclaw.plugin.json", "format", "`configSchema` is required, even when it is empty");
  }
  const prompts = manifest.recommendedPrompts === undefined ? [] : manifest.recommendedPrompts;
  if (!Array.isArray(prompts)) {
    fail("openclaw.plugin.json", "format", "`recommendedPrompts` is not a list");
  } else if (prompts.length > MAX_PROMPTS) {
    fail(
      "openclaw.plugin.json",
      "format",
      `\`recommendedPrompts\` holds at most ${MAX_PROMPTS} prompts`,
    );
  } else {
    for (const prompt of prompts) {
      if (typeof prompt !== "string") {
        fail("openclaw.plugin.json", "format", "a recommended prompt is not a text");
        continue;
      }
      const length = charCount(prompt.trim().replace(/\s+/g, " "));
      if (length === 0 || length > MAX_PROMPT_CHARS) {
        fail(
          "openclaw.plugin.json",
          "format",
          `a recommended prompt has ${length} characters; the limit is ${MAX_PROMPT_CHARS}`,
        );
      }
    }
  }
  const servers = manifest.mcpServers === undefined ? {} : manifest.mcpServers;
  if (servers === null || typeof servers !== "object" || Array.isArray(servers)) {
    fail("openclaw.plugin.json", "format", "`mcpServers` is not an object");
  } else {
    for (const [name, entry] of Object.entries(servers)) {
      checkMcpServer(name, entry, "openclaw.plugin.json", fail);
      for (const arg of Array.isArray(entry?.args) ? entry.args : []) {
        if (typeof arg !== "string" || !arg.startsWith("./")) continue;
        if (!existsSync(join(root, arg))) {
          fail(
            "openclaw.plugin.json",
            "format",
            `MCP server \`${name}\` names a missing file: ${arg}`,
          );
        } else if (leavesPack(root, join(root, arg))) {
          // OpenClaw resolves `./` against the plugin's directory, and the pack ships only itself.
          fail(
            "openclaw.plugin.json",
            "format",
            `MCP server \`${name}\` names a file outside this pack: ${arg}`,
          );
        }
      }
    }
  }

  const packageJson = linked.has("package.json")
    ? { value: null, error: null, skipped: true }
    : readJsonObject(join(root, "package.json"));
  if (packageJson.skipped === true) {
    // The link is reported already.
  } else if (packageJson.error !== null) {
    fail("package.json", "format", packageJson.error);
  } else if (packageJson.value === null) {
    fail("package.json", "format", "package.json is missing");
  } else {
    const extensions = packageJson.value.openclaw?.extensions;
    if (!Array.isArray(extensions) || extensions.length === 0) {
      fail("package.json", "format", "`openclaw.extensions` names no entry file");
    } else {
      for (const entry of extensions) {
        const isFile =
          typeof entry === "string" &&
          statSync(join(root, entry), { throwIfNoEntry: false })?.isFile() === true;
        if (!isFile) {
          fail("package.json", "format", `the entry ${String(entry)} is missing or is no file`);
        } else if (leavesPack(root, join(root, entry))) {
          // OpenClaw loads an entry file only from inside the plugin's own directory.
          fail("package.json", "format", `the entry ${entry} is outside this pack`);
        }
      }
    }
  }

  const ready = linked.has("mcp") ? { files: [], links: [] } : listTree(join(root, "mcp"));
  for (const link of ready.links) {
    fail(`mcp/${link}`, "format", "a link is not followed or checked: use a file");
  }
  for (const file of ready.files.filter((name) => name.endsWith(".json"))) {
    const where = `mcp/${file}`;
    const { value, error } = readJsonObject(join(root, where));
    if (error !== null) {
      fail(where, "format", error);
      continue;
    }
    const entries = value?.mcp?.servers;
    if (entries === null || typeof entries !== "object" || Array.isArray(entries)) {
      fail(where, "format", "the file has no `mcp.servers` object");
      continue;
    }
    for (const [name, entry] of Object.entries(entries)) checkMcpServer(name, entry, where, fail);
  }
}

/** True when a path, with its links resolved, is not inside the pack. */
function leavesPack(root, path) {
  const inside = relative(realpathSync(root), realpathSync(path));
  return inside === "" || inside.split(sep)[0] === ".." || isAbsolute(inside);
}

/** Every skill of every directory that the manifest lists. */
function checkSkills(root, manifest, context) {
  const { fail, skills, scanForeign, outsideSkills, outsideTools } = context;
  const roots = [];
  for (const listed of Array.isArray(manifest.skills) ? manifest.skills : []) {
    if (typeof listed !== "string" || listed === "") {
      fail("openclaw.plugin.json", "format", "an entry of `skills` is not a directory name");
      continue;
    }
    const dir = join(root, listed);
    let usable;
    try {
      // A link is refused even when it points into the pack: the lint reads no link.
      usable = lstatSync(dir, { throwIfNoEntry: false });
    } catch {
      usable = null;
    }
    if (usable === null) {
      fail("openclaw.plugin.json", "format", "an entry of `skills` is not a usable path");
      continue;
    }
    if (usable === undefined || (!usable.isDirectory() && !usable.isSymbolicLink())) {
      fail("openclaw.plugin.json", "format", `the skill directory ${listed} is missing`);
      continue;
    }
    if (usable.isSymbolicLink() || leavesPack(root, dir)) {
      fail(
        "openclaw.plugin.json",
        "format",
        "an entry of `skills` is not a directory of this pack",
      );
      continue;
    }
    if (!roots.includes(dir)) roots.push(dir);
  }
  if (roots.length === 0) fail("openclaw.plugin.json", "format", "`skills` names no directory");
  // The pack ships the whole `skills` directory. A directory in it that the manifest does not
  // list is published, and neither OpenClaw nor this check would read it.
  const shippedRoot = join(root, "skills");
  const whole = roots.length === 0 || roots.includes(shippedRoot);
  if (!whole && statSync(shippedRoot, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(shippedRoot, { withFileTypes: true })) {
      if (roots.includes(join(shippedRoot, entry.name))) continue;
      fail(
        `skills/${entry.name}`,
        "format",
        entry.isDirectory()
          ? "a directory of `skills` that openclaw.plugin.json does not list: list it or remove it"
          : "a file directly in `skills` belongs to no skill: move it into a skill",
      );
    }
  }

  // The first level of each root: one directory per skill.
  const packPath = (dir) => relative(root, dir).split(sep).join("/");
  const found = [];
  for (const dir of roots) {
    const family = relative(join(root, "skills"), dir).split(sep).join("/") || ".";
    const tree = listTree(dir);
    // A directory that holds only links is a skill directory too: its links are reported below.
    const names = new Set(
      [...tree.files, ...tree.links]
        .filter((path) => path.includes("/"))
        .map((path) => path.split("/")[0]),
    );
    for (const link of tree.links.filter((path) => !path.includes("/"))) {
      fail(
        `${relative(root, dir).split(sep).join("/")}/${link}`,
        "format",
        "a link is not followed or checked: use a directory",
      );
    }
    // OpenClaw reads one directory for each skill. A file beside them belongs to no skill, so
    // no check would read it, and it would still be published.
    for (const file of tree.files.filter((path) => !path.includes("/"))) {
      fail(
        `${relative(root, dir).split(sep).join("/")}/${file}`,
        "format",
        "a file directly in a skills directory belongs to no skill: move it into a skill",
      );
    }
    if (names.size === 0) {
      fail("openclaw.plugin.json", "format", `the skill directory ${packPath(dir)} holds no skill`);
    }
    for (const name of [...names].sort()) found.push({ family, name, dir: join(dir, name) });
  }
  const shipped = new Set(found.map((skill) => skill.name));
  const seen = new Map();

  for (const { family, name: directory, dir } of found) {
    const at = relative(root, dir).split(sep).join("/");
    const row = {
      family,
      name: directory,
      path: at,
      files: 0,
      description: 0,
      standing: 0,
      hits: 0,
      allowed: 0,
      external: [],
    };
    skills.push(row);
    const tree = listTree(dir);
    row.files = tree.files.length;
    for (const link of tree.links) {
      fail(
        `${at}/${link}`,
        "format",
        "a link inside a skill is not followed or checked: use a file",
      );
    }
    if (!tree.files.includes("SKILL.md")) {
      fail(`${at}/SKILL.md`, "format", "the skill has no SKILL.md");
      continue;
    }
    const skillBytes = context.read(`${at}/SKILL.md`);
    if (skillBytes === null) continue;
    const text = normalizeText(skillBytes.toString("utf8"));
    const { keys, errors } = readFrontmatter(text);
    for (const error of errors) fail(`${at}/SKILL.md`, "format", error);
    // With broken frontmatter the fields below are unknown: its own error is the one to fix.
    if (errors.length === 0) {
      for (const key of keys.keys()) {
        if (!SKILL_KEYS.includes(key)) {
          fail(
            `${at}/SKILL.md`,
            "format",
            `frontmatter key \`${key}\` is not one that OpenClaw reads`,
          );
        }
      }
      for (const key of ["name", "description"]) {
        const problem = plainValueProblem(keys.get(key) ?? "");
        if (problem !== null) fail(`${at}/SKILL.md`, "format", `\`${key}\` ${problem}`);
      }
      const name = unquote(keys.get("name") ?? "");
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > MAX_NAME) {
        fail(
          `${at}/SKILL.md`,
          "format",
          `\`name\` must be 1 to ${MAX_NAME} lowercase letters, digits and hyphens`,
        );
      }
      if (name !== directory) {
        fail(
          `${at}/SKILL.md`,
          "format",
          `\`name\` (${name}) differs from the directory (${directory})`,
        );
      }
      if (seen.has(name))
        fail(`${at}/SKILL.md`, "format", `the name ${name} is also used by ${seen.get(name)}`);
      seen.set(name, at);
      const description = unquote(keys.get("description") ?? "").trim();
      row.description = charCount(description);
      if (row.description === 0) fail(`${at}/SKILL.md`, "format", "`description` is missing");
      if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(description)) {
        fail(`${at}/SKILL.md`, "format", "`description` holds a line end or a control character");
      }
      if (row.description > MAX_DESCRIPTION) {
        fail(
          `${at}/SKILL.md`,
          "cost",
          `\`description\` has ${row.description} characters; it must stay under ${MAX_DESCRIPTION + 1}`,
        );
      }
      row.standing = SKILL_PROMPT_OVERHEAD + promptLength(name) + promptLength(description);
      if (row.standing > MAX_STANDING_PER_SKILL) {
        fail(
          `${at}/SKILL.md`,
          "cost",
          `the skill adds ${row.standing} characters to the system prompt; the limit is ${MAX_STANDING_PER_SKILL}`,
        );
      }
      if (keys.has("metadata")) {
        const { openclaw, error } = readMetadata(keys.get("metadata"));
        if (error !== undefined) {
          fail(`${at}/SKILL.md`, "format", error);
        } else {
          for (const key of Object.keys(openclaw)) {
            if (!SKILL_METADATA_KEYS.includes(key)) {
              fail(
                `${at}/SKILL.md`,
                "format",
                `\`metadata.openclaw.${key}\` is not a key that OpenClaw reads`,
              );
            }
          }
          checkRequires(openclaw.requires, `${at}/SKILL.md`, fail);
        }
      }
    }

    const sectionAt = text.indexOf("\n## Outside this pack\n");
    const sectionEnd = sectionAt === -1 ? -1 : text.indexOf("\n## ", sectionAt + 1);
    const section =
      sectionAt === -1 ? "" : text.slice(sectionAt, sectionEnd === -1 ? undefined : sectionEnd);
    const declared = new Set(
      [...section.matchAll(/`([A-Za-z0-9][A-Za-z0-9-]*)`/g)].map((match) => match[1]),
    );
    const named = new Set();
    // Exact names, so a `..` path or a wrong letter case never passes on a forgiving file system.
    const fileSet = new Set(tree.files);
    const dirSet = directoriesOf(tree.files);

    for (const file of tree.files) {
      const where = `${at}/${file}`;
      // A fixture is a sample input for a skill's own tests, not an instruction.
      // Only at the two places where a skill keeps them: its own evals and the evals of a guide.
      const fixture = /^(?:references\/[^/]+\/)?evals\/fixtures\//.test(file);
      if (file !== "SKILL.md" && /(^|\/)SKILL\.md$/.test(file) && !fixture) {
        fail(
          where,
          "cost",
          "a SKILL.md below a skill is a second skill: a hub keeps its guides as plain files under references/",
        );
      }
      if (fixture) continue;
      // Every file is read, whatever its name, unless its bytes say that it is not text.
      const bytes = context.read(where);
      if (bytes === null || bytes.includes(0)) continue;
      const content = file === "SKILL.md" ? text : normalizeText(bytes.toString("utf8"));
      const counts = scanForeign(where, content);
      row.hits += counts.hits;
      row.allowed += counts.allowed;
      for (const match of content.matchAll(/\{baseDir\}\/([A-Za-z0-9._/-]+)/g)) {
        if (match[1].split("/").includes("..")) {
          fail(where, "format", "a `{baseDir}` path leaves the skill with `..`");
          continue;
        }
        // An empty rest, as in `{baseDir}/...`, is prose about the form and not a path.
        const target = match[1].replace(/[.,;:)]+$/, "").replace(/\/$/, "");
        if (target !== "" && !fileSet.has(target) && !dirSet.has(target)) {
          fail(where, "format", `\`{baseDir}/${target}\` does not exist in the skill`);
        }
      }
      if (file.endsWith(".md")) {
        for (const skill of outsideSkills) {
          if (!shipped.has(skill.name) && skill.pattern.test(content)) named.add(skill.name);
        }
      }
      for (const tool of outsideTools) {
        if (tool.pattern.test(content)) named.add(tool.name);
      }
    }
    row.external = [...named].sort();
    for (const name of row.external) {
      if (!declared.has(name)) {
        fail(
          `${at}/SKILL.md`,
          "outside",
          `\`${name}\` is not shipped by this pack: list it under "## Outside this pack", which says what to do without it`,
        );
      }
    }
  }
}

/**
 * The hook pack: hooks/package.json names the hook directories, as OpenClaw's hook-pack
 * installer reads them. Every text file under hooks/ is also checked for foreign references.
 */
function checkHooks(root, context) {
  const { fail, read, hooks, hookCounts, scanForeign, load } = context;
  const hooksDir = join(root, "hooks");
  if (!statSync(hooksDir, { throwIfNoEntry: false })?.isDirectory()) return;
  const tree = listTree(hooksDir);
  for (const link of tree.links)
    fail(`hooks/${link}`, "format", "a link is not followed or checked: use a file");
  for (const file of tree.files) {
    const bytes = read(`hooks/${file}`);
    if (bytes === null || bytes.includes(0)) continue;
    const counts = scanForeign(`hooks/${file}`, normalizeText(bytes.toString("utf8")));
    hookCounts.hits += counts.hits;
    hookCounts.allowed += counts.allowed;
  }
  const hookPackage = load("hooks/package.json", true);
  // A missing or broken file is one failure already: nothing below can be checked without it.
  if (hookPackage === null) return;
  const listed = hookPackage.openclaw?.hooks;
  if (!Array.isArray(listed)) {
    fail("hooks/package.json", "format", "`openclaw.hooks` must list the hook directories");
    return;
  }
  const names = listed.map((entry) => String(entry).replace(/^\.\//, "").replace(/\/$/, ""));
  for (const file of tree.files.filter((path) => /^[^/]+\/HOOK\.md$/.test(path))) {
    const directory = file.split("/")[0];
    if (!names.includes(directory)) {
      fail(
        `hooks/${directory}`,
        "format",
        "the hook directory is not listed in hooks/package.json",
      );
    }
  }
  for (const name of names) {
    const at = `hooks/${name}`;
    if (!tree.files.includes(`${name}/HOOK.md`)) {
      fail(`${at}/HOOK.md`, "format", "the hook has no HOOK.md");
      continue;
    }
    const hookBytes = read(`${at}/HOOK.md`);
    if (hookBytes === null) continue;
    const { keys, errors } = readFrontmatter(hookBytes.toString("utf8"));
    for (const error of errors) fail(`${at}/HOOK.md`, "format", error);
    let events = [];
    if (errors.length === 0) {
      for (const key of keys.keys()) {
        if (!HOOK_KEYS.includes(key))
          fail(
            `${at}/HOOK.md`,
            "format",
            `frontmatter key \`${key}\` is not one that OpenClaw reads`,
          );
      }
      for (const key of ["name", "description"]) {
        const problem = plainValueProblem(keys.get(key) ?? "");
        if (problem !== null) fail(`${at}/HOOK.md`, "format", `\`${key}\` ${problem}`);
      }
      // OpenClaw would take the directory's name for a missing one. This pack writes it out.
      if (!keys.has("name")) fail(`${at}/HOOK.md`, "format", "`name` is missing");
      else if (unquote(keys.get("name")) !== name)
        fail(`${at}/HOOK.md`, "format", "`name` differs from the directory");
      if (unquote(keys.get("description") ?? "") === "")
        fail(`${at}/HOOK.md`, "format", "`description` is missing");
      if (!keys.has("metadata")) {
        fail(`${at}/HOOK.md`, "format", "`metadata.openclaw.events` is missing");
      } else {
        const { openclaw, error } = readMetadata(keys.get("metadata"));
        if (error !== undefined) {
          fail(`${at}/HOOK.md`, "format", error);
        } else {
          for (const key of Object.keys(openclaw)) {
            if (!HOOK_METADATA_KEYS.includes(key)) {
              fail(
                `${at}/HOOK.md`,
                "format",
                `\`metadata.openclaw.${key}\` is not a key that OpenClaw reads`,
              );
            }
          }
          events = Array.isArray(openclaw.events) ? openclaw.events : [];
          if (events.length === 0)
            fail(`${at}/HOOK.md`, "format", "`metadata.openclaw.events` names no event");
          for (const event of events) {
            if (!HOOK_EVENTS.includes(event))
              fail(`${at}/HOOK.md`, "format", `OpenClaw emits no event \`${event}\``);
          }
          checkRequires(openclaw.requires, `${at}/HOOK.md`, fail);
        }
      }
    }
    const handler = HOOK_HANDLERS.find((file) => tree.files.includes(`${name}/${file}`));
    if (handler === undefined)
      fail(at, "format", `the hook has none of ${HOOK_HANDLERS.join(", ")}`);
    hooks.push({ name, events, handler: handler ?? null });
  }
}

function print(report) {
  const out = [];
  out.push(
    "skill                                    files  description  prompt cost  hits  allowed",
  );
  for (const row of report.skills) {
    out.push(
      `${printable(`${row.family}/${row.name}`).padEnd(40)} ${String(row.files).padStart(5)}  ${String(row.description).padStart(11)}  ${String(row.standing).padStart(11)}  ${String(row.hits).padStart(4)}  ${String(row.allowed).padStart(7)}`,
    );
  }
  out.push("");
  out.push(
    `${report.totals.skills} skills, ${report.totals.files} files, ${report.hooks.length} hooks. ` +
      `System prompt cost: ${report.totals.standing} characters (limit ${MAX_STANDING_TOTAL}). ` +
      `Foreign references: ${report.totals.hits} failing, ${report.totals.allowed} allowed with a reason.`,
  );
  if (report.failures.length > 0) {
    out.push("");
    for (const failure of report.failures)
      out.push(`FAIL ${failure.file} [${failure.rule}] ${failure.message}`);
    out.push("");
    out.push(`${report.failures.length} check${report.failures.length === 1 ? "" : "s"} failed.`);
  } else {
    out.push("All checks passed.");
  }
  process.stdout.write(`${out.join("\n")}\n`);
}

/**
 * Runs the lint for a command line.
 *
 * @param {readonly string[]} argv the arguments after the script
 * @returns {number} the exit code
 */
export function main(argv) {
  let root = resolve(HERE, "..");
  let json = false;
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at];
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(USAGE);
      return 0;
    }
    if (arg === "--json") json = true;
    else if (arg === "--root" && argv[at + 1] !== undefined) {
      at += 1;
      root = resolve(argv[at]);
    } else if (arg.startsWith("--root=") && arg.length > "--root=".length)
      root = resolve(arg.slice("--root=".length));
    else {
      process.stderr.write(`Unknown argument: ${printable(arg)}\n${USAGE}`);
      return 2;
    }
  }
  let report;
  try {
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      process.stderr.write(`Not a directory: ${printable(root)}\n`);
      return 2;
    }
    report = lintPack(root);
  } catch (error) {
    const place = typeof error?.path === "string" ? `: ${printable(error.path)}` : "";
    process.stderr.write(
      `The lint crashed and checked nothing (${error?.code ?? error?.name ?? "error"}${place}).\n`,
    );
    return 2;
  }
  if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else print(report);
  return report.ok ? 0 : 1;
}

// The exit code is set and the process ends by itself, so that output to a pipe is not cut.
if (isMainModule(import.meta)) process.exitCode = main(process.argv.slice(2));
