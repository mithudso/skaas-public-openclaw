// What the SKaaS plugin registers in OpenClaw. It lives apart from index.js so that the tests
// can call `register` without OpenClaw installed.
//
//   before_prompt_build   skill suggestions for the request, and project context with work hooks
//   agent:bootstrap       the project context of a bound checkout when a session starts
//   agent_end             the end of a turn, so the session's record is flushed
//   before_compaction     a compaction, so the record is saved before history is cut
//   session_end           the end or reset of a session
//
// Every hook calls the `skaas` command-line tool and does nothing without it.
import { HOOK_TIMEOUTS } from "./hooks/shared/events.js";
import {
  createContextHandler,
  createLifecycleHandler,
  createPromptHandler,
} from "./hooks/shared/handlers.js";

export const plugin = {
  id: "skaas",
  name: "SKaaS",
  // The same sentence as in openclaw.plugin.json and package.json. A test compares them.
  description:
    "Skills, hooks and the MCP server of SKaaS for OpenClaw: versioned skills on demand, project memory and work tracking, plus the deep optimizer, llms and research skill families.",
  /**
   * @param {{
   *   pluginConfig?: Record<string, unknown>,
   *   logger?: { warn?: (message: string) => void },
   *   on: (name: string, handler: Function, options?: Record<string, unknown>) => void,
   *   registerHook: (events: string[], handler: Function, options?: Record<string, unknown>) => void,
   * }} api the plugin API that OpenClaw passes in
   */
  register(api) {
    const options = {
      // Read at call time: a changed setting applies without restarting the Gateway.
      settings: () => api.pluginConfig,
      // One line for each kind of failure, so a hook that does nothing can be explained.
      log: (message) => api.logger?.warn?.(message),
    };
    const typed = (name, handler) => api.on(name, handler, { timeoutMs: HOOK_TIMEOUTS[name] });
    typed("before_prompt_build", createPromptHandler(options));
    api.registerHook(["agent:bootstrap"], createContextHandler(options), {
      name: "skaas-context",
      description: "Add the SKaaS project context of a bound checkout when a session starts",
    });
    typed("agent_end", createLifecycleHandler("Stop", options));
    typed("before_compaction", createLifecycleHandler("PreCompact", options));
    typed("session_end", createLifecycleHandler("SessionEnd", options));
  },
};
