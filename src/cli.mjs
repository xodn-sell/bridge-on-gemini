#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BRIDGE_ROOT, LOGS_DIR, loadConfig } from "./config.mjs";
import { addAllowedWorkspace, ensureCloudflared } from "./setup.mjs";

const args = process.argv.slice(2);
const config = loadConfig();

let tunnelToken = process.env.CLOUDFLARE_TUNNEL_TOKEN || null;
let autoOpen = false;
for (let i = 0; i < args.length; i++) {
  if ((args[i] === "--workspace" || args[i] === "-w") && args[i + 1]) {
    addAllowedWorkspace(config, args[++i]);
  } else if (args[i] === "--tunnel-token" && args[i + 1]) {
    tunnelToken = args[++i];
  } else if (args[i] === "--open") {
    autoOpen = true;
  }
}

export function copyToClipboard(text) {
  try {
    if (process.platform === "win32") {
      spawnSync("clip", [], { input: text, encoding: "utf8", windowsHide: true });
      return true;
    }
    if (process.platform === "darwin") {
      spawnSync("pbcopy", [], { input: text, encoding: "utf8" });
      return true;
    }
    const r = spawnSync("xclip", ["-selection", "clipboard"], { input: text, encoding: "utf8" });
    if (r.status === 0) return true;
    const r2 = spawnSync("xsel", ["--clipboard", "--input"], { input: text, encoding: "utf8" });
    return r2.status === 0;
  } catch {
    return false;
  }
}

export function openUrlInBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

const cfBin = await ensureCloudflared();
const mcpPath = `/mcp/${config.secretToken}`;
const liveUrlFile = path.join(LOGS_DIR, "live-url.txt");
if (fs.existsSync(liveUrlFile)) fs.unlinkSync(liveUrlFile);

const serverProc = spawn(process.execPath, [path.join(BRIDGE_ROOT, "src", "server.mjs")], {
  cwd: BRIDGE_ROOT,
  stdio: "inherit",
});

await new Promise((r) => setTimeout(r, 1200));

const cfArgs = tunnelToken
  ? ["tunnel", "run", "--token", tunnelToken]
  : ["tunnel", "--url", `http://${config.host}:${config.port}`, "--no-autoupdate"];

const cfProc = spawn(cfBin, cfArgs, {
  cwd: BRIDGE_ROOT,
  stdio: ["ignore", "pipe", "pipe"],
});

if (tunnelToken) {
  console.log(`\n=====================================================`);
  console.log(`Named Cloudflare Tunnel started.`);
  console.log(`MCP Path: ${mcpPath}`);
  console.log(`Connect in Gemini: https://<your-domain>${mcpPath}`);
  console.log(`=====================================================\n`);
}

let printed = false;
function handleCfChunk(chunk) {
  const txt = chunk.toString("utf8");
  process.stderr.write(txt);
  const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  if (m && !printed) {
    printed = true;
    const fullUrl = `${m[0]}${mcpPath}`;
    fs.writeFileSync(liveUrlFile, fullUrl, "utf8");
    const copied = copyToClipboard(fullUrl);
    console.log(`\n=====================================================`);
    console.log(`Gemini Web / App Custom Connector MCP URL:`);
    console.log(`  ${fullUrl}`);
    if (copied) console.log(`  (Copied to clipboard automatically!)`);
    console.log(`=====================================================`);
    console.log(`1) Open https://gemini.google.com/customize/connectors`);
    console.log(`2) Click "Custom" (+ 맞춤 앱 만들기) -> Ctrl+V -> Connect`);
    console.log(`3) Open Gemini Web or Desktop App (Alt+G) and mention @Gemini Agy Bridge`);
    console.log(`Press Ctrl+C to stop both server and tunnel.\n`);
    if (autoOpen) {
      openUrlInBrowser("https://gemini.google.com/customize/connectors");
    }
  }
}

cfProc.stdout.on("data", handleCfChunk);
cfProc.stderr.on("data", handleCfChunk);

function shutdown() {
  try { cfProc.kill(); } catch {}
  try { serverProc.kill(); } catch {}
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
serverProc.on("exit", (code) => {
  try { cfProc.kill(); } catch {}
  process.exit(code ?? 0);
});
