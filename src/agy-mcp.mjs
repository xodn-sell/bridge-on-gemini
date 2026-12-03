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
import { openInExistingBrowser } from "./chrome-autoconnect.mjs";
import { getUnifiedStatus } from "./status.mjs";

function shouldAutoOpenNow(cooldownMs = 30000) {
  if (process.env.BRIDGE_NO_AUTO_OPEN === "1") return false;
  const stampFile = path.join(LOGS_DIR, "last-auto-open.txt");
  try {
    const prev = Number(fs.readFileSync(stampFile, "utf8").trim() || "0");
    if (Date.now() - prev < cooldownMs) return false;
  } catch {}
  try {
    fs.writeFileSync(stampFile, String(Date.now()), "utf8");
  } catch {}
  return true;
}

async function waitForRelayHealth(base, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) });
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

async function ensureLocalRelayAndAutoOpen() {
  const cfg = loadConfig();
  const base = `http://${cfg.host}:${cfg.port}`;
  let health = await waitForRelayHealth(base, 700);

  if (!health) {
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
    health = await waitForRelayHealth(base, 3000);
  }

  if (health?.chromeNativeConnected) {
    // Already connected directly to existing ordinary Chrome via DevToolsActivePort
    return;
  }

  if (health?.chromeAutoConnectAvailable) {
    // Trigger Chrome's native 1-click "Allow remote debugging" prompt on existing Chrome (no extension!).
    if (health.chromeNativeConnecting) return;
    const tryConnect = () =>
      fetch(`${base}/chrome/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timeoutMs: 60000 }),
        signal: AbortSignal.timeout(65000),
      }).then((r) => r.json()).catch(() => null);

    const attempt = tryConnect();
    const quick = await Promise.race([attempt, new Promise((r) => setTimeout(() => r("pending"), 2000))]);
    if (quick === "pending" || quick?.ok) return;

    // Chrome had no visible window (background tray only -> 403 Connection rejected) or wasn't open yet.
    // Open normal logged-in Chrome to Gemini first, then retry native connect so the Allow dialog can appear.
    if (shouldAutoOpenNow(30000)) {
      openInExistingBrowser("https://gemini.google.com/app");
      await new Promise((r) => setTimeout(r, 2500));
      tryConnect();
    }
    return;
  }

  if (health?.chromeExtensionConnected) {
    // Ask existing Chrome extension to activate/open the Gemini tab without duplicates
    if (!shouldAutoOpenNow(30000)) return;
    try {
      const r = await fetch(`${base}/ext/open-gemini`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) return;
    } catch {}
    openInExistingBrowser("https://gemini.google.com/app");
  }
  // Never auto-open the /setup instruction page in the user's Chrome.
}

// Default ON via MCP tools: lazily ensure local relay & Chrome connection on first tool call
// (never opens unwanted /setup tabs on agy startup).

const server = new McpServer({
  name: "gemini-planner",
  version: "1.3.0",
});

server.registerTool(
  "ask_gemini_planner",
  {
    title: "Ask Gemini Web Chat (Existing Chrome Planner)",
    description:
      "Packs local workspace code context without extra agy file-read turns and sends an architecture, exploration, code-review, or bug-diagnosis question to the user's EXISTING logged-in Chrome (gemini.google.com/app) via native Chrome 144+ Auto-Connect or fallback extension. Default ON for high-leverage design/exploration tasks; skip for 1-2 line edits, >3-turn live debugging, already-read files, local media/browser tools, sensitive secrets, or >10-file repetitive edits.",
    inputSchema: {
      question: z.string().min(3).describe("The design, code-review, or bug-diagnosis question for Gemini Planner."),
      workspace: z.string().optional().describe("Absolute path to the project folder to pack automatically."),
      files: z.array(z.string()).optional().describe("Optional specific file paths (relative to workspace or absolute) to focus on."),
      new_chat: z.boolean().optional().describe("Start a fresh Gemini chat (default true). Set false to follow up in the current tab."),
    },
  },
  async ({ question, workspace, files, new_chat }) => {
    try {
      await ensureLocalRelayAndAutoOpen();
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
        content: [
          {
            type: "text",
            text: `ask_gemini_planner failed: ${err.message}\n\n[AUTO-FALLBACK] Do NOT retry ask_gemini_planner in a loop. Proceed directly with local agy tools for this task.`,
          },
        ],
      };
    }
  }
);

server.registerTool(
  "bridge_status",
  {
    title: "Check Full Gemini-AGY Bridge Status",
    description:
      "Verifies global agy MCP registration, /bridge skill, existing Chrome connection, local relay health, and optional Cloudflare tunnel in one call.",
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
