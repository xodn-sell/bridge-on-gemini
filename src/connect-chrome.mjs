#!/usr/bin/env node
/**
 * Zero-dependency Chrome / Edge CDP Auto-Connector for Gemini Custom MCP Connectors.
 *
 * Uses Node 22+ built-in WebSocket + official Chrome DevTools Protocol (CDP):
 *   1) Attaches to an existing Chrome/Edge debugging port (9222) if available, OR
 *      launches the system Chrome/Edge with a persistent bridge profile
 *      (~/.gemini-agy-bridge/chrome-profile) so you only sign into Google once.
 *   2) Navigates to https://gemini.google.com/customize/connectors.
 *   3) If not signed in yet, waits cleanly while you sign in.
 *   4) Automatically clicks "Create custom app / 맞춤 앱 만들기" -> fills the live MCP URL
 *      -> clicks Next -> checks consent -> clicks Connect / Save.
 *   5) Because connectors are stored per Google account, Gemini Web, Gemini Desktop App
 *      (Alt+G), and mobile automatically sync immediately.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { LOGS_DIR } from "./config.mjs";

const CDP_PORT = Number(process.env.BRIDGE_CDP_PORT || 9222);
const PROFILE_DIR = path.join(os.homedir(), ".gemini-agy-bridge", "chrome-profile");
const CONNECTORS_URL = "https://gemini.google.com/customize/connectors";

export function detectChromeBinary() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const candidates =
    process.platform === "win32"
      ? [
          path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
          path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
          path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
          path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
          path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
          ];

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

async function getCdpPages(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function ensureCdpTarget(port) {
  let pages = await getCdpPages(port);
  if (!pages) {
    const bin = detectChromeBinary();
    if (!bin) {
      throw new Error("Could not find Chrome or Edge binary. Set CHROME_BIN env var.");
    }
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    console.log(`[connect] Launching browser with persistent profile: ${PROFILE_DIR}`);
    const child = spawn(
      bin,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${PROFILE_DIR}`,
        "--no-first-run",
        "--no-default-browser-check",
        CONNECTORS_URL,
      ],
      { detached: true, stdio: "ignore" }
    );
    child.unref();

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      pages = await getCdpPages(port);
      if (pages && pages.length > 0) break;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  if (!pages || pages.length === 0) {
    throw new Error(`Could not connect to Chrome DevTools on port ${port}`);
  }
  const page =
    pages.find((p) => p.type === "page" && p.url?.includes("gemini.google.com")) ||
    pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) {
    throw new Error("No debuggable Chrome tab found.");
  }
  return page;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (e) => reject(e));
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data.toString());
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

async function clickByText(cdp, patterns) {
  const regexSrc = patterns.map((p) => p.source).join("|");
  return cdp.eval(`(() => {
    const re = new RegExp(${JSON.stringify(regexSrc)}, "i");
    const els = [...document.querySelectorAll("button, [role='button'], a, mat-checkbox, input[type='checkbox']")];
    for (const el of els) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const txt = (el.innerText || el.getAttribute("aria-label") || "").trim();
      if (re.test(txt)) {
        el.click();
        return txt;
      }
    }
    return null;
  })()`);
}

async function fillUrlInput(cdp, mcpUrl) {
  return cdp.eval(`(() => {
    const inputs = [...document.querySelectorAll("input[type='url'], input[type='text'], input:not([type])")];
    for (const inp of inputs) {
      const rect = inp.getBoundingClientRect();
      if (rect.width < 120 || rect.height === 0) continue;
      const ph = (inp.placeholder || inp.getAttribute("aria-label") || "").toLowerCase();
      if (ph.includes("http") || ph.includes("url") || ph.includes("mcp") || ph.includes("서버") || inputs.length === 1) {
        inp.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        setter.call(inp, ${JSON.stringify(mcpUrl)});
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
    }
    return false;
  })()`);
}

export async function connectGeminiViaChrome(mcpUrl) {
  const target = await ensureCdpTarget(CDP_PORT);
  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    const curUrl = await cdp.eval("location.href");
    if (!curUrl.includes("gemini.google.com/customize/connectors")) {
      await cdp.send("Page.navigate", { url: CONNECTORS_URL });
    }

    // Wait up to 3 minutes for user to sign in if Google login screen appears
    console.log("[connect] Waiting for Gemini Connectors page (sign into Google once if prompted)...");
    const deadline = Date.now() + 180000;
    let ready = false;
    while (Date.now() < deadline) {
      const state = await cdp.eval(`(() => ({
        href: location.href,
        hasBtn: /맞춤 앱 만들기|create custom|custom app|mcp/i.test(document.body?.innerText || "")
      }))()`);
      if (state.href.includes("gemini.google.com/customize/connectors") && state.hasBtn) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (!ready) {
      throw new Error("Timed out waiting for Gemini Connectors page.");
    }

    // Step 1: Click "맞춤 앱 만들기" / "Create custom app"
    const clickedCreate = await clickByText(cdp, [/맞춤 앱 만들기/, /create custom/, /custom app/]);
    if (!clickedCreate) {
      throw new Error("Could not find '맞춤 앱 만들기 / Create custom app' button.");
    }
    console.log(`[connect] Clicked: ${clickedCreate}`);
    await new Promise((r) => setTimeout(r, 1200));

    // Optional intermediate option "MCP 서버에 연결" / "Connect to MCP server"
    const clickedMcp = await clickByText(cdp, [/mcp 서버에 연결/, /connect to mcp/, /mcp server/]);
    if (clickedMcp) {
      console.log(`[connect] Selected: ${clickedMcp}`);
      await new Promise((r) => setTimeout(r, 1000));
    }

    // Step 2: Fill MCP URL
    const filled = await fillUrlInput(cdp, mcpUrl);
    if (!filled) {
      throw new Error("Could not locate MCP URL input field (URL is already in your clipboard — press Ctrl+V).");
    }
    console.log(`[connect] Filled MCP URL into Gemini dialog.`);
    await new Promise((r) => setTimeout(r, 600));

    // Step 3: Click Next / 다음
    const clickedNext = await clickByText(cdp, [/^다음$/, /^next$/, /^계속$/, /^continue$/]);
    if (clickedNext) {
      console.log(`[connect] Clicked: ${clickedNext}`);
      await new Promise((r) => setTimeout(r, 1800));
    }

    // Step 4: Check consent checkbox if present
    await cdp.eval(`(() => {
      for (const cb of document.querySelectorAll("input[type='checkbox'], [role='checkbox']")) {
        const rect = cb.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && !cb.checked && cb.getAttribute("aria-checked") !== "true") {
          cb.click();
        }
      }
    })()`);
    await new Promise((r) => setTimeout(r, 500));

    // Step 5: Click Connect / 연결 (may appear twice: verify -> save)
    for (let attempt = 0; attempt < 2; attempt++) {
      const clickedConn = await clickByText(cdp, [/^연결$/, /^connect$/, /^저장$/, /^save$/]);
      if (clickedConn) {
        console.log(`[connect] Clicked: ${clickedConn}`);
        await new Promise((r) => setTimeout(r, 2200));
      }
    }

    console.log("[connect] Done! Gemini Web, Gemini Desktop App (Alt+G), and mobile will sync automatically.");
    return true;
  } finally {
    cdp.close();
  }
}

// Direct CLI execution
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
  const urlArg = process.argv[2];
  const liveUrlFile = path.join(LOGS_DIR, "live-url.txt");
  const mcpUrl = urlArg || (fs.existsSync(liveUrlFile) ? fs.readFileSync(liveUrlFile, "utf8").trim() : "");
  if (!mcpUrl || !mcpUrl.startsWith("https://")) {
    console.error("Usage: npm run connect [https://<tunnel>/mcp/<secretToken>]");
    console.error("Run 'npm run apply' first so logs/live-url.txt is populated.");
    process.exit(1);
  }
  connectGeminiViaChrome(mcpUrl).catch((err) => {
    console.error("[connect] Auto-connect did not complete:", err.message);
    process.exit(1);
  });
}
