#!/usr/bin/env node
/**
 * One-command installer for Bridge on Gemini (local coding agents -> Gemini Web Chat):
 *   npm run apply [-- --workspace /path/to/repo] [-- --with-http] [-- --connect] [-- --autostart]
 *
 * Default (zero tunnel needed):
 *   1) Configures local bridge settings & allowedWorkspaces
 *   2) Registers the `gemini-planner` Stdio MCP server (`ask_gemini_planner`, `bridge_status`) in
 *      agy (~/.gemini/config/mcp_config.json), Claude Code (`claude mcp add -s user`) and
 *      Codex (~/.codex/config.toml), for each agent that is installed
 *   3) Installs the global `/bridge` skill for each of them (Codex: `$bridge`)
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

// Claude Code: use its own CLI so ~/.claude.json is never hand-edited. npm installs it as a
// .cmd/.ps1 shim on Windows, so it has to go through the shell.
function registerClaudeCodeMcp() {
  const run = (cmd) => spawnSync(cmd, { shell: true, encoding: "utf8", windowsHide: true });
  if (run("claude --version").status !== 0) return;
  const scriptPath = path.join(BRIDGE_ROOT, "src", "agy-mcp.mjs");
  run("claude mcp remove -s user gemini-planner"); // re-add so a moved folder gets the new path
  const r = run(`claude mcp add -s user gemini-planner -- "${process.execPath}" "${scriptPath}"`);
  console.log(r.status === 0
    ? `[apply] Registered Claude Code MCP server "gemini-planner" (user scope)`
    : `[apply] Claude Code MCP registration failed: ${(r.stderr || r.stdout || "").trim()}`);
}

// Codex: append a block to ~/.codex/config.toml (literal strings, so Windows backslashes stay as-is).
// ponytail: an existing block is left alone; delete it and re-run apply if the folder moved.
function registerCodexMcp() {
  const codexDir = path.join(os.homedir(), ".codex");
  if (!fs.existsSync(codexDir)) return;
  const tomlPath = path.join(codexDir, "config.toml");
  const current = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, "utf8") : "";
  const scriptPath = path.join(BRIDGE_ROOT, "src", "agy-mcp.mjs");
  let block = "";
  if (!/^\[mcp_servers\.gemini-planner\]/m.test(current)) {
    block +=
      `\n[mcp_servers.gemini-planner]\n` +
      `command = '${process.execPath}'\n` +
      `args = ['${scriptPath}']\n` +
      `tool_timeout_sec = 300\n`; // Chrome fallback can take minutes; Codex default is 60s
  }
  // `codex exec` refused the unapproved call (2026-12-05), so pre-approve the two bridge tools,
  // the same as choosing "always allow" once in Codex.
  for (const tool of ["ask_gemini_planner", "bridge_status"]) {
    const header = `[mcp_servers.gemini-planner.tools.${tool}]`;
    if (!current.includes(header)) block += `\n${header}\napproval_mode = "approve"\n`;
  }
  if (!block) {
    console.log(`[apply] Codex MCP server "gemini-planner" already registered in ${tomlPath}`);
    return;
  }
  fs.writeFileSync(tomlPath, current.replace(/\s*$/, "\n") + block, "utf8");
  console.log(`[apply] Registered Codex MCP server "gemini-planner" in ${tomlPath}`);
}

// manualOnly: Claude Code reads `disable-model-invocation`, so there /bridge runs only when the user types it.
function buildBridgeSkillMarkdown(bridgeRoot, { manualOnly = false } = {}) {
  const folder = path.basename(bridgeRoot);
  const stopCmd =
    process.platform === "win32"
      ? `\`\`\`powershell
Get-CimInstance Win32_Process | Where-Object {
  ($_.Name -eq 'node.exe' -and $_.CommandLine -match '${folder}') -or
  ($_.Name -eq 'cloudflared.exe' -and $_.CommandLine -match '8787')
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
\`\`\``
      : `\`\`\`bash
pkill -f "${folder}/src/(cli|server)\\.mjs" || true
pkill -f "cloudflared.*8787" || true
\`\`\``;

  return `---
name: bridge
description: >-
  Bridge on Gemini: 로컬 코딩 에이전트(agy·Claude Code·Codex)에서 이미 로그인된 Chrome의 Gemini 채팅(Google AI 구독)에
  설계·원인 분석·코드 리뷰를 맡긴다(ask_gemini_planner). "/bridge" 한 번이면 이 세션 동안 계속 켜져 있다.
  사용법: "/bridge"(켜기), "/bridge <질문>", "/bridge off", "/bridge status", "/bridge stop", "/bridge add <폴더>". Codex에서는 "$bridge".
  비효율 6구간(1~2줄 수정, 3회 초과 연쇄 디버깅, 이미 읽은 파일 수정, 로컬 미디어/브라우저 조작,
  민감 파일 포함, 대규모 반복 편집)은 Gemini에 보내지 않고 로컬 에이전트가 직접 처리한다.${manualOnly ? "\ndisable-model-invocation: true" : ""}
---

# \`/bridge\` — Bridge on Gemini (로컬 에이전트 ↔ Gemini 채팅)

로컬 에이전트가 탐색·설계 비중이 큰 작업을 받으면 먼저 **\`ask_gemini_planner\` MCP 도구**로 코드 컨텍스트를 묶어 Gemini 채팅(구독 한도)에 설계·원인 분석을 맡긴 뒤, 받은 패치 명세대로 로컬에서 코드 수정과 검증만 수행합니다.
- **agy**: 기본 ON. 아래 2절 기준으로 알아서 부릅니다.
- **Claude Code·Codex**: \`/bridge\`(Codex는 \`$bridge\`)를 **한 번** 치면 이 세션이 끝나거나 \`/bridge off\`를 칠 때까지 켜져 있습니다. 켜져 있는 동안은 agy와 같은 2절 기준으로 알아서 부르고, 질문마다 다시 칠 필요가 없습니다.

## 1. 빠른 명령 (\`/bridge <옵션>\`)
- **\`/bridge\`** 또는 **\`/bridge on\`** — 이 세션에서 켜기:
  - 이제부터 이 세션이 끝날 때까지 2절 기준에 맞는 작업마다 \`ask_gemini_planner\`를 먼저 부른다. 사용자에게 "브릿지 켜짐"이라고 한 줄로 알린다.
  - \`bridge_status\`로 브릿지가 꺼져 있으면 \`npm --prefix "${bridgeRoot}" run apply -- --with-http --no-open\`으로 켠다.
- **\`/bridge <질문>\`** 또는 **\`/bridge ask <질문>\`** — 이 질문 하나를 **반드시** Gemini에 보내기 (켜기 상태는 바꾸지 않음):
  - 사용자가 직접 시킨 것이므로 2절의 자동 OFF 기준(짧은 질문 등)을 적용하지 않는다. 단, 민감 정보(2절 5번)가 들어 있으면 보내지 않고 이유를 말한다.
  - MCP 도구 \`ask_gemini_planner({ workspace: <현재 작업 폴더>, question })\`를 직접 호출하고, 받은 답을 그대로 전한다. (MCP 미로드 시 \`npm --prefix "${bridgeRoot}" run ask-gemini -- --workspace "<경로>" --prompt "<질문>"\`)
- **Gemini 자체 모델·도구 쓰기** — 사용자가 "딥리서치로", "Neon으로", "Canvas로", "이미지 만들어 줘"처럼 Gemini의 모델이나 도구를 **이름으로 지정했을 때만** 쓴다 (모델·도구마다 구독 한도가 따로 든다):
  - 도구: \`ask_gemini_planner({ question, tool: "Deep Research" })\`. 모델: \`ask_gemini_planner({ question, model: "Neon" })\`. 둘을 같이 줘도 된다.
  - 이름은 Gemini 메뉴에 보이는 이름의 일부면 된다("딥리서치", "캔버스", "카본"도 통한다). 없는 이름이면 지금 고를 수 있는 목록이 오류로 돌아오니, 그 목록에서 골라 한 번만 다시 부른다.
  - \`tool\`을 주면 코드 컨텍스트 없이 질문만 보낸다. \`model\`만 주면 평소처럼 코드 컨텍스트를 묶어 그 모델에게 묻는다.
  - Deep Research는 계획의 '연구 시작'까지 브릿지가 누르고, 보고서와 출처 링크가 올 때까지 5~30분 기다린다. 도구 호출 제한 시간이 짧은 에이전트(Codex 기본 5분)에서는 \`npm --prefix "${bridgeRoot}" run ask-gemini -- --deep-research --prompt "<질문>"\`을 백그라운드로 돌린다.
  - 이미지·동영상·음악은 글이 아니므로 결과가 있는 Gemini 채팅 주소를 돌려준다. 그 주소를 사용자에게 전한다.
  - 모델은 그 질문에만 쓰고 Gemini의 모델 선택은 원래대로 되돌려 놓는다. 답 끝에 "되돌리지 못했습니다"가 있으면 사용자에게 알린다.
  - 기존 Chrome 연결(원격 디버깅 '허용')에서만 된다. 대기열 모드와 확장 프로그램 방식은 메뉴를 누를 수 없다.
- **\`/bridge off\`** — 이 세션에서 끄기: 이후로는 \`ask_gemini_planner\`를 부르지 않는다. 브릿지 프로그램은 그대로 둔다(다른 에이전트가 쓰는 중일 수 있음).
- **\`/bridge status\`**:
  - MCP 도구 \`bridge_status\` 또는 \`npm --prefix "${bridgeRoot}" run status\` 실행 (로컬 MCP + 기존 Chrome 144+ 네이티브 연결 + HTTP 브릿지 + 외부 Cloudflare 터널까지 한 번에 검증)
- **\`/bridge stop\`** — 브릿지 프로그램까지 끄기 (모든 에이전트에서 멈춤, 외부 터널도 닫힘):
${stopCmd}
- **\`/bridge add <폴더>\`**: \`npm --prefix "${bridgeRoot}" run setup -- --add-workspace "<절대경로>"\`

## 2. 자동 판단 기준 (비효율 6구간 자동 OFF vs 기본 ON)

### 자동 OFF — 알아서 부를 때만 적용. 비효율적이므로 \`ask_gemini_planner\`를 부르지 않고 로컬 에이전트 단독 직행
1. **초간단·단발 작업**: 1~2줄 수정, 오타·문구·스타일 변경, \`git\`/\`npm\` 단발 명령, 단순 질의
2. **실시간 연쇄 디버깅·환경 문제**: 빌드·컴파일·런타임·의존성·포트·권한 에러를 3회 이상 실시간 터미널 피드백으로 추적하는 작업
3. **이미 파악이 끝난 후속 수정**: 현재 로컬 에이전트 세션에서 관련 파일을 이미 다 읽고 맥락이 올라와 있는 상태의 즉각 수정
4. **로컬 도구·미디어 실행 중심 작업**: 영상 렌더링, 이미지 확인, 로컬 브라우저 조작 등 로컬 실행이 핵심인 작업
5. **민감 정보 포함 작업**: \`.env\`, API 키, 인증서, 개인정보, 시스템 설정 등 외부 웹 채팅으로 보내면 안 되는 작업
6. **10개+ 파일 대규모 리팩토링의 반복 편집 단계**: 설계·작업목록만 \`ask_gemini_planner\`로 받고, 실제 연쇄 편집·반복 테스트는 로컬 에이전트 단독 진행
7. **명시적 OFF**: 사용자가 \`/bridge off\` 또는 직접 처리를 요청한 경우

### 기본 ON(agy) — \`ask_gemini_planner\`를 먼저 호출하는 효율 구간 (토큰 -55%, 속도 111% 실측)
- **새 기능 설계, 아키텍처 비교, 코드 리뷰, 기획서 정리**
- **처음 보는 코드베이스(5~1,500+ 파일) 탐색·버그 원인 분석·패치 명세 작성** → Gemini가 돌려준 명세대로 로컬 에이전트가 최소 턴으로 수정·검증

## 3. 보안
- \`.ssh\`, \`.aws\`, \`.gnupg\`, \`AppData\`, \`.agents/private\`, \`.env\`, \`config.json\`, \`logs/live-url.txt\`는 코드 차원에서 자동 차단된다.
`;
}

function installGlobalBridgeSkill() {
  const home = os.homedir();
  const md = buildBridgeSkillMarkdown(BRIDGE_ROOT);
  const targets = [{ dest: path.join(home, ".gemini", "config", "skills", "bridge", "SKILL.md"), md }];
  // ~/.agents/skills is Codex's user skill folder (also read by other agents).
  if (fs.existsSync(path.join(home, ".agents", "skills")) || fs.existsSync(path.join(home, ".codex"))) {
    targets.push({ dest: path.join(home, ".agents", "skills", "bridge", "SKILL.md"), md });
  }
  if (fs.existsSync(path.join(home, ".claude"))) {
    targets.push({
      dest: path.join(home, ".claude", "skills", "bridge", "SKILL.md"),
      md: buildBridgeSkillMarkdown(BRIDGE_ROOT, { manualOnly: true }),
    });
  }
  const written = [];
  for (const { dest, md: text } of targets) {
    try {
      const parent = path.dirname(dest);
      const realParent = fs.existsSync(parent) ? fs.realpathSync(parent) : null;
      if (realParent && written.some((w) => fs.realpathSync(path.dirname(w)) === realParent)) {
        continue;
      }
      fs.mkdirSync(parent, { recursive: true });
      fs.writeFileSync(dest, text, "utf8");
      written.push(dest);
    } catch {}
  }
  if (written.length > 0) {
    console.log(`[apply] Installed global /bridge skill:`);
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
registerClaudeCodeMcp();
registerCodexMcp();
if (installSkill) installGlobalBridgeSkill();
if (installAutostart) registerAutostart();
await ensureLocalRelayRunning(config);

const extDir = path.join(BRIDGE_ROOT, "extension");
console.log(`\n=====================================================`);
console.log(`BRIDGE ON GEMINI READY (agy / Claude Code / Codex -> your existing Chrome's Gemini)`);
console.log(`1) (Recommended, Chrome 144+) Open your EXISTING logged-in Chrome:`);
console.log(`     chrome://inspect/#remote-debugging -> check "Enable remote debugging"`);
console.log(`   (Zero extension install, zero second Chrome window, zero re-login!)`);
console.log(`   [Fallback for Chrome <= 143] chrome://extensions -> Developer mode -> Load unpacked: ${extDir}`);
console.log(`2) Open a new agy / Claude Code / Codex session. Type "/bridge" once (Codex: "$bridge") and it stays on`);
console.log(`   for that session. agy uses it automatically; 6 inefficient scenarios are always excluded.`);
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
