#!/usr/bin/env node
/**
 * agy -> Gemini Web Chat (Subscription Quota) Planner Bridge (Zero Extra Dependencies)
 *
 * Packs local code context (0 extra agy reading turns) and sends a structured
 * architecture / root-cause / patch-specification request to https://gemini.google.com/app
 * via system Chrome/Edge DevTools Protocol (Node 22+ built-in WebSocket).
 *
 * Usage:
 *   npm run ask-gemini -- --workspace "/path/to/project" --prompt "Find the root cause of bug X"
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { BRIDGE_ROOT, appendLog, loadConfig, resolveAllowedPath } from "./config.mjs";

const CDP_PORT = Number(process.env.BRIDGE_CDP_PORT || 9222);
const GEMINI_APP_URL = "https://gemini.google.com/app";

const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".next", "dist", "build", "__pycache__",
  ".venv", "venv", "coverage", ".runs", ".turbo", ".cache", "bin", "logs", "media",
]);

const TEXT_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".go", ".rs",
  ".java", ".kt", ".cs", ".cpp", ".c", ".h", ".json", ".yaml", ".yml",
  ".toml", ".md", ".txt", ".html", ".css", ".scss", ".sql", ".sh", ".ps1",
  ".vue", ".svelte",
]);

function isBlockedFile(fullPath) {
  const norm = fullPath.replace(/\\/g, "/").toLowerCase();
  const base = path.basename(fullPath).toLowerCase();
  if (/\/(\.ssh|\.aws|\.gnupg|\.kube|appdata|\.agents\/private)\//.test(norm)) return true;
  if ((base === ".env" || (base.startsWith(".env.") && !base.endsWith(".example"))) || base === "id_rsa" || base === "id_ed25519") return true;
  if (norm.endsWith("/gemini-agy-bridge/config.json") || norm.endsWith("/gemini-agy-bridge/logs/live-url.txt")) return true;
  return false;
}

function extractQueryKeywords(queryText) {
  if (!queryText) return [];
  const syms = new Set();
  for (const m of queryText.matchAll(/`([A-Za-z_][A-Za-z0-9_./:-]{2,60})`/g)) {
    syms.add(m[1].replace(/^.*\./, ""));
  }
  for (const m of queryText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{3,35})\b/g)) {
    const w = m[1];
    if (/^(the|that|this|with|from|should|would|could|where|which|about|issue|error|after|before|value|return|using|please|check|explain|design|review|code|file|files|project|tests?|diagnose|root|cause|real|write|concise|exact|patch|specification|path|function|change|antigravity|apply|directly|python|sympy|flask|seaborn)$/i.test(w)) {
      continue;
    }
    syms.add(w);
  }
  return [...syms].slice(0, 14);
}

function rankFilesByGitGrep(root, keywords) {
  if (!keywords.length || !fs.existsSync(path.join(root, ".git"))) return [];
  const scores = new Map();
  for (const kw of keywords) {
    const r = spawnSync("git", ["grep", "-l", "-F", kw], {
      cwd: root,
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
    });
    if (r.status === 0 && r.stdout) {
      for (const rel of r.stdout.trim().split(/\r?\n/)) {
        if (!rel || rel.startsWith("docs/") || rel.startsWith("media/")) continue;
        const full = path.join(root, rel);
        if (isBlockedFile(full)) continue;
        const ext = path.extname(rel).toLowerCase();
        if (!TEXT_EXTS.has(ext)) continue;
        const weight = /(^|\/)tests?\//.test(rel) ? 0.5 : 1.0;
        scores.set(rel, (scores.get(rel) || 0) + weight);
      }
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([rel]) => ({ full: path.join(root, rel), rel }));
}

export function packLocalContext(workspaceDir, explicitFiles = [], maxChars = 24000, queryText = "") {
  if (!workspaceDir && (!explicitFiles || explicitFiles.length === 0)) return "";
  const root = workspaceDir ? path.resolve(workspaceDir) : process.cwd();
  if (!fs.existsSync(root)) return "";

  // Guard: never blindly crawl the user's raw home directory when no specific files were given
  if (path.resolve(root).toLowerCase() === path.resolve(os.homedir()).toLowerCase() && (!explicitFiles || explicitFiles.length === 0)) {
    return "";
  }

  const treeLines = [];
  const candidateFiles = [];

  function walk(dir, depth = 0) {
    if (depth > 3 || treeLines.length > 160) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.isDirectory() !== b.isDirectory() ? (a.isDirectory() ? -1 : 1) : a.name.localeCompare(b.name)));
    for (const e of entries) {
      if (e.isDirectory() && (IGNORE_DIRS.has(e.name) || e.name.startsWith("."))) continue;
      const full = path.join(dir, e.name);
      if (isBlockedFile(full)) continue;
      const rel = path.relative(root, full).replace(/\\/g, "/");
      treeLines.push("  ".repeat(depth) + (e.isDirectory() ? `${e.name}/` : e.name));
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else {
        const ext = path.extname(e.name).toLowerCase();
        if (TEXT_EXTS.has(ext) && candidateFiles.length < 40) {
          candidateFiles.push({ full, rel });
        }
      }
    }
  }

  walk(root, 0);

  const keywords = extractQueryKeywords(queryText);
  const selected = [];
  let retrievedViaGrep = false;
  if (explicitFiles && explicitFiles.length > 0) {
    for (const f of explicitFiles) {
      const full = path.isAbsolute(f) ? path.resolve(f) : path.resolve(root, f);
      if (fs.existsSync(full) && !isBlockedFile(full) && fs.statSync(full).isFile()) {
        selected.push({ full, rel: path.relative(root, full).replace(/\\/g, "/") });
      }
    }
  } else {
    const ranked = candidateFiles.length >= 12 ? rankFilesByGitGrep(root, keywords) : [];
    if (ranked.length > 0) {
      retrievedViaGrep = true;
      selected.push(...ranked);
    } else {
      selected.push(...candidateFiles);
    }
  }

  let out = `=== WORKSPACE: ${root} ===\n--- TREE ---\n${treeLines.slice(0, 120).join("\n")}\n`;
  if (retrievedViaGrep) {
    out += `--- SMART RETRIEVED (${keywords.join(", ")}) ---\n${selected.map((s) => s.rel).join(", ")}\n`;
  }
  for (const item of selected) {
    if (out.length >= maxChars) break;
    let raw;
    try { raw = fs.readFileSync(item.full, "utf8"); } catch { continue; }
    if (raw.includes("\u0000")) continue;
    const lines = raw.split(/\r?\n/);
    let snippet;
    if (retrievedViaGrep && raw.length > 7500 && keywords.length > 0) {
      const hits = [];
      for (let i = 0; i < lines.length; i++) {
        if (keywords.some((kw) => lines[i].includes(kw))) hits.push(i);
      }
      if (hits.length > 0) {
        const picked = new Set();
        for (const h of hits.slice(0, 8)) {
          for (let k = Math.max(0, h - 15); k < Math.min(lines.length, h + 35); k++) picked.add(k);
        }
        snippet = [...picked].sort((a, b) => a - b).slice(0, 220).map((i) => `${i + 1}: ${lines[i]}`).join("\n");
      } else {
        snippet = lines.slice(0, 160).map((l, i) => `${i + 1}: ${l}`).join("\n");
      }
    } else {
      snippet = lines.map((l, i) => `${i + 1}: ${l}`).join("\n");
    }
    const block = `\n--- FILE: ${item.rel} ---\n${snippet}\n`;
    if (out.length + block.length > maxChars) {
      out += block.slice(0, maxChars - out.length) + "\n... [truncated at budget]";
      break;
    }
    out += block;
  }
  return out;
}

async function getCdpPages(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function findExistingCdpGeminiTab(port) {
  const pages = await getCdpPages(port);
  if (!pages || pages.length === 0) return null;
  const page =
    pages.find((p) => p.type === "page" && p.url?.startsWith(GEMINI_APP_URL)) ||
    pages.find((p) => p.type === "page" && p.url?.startsWith("https://gemini.google.com/"));
  if (page?.webSocketDebuggerUrl) return page;
  // No Gemini tab: open a new one (official /json/new) instead of hijacking an unrelated user tab.
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(GEMINI_APP_URL)}`, { method: "PUT" });
    const created = r.ok ? await r.json() : null;
    return created?.webSocketDebuggerUrl ? created : null;
  } catch {
    return null;
  }
}

async function tryNativeChromeAutoConnect(cfg, fullPrompt, newChat, timeoutMs) {
  let health;
  try {
    const hr = await fetch(`http://${cfg.host}:${cfg.port}/health`, { signal: AbortSignal.timeout(1500) });
    if (!hr.ok) return null;
    health = await hr.json();
  } catch {
    return null;
  }
  if (!health?.chromeNativeConnected && !health?.chromeAutoConnectAvailable) return null;

  if (!health.chromeNativeConnected) {
    // Connect first (Chrome's 1-click Allow dialog) so a stale DevToolsActivePort or a missed dialog
    // falls back to the extension / CDP paths instead of failing the whole call.
    const conn = await fetch(`http://${cfg.host}:${cfg.port}/chrome/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeoutMs: 60000 }),
      signal: AbortSignal.timeout(65000),
    }).then((r) => r.json()).catch(() => null);
    if (!conn?.ok) {
      if (conn?.reason === "approval_timeout" && !health.chromeExtensionConnected) throw new Error(conn.error);
      return null;
    }
  }

  const r = await fetch(`http://${cfg.host}:${cfg.port}/chrome/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: fullPrompt, newChat, timeoutMs }),
    // Allow up to 60s for 1-time native Chrome Allow dialog + prompt streaming
    signal: AbortSignal.timeout(timeoutMs + 75000),
  });
  const data = await r.json();
  if (!data?.ok || !data?.response) {
    throw new Error(data?.error || "Chrome Native Auto-Connect failed to get Gemini response.");
  }
  return data.response;
}

async function tryExistingChromeExtension(cfg, fullPrompt, newChat, timeoutMs) {
  let health;
  try {
    const hr = await fetch(`http://${cfg.host}:${cfg.port}/health`, { signal: AbortSignal.timeout(1500) });
    if (!hr.ok) return null;
    health = await hr.json();
  } catch {
    return null;
  }
  if (!health?.chromeExtensionConnected) return null;

  const r = await fetch(`http://${cfg.host}:${cfg.port}/ext/enqueue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: fullPrompt, newChat, timeoutMs }),
    signal: AbortSignal.timeout(timeoutMs + 50000),
  });
  const data = await r.json();
  if (!data?.ok || !data?.response) {
    throw new Error(data?.error || "Existing Chrome extension failed to get Gemini response.");
  }
  return data.response;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      // Chrome 144+ may hold the handshake open behind its Allow dialog: never hang forever.
      const timer = setTimeout(() => reject(new Error("Chrome CDP WebSocket did not open within 20s.")), 20000);
      this.ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
      this.ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Chrome CDP WebSocket connection failed.")); });
    });
    this.ready.catch(() => {});
    this.ws.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) reject(new Error("Chrome CDP WebSocket closed."));
      this.pending.clear();
    });
    this.ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data.toString()); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "Page eval failed");
    }
    return res.result?.value;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

export async function askGeminiWeb({
  question,
  workspace = null,
  files = [],
  maxChars = 24000,
  newChat = true,
  timeoutMs = 180000,
} = {}) {
  if (!question || !question.trim()) throw new Error("question is required");
  const t0 = Date.now();

  const cfg = loadConfig();
  if (workspace && cfg.allowedRoots && cfg.allowedRoots.length > 0) {
    resolveAllowedPath(cfg, workspace);
  }

  const contextText = workspace || (files && files.length > 0)
    ? packLocalContext(workspace, files, maxChars, question)
    : "";

  const fullPrompt = contextText
    ? `너는 로컬 코딩 에이전트(Antigravity)를 지원하는 수석 아키텍트(Planner)다.
아래 프로젝트 코드와 질문을 분석해, 로컬 Antigravity가 추가 탐색 없이 바로 수정할 수 있도록 ① 핵심 원인/설계 결론 ② 수정할 정확한 파일 경로·함수·변경 로직 ③ 주의할 엣지 케이스 ④ 검증 명령어를 간결하고 정확하게 작성해 줘.

[요청]
${question.trim()}

[프로젝트 컨텍스트]
${contextText}`
    : question.trim();

  // Priority 1: Native Chrome 144+ Auto-Connect via DevToolsActivePort (ZERO extension, ZERO new Chrome!)
  const nativeResp = await tryNativeChromeAutoConnect(cfg, fullPrompt, newChat, timeoutMs);
  if (nativeResp) {
    const elapsedMs = Date.now() - t0;
    appendLog("ask-gemini.jsonl", {
      via: "chrome-native-autoconnect",
      workspace: workspace || null,
      contextChars: contextText.length,
      responseChars: nativeResp.length,
      elapsedMs,
    });
    return { response: nativeResp, contextChars: contextText.length, elapsedMs, via: "chrome-native-autoconnect" };
  }

  // Priority 2: Existing logged-in Chrome via MV3 Extension (fallback for Chrome < 144)
  const extResp = await tryExistingChromeExtension(cfg, fullPrompt, newChat, timeoutMs);
  if (extResp) {
    const elapsedMs = Date.now() - t0;
    appendLog("ask-gemini.jsonl", {
      via: "chrome-extension",
      workspace: workspace || null,
      contextChars: contextText.length,
      responseChars: extResp.length,
      elapsedMs,
    });
    return { response: extResp, contextChars: contextText.length, elapsedMs, via: "chrome-extension" };
  }

  // Priority 3: Explicit HTTP CDP port (127.0.0.1:9222/json/list)
  const target = await findExistingCdpGeminiTab(CDP_PORT);
  if (!target) {
    const extDir = path.join(BRIDGE_ROOT, "extension");
    throw new Error(
      `EXISTING_CHROME_NOT_CONNECTED: 기존 일반 Chrome을 확장 없이 바로 연결하려면 아래 중 하나만 1회 켜 주세요:\n` +
      `  1) (권장, Chrome 144+) 기존 Chrome 주소창에 chrome://inspect/#remote-debugging 입력 -> '원격 디버깅 사용' 체크\n` +
      `  2) 또는 chrome://extensions -> 개발자 모드 켜기 -> 압축해제된 확장 로드 -> "${extDir}"`
    );
  }
  const cdp = new CdpClient(target.webSocketDebuggerUrl);

  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    const curUrl = await cdp.eval("location.href");
    if (newChat || !curUrl.includes("gemini.google.com/app")) {
      await cdp.send("Page.navigate", { url: GEMINI_APP_URL });
      await new Promise((r) => setTimeout(r, 1500));
    }

    // Fast check (max 10s): detect immediately if Google login screen is shown instead of hanging 120s!
    const loginDeadline = Date.now() + 10000;
    let editorReady = false;
    let needsLogin = false;
    while (Date.now() < loginDeadline) {
      const state = await cdp.eval(`(() => {
        const href = location.href || "";
        const ed = document.querySelector("div.ql-editor[contenteditable='true'], rich-textarea [contenteditable='true'], [role='textbox'][contenteditable='true']");
        const hasEditor = Boolean(ed && ed.getBoundingClientRect().height > 0);
        const loginScreen = href.includes("accounts.google.com") || Boolean(document.querySelector("a[href*='ServiceLogin'], a[href*='accounts.google.com']"));
        return { href, hasEditor, loginScreen };
      })()`);
      if (state.hasEditor) {
        editorReady = true;
        break;
      }
      if (state.loginScreen && Date.now() > loginDeadline - 6500) {
        needsLogin = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 700));
    }

    if (needsLogin || !editorReady) {
      throw new Error(
        `NEED_GOOGLE_LOGIN: 기존 Chrome의 gemini.google.com 로그인 상태를 확인한 뒤 다시 요청해 주세요.`
      );
    }

    // Snapshot existing response count before sending
    const beforeCount = await cdp.eval(`document.querySelectorAll("model-response, message-content.model-response-text, .model-response-text").length`);

    // Focus editor & clear existing text
    await cdp.eval(`(() => {
      const ed = document.querySelector("div.ql-editor[contenteditable='true'], rich-textarea [contenteditable='true'], [role='textbox'][contenteditable='true']");
      if (!ed) throw new Error("Editor vanished");
      ed.focus();
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    })()`);

    // Insert prompt cleanly via CDP Input.insertText (handles newlines & large code blocks safely)
    await cdp.send("Input.insertText", { text: fullPrompt });
    await new Promise((r) => setTimeout(r, 600));

    // Click Send button (exclude aria-disabled='true' too)
    const clickedSend = await cdp.eval(`(() => {
      const selectors = [
        "button.send-button:not([disabled]):not([aria-disabled='true'])",
        "button[aria-label*='보내기']:not([disabled]):not([aria-disabled='true'])",
        "button[aria-label*='Send']:not([disabled]):not([aria-disabled='true'])",
        "button[aria-label*='전송']:not([disabled]):not([aria-disabled='true'])",
      ];
      for (const sel of selectors) {
        const btn = document.querySelector(sel);
        if (btn && btn.getBoundingClientRect().width > 0) {
          btn.click();
          return sel;
        }
      }
      return null;
    })()`);

    if (!clickedSend) {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    }

    // Poll until Gemini produces a response and finishes streaming cleanly
    const respDeadline = Date.now() + timeoutMs;
    let lastText = "";
    let stableTicks = 0;

    while (Date.now() < respDeadline) {
      await new Promise((r) => setTimeout(r, 800));
      const snap = await cdp.eval(`(() => {
        const nodes = [...document.querySelectorAll("model-response, message-content")];
        const latest = nodes.length > 0 ? nodes[nodes.length - 1] : null;
        const text = latest ? (latest.innerText || "").trim() : "";
        const stopBtn = document.querySelector("button[aria-label*='중지'], button[aria-label*='Stop'], button.stop-button");
        const isStreaming = Boolean(stopBtn && stopBtn.getBoundingClientRect().width > 0);
        return { count: nodes.length, text, isStreaming };
      })()`);

      if (snap.count > beforeCount && snap.text.length > 0) {
        if (!snap.isStreaming && snap.text === lastText) {
          stableTicks += 1;
          if (stableTicks >= 2) break;
        } else {
          stableTicks = 0;
          lastText = snap.text;
        }
      }
    }

    if (!lastText) {
      throw new Error("Timed out waiting for Gemini Web response.");
    }

    const elapsedMs = Date.now() - t0;
    appendLog("ask-gemini.jsonl", {
      via: "chrome-cdp",
      workspace: workspace || null,
      contextChars: contextText.length,
      responseChars: lastText.length,
      elapsedMs,
    });

    return {
      response: lastText,
      contextChars: contextText.length,
      elapsedMs,
      via: "chrome-cdp",
    };
  } finally {
    cdp.close();
  }
}

// Direct CLI execution
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
  const args = process.argv.slice(2);
  let workspace = null;
  let prompt = "";
  let newChat = true;
  let asJson = false;
  const files = [];

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--workspace" || args[i] === "-w") && args[i + 1]) workspace = args[++i];
    else if ((args[i] === "--prompt" || args[i] === "-p") && args[i + 1]) prompt = args[++i];
    else if ((args[i] === "--file" || args[i] === "-f") && args[i + 1]) files.push(args[++i]);
    else if (args[i] === "--reuse-chat") newChat = false;
    else if (args[i] === "--json") asJson = true;
  }

  if (!prompt) {
    console.error('Usage: npm run ask-gemini -- --prompt "<question>" [--workspace <dir>] [--file <path>] [--reuse-chat] [--json]');
    process.exit(1);
  }

  askGeminiWeb({ question: prompt, workspace, files, newChat })
    .then((res) => {
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else console.log(res.response);
    })
    .catch((err) => {
      console.error("[ask-gemini] Error:", err.message);
      process.exit(1);
    });
}
