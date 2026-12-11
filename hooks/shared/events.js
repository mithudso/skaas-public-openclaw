// Turns OpenClaw hook events into the JSON events that the `skaas` command-line tool reads.
//
// The tool has one adapter per agent harness and reads the event of a harness on standard input.
// OpenClaw has no adapter of its own yet, so this file writes each event in the shape of the
// tool's `claude-code` adapter: `session_id`, `hook_event_name`, `cwd`, and `prompt` for a prompt.
// Every function here is pure, so the tests cover it without OpenClaw.
import { createHash } from "node:crypto";

/** The arguments of each call of the tool. */
export const COMMANDS = Object.freeze({
  suggest: Object.freeze(["hook", "run", "--agent", "claude-code"]),
  workStart: Object.freeze(["work", "run", "--agent", "claude-code", "--event", "start"]),
  workPrompt: Object.freeze(["work", "run", "--agent", "claude-code", "--event", "prompt"]),
  workFlush: Object.freeze(["work", "run", "--agent", "claude-code", "--event", "flush"]),
  workCompact: Object.freeze(["work", "run", "--agent", "claude-code", "--event", "compact"]),
  workEnd: Object.freeze(["work", "run", "--agent", "claude-code", "--event", "end"]),
});

/** How long each call may take, in milliseconds. */
export const TIMEOUTS = Object.freeze({
  suggest: 4500,
  workStart: 2500,
  workPrompt: 1800,
  workFlush: 5500,
  workCompact: 12000,
  workEnd: 5500,
});

/**
 * How long OpenClaw may wait for each plugin hook, in milliseconds: the longest call that the
 * hook makes, and time to start and end it.
 */
export const HOOK_TIMEOUTS = Object.freeze({
  before_prompt_build: 8000,
  agent_end: 7000,
  before_compaction: 14000,
  session_end: 7000,
});

/** The longest session identifier that the tool accepts. */
const MAX_SESSION_ID = 112;
/** The most characters of a request that are handed to the tool. */
export const MAX_PROMPT_CHARS = 16_000;

/**
 * A session identifier that the tool accepts: letters, digits and `._:-`, at most 112
 * characters. An identifier that already fits is kept. Any other one is cleaned and ends with a
 * short hash of the original, so that two different sessions never share an identifier.
 *
 * @param {unknown} raw a session id or session key of OpenClaw
 * @returns {string}
 */
export function sessionIdOf(raw) {
  const text = typeof raw === "string" ? raw : "";
  if (text === "") return "openclaw";
  const cleaned = text.replace(/[^A-Za-z0-9._:-]/g, "_");
  if (cleaned === text && text.length <= MAX_SESSION_ID) return text;
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  return `${cleaned.slice(0, MAX_SESSION_ID - hash.length - 1)}-${hash}`;
}

/** A value when it is a string with text in it, else undefined. */
export function textOf(value) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** The session of a hook context: its id, or its key when the id is missing or empty. */
export function sessionOf(context) {
  return textOf(context?.sessionId) ?? textOf(context?.sessionKey);
}

/** The workspace directory of a hook context, or undefined. */
export function workspaceOf(context) {
  return textOf(context?.workspaceDir);
}

function base(session, cwd, name) {
  return {
    session_id: sessionIdOf(session),
    hook_event_name: name,
    ...(textOf(cwd) === undefined ? {} : { cwd }),
  };
}

/**
 * The event for a prompt, or null when there is no text to search with.
 *
 * `currentUserMessage` is the request as the person sent it. `prompt` can hold rebuilt history, so
 * it is used only when the harness gave no separate request. An empty `currentUserMessage` means
 * a turn without text, such as an image alone, and yields null. A request longer than
 * {@link MAX_PROMPT_CHARS} is cut: the start of a request is enough to match skills.
 *
 * @param {{ prompt?: unknown, currentUserMessage?: unknown }} event the `before_prompt_build` event
 * @param {{ sessionId?: unknown, sessionKey?: unknown, workspaceDir?: unknown }} context
 * @returns {Record<string, unknown> | null}
 */
export function promptEvent(event, context) {
  const request =
    typeof event?.currentUserMessage === "string" ? event.currentUserMessage : event?.prompt;
  const prompt = textOf(request);
  if (prompt === undefined) return null;
  return {
    ...base(sessionOf(context), context?.workspaceDir, "UserPromptSubmit"),
    // A cut can split a character that takes two code units. Such a half is replaced.
    prompt: prompt.slice(0, MAX_PROMPT_CHARS).toWellFormed(),
  };
}

/**
 * The event for the start of a session.
 *
 * @param {{ sessionId?: unknown, sessionKey?: unknown, workspaceDir?: unknown }} context
 * @returns {Record<string, unknown>}
 */
export function startEvent(context) {
  return base(sessionOf(context), context?.workspaceDir, "SessionStart");
}

/**
 * The event for the end of a turn, a compaction or the end of a session.
 *
 * @param {"Stop" | "PreCompact" | "SessionEnd"} name
 * @param {{ sessionId?: unknown, sessionKey?: unknown, workspaceDir?: unknown, reason?: unknown }} context
 * @returns {Record<string, unknown>}
 */
export function lifecycleEvent(name, context) {
  return {
    ...base(sessionOf(context), context?.workspaceDir, name),
    ...(textOf(context?.reason) === undefined ? {} : { reason: context.reason }),
  };
}

/**
 * The session that an internal hook event is about. `/new` and `/reset` name the session that
 * they replace in `previousSessionEntry`: `sessionEntry` can be its successor there. An
 * automatic reset names the ended session in `sessionEntry`. A compaction names its session
 * in `sessionId`. `sessionId` is undefined when the event does not say which session ended.
 *
 * @param {{ type?: string, action?: string, sessionKey?: unknown, context?: Record<string, unknown> }} event
 * @returns {{ sessionId: string | undefined, sessionKey: unknown, workspaceDir: unknown }}
 */
export function endedSession(event) {
  const context = event?.context ?? {};
  const automatic = event?.type === "session" && event?.action === "auto-reset";
  const entry = automatic ? context.sessionEntry : context.previousSessionEntry;
  return {
    sessionId: textOf(entry?.sessionId) ?? textOf(context.sessionId),
    sessionKey: event?.sessionKey,
    workspaceDir: context.workspaceDir,
  };
}

/**
 * The plugin's settings with their defaults. Skill suggestions are on. Work hooks are off until
 * the person turns them on, because they can send prompt and session text to a SKaaS service.
 *
 * @param {Record<string, unknown> | undefined} config `plugins.entries.skaas.config`
 * @returns {{ suggestSkills: boolean, workHooks: boolean, skaasPath: string | undefined }}
 */
export function readSettings(config) {
  const source = config !== null && typeof config === "object" ? config : {};
  return {
    suggestSkills: source.suggestSkills !== false,
    workHooks: source.workHooks === true,
    skaasPath: textOf(source.skaasPath),
  };
}
