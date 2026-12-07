#!/usr/bin/env node
/**
 * Local Stdio MCP Server for coding agents (agy, Claude Code, Codex).
 *
 * Registered automatically by `npm run apply` in every agent that is installed.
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
import { askGeminiWeb, newSessionKey } from "./ask-gemini.mjs";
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

// Each agent session starts its own copy of this process, so one key here = one Gemini chat per session:
// tasks in different sessions run in separate chats at the same time, follow-ups keep their chat's context.
let sessionKey = newSessionKey();

const server = new McpServer({
  name: "gemini-planner",
  version: "1.3.0",
});

server.registerTool(
  "ask_gemini_planner",
  {
    title: "Ask Gemini Web Chat (Existing Chrome Planner)",
    description:
      "Bridge on Gemini: packs local workspace code context (no extra file-read turns for you) and asks Gemini in the user's EXISTING logged-in Chrome (gemini.google.com/app, their Google AI subscription) an architecture, exploration, code-review, or bug-diagnosis question. Use it when the user runs /bridge or asks for Gemini's view; skip for 1-2 line edits, >3-turn live debugging, already-read files, local media/browser tools, sensitive secrets, or >10-file repetitive edits. When the user names one of Gemini's own models or tools (Deep Research, Canvas, image ...), pass model / tool / deep_research.",
    inputSchema: {
      question: z.string().min(3).describe("The design, code-review, or bug-diagnosis question for Gemini Planner."),
      workspace: z.string().optional().describe("Absolute path to the project folder to pack automatically."),
      files: z.array(z.string()).optional().describe("Optional specific file paths (relative to workspace or absolute) to focus on."),
      new_chat: z.boolean().optional().describe("true = move this session to a brand-new Gemini chat (for an unrelated task). Default: keep this session's Gemini chat, so follow-ups keep their context."),
      model: z.string().optional().describe("Gemini's own model for this one question, by (part of) the name shown in Gemini's model picker, e.g. \"Neon\", \"카본\", \"Hydrogen\", \"자동\". An unknown name fails with the list of models the picker offers now. The picker is put back afterwards. Chrome route only. Use only when the user names a model."),
      tool: z.string().optional().describe("Gemini's own tool for this one question, by (part of) the name shown in Gemini's tools menu, e.g. \"Deep Research\", \"Canvas\", \"Google 검색\", \"이미지\", \"동영상\", \"음악\", \"가이드 학습\". An unknown name fails with the list of tools the menu offers now. The question is sent alone (no code context). Image / video / music answers come back as the Gemini chat link. Chrome route only. Use only when the user names a tool. \"Deep Research\" here is the same as deep_research: true."),
      deep_research: z.boolean().optional().describe("true = turn on Gemini's 'Deep Research' tool (web research report with sources; the plan is started automatically). Takes 5-30+ minutes, uses the user's Deep Research quota, Chrome route only. Use only when the user asks for deep research."),
    },
  },
  async ({ question, workspace, files, new_chat, deep_research, model, tool }) => {
    try {
      await ensureLocalRelayAndAutoOpen();
      if (new_chat === true) sessionKey = newSessionKey();
      const res = await askGeminiWeb({
        question,
        workspace: workspace || null,
        files: files || [],
        newChat: new_chat !== false, // Chrome fallback path only
        deepResearch: deep_research === true,
        model: model?.trim() || null,
        tool: tool?.trim() || null,
        session: sessionKey,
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
            text: `ask_gemini_planner failed: ${err.message}\n\n[AUTO-FALLBACK] Do NOT retry ask_gemini_planner in a loop. Proceed directly with your own local tools for this task.`,
          },
        ],
      };
    }
  }
);

server.registerTool(
  "bridge_status",
  {
    title: "Check Bridge on Gemini Status",
    description:
      "Verifies MCP registration, /bridge skill, existing Chrome connection, local relay health, and optional Cloudflare tunnel in one call.",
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
