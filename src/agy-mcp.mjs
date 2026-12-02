#!/usr/bin/env node
/**
 * Local Stdio MCP Server for Antigravity CLI (agy).
 *
 * Registered automatically into ~/.gemini/config/mcp_config.json by `npm run apply`.
 * NEVER spawns a second blank Chrome window — instead ensures the lightweight local
 * relay (127.0.0.1:8787) is running so the user's EXISTING logged-in Chrome extension
 * (`extension/`) or existing remote-debugging session handles Gemini Chat directly.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BRIDGE_ROOT, LOGS_DIR, loadConfig } from "./config.mjs";
import { askGeminiWeb } from "./ask-gemini.mjs";
import { getUnifiedStatus } from "./status.mjs";

function openInDefaultBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("explorer.exe", [url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {}
}

async function ensureLocalRelayAndExistingBrowser() {
  const cfg = loadConfig();
  let health = null;
  try {
    const r = await fetch(`http://${cfg.host}:${cfg.port}/health`, { signal: AbortSignal.timeout(800) });
    if (r.ok) health = await r.json();
  } catch {}

  if (!health?.ok) {
    try {
      const logFd = fs.openSync(path.join(LOGS_DIR, "server-bg.log"), "a");
      const child = spawn(process.execPath, [path.join(BRIDGE_ROOT, "src", "server.mjs")], {
        cwd: BRIDGE_ROOT,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
      });
      child.unref();
    } catch {}
  }

  // Just like `claude`/`codex` CLI login: open Gemini in the OS default already-logged-in browser
  // whenever the bridge extension is not yet connected (skips once extension is active!)
  if (process.env.BRIDGE_AUTO_CHROME !== "0" && !health?.chromeExtensionConnected) {
    openInDefaultBrowser("https://gemini.google.com/app");
  }
}

ensureLocalRelayAndExistingBrowser();

const server = new McpServer({
  name: "gemini-planner",
  version: "1.3.0",
});

server.registerTool(
  "ask_gemini_planner",
  {
    title: "Ask Gemini Web Chat (Existing Chrome Planner)",
    description:
      "Packs local workspace code context without extra agy file-read turns and sends an architecture, exploration, code-review, or bug-diagnosis question to the user's EXISTING logged-in Chrome (gemini.google.com/app) via the local Chrome extension or existing CDP port. Skip for 1-2 line edits, >3-turn live debugging, already-read files, local media/browser tools, or sensitive secrets.",
    inputSchema: {
      question: z.string().min(3).describe("The design, code-review, or bug-diagnosis question for Gemini Planner."),
      workspace: z.string().optional().describe("Absolute path to the project folder to pack automatically."),
      files: z.array(z.string()).optional().describe("Optional specific file paths (relative to workspace or absolute) to focus on."),
      new_chat: z.boolean().optional().describe("Start a fresh Gemini chat (default true). Set false to follow up in the current tab."),
    },
  },
  async ({ question, workspace, files, new_chat }) => {
    try {
      const res = await askGeminiWeb({
        question,
        workspace: workspace || null,
        files: files || [],
        newChat: new_chat !== false,
      });
      return {
        content: [
          {
            type: "text",
            text: `${res.response}\n\n---\n[gemini-planner (${res.via}): packed ${res.contextChars} chars, replied in ${(res.elapsedMs / 1000).toFixed(1)}s]`,
          },
        ],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `ask_gemini_planner failed: ${err.message}` }],
      };
    }
  }
);

server.registerTool(
  "bridge_status",
  {
    title: "Check Full Gemini-AGY Bridge Status",
    description:
      "Verifies global agy MCP registration, /bridge skill, Existing-Chrome extension connection, local relay health, and optional Cloudflare tunnel in one call.",
    inputSchema: {},
  },
  async () => {
    const status = await getUnifiedStatus();
    return {
      content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
