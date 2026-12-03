#!/usr/bin/env node
/**
 * Fast parallel unified health & status check (`npm run status` / MCP `bridge_status`):
 * Runs all checks concurrently with tight timeouts so `/bridge` responds in < 1 second.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOGS_DIR, loadConfig } from "./config.mjs";
import { detectChromeBinary } from "./connect-chrome.mjs";

export async function getUnifiedStatus() {
  const t0 = Date.now();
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

  const liveUrlFile = path.join(LOGS_DIR, "live-url.txt");
  const liveUrl = fs.existsSync(liveUrlFile) ? fs.readFileSync(liveUrlFile, "utf8").trim() : null;

  const [localRes, cdpRes, tunnelHealthOk, tunnelMcpInitOk] = await Promise.all([
    fetch(`http://${cfg.host}:${cfg.port}/health`, { signal: AbortSignal.timeout(1500) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    fetch(`http://127.0.0.1:${process.env.BRIDGE_CDP_PORT || 9222}/json/list`, { signal: AbortSignal.timeout(800) })
      .then((r) => r.ok)
      .catch(() => false),
    liveUrl && liveUrl.startsWith("https://")
      ? fetch(liveUrl.replace(/\/mcp\/.*$/, "/health"), { signal: AbortSignal.timeout(3000) })
          .then((r) => r.ok)
          .catch(() => false)
      : Promise.resolve(false),
    liveUrl && liveUrl.startsWith("https://")
      ? fetch(liveUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "status", version: "1.0" } },
          }),
          signal: AbortSignal.timeout(3500),
        })
          .then((r) => r.ok)
          .catch(() => false)
      : Promise.resolve(false),
  ]);

  const nativeConnected = Boolean(localRes?.chromeNativeConnected);
  const nativeAvailable = Boolean(localRes?.chromeAutoConnectAvailable);
  const extConnected = Boolean(localRes?.chromeExtensionConnected);
  const stage = !agyMcpRegistered
    ? "MCP_NOT_REGISTERED (run: npm run apply)"
    : !localRes?.ok
      ? "LOCAL_RELAY_OFF (run: npm run apply)"
      : nativeConnected || extConnected || cdpRes
        ? "READY"
        : nativeAvailable
          ? "READY_ON_ALLOW (Chrome DevToolsActivePort active — click Allow on first call)"
          : "CHROME_NOT_CONNECTED (Chrome -> chrome://inspect/#remote-debugging -> Enable remote debugging)";

  return {
    stage,
    elapsedMs: Date.now() - t0,
    agyToGemini: {
      mcpConfigRegistered: agyMcpRegistered,
      mcpConfigPath,
      bridgeSkillInstalled: fs.existsSync(skillPath),
      chromeAutoConnectAvailable: nativeAvailable,
      chromeNativeConnected: nativeConnected,
      chromeNativeLastError: localRes?.chromeNativeLastError || null,
      existingChromeExtensionConnected: extConnected,
      existingChromeCdpActive: cdpRes,
      chromeBinary: detectChromeBinary(),
    },
    geminiToAgyHttp: {
      localServerOk: Boolean(localRes?.ok),
      allowedRoots: localRes?.allowedRoots || [],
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
