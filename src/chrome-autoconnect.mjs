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

// An Allow dialog the bridge raised by itself stays answerable this long: a click that comes after the wait
// lands on a dead dialog and does nothing.
const AUTO_ALLOW_WAIT_MS = 24 * 60 * 60 * 1000;
const approvalTimeout = (timeoutMs) => ({
  ok: false,
  reason: "approval_timeout",
  error: `Chrome 창에 뜬 '원격 디버깅 허용(Allow remote debugging)' 대화상자에서 '허용'을 ${Math.round(timeoutMs / 1000)}초 안에 누르지 않았습니다. 다시 요청한 뒤 Chrome 창에서 '허용'을 눌러 주세요.`,
});

// ── Gemini's own models and tools (model picker / tools menu) ─────────────────────────────────────────
// Selectors are test ids and tag names (2026-12 web UI), never localized labels. Entries are matched by
// name against what the menu shows right now, so a renamed or new model/tool needs no code change.
const MODEL_MENU = {
  kind: "모델",
  button: "[data-test-id='bard-mode-menu-button'], bard-mode-switcher button",
  items: "[data-test-id='gem-mode-menu'] [role='menuitemradio']",
};
const TOOL_MENU = {
  kind: "도구",
  button: "simplified-input-menu button[aria-haspopup='menu']",
  items: ".cdk-overlay-container gem-menu [role='menuitemcheckbox']",
  more: ".cdk-overlay-container gem-menu [role='menuitem'][aria-haspopup='menu']", // "more tools" submenu
};
const MENU_OPEN = ".cdk-overlay-container gem-menu, [data-test-id='gem-mode-menu']";

