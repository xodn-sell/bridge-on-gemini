/**
 * Native Chrome 144+ Auto-Connect (DevToolsActivePort) — Zero Extension, Zero Second Chrome!
 *
 * Uses the exact same official local protocol as Google's `chrome-devtools-mcp --autoConnect`:
 *   1. Reads `DevToolsActivePort` from the user's existing Chrome User Data directory.
 *   2. Opens a persistent browser-level CDP WebSocket (triggers Chrome's native 1-click "Allow" dialog once).
 *   3. Reuses that single approved connection across all `ask_gemini_planner` calls with zero extra prompts.
 *   4. A keepalive loop pings the socket and reconnects when Chrome restarts (new DevToolsActivePort).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const GEMINI_ORIGIN = "https://gemini.google.com/";
const GEMINI_APP_URL = "https://gemini.google.com/app";
const EDITOR_SELECTOR =
  "rich-textarea .ql-editor, .ql-editor[contenteditable='true'], rich-textarea [contenteditable='true'], [role='textbox'][contenteditable='true']";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Opens a URL as a new tab in the user's already-running default browser (OS shell, never a blank window). */
export function openInExistingBrowser(url) {
  try {
    const [cmd, opts] =
      process.platform === "win32"
        ? // Windows ShellExecute (ChromeHTML -> --single-argument): no cmd.exe quote/ampersand escaping issues
          ["explorer.exe", { windowsHide: true }]
        : process.platform === "darwin"
          ? ["open", {}]
          : ["xdg-open", {}];
    const child = spawn(cmd, [url], { detached: true, stdio: "ignore", ...opts });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

/** All valid DevToolsActivePort files, most recently written first (the running browser wins over stale files). */
export function listDevToolsActivePorts() {
  let candidates;
  const home = os.homedir();
  if (process.env.CHROME_DEVTOOLS_ACTIVE_PORT) {
    candidates = [process.env.CHROME_DEVTOOLS_ACTIVE_PORT];
  } else if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates = [
      path.join(localAppData, "Google", "Chrome", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Google", "Chrome Beta", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Google", "Chrome SxS", "User Data", "DevToolsActivePort"),
      path.join(localAppData, "Microsoft", "Edge", "User Data", "DevToolsActivePort"),
    ];
  } else if (process.platform === "darwin") {
    candidates = [
      path.join(home, "Library", "Application Support", "Google", "Chrome", "DevToolsActivePort"),
      path.join(home, "Library", "Application Support", "Google", "Chrome Beta", "DevToolsActivePort"),
      path.join(home, "Library", "Application Support", "Microsoft Edge", "DevToolsActivePort"),
    ];
  } else {
    candidates = [
      path.join(home, ".config", "google-chrome", "DevToolsActivePort"),
      path.join(home, ".config", "google-chrome-beta", "DevToolsActivePort"),
      path.join(home, ".config", "chromium", "DevToolsActivePort"),
    ];
  }

  const found = [];
  for (const p of candidates) {
    try {
      const lines = fs.readFileSync(p, "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length >= 2 && /^\d+$/.test(lines[0]) && lines[1].startsWith("/devtools/")) {
        found.push({
          file: p,
          port: Number(lines[0]),
          wsPath: lines[1],
          wsUrl: `ws://127.0.0.1:${lines[0]}${lines[1]}`,
          mtimeMs: fs.statSync(p).mtimeMs,
        });
      }
    } catch {}
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function findDevToolsActivePortFile() {
  return listDevToolsActivePorts()[0] || null;
}

class NativeChromeAutoConnect {
  constructor() {
    this.ws = null;
    this.port = null;
    this.connectPromise = null;
    this.msgId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.askChain = Promise.resolve();
    this.lastError = null;
    this.connectedAt = 0;
    // Browser WS URLs already attempted. The GUID changes on every Chrome launch, so the keepalive loop
    // auto-connects exactly once per Chrome launch instead of spamming the Allow dialog.
    this.triedUrls = new Set();
    this.lastNudgeAt = 0;
    this.geminiTargetId = null;
    this.keepAliveTimer = null;
  }

  isConnected() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  getStatus() {
    const infos = listDevToolsActivePorts();
    return {
      available: infos.length > 0,
      connected: this.isConnected(),
      connecting: Boolean(this.connectPromise),
      port: this.port || infos[0]?.port || null,
      connectedAt: this.connectedAt || null,
      lastError: this.lastError,
    };
  }

  _resetSocket(reason) {
    if (reason) this.lastError = reason;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason || "Chrome AutoConnect WebSocket closed"));
    }
    this.pending.clear();
    this.ws = null;
    this.port = null;
    this.connectedAt = 0;
  }

  /**
   * @param {number} timeoutMs how long to wait for the user to click Chrome's native "Allow" dialog
   * @param {{foreground?: boolean, onlyNew?: boolean}} opts
   *   foreground: bring the existing Chrome window forward if the Allow dialog is still pending
   *   onlyNew: only try DevToolsActivePort URLs never attempted before (background auto-reconnect)
   */
  connect(timeoutMs = 60000, opts = {}) {
    if (this.isConnected()) {
      return Promise.resolve({ ok: true, alreadyConnected: true, port: this.port });
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this._connectAny(timeoutMs, opts).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async _connectAny(timeoutMs, { foreground = true, onlyNew = false } = {}) {
    let infos = listDevToolsActivePorts();
    if (onlyNew) infos = infos.filter((i) => !this.triedUrls.has(i.wsUrl));
    if (infos.length === 0) {
      this.lastError = "DevToolsActivePort not found (enable chrome://inspect/#remote-debugging in Chrome 144+)";
      return { ok: false, reason: "no_active_port", error: this.lastError };
    }
    let result;
    for (const info of infos) {
      this.triedUrls.add(info.wsUrl);
      result = await this._connectOne(info, timeoutMs, foreground);
      // A stale file from a closed browser fails instantly -> try the next candidate.
      if (result.ok || result.reason !== "connect_error") break;
    }
    return result;
  }

  _connectOne(info, timeoutMs, foreground) {
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      let nudge;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(nudge);
        if (!val.ok) this.lastError = val.error;
        resolve(val);
      };

      let ws;
      try {
        ws = new WebSocket(info.wsUrl);
      } catch (err) {
        done({ ok: false, reason: "connect_error", error: err?.message || String(err) });
        return;
      }

      timer = setTimeout(() => {
        done({
          ok: false,
          reason: "approval_timeout",
          error: `Chrome 창에 뜬 '원격 디버깅 허용(Allow remote debugging)' 대화상자에서 '허용'을 ${Math.round(timeoutMs / 1000)}초 안에 누르지 않았습니다. 다시 요청한 뒤 Chrome 창에서 '허용'을 눌러 주세요.`,
        });
        try { ws.close(); } catch {}
      }, timeoutMs);

      // Handshake still pending after 1.5s == Chrome is showing its Allow dialog. If Chrome is minimized or
      // behind other windows the user never sees it, so surface the existing Chrome via the OS shell.
      nudge = setTimeout(() => {
        if (!foreground || process.env.BRIDGE_NO_AUTO_OPEN === "1") return;
        if (Date.now() - this.lastNudgeAt < 60000) return;
        this.lastNudgeAt = Date.now();
        openInExistingBrowser(GEMINI_APP_URL);
      }, 1500);

      ws.addEventListener("open", () => {
        this.ws = ws;
        this.port = info.port;
        this.connectedAt = Date.now();
        this.lastError = null;
        done({ ok: true, port: info.port });
      });

      ws.addEventListener("message", (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8")); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else entry.resolve(msg.result);
        } else if (msg.method) {
          for (const listener of [...this.listeners]) listener(msg);
        }
      });

      ws.addEventListener("error", () => {
        done({
          ok: false,
          reason: "connect_error",
          error: "Chrome DevToolsActivePort 연결 실패 (Chrome이 꺼져 있거나 '허용' 대화상자에서 거부됨).",
        });
      });

      ws.addEventListener("close", () => {
        if (this.ws === ws) {
          this._resetSocket("Chrome DevTools WebSocket disconnected");
        } else {
          done({ ok: false, reason: "connect_error", error: "Chrome DevTools WebSocket closed before it opened." });
        }
      });
    });
  }

  /** Keeps the single approved connection alive and re-reads DevToolsActivePort after a Chrome restart. */
  startKeepAlive(intervalMs = 10000) {
    if (this.keepAliveTimer) return;
    this.keepAliveTimer = setInterval(() => {
      this._keepAliveTick().catch(() => {});
    }, intervalMs);
    this.keepAliveTimer.unref?.();
  }

  async _keepAliveTick() {
    if (this.connectPromise) return;
    if (this.isConnected()) {
      const ws = this.ws;
      try {
        await this.send("Browser.getVersion", {}, null, 10000);
      } catch {
        if (this.ws === ws) {
          this._resetSocket("Chrome DevTools keepalive failed");
          try { ws.close(); } catch {}
        }
      }
      return;
    }
    // Chrome (re)started -> new browser GUID in DevToolsActivePort -> one automatic attempt, no focus stealing.
    if (listDevToolsActivePorts().some((i) => !this.triedUrls.has(i.wsUrl))) {
      await this.connect(60000, { foreground: false, onlyNew: true });
    }
  }

  send(method, params = {}, sessionId = null, timeoutMs = 20000) {
    if (!this.isConnected()) {
      return Promise.reject(new Error("Chrome AutoConnect is not connected"));
    }
    const id = ++this.msgId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** Resolves with the event params, or null on timeout (never rejects). Register BEFORE the triggering command. */
  waitForEvent(method, sessionId = null, timeoutMs = 20000) {
    return new Promise((resolve) => {
      const listener = (msg) => {
        if (msg.method !== method || (msg.sessionId || null) !== sessionId) return;
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(msg.params || {});
      };
      const timer = setTimeout(() => {
        this.listeners.delete(listener);
        resolve(null);
      }, timeoutMs);
      this.listeners.add(listener);
    });
  }

  async evalInSession(sessionId, expression, awaitPromise = false) {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise },
      sessionId
    );
    if (res?.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Runtime.evaluate exception"
      );
    }
    return res?.result?.value;
  }

  async findOrCreateGeminiTarget({ activate = false } = {}) {
    const conn = await this.connect(60000);
    if (!conn.ok) {
      throw new Error(conn.error || "Failed to connect to existing Chrome");
    }

    const { targetInfos = [] } = await this.send("Target.getTargets");
    // startsWith (not includes): never type the prompt into some other site whose URL merely mentions Gemini.
    const pages = targetInfos.filter((t) => t.type === "page" && t.url?.startsWith(GEMINI_ORIGIN));
    let target =
      pages.find((t) => t.targetId === this.geminiTargetId) ||
      pages.find((t) => t.url.startsWith(GEMINI_APP_URL)) ||
      pages[0];

    let created = false;
    if (!target) {
      const res = await this.send("Target.createTarget", {
        url: GEMINI_APP_URL,
        background: !activate,
      });
      target = { targetId: res.targetId, url: GEMINI_APP_URL };
      created = true;
    }
    this.geminiTargetId = target.targetId;

    if (activate) {
      await this.send("Target.activateTarget", { targetId: target.targetId }).catch(() => {});
    }

    return { targetId: target.targetId, created, url: target.url };
  }

  async openGeminiTab() {
    const { targetId, created } = await this.findOrCreateGeminiTarget({ activate: true });
    return { ok: true, targetId, created, via: "chrome-native-autoconnect" };
  }

  askGemini({ prompt, newChat = true, timeoutMs = 180000 }) {
    const run = async () => {
      const t0 = Date.now();
      const { targetId, created } = await this.findOrCreateGeminiTarget({ activate: false });
      const { sessionId } = await this.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      });

      try {
        await this.send("Page.enable", {}, sessionId);
        // The Gemini tab normally stays in the background: make it behave like a focused, non-frozen page
        // so focus()/Input.insertText and response streaming work without stealing the user's window.
        await this.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId).catch(() => {});
        await this.send("Page.setWebLifecycleState", { state: "active" }, sessionId).catch(() => {});

        if (!created) {
          const curUrl = await this.evalInSession(sessionId, "location.href").catch(() => "");
          if (newChat || !String(curUrl).startsWith(GEMINI_APP_URL)) {
            const loaded = this.waitForEvent("Page.loadEventFired", sessionId, 20000);
            const nav = await this.send("Page.navigate", { url: GEMINI_APP_URL }, sessionId, 30000);
            if (nav?.errorText) throw new Error(`Gemini navigation failed: ${nav.errorText}`);
            await loaded;
          }
        }

        // Wait up to 30s for the Gemini rich text editor. Evaluations can fail transiently while the page
        // is still navigating ("execution context destroyed") — keep polling instead of aborting.
        let page = null;
        const edDeadline = Date.now() + 30000;
        while (Date.now() < edDeadline) {
          page = await this.evalInSession(
            sessionId,
            `(() => ({ href: location.href, hasEditor: Boolean(document.querySelector(${JSON.stringify(EDITOR_SELECTOR)})) }))()`
          ).catch(() => page);
          if (page?.hasEditor || page?.href?.includes("accounts.google.com")) break;
          await sleep(500);
        }

        if (!page?.hasEditor) {
          if (page?.href?.includes("accounts.google.com")) {
            throw new Error("NEED_GOOGLE_LOGIN: 기존 Chrome의 gemini.google.com 로그인 상태를 확인한 뒤 다시 요청해 주세요.");
          }
          throw new Error(
            `Gemini editor not found on ${page?.href || "(page not loaded)"}. Please ensure you are signed in at https://gemini.google.com/app in Chrome.`
          );
        }
        await sleep(400);

        const beforeCount = await this.evalInSession(sessionId, `document.querySelectorAll("model-response").length`);

        // Focus editor and clear any existing draft
        const focusAndClear = `(() => {
          const el = document.querySelector(${JSON.stringify(EDITOR_SELECTOR)});
          if (!el) return false;
          el.focus();
          document.execCommand("selectAll", false, null);
          document.execCommand("delete", false, null);
          return true;
        })()`;
        const editorTextLength = `(document.querySelector(${JSON.stringify(EDITOR_SELECTOR)})?.innerText || "").trim().length`;
        if (!(await this.evalInSession(sessionId, focusAndClear))) {
          throw new Error("Gemini editor vanished before typing.");
        }

        // Insert prompt natively via CDP Input.insertText (safe for multi-line code blocks)
        await this.send("Input.insertText", { text: prompt }, sessionId, 30000);
        await sleep(300);
        if (!(await this.evalInSession(sessionId, editorTextLength))) {
          // Fallback when the background page ignored the IME-style insert
          await this.evalInSession(
            sessionId,
            `(() => {
              const el = document.querySelector(${JSON.stringify(EDITOR_SELECTOR)});
              if (!el) return false;
              el.focus();
              return document.execCommand("insertText", false, ${JSON.stringify(prompt)});
            })()`
          );
          await sleep(300);
          if (!(await this.evalInSession(sessionId, editorTextLength))) {
            throw new Error("Failed to type the prompt into the Gemini editor.");
          }
        }

        // Click Send (exclude disabled AND aria-disabled='true'); the button enables a moment after typing
        const clickSend = `(() => {
          const selectors = [
            "button.send-button:not(.stop):not([disabled]):not([aria-disabled='true'])",
            "button[aria-label*='보내기']:not([disabled]):not([aria-disabled='true'])",
            "button[aria-label*='Send']:not([disabled]):not([aria-disabled='true'])",
            "button[aria-label*='전송']:not([disabled]):not([aria-disabled='true'])",
          ];
          for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn && btn.getBoundingClientRect().width > 0) { btn.click(); return true; }
          }
          return false;
        })()`;
        let clickedSend = false;
        for (let i = 0; i < 10 && !clickedSend; i++) {
          clickedSend = await this.evalInSession(sessionId, clickSend);
          if (!clickedSend) await sleep(500);
        }

        if (!clickedSend) {
          const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
          await this.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...enter }, sessionId);
          await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter }, sessionId);
        }

        // Poll until Gemini finishes streaming and stabilizes
        const sentAt = Date.now();
        const deadline = sentAt + timeoutMs;
        let lastText = "";
        let stableTicks = 0;

        while (Date.now() < deadline) {
          await sleep(1500);
          const state = await this.evalInSession(
            sessionId,
            `(() => {
              const all = document.querySelectorAll("model-response");
              const last = all[all.length - 1];
              // Strictly read the final answer body — NEVER grab .markdown inside <model-thoughts>!
              let body = last && last.querySelector("message-content .markdown, message-content .model-response-text, message-content");
              if (!body && last) {
                body = [...last.querySelectorAll(".model-response-text, .markdown")].find((el) => !el.closest("model-thoughts"));
              }
              const text = body ? (body.innerText || "").trim() : "";
              const stopBtn = document.querySelector("button.send-button.stop, button[aria-label*='중지'], button[aria-label*='Stop'], button.stop-button, button:has(mat-icon[fonticon='stop'])");
              const busyEl = last && [...last.querySelectorAll("mat-progress-spinner, .thinking-indicator, [aria-busy='true']")].find((el) => el.getBoundingClientRect().width > 0);
              const actionEl = last && [...last.querySelectorAll("message-actions button, button[aria-label*='복사'], button[aria-label*='Copy']")].find((el) => el.getBoundingClientRect().width > 0);
              const hasActions = Boolean(actionEl);
              const isStreaming = Boolean((stopBtn && stopBtn.getBoundingClientRect().width > 0) || busyEl);
              const draft = (document.querySelector(${JSON.stringify(EDITOR_SELECTOR)})?.innerText || "").trim().length;
              return { count: all.length, text, isStreaming, hasActions, draft };
            })()`
          ).catch(() => null);
          if (!state) continue;

          if (state.count > beforeCount && state.text) {
            const neededTicks = state.hasActions ? 2 : (state.text.length < 300 ? 4 : 3);
            if (!state.isStreaming && state.text === lastText) {
              stableTicks += 1;
              if (stableTicks >= neededTicks) break;
            } else {
              stableTicks = 0;
              lastText = state.text;
            }
          } else if (state.count <= beforeCount && state.draft > 0 && !state.isStreaming && Date.now() - sentAt > 30000) {
            throw new Error("Gemini did not accept the prompt (still sitting unsent in the editor after 30s).");
          }
        }

        if (!lastText || stableTicks < 2) {
          return {
            ok: false,
            error: "Timed out waiting for Gemini Web response to finish streaming.",
            partial: lastText || undefined,
            elapsedMs: Date.now() - t0,
          };
        }

        return {
          ok: true,
          response: lastText,
          via: "chrome-native-autoconnect",
          elapsedMs: Date.now() - t0,
        };
      } finally {
        await this.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    };

    const next = this.askChain.then(run, run);
    this.askChain = next.catch(() => {});
    return next;
  }
}

export const chromeAutoConnect = new NativeChromeAutoConnect();
