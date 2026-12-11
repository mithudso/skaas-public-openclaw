// The entry point that OpenClaw loads (package.json, `openclaw.extensions`). The manifest
// (openclaw.plugin.json) ships the skills and the MCP server; plugin.js registers the hooks.
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { plugin } from "./plugin.js";

export default definePluginEntry(plugin);
