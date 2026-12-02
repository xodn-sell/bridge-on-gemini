#!/usr/bin/env node
/**
 * Unified health & status check (`npm run status`):
 * Verifies BOTH directions in one shot (no more "미검증" tunnel gaps):
 *   1) agy -> Gemini Web: global mcp_config.json + /bridge skill + Chrome/Edge profile
 *   2) Gemini Web -> agy (optional HTTP server): localhost:8787 + Cloudflare HTTPS tunnel + MCP initialize
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOGS_DIR, loadConfig } from "./config.mjs";
import { detectChromeBinary } from "./connect-chrome.mjs";

export async function getUnifiedStatus() {
  const cfg = loadConfig();
  const mcpConfigPath = path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
  const skillPath = path.join(os.homedir(), ".gemini", "config", "skills", "bridge", "SKILL.md");
  const chromeProfile = path.join(os.homedir(), ".gemini-agy-bridge", "chrome-profile");

  let agyMcpRegistered = false;
  if (fs.existsSync(mcpConfigPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8") || "{}");
      agyMcpRegistered = Boolean(parsed?.mcpServers?.["gemini-planner"]);
    } catch {}
  }

  let localHttpOk = false;
  let allowedRoots = [];
  try {
    const r = await fetch(`http://${cfg.host}:${cfg.port}/health`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) {
      const j = await r.json();
      localHttpOk = Boolean(j.ok);
      allowedRoots = j.allowedRoots || [];
    }
  } catch {}

  const liveUrlFile = path.join(LOGS_DIR, "live-url.txt");
  const liveUrl = fs.existsSync(liveUrlFile) ? fs.readFileSync(liveUrlFile, "utf8").trim() : null;
  let tunnelHealthOk = false;
  let tunnelMcpInitOk = false;

  if (liveUrl && liveUrl.startsWith("https://")) {
    try {
      const healthUrl = liveUrl.replace(/\/mcp\/.*$/, "/health");
      const hr = await fetch(healthUrl, { signal: AbortSignal.timeout(8000) });
      tunnelHealthOk = hr.ok;
    } catch {}
    try {
      const mr = await fetch(liveUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "status", version: "1.0" } },
        }),
        signal: AbortSignal.timeout(10000),
      });
      tunnelMcpInitOk = mr.ok;
    } catch {}
  }

  let cdpRunning = false;
  try {
    const cr = await fetch(`http://127.0.0.1:${process.env.BRIDGE_CDP_PORT || 9222}/json/list`, { signal: AbortSignal.timeout(1500) });
    cdpRunning = cr.ok;
  } catch {}

  return {
    agyToGemini: {
      mcpConfigRegistered: agyMcpRegistered,
      mcpConfigPath,
      bridgeSkillInstalled: fs.existsSync(skillPath),
      chromeBinary: detectChromeBinary(),
      chromeProfileReady: fs.existsSync(chromeProfile),
      chromeCdpActive: cdpRunning,
    },
    geminiToAgyHttp: {
      localServerOk: localHttpOk,
      allowedRoots,
      tunnelHealthOk,
      tunnelMcpInitOk,
      liveUrlPresent: Boolean(liveUrl),
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
  const st = await getUnifiedStatus();
  console.log(JSON.stringify(st, null, 2));
}
