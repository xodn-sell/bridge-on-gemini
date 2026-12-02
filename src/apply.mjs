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
let installSkill = true;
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
  Gemini 채팅(웹/데스크톱 앱) ↔ 로컬 Antigravity(agy) MCP 브릿지를 기본 ON 상태로 운영하며
  /bridge 슬래시 명령으로 제어한다. 사용법: "/bridge", "/bridge off", "/bridge on",
  "/bridge status", "/bridge connect", "/bridge add <폴더>".
  비효율 구간(1~2줄 수정, 3회 초과 연쇄 디버깅, 이미 읽은 파일 수정, 로컬 미디어/브라우저 조작,
  민감 파일 포함, 대규모 반복 편집)은 자동으로 제외(OFF)한다.
---

# \`/bridge\` — Gemini ↔ AGY Bridge 전역 스킬 (기본 ON · 비효율 자동 OFF)

기본값은 **ON**입니다. 탐색·설계 비중이 큰 작업은 브릿지를 우선 활용하고, 아래 **6가지 비효율 구간**에서는 매번 끄지 않아도 자동으로 로컬 \`agy\` 단독으로 직행합니다.

## 1. 빠른 명령 (\`/bridge <옵션>\`)
- **\`/bridge on\`**: \`npm --prefix "${bridgeRoot}" run apply -- --no-open\`
- **\`/bridge off\`**:
${stopCmd}
- **\`/bridge status\`** (또는 인자 없는 \`/bridge\`): \`http://127.0.0.1:8787/health\` 및 \`${path.join(bridgeRoot, "logs", "live-url.txt")}\` 확인
- **\`/bridge connect\`**: \`npm --prefix "${bridgeRoot}" run connect\` (Chrome/Edge 자동 연결)
- **\`/bridge add <폴더>\`**: \`npm --prefix "${bridgeRoot}" run setup -- --add-workspace "<절대경로>"\`

## 2. 자동 판단 기준 (비효율 6구간 자동 OFF vs 기본 ON)

### 자동 OFF — 비효율적이므로 로컬 \`agy\` 단독 직행
1. **초간단·단발 작업**: 1~2줄 수정, 오타·문구·스타일 변경, \`git\`/\`npm\` 단발 명령, 단순 질의
2. **실시간 연쇄 디버깅·환경 문제**: 빌드·컴파일·런타임·의존성·포트·권한 에러를 3회 이상 실시간 터미널 피드백으로 추적하는 작업
3. **이미 파악이 끝난 후속 수정**: 현재 로컬 \`agy\` 세션에서 관련 파일을 이미 다 읽고 맥락이 올라와 있는 상태의 즉각 수정
4. **로컬 도구·미디어 실행 중심 작업**: 영상 렌더링, 이미지 확인, 로컬 브라우저 조작 등 로컬 실행이 핵심인 작업
5. **민감 정보 포함 작업**: \`.env\`, API 키, 인증서, 개인정보, 시스템 설정 등 외부 웹 채팅·터널로 보내면 안 되는 작업
6. **10개+ 파일 대규모 리팩토링의 반복 편집 단계**: 설계·작업목록만 Gemini 채팅, 실제 다중 파일 연쇄 편집·반복 테스트는 로컬 \`agy\` 단독 진행
7. **명시적 OFF**: 사용자가 \`/bridge off\` 또는 직접 처리를 요청한 경우

### 기본 ON — 브릿지가 확실히 유리한 경우 (토큰 -55%, 속도 111% 실측 구간)
- **새 기능 설계, 아키텍처 비교, 코드 리뷰, 기획서 정리** (\`agy\` 토큰 0)
- **처음 보는 코드베이스(5~1,500+ 파일) 탐색·버그 원인 분석·패치 명세 작성** → 확정안만 \`agy_exec\` 1회 위임

## 3. 핸드오프 & 보안 요약
- Gemini 채팅에서 \`pack_context\` 1회로 코드 파악 후, \`agy_exec\` 1회 호출로 ① 파일 경로 ② 변경 로직 ③ 엣지 케이스 ④ 검증 명령어를 구체적으로 전달한다.
- 에러 왕복이 3회를 넘으면 즉시 로컬 \`agy\` 단독으로 전환한다.
- \`.ssh\`, \`.aws\`, \`.gnupg\`, \`AppData\`, \`.env\`, \`config.json\`, \`logs/live-url.txt\`는 코드 차원에서 접근 차단된다.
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
      // Skip writing twice if one path is a symlink/junction to the other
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

// 1. Setup config & cloudflared
const config = loadConfig();
for (const ws of extraWorkspaces) addAllowedWorkspace(config, ws);
await ensureCloudflared();

if (installSkill) {
  installGlobalBridgeSkill();
}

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
