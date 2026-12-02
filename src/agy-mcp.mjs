#!/usr/bin/env node
/**
 * Local Stdio MCP Server for Antigravity CLI (agy).
 *
 * Registered automatically into ~/.gemini/config/mcp_config.json by `npm run apply`.
 * Gives EVERY local `agy` session native tools to offload heavy codebase exploration,
 * architecture design, and root-cause diagnosis to the user's Gemini Web Chat subscription
 * (Google AI Ultra/Pro) — saving ~55% Antigravity tokens and speeding up large-repo tasks.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { askGeminiWeb } from "./ask-gemini.mjs";
import { detectChromeBinary } from "./connect-chrome.mjs";
import { getUnifiedStatus } from "./status.mjs";

// Auto-launch persistent Gemini Chrome window when agy starts (non-blocking, skips if port 9222 already active)
async function warmChromeOnAgyStart() {
  if (process.env.BRIDGE_AUTO_CHROME === "0") return;
  const port = Number(process.env.BRIDGE_CDP_PORT || 9222);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(800) });
    if (r.ok) return; // Already open — never spawn duplicate windows
  } catch {}
  const bin = detectChromeBinary();
  if (!bin) return;
  const profileDir = path.join(os.homedir(), ".gemini-agy-bridge", "chrome-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  try {
    const child = spawn(
      bin,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "https://gemini.google.com/app",
      ],
      { detached: true, stdio: "ignore" }
    );
    child.unref();
  } catch {}
}

warmChromeOnAgyStart();

const server = new McpServer({
  name: "gemini-planner",
  version: "1.2.0",
});

server.registerTool(
  "ask_gemini_planner",
  {
    title: "Ask Gemini Web Chat (Planner / Architect)",
    description:
      "Packs local workspace code context without extra agy file-read turns and sends an architecture, exploration, code-review, or bug-diagnosis question to the user's Gemini Web Chat (Google AI Ultra/Pro subscription). Use this for non-trivial design or multi-file root-cause analysis to save ~55% agy tokens. Skip for 1-2 line edits, >3-turn live debugging, already-read files, local media/browser tools, or sensitive secrets.",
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
            text: `${res.response}\n\n---\n[gemini-planner: packed ${res.contextChars} chars, replied in ${(res.elapsedMs / 1000).toFixed(1)}s]`,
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
      "Verifies global agy MCP registration, /bridge skill, Chrome/Edge bridge profile, local HTTP bridge health, and live Cloudflare tunnel MCP endpoint in one call.",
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
