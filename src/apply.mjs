#!/usr/bin/env node
/**
 * One-command zero-friction installer & applier:
 *   npm run apply [-- --workspace /path/to/repo] [-- --tunnel-token <token>] [-- --autostart] [-- --no-open]
 *
 * 1) Runs setup (detects agy, installs cloudflared, configures allowedWorkspaces)
 * 2) Optionally registers OS startup script (--autostart)
 * 3) Launches MCP bridge + tunnel in background (detached)
 * 4) Waits for HTTPS MCP URL -> copies to clipboard -> opens Gemini Connectors page
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { BRIDGE_ROOT, LOGS_DIR, loadConfig } from "./config.mjs";
import { addAllowedWorkspace, ensureCloudflared } from "./setup.mjs";
import { connectGeminiViaChrome } from "./connect-chrome.mjs";

const args = process.argv.slice(2);
let tunnelToken = process.env.CLOUDFLARE_TUNNEL_TOKEN || null;
let installAutostart = false;
let shouldOpen = true;
let autoChromeConnect = true;
const extraWorkspaces = [];

for (let i = 0; i < args.length; i++) {
  if ((args[i] === "--workspace" || args[i] === "-w") && args[i + 1]) {
    extraWorkspaces.push(args[++i]);
  } else if (args[i] === "--tunnel-token" && args[i + 1]) {
    tunnelToken = args[++i];
  } else if (args[i] === "--autostart") {
    installAutostart = true;
  } else if (args[i] === "--no-open") {
    shouldOpen = false;
    autoChromeConnect = false;
  } else if (args[i] === "--no-connect") {
    autoChromeConnect = false;
  }
}

function copyClipboard(text) {
  try {
    if (process.platform === "win32") {
      return spawnSync("clip", [], { input: text, encoding: "utf8", windowsHide: true }).status === 0;
    }
    if (process.platform === "darwin") {
      return spawnSync("pbcopy", [], { input: text, encoding: "utf8" }).status === 0;
    }
    if (spawnSync("xclip", ["-selection", "clipboard"], { input: text, encoding: "utf8" }).status === 0) return true;
    return spawnSync("xsel", ["--clipboard", "--input"], { input: text, encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {}
}

function registerAutostart() {
  const cliPath = path.join(BRIDGE_ROOT, "src", "cli.mjs");
  const tokenArg = tunnelToken ? ` --tunnel-token ${tunnelToken}` : "";
  if (process.platform === "win32") {
    const startupDir = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
    const vbsPath = path.join(startupDir, "gemini-agy-bridge.vbs");
    const cmd = `"${process.execPath}" "${cliPath}"${tokenArg}`;
    const vbs = `Set WshShell = CreateObject("WScript.Shell")\nWshShell.Run ${JSON.stringify(cmd)}, 0, False\n`;
    fs.writeFileSync(vbsPath, vbs, "utf8");
    console.log(`[apply] Registered Windows Startup autostart: ${vbsPath}`);
  } else if (process.platform === "darwin") {
    const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", "com.gemini-agy-bridge.plist");
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    const progArgs = [process.execPath, cliPath, ...(tunnelToken ? ["--tunnel-token", tunnelToken] : [])];
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.gemini-agy-bridge</string>
  <key>ProgramArguments</key><array>${progArgs.map((a) => `<string>${a}</string>`).join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>\n`;
    fs.writeFileSync(plistPath, plist, "utf8");
    console.log(`[apply] Registered macOS LaunchAgent: ${plistPath}`);
  } else {
    const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
    fs.mkdirSync(unitDir, { recursive: true });
    const unitPath = path.join(unitDir, "gemini-agy-bridge.service");
    const unit = `[Unit]\nDescription=Gemini AGY MCP Bridge\n\n[Service]\nExecStart=${process.execPath} ${cliPath}${tokenArg}\nRestart=always\n\n[Install]\nWantedBy=default.target\n`;
    fs.writeFileSync(unitPath, unit, "utf8");
    console.log(`[apply] Registered Linux systemd user unit: ${unitPath}`);
  }
}

// 1. Setup config & cloudflared
const config = loadConfig();
for (const ws of extraWorkspaces) addAllowedWorkspace(config, ws);
await ensureCloudflared();

if (installAutostart) {
  registerAutostart();
}

// 2. Check if bridge is already healthy locally
let alreadyRunning = false;
try {
  const health = await fetch(`http://${config.host}:${config.port}/health`);
  alreadyRunning = health.ok;
} catch {}

const liveUrlFile = path.join(LOGS_DIR, "live-url.txt");

if (!alreadyRunning) {
  if (fs.existsSync(liveUrlFile)) fs.unlinkSync(liveUrlFile);
  const outLog = fs.openSync(path.join(LOGS_DIR, "bridge-bg.log"), "a");
  const cliArgs = [path.join(BRIDGE_ROOT, "src", "cli.mjs")];
  if (tunnelToken) cliArgs.push("--tunnel-token", tunnelToken);
  const child = spawn(process.execPath, cliArgs, {
    cwd: BRIDGE_ROOT,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", outLog, outLog],
  });
  child.unref();
  console.log(`[apply] Started background bridge daemon (pid=${child.pid})`);
} else {
  console.log(`[apply] Bridge is already running on http://${config.host}:${config.port}`);
}

// 3. Wait for live HTTPS MCP URL
let liveUrl = "";
if (tunnelToken) {
  liveUrl = `https://<your-named-tunnel-domain>/mcp/${config.secretToken}`;
} else {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (fs.existsSync(liveUrlFile)) {
      const txt = fs.readFileSync(liveUrlFile, "utf8").trim();
      if (txt.startsWith("https://")) {
        liveUrl = txt;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

if (!liveUrl) {
  console.error("[apply] Timed out waiting for Cloudflare tunnel URL. Check logs/bridge-bg.log");
  process.exit(1);
}

const copied = copyClipboard(liveUrl);
console.log(`\n=====================================================`);
console.log(`BRIDGE READY & RUNNING IN BACKGROUND`);
console.log(`MCP URL: ${liveUrl}`);
console.log(`Clipboard: ${copied ? "COPIED (just press Ctrl+V)" : "copy URL manually"}`);
console.log(`=====================================================`);

if (autoChromeConnect && !tunnelToken) {
  console.log(`[apply] Auto-connecting Gemini via system Chrome/Edge (zero extra dependencies)...`);
  try {
    await connectGeminiViaChrome(liveUrl);
  } catch (err) {
    console.warn(`[apply] Chrome auto-connect fallback (${err.message}). Opening browser tab instead...`);
    if (shouldOpen) openBrowser("https://gemini.google.com/customize/connectors");
  }
} else if (shouldOpen) {
  console.log(`[apply] Opening https://gemini.google.com/customize/connectors ...`);
  openBrowser("https://gemini.google.com/customize/connectors");
}