// Only spellings the menus themselves do not contain (딥리서치 -> "Deep Research", carbon -> "4 카본").
const MENU_ALIASES = [
  ["deep research", "deepresearch", "딥리서치", "딥 리서치", "심층 연구", "심층 리서치"],
  ["canvas", "캔버스"],
  ["이미지", "image", "images", "그림"],
  ["동영상", "video", "videos", "비디오", "영상"],
  ["음악", "music", "노래"],
  ["검색", "search", "google search", "구글 검색", "웹 검색"],
  ["가이드 학습", "guided learning"],
  ["자동", "auto"],
  ["카본", "carbon"],
  ["neon", "네온"],
  ["hydrogen", "하이드로젠"],
];
const MENU_NOISE = new Set(["gemini", "제미나이", "model", "모델", "mode", "모드"]);
const menuWords = (s) => String(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * Index of the menu label that `want` names, or -1. Whole words only: every word of `want` (or of one of
 * its aliases) must be a word of the label, so "search" finds "Google 검색" and not "Deep Research".
 */
export function pickMenuItem(want, labels) {
  const w = menuWords(want).filter((x) => !MENU_NOISE.has(x)).join(" ");
  if (!w) return -1;
  const sets = labels.map((l) => new Set(menuWords(l)));
  for (const variant of [w, ...MENU_ALIASES.filter((g) => g.includes(w)).flat()]) {
    const words = menuWords(variant);
    const i = sets.findIndex((set) => words.every((x) => set.has(x)));
    if (i >= 0) return i;
  }
  return -1;
}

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
    // The approved connection dropped (Chrome ended the session, sleep, ...): raise the Allow dialog again once.
    this.reprompt = false;
    this.geminiTargetId = null;
    this.keepAliveTimer = null;
    // Gemini queue sessions: key -> { targetId, url (the chat's own address), lastUsed }. One background tab
    // per local agent session, kept on that session's chat; never reused for one-off questions.
    this.sessionTabs = new Map();
    // Tabs an ask is working in right now (a Deep Research wait can outlast the idle sweep).
    this.busyTabs = new Set();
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
    // Timestamped (logs/server-bg.log) so a dropped connection can be matched against sleep / restart times.
    if (this.connectedAt) {
      console.log(`[chrome] ${new Date().toISOString()} disconnected after ${Math.round((Date.now() - this.connectedAt) / 60000)} min: ${reason}`);
      this.reprompt = true;
    }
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
      // An Allow dialog is already up (usually the one the keepalive loop raised by itself): wait on that one
      // for this caller's own wait instead of stacking a second dialog.
      if (opts.foreground !== false) this._nudge();
      return Promise.race([this.connectPromise, sleep(timeoutMs).then(() => approvalTimeout(timeoutMs))]);
    }
    this.reprompt = false; // any attempt, automatic or asked for, is this drop's re-prompt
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

  /** Chrome minimized or behind other windows hides its Allow dialog: surface the existing Chrome via the OS shell. */
  _nudge() {
    if (process.env.BRIDGE_NO_AUTO_OPEN === "1") return;
    if (Date.now() - this.lastNudgeAt < 60000) return;
    this.lastNudgeAt = Date.now();
    openInExistingBrowser(GEMINI_APP_URL);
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
        done(approvalTimeout(timeoutMs));
        try { ws.close(); } catch {}
      }, timeoutMs);

      // Handshake still pending after 1.5s == Chrome is showing its Allow dialog.
      nudge = setTimeout(() => {
        if (foreground) this._nudge();
      }, 1500);

      ws.addEventListener("open", () => {
        this.ws = ws;
        this.port = info.port;
        this.connectedAt = Date.now();
        this.lastError = null;
        console.log(`[chrome] ${new Date().toISOString()} connected (port ${info.port})`);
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
    // The approved connection dropped while Chrome kept running -> raise the Allow dialog again, once per drop.
    // Chrome (re)started -> new browser GUID in DevToolsActivePort -> the same, once per launch.
    // Neither steals focus; the dialog stays answerable until the user gets to it.
    const reprompt = this.reprompt;
    if (reprompt || listDevToolsActivePorts().some((i) => !this.triedUrls.has(i.wsUrl))) {
      await this.connect(AUTO_ALLOW_WAIT_MS, { foreground: false, onlyNew: !reprompt });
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
    // Session tabs hold a running queue loop: navigating one away would cut that session off.
    const sessionIds = new Set([...this.sessionTabs.values()].map((e) => e.targetId));
    const pages = targetInfos.filter((t) => t.type === "page" && t.url?.startsWith(GEMINI_ORIGIN) && !sessionIds.has(t.targetId));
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

  /** The session's own background tab: alive -> reuse; closed -> reopen on its chat (fresh: on a new chat). */
  async findOrCreateSessionTarget(key, { fresh = false } = {}) {
    const conn = await this.connect(60000);
    if (!conn.ok) throw new Error(conn.error || "Failed to connect to existing Chrome");
    const entry = this.sessionTabs.get(key) || { targetId: null, url: null, lastUsed: 0 };
    this.sessionTabs.set(key, entry);
    entry.lastUsed = Date.now();
    const { targetInfos = [] } = await this.send("Target.getTargets");
    if (entry.targetId && targetInfos.some((t) => t.targetId === entry.targetId)) {
      return { targetId: entry.targetId, created: false };
    }
    const res = await this.send("Target.createTarget", { url: (!fresh && entry.url) || GEMINI_APP_URL, background: true });
    entry.targetId = res.targetId;
    return { targetId: res.targetId, created: true };
  }

  /**
   * Opens one of Gemini's menus and ticks the entry that `want` names. Returns its label and the label that
   * was ticked before. An unknown name fails with the list of what the menu offers right now.
   */
  async _pickFromMenu(sessionId, menu, want) {
    const ev = (expr) => this.evalInSession(sessionId, expr);
    const q = JSON.stringify;
    const isOpen = `Boolean(document.querySelector(${q(MENU_OPEN)}))`;
    const readItems = `[...document.querySelectorAll(${q(menu.items)})].map((el) => ({ label: (el.innerText || "").trim().replace(/\\s+/g, " "), checked: el.getAttribute("aria-checked") === "true" }))`;
    const close = async () => {
      for (let i = 0; i < 3 && (await ev(isOpen)); i++) {
        await ev(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }))`);
        await sleep(300);
      }
    };
    await close(); // a menu left open by the user or by an earlier step
    // On a freshly opened tab the input box is there before its model / tool buttons are: wait for the button.
    let clicked = false;
    for (let i = 0; i < 30 && !clicked; i++) {
      clicked = await ev(`(() => { const b = document.querySelector(${q(menu.button)}); if (!b) return false; b.click(); return true; })()`).catch(() => false);
      if (!clicked) await sleep(500);
    }
    if (!clicked) {
      throw new Error(`Gemini ${menu.kind} 메뉴 버튼을 찾지 못했습니다 (Gemini 화면 구조가 바뀌었을 수 있습니다).`);
    }
    let items = [];
    for (let i = 0; i < 10 && items.length === 0; i++) {
      await sleep(300);
      items = await ev(readItems);
    }
    let idx = pickMenuItem(want, items.map((i) => i.label));
    if (idx < 0 && menu.more) {
      await ev(`(() => { const m = document.querySelectorAll(${q(menu.more)}); if (m.length) m[m.length - 1].click(); })()`);
      await sleep(800);
      items = await ev(readItems);
      idx = pickMenuItem(want, items.map((i) => i.label));
    }
    if (idx < 0) {
      await close();
      throw new Error(
        `Gemini ${menu.kind} 메뉴에 '${want}'에 맞는 항목이 없습니다. 지금 고를 수 있는 ${menu.kind}: ${items.map((i) => i.label).join(" / ") || "(목록을 읽지 못함)"}`
      );
    }
    const { label } = items[idx];
    const previous = items.find((i) => i.checked)?.label || null;
    if (items[idx].checked) {
      await close();
      return { label, previous };
    }
    await ev(`document.querySelectorAll(${q(menu.items)})[${idx}].click()`);
    // Gemini closes the menu itself once a pick is taken; still open = the click did not land.
    let open = true;
    for (let i = 0; i < 8 && open; i++) {
      await sleep(250);
      open = await ev(isOpen);
    }
    if (open) {
      await close();
      throw new Error(`Gemini ${menu.kind} '${label}' 선택이 적용되지 않았습니다.`);
    }
    return { label, previous };
  }

  /** Close session tabs whose loop has been quiet for idleMs; remember each chat's address to reopen it. */
  async closeIdleSessionTabs(isLive, idleMs) {
    if (!this.isConnected() || this.sessionTabs.size === 0) return;
    const { targetInfos = [] } = await this.send("Target.getTargets").catch(() => ({}));
    for (const [key, entry] of this.sessionTabs) {
      const t = entry.targetId && targetInfos.find((x) => x.targetId === entry.targetId);
      if (!t) { entry.targetId = null; continue; }
      if (t.url?.startsWith(`${GEMINI_APP_URL}/`)) entry.url = t.url;
      if (isLive(key) || this.busyTabs.has(entry.targetId)) { entry.lastUsed = Date.now(); continue; }
      if (Date.now() - entry.lastUsed > idleMs) {
        await this.send("Target.closeTarget", { targetId: entry.targetId }).catch(() => {});
        entry.targetId = null;
      }
    }
  }

  async openGeminiTab() {
    const { targetId, created } = await this.findOrCreateGeminiTarget({ activate: true });
    return { ok: true, targetId, created, via: "chrome-native-autoconnect" };
  }

  /**
   * sendOnly: type + send, then return without waiting for the reply (used to auto-start the queue loop).
   * sessionKey: use that agent session's own tab and stay on its chat (newChat is ignored).
   */
  /**
   * Deep Research tool on/off. Path (2026-12 Korean UI): '업로드 및 도구' → '도구 더보기' → 'Deep Research'.
   * The choice sticks with the unsent draft, so read the chip ('Deep Research 선택 해제') before clicking:
   * clicking the menu item again would turn it OFF.
   */
  async setDeepResearch(sessionId, on) {
    const chip = `[...document.querySelectorAll("button")].find((b) => { const a = b.getAttribute("aria-label") || ""; return a.includes("Deep Research") && /해제|deselect|remove/i.test(a) && b.getBoundingClientRect().width > 0; })`;
    const isOn = async () => Boolean(await this.evalInSession(sessionId, `Boolean(${chip})`).catch(() => false));
    if ((await isOn()) === on) return;
    if (!on) {
      await this.evalInSession(sessionId, `${chip}?.click()`);
      await sleep(600);
      return;
    }
    const menuItem = (test) => `(() => { const el = [...document.querySelectorAll(".cdk-overlay-container gem-menu-item, .cdk-overlay-container [role^='menuitem']")].find((e) => e.getBoundingClientRect().width > 0 && (${test})(e.innerText || "")); if (el) el.click(); return Boolean(el); })()`;
    // On a freshly opened tab the input box is there before its tools button (as in _pickFromMenu): wait for it.
    const openTools = `(() => { const b = [...document.querySelectorAll("button")].find((x) => /업로드|upload/i.test(x.getAttribute("aria-label") || "") && !x.closest(".cdk-overlay-container") && x.getBoundingClientRect().width > 0); if (b) b.click(); return Boolean(b); })()`;
    for (let i = 0; i < 30 && !(await this.evalInSession(sessionId, openTools).catch(() => false)); i++) await sleep(500);
    await sleep(900);
    if (!(await this.evalInSession(sessionId, menuItem(`(t) => t.includes("Deep")`)))) {
      await this.evalInSession(sessionId, menuItem(`(t) => /도구 더보기|more tools/i.test(t)`));
      await sleep(900);
      await this.evalInSession(sessionId, menuItem(`(t) => t.includes("Deep")`));
    }
    await sleep(1000);
    if (!(await isOn())) {
      await this.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
      throw new Error("Deep Research 도구를 켜지 못했어요. Gemini의 '업로드 및 도구' 메뉴 모양이 바뀌었을 수 있어요.");
    }
  }

  /**
   * After sending in Deep Research mode: press '연구 시작' on the plan card (Gemini may also start by itself),
   * then wait for the report. Seen on 2026-12-07: while researching a '대답 생성 중지' button is visible;
   * when done it disappears, the chat says "I've completed your research", and the report is the .markdown
   * inside <deep-research-immersive-panel> (its <thinking-panel> is the research log, not the report).
   * Used sources are links under <deep-research-source-lists> .used-sources.
   */
  async waitDeepResearch(sessionId, t0, timeoutMs) {
    const vis = `const vis = (e) => e.getBoundingClientRect().width > 0;`;
    const running = `[...document.querySelectorAll("button[aria-label*='중지'], button[aria-label*='Stop']")].some(vis)`;
    // The stop button is also visible while the PLAN is being written, so it does not count as started:
    // only a click on the plan card's primary button or the report panel does.
    const start = `(() => { ${vis}
      const ok = (x) => vis(x) && !x.disabled;
      if (document.querySelector("deep-research-immersive-panel")) return true; // already running or done: never press start twice
      const b =[...document.querySelectorAll("deep-research-confirmation-widget button.mdc-button--unelevated")].filter(ok).pop()
        || [...document.querySelectorAll("button")].find((x) => /연구 시작|Start research/i.test((x.getAttribute("aria-label") || "") + " " + (x.innerText || "")) && ok(x));
      if (b) { b.click(); return true; }
      return Boolean(document.querySelector("deep-research-immersive-panel"));
    })()`;
    const url = () => this.evalInSession(sessionId, "location.href").catch(() => "");
    // Seen 2026-12-07: the page can stop updating mid-research (plan card never drawn, "조사 계획 생성 중"
    // for minutes) while the chat goes on at Google. A reload only refreshes the view.
    const reload = async () => {
      if (!String(await url()).startsWith(`${GEMINI_APP_URL}/`)) return;
      const loaded = this.waitForEvent("Page.loadEventFired", sessionId, 20000);
      await this.send("Page.reload", {}, sessionId).catch(() => {});
      await loaded;
    };
    let started = false;
    const planStart = Date.now();
    let reloads = 0;
    while (!started && Date.now() - planStart < 180000) {
      await sleep(2000);
      started = await this.evalInSession(sessionId, start).catch(() => false);
      if (!started && reloads < 2 && Date.now() - planStart > 60000 * (reloads + 1)) {
        reloads += 1;
        await reload();
      }
    }
    if (!started) return { ok: false, error: "Deep Research 계획 카드의 '연구 시작' 버튼을 3분 안에 찾지 못했어요.", url: await url(), elapsedMs: Date.now() - t0 };
    const startedAt = Date.now();
    const read = `(() => { ${vis}
      let p = document.querySelector("deep-research-immersive-panel");
      if (!p || !vis(p)) [...document.querySelectorAll("immersive-entry-chip")].filter(vis).pop()?.click();  // report panel closed → open it
      p = document.querySelector("deep-research-immersive-panel");
      const md = p && [...p.querySelectorAll(".markdown")].find((e) => vis(e) && !e.closest("thinking-panel"));
      const links = p ? [...new Set([...p.querySelectorAll("deep-research-source-lists .used-sources a[href]")].map((a) => a.href))] : [];
      const last = [...document.querySelectorAll("model-response")].pop();
      const card = last && last.querySelector("immersive-entry-chip gem-processing-card");
      return { text: md ? (md.innerText || "").trim() : "", links, busy: ${running}, done: Boolean(card && card.classList.contains("completed")) || /completed your research|연구를 완료|조사를 완료/i.test(last ? last.innerText : "") };
    })()`;
    let s = null;
    let last = "";
    let stable = 0;
    let quietSince = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await sleep(5000);
      s = (await this.evalInSession(sessionId, read).catch(() => null)) || s;
      if (!s) continue;
      if (!s.busy && s.text.length > 500 && s.text === last) {
        stable += 1;
        if ((s.done && stable >= 2) || stable >= 18) break;
      } else {
        if (s.text !== last) quietSince = Date.now();
        stable = 0;
        last = s.text;
        if (Date.now() - quietSince > 120000) { // still "researching" with nothing new for 2 min
          quietSince = Date.now();
          await reload();
        }
      }
    }
    const report = last + (s?.links?.length ? `\n\n[사용된 출처 ${s.links.length}]\n${s.links.slice(0, 80).join("\n")}` : "");
    if (!(stable >= 2 && s?.done) && stable < 18) {
      return { ok: false, error: "Deep Research 보고서를 기다리다 시간이 다 됐어요.", partial: report || undefined, url: await url(), elapsedMs: Date.now() - t0 };
    }
    return { ok: true, response: report, url: await url(), source: "deep-research-immersive-panel", researchMs: Date.now() - startedAt, via: "chrome-native-autoconnect (deep research)", elapsedMs: Date.now() - t0 };
  }

  /**
   * model / tool: tick that entry in Gemini's model picker / tools menu first, by name (see pickMenuItem).
   *   Gemini remembers the last picked model for every later chat, so it is put back once the prompt is sent.
   * model / tool / deepResearch asks ("direct") start their own chat even inside a session tab.
   */
  askGemini({ prompt, newChat = true, timeoutMs = 180000, sendOnly = false, sessionKey = null, deepResearch = false, model = null, tool = null }) {
    const direct = Boolean(model || tool || deepResearch);
    let markSent;
    const sent = new Promise((r) => { markSent = r; });
    const run = async () => {
      const t0 = Date.now();
      if (sessionKey && !direct) newChat = false;
      const { targetId, created } = sessionKey
        ? await this.findOrCreateSessionTarget(sessionKey, { fresh: direct && newChat })
        : await this.findOrCreateGeminiTarget({ activate: false });
      if (this.busyTabs.has(targetId)) {
        throw new Error("이 세션의 Gemini 탭이 아직 앞 질문(모델·도구·Deep Research)을 처리하고 있습니다. 끝난 뒤 다시 보내 주세요.");
      }
      this.busyTabs.add(targetId);
      const picked = {}; // { model, tool, modelRestored }: the menu labels actually ticked
      let previousModel = null; // set while the model picker still has to be put back
      let sessionId = null;

      try {
        ({ sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true }));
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
        if (model) {
          const r = await this._pickFromMenu(sessionId, MODEL_MENU, model);
          picked.model = r.label;
          if (r.previous && r.previous !== r.label) previousModel = r.previous;
        }
        if (tool) {
          picked.tool = (await this._pickFromMenu(sessionId, TOOL_MENU, tool)).label; // tools are one at a time
        } else {
          // A tool still ticked in this chat (earlier ask, or by hand) would silently apply to this prompt.
          if (!deepResearch) {
            await this.evalInSession(
              sessionId,
              `for (const b of document.querySelectorAll(".leading-actions-wrapper button[aria-label]")) { if (/선택 해제|deselect/i.test(b.getAttribute("aria-label")) && b.getBoundingClientRect().width > 0) b.click(); }`
            ).catch(() => {});
          }
          await this.setDeepResearch(sessionId, deepResearch);
        }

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
        markSent();
        if (sendOnly) {
          return { ok: true, sent: true, via: "chrome-native-autoconnect", elapsedMs: Date.now() - t0 };
        }
        if (previousModel) {
          // Put the user's model back as soon as this prompt is on its way (its answer bubble exists).
          for (let i = 0; i < 20; i++) {
            if (await this.evalInSession(sessionId, `document.querySelectorAll("model-response").length > ${beforeCount}`).catch(() => false)) break;
            await sleep(500);
          }
          picked.modelRestored = await this._pickFromMenu(sessionId, MODEL_MENU, previousModel).then(() => true, () => false);
          previousModel = null;
        }
        if (deepResearch) return { ...(await this.waitDeepResearch(sessionId, t0, timeoutMs)), ...picked };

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
              let text = body ? (body.innerText || "").trim() : "";
              const stopBtn = document.querySelector("button.send-button.stop, button[aria-label*='중지'], button[aria-label*='Stop'], button.stop-button, button:has(mat-icon[fonticon='stop'])");
              const busyEl = last && [...last.querySelectorAll("mat-progress-spinner, .thinking-indicator, [aria-busy='true']")].find((el) => el.getBoundingClientRect().width > 0);
              const actionEl = last && [...last.querySelectorAll("message-actions button, button[aria-label*='복사'], button[aria-label*='Copy']")].find((el) => el.getBoundingClientRect().width > 0);
              const hasActions = Boolean(actionEl);
              // Image / video / music answers can carry no text at all: finished = the action row is there.
              if (!text && hasActions && last.querySelector("message-content img, message-content video, message-content audio")) text = "(글 없는 응답입니다. 이미지·영상·음악은 Gemini 채팅에서 확인하세요.)";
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
            ...picked,
          };
        }

        return {
          ok: true,
          response: lastText,
          via: "chrome-native-autoconnect",
          elapsedMs: Date.now() - t0,
          ...picked,
          ...(direct ? { url: await this.evalInSession(sessionId, "location.href").catch(() => undefined) } : {}),
        };
      } finally {
        // Failed before the prompt went out: the model picker still has to go back.
        if (previousModel && sessionId) await this._pickFromMenu(sessionId, MODEL_MENU, previousModel).catch(() => {});
        this.busyTabs.delete(targetId);
        if (sessionId) await this.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    };

    const next = this.askChain.then(run, run);
    // Prompts are typed one at a time. An ask with its own tab and a long wait (model / tool / Deep
    // Research: minutes) holds the line only until its prompt is sent, so other sessions keep working.
    this.askChain = direct && sessionKey ? Promise.race([sent, next.catch(() => {})]) : next.catch(() => {});
    return next;
  }
}

export const chromeAutoConnect = new NativeChromeAutoConnect();
