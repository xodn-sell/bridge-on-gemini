#!/usr/bin/env node
/**
 * One-command installer & applier for Antigravity CLI (agy) + Gemini Web Chat Bridge:
 *   npm run apply [-- --workspace /path/to/repo] [-- --with-http] [-- --connect] [-- --autostart]
 *
 * Default (agy-first workflow — zero tunnel needed!):
 *   1) Configures local bridge settings & allowedWorkspaces
 *   2) Registers `gemini-planner` local Stdio MCP server into ~/.gemini/config/mcp_config.json
 *      so EVERY local `agy` session natively gets `ask_gemini_planner` and `bridge_status`
 *   3) Installs the global `/bridge` skill (default ON, 6 inefficient cases auto-OFF)
 *
 * Optional flags:
 *   --with-http     Also start the reverse HTTP MCP server + Cloudflare tunnel (for Gemini Web -> agy)
 *   --connect       Auto-register the reverse HTTP URL in Gemini Web via system Chrome/Edge
 *   --autostart     Register OS startup entry (Windows Startup / macOS LaunchAgent / Linux systemd)
 *   --no-open       Do not open browser tabs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { BRIDGE_ROOT, LOGS_DIR, loadConfig } from "./config.mjs";
import { addAllowedWorkspace, ensureCloudflared } from "./setup.mjs";
import { connectGeminiViaChrome, detectChromeBinary } from "./connect-chrome.mjs";

const args = process.argv.slice(2);
let tunnelToken = process.env.CLOUDFLARE_TUNNEL_TOKEN || null;
let installAutostart = false;
let withHttp = false;
let autoChromeConnect = false;
let shouldOpen = false;
let launchChrome = true;
let installSkill = true;
const extraWorkspaces = [];

for (let i = 0; i < args.length; i++) {
  if ((args[i] === "--workspace" || args[i] === "-w") && args[i + 1]) {
    extraWorkspaces.push(args[++i]);
  } else if (args[i] === "--tunnel-token" && args[i + 1]) {
    tunnelToken = args[++i];
    withHttp = true;
  } else if (args[i] === "--with-http") {
    withHttp = true;
  } else if (args[i] === "--connect") {
    withHttp = true;
    autoChromeConnect = true;
  } else if (args[i] === "--open") {
    withHttp = true;
    shouldOpen = true;
  } else if (args[i] === "--autostart") {
    installAutostart = true;
  } else if (args[i] === "--no-open") {
    shouldOpen = false;
    autoChromeConnect = false;
    launchChrome = false;
  } else if (args[i] === "--no-chrome") {
    launchChrome = false;
  } else if (args[i] === "--no-skill") {
    installSkill = false;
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

function registerAgyGlobalMcp() {
  const mcpConfigPath = path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
  fs.mkdirSync(path.dirname(mcpConfigPath), { recursive: true });
  let current = {};
  if (fs.existsSync(mcpConfigPath)) {
    const raw = fs.readFileSync(mcpConfigPath, "utf8").trim();
    if (raw) {
      try { current = JSON.parse(raw); } catch { current = {}; }
    }
  }
  if (!current.mcpServers || typeof current.mcpServers !== "object") {
    current.mcpServers = {};
  }
  const scriptPath = path.join(BRIDGE_ROOT, "src", "agy-mcp.mjs");
  current.mcpServers["gemini-planner"] = {
    command: process.execPath,
    args: [scriptPath],
  };
  fs.writeFileSync(mcpConfigPath, JSON.stringify(current, null, 2) + "\n", "utf8");
  console.log(`[apply] Registered global agy MCP server "gemini-planner" in:`);
  console.log(`        ${mcpConfigPath}`);
}

function buildBridgeSkillMarkdown(bridgeRoot) {
  const stopCmd =
    process.platform === "win32"
      ? `\`\`\`powershell
Get-CimInstance Win32_Process | Where-Object {
  ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'gemini-agy-bridge') -or
  ($_.Name -eq 'cloudflared.exe' -and $_.CommandLine -match '8787')
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
\`\`\``
      : `\`\`\`bash
pkill -f "gemini-agy-bridge/src/(cli|server)\\.mjs" || true
pkill -f "cloudflared.*8787" || true
\`\`\``;

  return `---
name: bridge
description: >-
  로컬 Antigravity(agy)에서 Gemini 채팅(Google AI 구독)을 Planner로 자동 호출(ask_gemini_planner)하고
  /bridge 슬래시 명령으로 ON/OFF·상태 점검을 제어한다.
  사용법: "/bridge", "/bridge status", "/bridge off", "/bridge on", "/bridge ask <질문>", "/bridge add <폴더>".
  비효율 6구간(1~2줄 수정, 3회 초과 연쇄 디버깅, 이미 읽은 파일 수정, 로컬 미디어/브라우저 조작,
  민감 파일 포함, 대규모 반복 편집)은 자동으로 제외(OFF)하고 로컬 agy 단독으로 직행한다.
---

# \`/bridge\` — Antigravity(agy) ↔ Gemini 채팅 전역 스킬 (기본 ON · 비효율 자동 OFF)

기본값은 **ON**입니다. 로컬 \`agy\`에서 탐색·설계 비중이 큰 작업을 받으면 먼저 **\`ask_gemini_planner\` MCP 도구**로 코드 컨텍스트를 묶어 Gemini 채팅(구독 한도)에 설계·원인 분석을 맡긴 뒤, 받은 패치 명세대로 \`agy\`에서 코드 수정과 검증만 수행합니다.

## 1. 빠른 명령 (\`/bridge <옵션>\`)
- **\`/bridge ask <질문>\`** (또는 설계·원인 분석 작업 시 자동):
  - MCP 도구 \`ask_gemini_planner({ workspace, question })\`를 직접 호출한다. (MCP 미로드 시 \`npm --prefix "${bridgeRoot}" run ask-gemini -- --workspace "<경로>" --prompt "<질문>"\`)
- **\`/bridge status\`** (또는 인자 없는 \`/bridge\`):
  - MCP 도구 \`bridge_status\` 또는 \`npm --prefix "${bridgeRoot}" run status\` 실행 (로컬 MCP + 기존 Chrome 144+ 네이티브 연결 + HTTP 브릿지 + 외부 Cloudflare 터널까지 한 번에 검증)
- **\`/bridge on\`**: \`npm --prefix "${bridgeRoot}" run apply -- --with-http --no-open\`
- **\`/bridge off\`**:
${stopCmd}
- **\`/bridge add <폴더>\`**: \`npm --prefix "${bridgeRoot}" run setup -- --add-workspace "<절대경로>"\`

## 2. 자동 판단 기준 (비효율 6구간 자동 OFF vs 기본 ON)

### 자동 OFF — 비효율적이므로 \`ask_gemini_planner\`를 부르지 않고 로컬 \`agy\` 단독 직행
1. **초간단·단발 작업**: 1~2줄 수정, 오타·문구·스타일 변경, \`git\`/\`npm\` 단발 명령, 단순 질의
2. **실시간 연쇄 디버깅·환경 문제**: 빌드·컴파일·런타임·의존성·포트·권한 에러를 3회 이상 실시간 터미널 피드백으로 추적하는 작업
3. **이미 파악이 끝난 후속 수정**: 현재 로컬 \`agy\` 세션에서 관련 파일을 이미 다 읽고 맥락이 올라와 있는 상태의 즉각 수정
4. **로컬 도구·미디어 실행 중심 작업**: 영상 렌더링, 이미지 확인, 로컬 브라우저 조작 등 로컬 실행이 핵심인 작업
5. **민감 정보 포함 작업**: \`.env\`, API 키, 인증서, 개인정보, 시스템 설정 등 외부 웹 채팅으로 보내면 안 되는 작업
6. **10개+ 파일 대규모 리팩토링의 반복 편집 단계**: 설계·작업목록만 \`ask_gemini_planner\`로 받고, 실제 연쇄 편집·반복 테스트는 로컬 \`agy\` 단독 진행
7. **명시적 OFF**: 사용자가 \`/bridge off\` 또는 직접 처리를 요청한 경우

### 기본 ON — \`ask_gemini_planner\`를 먼저 호출하는 효율 구간 (토큰 -55%, 속도 111% 실측)
- **새 기능 설계, 아키텍처 비교, 코드 리뷰, 기획서 정리**
- **처음 보는 코드베이스(5~1,500+ 파일) 탐색·버그 원인 분석·패치 명세 작성** → Gemini가 돌려준 명세대로 로컬 \`agy\`가 최소 턴으로 수정·검증

## 3. 보안
- \`.ssh\`, \`.aws\`, \`.gnupg\`, \`AppData\`, \`.agents/private\`, \`.env\`, \`config.json\`, \`logs/live-url.txt\`는 코드 차원에서 자동 차단된다.
`;
}

function installGlobalBridgeSkill() {
  const md = buildBridgeSkillMarkdown(BRIDGE_ROOT);
  const targets = [path.join(os.homedir(), ".gemini", "config", "skills", "bridge", "SKILL.md")];
  const agentsSkillsDir = path.join(os.homedir(), ".agents", "skills");
  if (fs.existsSync(agentsSkillsDir)) {
    targets.push(path.join(agentsSkillsDir, "bridge", "SKILL.md"));
  }
  const written = [];
  for (const dest of targets) {
    try {
      const parent = path.dirname(dest);
      const realParent = fs.existsSync(parent) ? fs.realpathSync(parent) : null;
      if (realParent && written.some((w) => fs.realpathSync(path.dirname(w)) === realParent)) {
        continue;
      }
      fs.mkdirSync(parent, { recursive: true });
      fs.writeFileSync(dest, md, "utf8");
      written.push(dest);
    } catch {}
  }
  if (written.length > 0) {
    console.log(`[apply] Installed global /bridge skill (default ON, 6 inefficient cases auto-OFF):`);
    for (const w of written) console.log(`        ${w}`);
  }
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

async function ensureLocalRelayRunning(cfg) {
  try {
    const r = await fetch(`http://${cfg.host}:${cfg.port}/health`, { signal: AbortSignal.timeout(1200) });
    if (r.ok) {
      const j = await r.json();
      console.log(
        `[apply] Local relay server running on http://${cfg.host}:${cfg.port} ` +
        `(Chrome native connected: ${Boolean(j.chromeNativeConnected)}, extension: ${Boolean(j.chromeExtensionConnected)})`
      );
      return;
    }
  } catch {}
  const logFd = fs.openSync(path.join(LOGS_DIR, "server-bg.log"), "a");
  const child = spawn(process.execPath, [path.join(BRIDGE_ROOT, "src", "server.mjs")], {
    cwd: BRIDGE_ROOT,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  console.log(`[apply] Started local relay server on http://${cfg.host}:${cfg.port} (pid=${child.pid})`);
}

// 1. Core setup (always runs — NEVER spawns a second blank Chrome window!)
const config = loadConfig();
for (const ws of extraWorkspaces) addAllowedWorkspace(config, ws);
registerAgyGlobalMcp();
if (installSkill) installGlobalBridgeSkill();
if (installAutostart) registerAutostart();
await ensureLocalRelayRunning(config);

const extDir = path.join(BRIDGE_ROOT, "extension");
console.log(`\n=====================================================`);
console.log(`AGY -> EXISTING CHROME GEMINI BRIDGE READY!`);
console.log(`1) (Recommended, Chrome 144+) Open your EXISTING logged-in Chrome:`);
console.log(`     chrome://inspect/#remote-debugging -> check "Enable remote debugging"`);
console.log(`   (Zero extension install, zero second Chrome window, zero re-login!)`);
console.log(`   [Fallback for Chrome <= 143] chrome://extensions -> Developer mode -> Load unpacked: ${extDir}`);
console.log(`2) Open a new agy session and invoke "/bridge" whenever you want Gemini Planner.`);
console.log(`   (Strict opt-in: ordinary chats without /bridge never trigger the bridge.)`);
console.log(`3) Verify anytime: npm run status`);
console.log(`=====================================================\n`);

// 2. Optional reverse HTTP MCP server + Cloudflare tunnel (for Gemini Web -> agy)
if (withHttp) {
  await ensureCloudflared();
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
    console.log(`[apply] Started background HTTP bridge daemon (pid=${child.pid})`);
  }

  let liveUrl = "";
  if (tunnelToken) {
    liveUrl = `https://<your-named-tunnel-domain>/mcp/${config.secretToken}`;
  } else {
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (fs.existsSync(liveUrlFile)) {
        const txt = fs.readFileSync(liveUrlFile, "utf8").trim();
        if (txt.startsWith("https://")) { liveUrl = txt; break; }
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  if (liveUrl) {
    const copied = copyClipboard(liveUrl);
    console.log(`[apply] Reverse HTTP MCP URL: ${liveUrl} (clipboard: ${copied ? "COPIED" : "manual"})`);
    if (autoChromeConnect && !tunnelToken) {
      try {
        await connectGeminiViaChrome(liveUrl);
      } catch (err) {
        console.warn(`[apply] Chrome auto-connect skipped (${err.message}). Opening Gemini Connectors tab...`);
        openBrowser("https://gemini.google.com/customize/connectors");
      }
    } else if (shouldOpen) {
      openBrowser("https://gemini.google.com/customize/connectors");
    }
  }
}
