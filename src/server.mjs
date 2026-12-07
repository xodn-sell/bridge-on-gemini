import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { BRIDGE_ROOT, appendLog, loadConfig } from "./config.mjs";
import { chromeAutoConnect } from "./chrome-autoconnect.mjs";
import { geminiQueue, registerBridgeTools } from "./tools.mjs";

const config = loadConfig();
const MCP_PATH = `/mcp/${config.secretToken}`;

// Localhost-only relay queue for the Existing-Chrome Manifest V3 Extension
let lastExtensionSeen = 0;
const pendingJobs = [];
const waitingPolls = [];
const jobResolvers = new Map();

function isLocalDirectRequest(req) {
  if (req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"]) return false;
  const addr = req.socket?.remoteAddress || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function dispatchNextJob() {
  while (pendingJobs.length > 0 && waitingPolls.length > 0) {
    const poll = waitingPolls.shift();
    clearTimeout(poll.timer);
    if (poll.res.writableEnded || poll.res.destroyed) {
      continue;
    }
    const job = pendingJobs.shift();
    lastExtensionSeen = Date.now();
    try {
      poll.res.writeHead(200, { "Content-Type": "application/json" });
      poll.res.end(JSON.stringify({ job }));
    } catch {
      pendingJobs.unshift(job);
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (chunks.length === 0) return resolve(undefined);
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (!url.pathname.startsWith("/ext/poll")) {
    appendLog("requests.jsonl", {
      method: req.method,
      pathname: url.pathname,
      userAgent: req.headers["user-agent"] || "",
      accept: req.headers["accept"] || "",
      contentType: req.headers["content-type"] || "",
    });
  }

  // Strict Origin check on /ext/* and /chrome/* (block arbitrary websites from calling localhost relay!)
  const origin = req.headers["origin"] || "";
  if (url.pathname.startsWith("/ext/") || url.pathname.startsWith("/chrome/")) {
    if (origin && !origin.startsWith("chrome-extension://") && !origin.startsWith("http://127.0.0.1:")) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden origin" }));
      return;
    }
    if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, X-Gemini-Bridge"
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === "/health") {
    const native = chromeAutoConnect.getStatus();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "gemini-agy-bridge",
        allowedRoots: config.allowedRoots,
        chromeAutoConnectAvailable: native.available,
        chromeNativeConnected: native.connected,
        chromeNativeConnecting: native.connecting,
        chromeNativeLastError: native.lastError,
        chromeExtensionConnected: Date.now() - lastExtensionSeen < 35000,
        geminiQueueListening: geminiQueue.listening(),
      })
    );
    return;
  }

  // ── Localhost-only Gemini queue mode: agy question -> waiting wait_for_question call ──
  if (url.pathname === "/queue/ask" && req.method === "POST") {
    if (!isLocalDirectRequest(req) || origin) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden: localhost only" }));
      return;
    }
    let body;
    try { body = await readJsonBody(req); } catch {}
    if (!body?.prompt) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "prompt is required" }));
      return;
    }
    const session = typeof body.session === "string" ? body.session : "";
    // loopStarting: the caller just typed the start phrase into Gemini, so the first poll is still on its way.
    if (!geminiQueue.listening(session) && body.loopStarting !== true) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, reason: "no_listener" }));
      return;
    }
    const result = await geminiQueue.ask(session, body.prompt, Number(body.timeoutMs || 180000), Number(body.pickupMs) || undefined);
    res.writeHead(result.ok ? 200 : 504, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
    return;
  }

  // ── Localhost-only Chrome 144+ Native Auto-Connect (/chrome/*) ────────
  if (url.pathname.startsWith("/chrome/")) {
    if (!isLocalDirectRequest(req)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden: localhost only" }));
      return;
    }

    if (url.pathname === "/chrome/connect" && req.method === "POST") {
      let body = {};
      try { body = (await readJsonBody(req)) || {}; } catch {}
      const result = await chromeAutoConnect.connect(Number(body.timeoutMs || 60000), {
        foreground: body.foreground !== false,
      });
      res.writeHead(result.ok ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    if (url.pathname === "/chrome/open-gemini" && req.method === "POST") {
      try {
        const result = await chromeAutoConnect.openGeminiTab();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
      return;
    }

    if (url.pathname === "/chrome/ask" && req.method === "POST") {
      let body;
      try { body = await readJsonBody(req); } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
        return;
      }
      if (!body?.prompt) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "prompt is required" }));
        return;
      }
      try {
        const result = await chromeAutoConnect.askGemini({
          prompt: body.prompt,
          newChat: body.newChat !== false,
          timeoutMs: Number(body.timeoutMs || 180000),
          sendOnly: body.sendOnly === true,
          sessionKey: typeof body.sessionKey === "string" && body.sessionKey ? body.sessionKey : null,
          deepResearch: body.deepResearch === true,
          model: typeof body.model === "string" && body.model.trim() ? body.model.trim() : null,
          tool: typeof body.tool === "string" && body.tool.trim() ? body.tool.trim() : null,
        });
        res.writeHead(result.ok ? 200 : 500, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
      return;
    }
  }

  if (url.pathname === "/setup" && req.method === "GET") {
    if (!isLocalDirectRequest(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden: localhost only");
      return;
    }
    const extDir = path.join(BRIDGE_ROOT, "extension");
    const extDirEsc = extDir.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const extDirJson = JSON.stringify(extDir);
    const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Bridge on Gemini 연결</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b0f17; color: #e6edf3; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card { width: 100%; max-width: 620px; background: #131a26; border: 1px solid #263247; border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
  .badge { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; padding: 6px 12px; border-radius: 999px; background: #1e293b; color: #93c5fd; margin-bottom: 16px; }
  .badge.ok { background: #064e3b; color: #6ee7b7; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #60a5fa; animation: pulse 1.4s infinite; }
  .badge.ok .dot { background: #34d399; animation: none; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .35; } }
  h1 { margin: 0 0 8px; font-size: 22px; letter-spacing: -0.02em; }
  p { margin: 0 0 20px; color: #94a3b8; line-height: 1.55; font-size: 14px; }
  .steps { display: grid; gap: 12px; margin-bottom: 20px; }
  .step { background: #0d131d; border: 1px solid #1f2b3e; border-radius: 12px; padding: 14px 16px; }
  .step-title { font-weight: 600; font-size: 14px; margin-bottom: 8px; color: #f1f5f9; }
  .row { display: flex; gap: 8px; align-items: center; }
  code { flex: 1; display: block; background: #070b12; border: 1px solid #1e293b; border-radius: 8px; padding: 9px 12px; font-size: 13px; color: #7dd3fc; overflow-x: auto; white-space: nowrap; }
  button, a.btn { cursor: pointer; border: 0; border-radius: 8px; padding: 9px 14px; font-size: 13px; font-weight: 600; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; transition: .15s; }
  .copy { background: #2563eb; color: #fff; white-space: nowrap; }
  .copy:hover { background: #1d4ed8; }
  .copy.done { background: #059669; }
  .footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding-top: 12px; border-top: 1px solid #1f2b3e; }
  .ghost { background: #1e293b; color: #e2e8f0; }
  .ghost:hover { background: #334155; }
  .hint { font-size: 12px; color: #64748b; }
</style>
</head>
<body>
  <div class="card">
    <div id="badge" class="badge"><span class="dot"></span><span id="statusText">기존 Chrome 연결 대기 중...</span></div>
    <h1>기존 크롬에서 바로 Gemini 연결하기 (최초 1회)</h1>
    <p>새 크롬 창이나 재로그인 없이, 지금 켜두신 크롬의 Gemini 웹 채팅을 <code>agy</code>에서 자동 호출합니다. 확장 프로그램 설치는 필요 없습니다. 연결되면 이 탭이 자동으로 Gemini로 이동합니다.</p>
    <div class="steps">
      <div class="step">
        <div class="step-title">1. 새 탭 주소창에 붙여넣고 <b>원격 디버깅 사용</b> 체크 (Chrome 144 이상)</div>
        <div class="row">
          <code>chrome://inspect/#remote-debugging</code>
          <button class="copy" onclick="copyText('chrome://inspect/#remote-debugging', this)">주소 복사</button>
        </div>
      </div>
      <div class="step">
        <div class="step-title">2. 10초 안에 Chrome에 뜨는 <b>원격 디버깅 허용</b> 대화상자에서 <b>허용</b> 클릭</div>
      </div>
      <div class="step">
        <div class="step-title">Chrome 143 이하만: <code style="display:inline;padding:2px 6px">chrome://extensions</code> → 개발자 모드 → 압축해제된 확장 프로그램 로드 → 아래 폴더</div>
        <div class="row">
          <code>${extDirEsc}</code>
          <button class="copy" onclick="copyText(${extDirJson}, this)">경로 복사</button>
        </div>
      </div>
    </div>
    <div class="footer">
      <span class="hint">연결 감지 시 자동으로 gemini.google.com/app 으로 이동합니다.</span>
      <a class="btn ghost" href="https://gemini.google.com/app">Gemini 바로 열기 →</a>
    </div>
  </div>
<script>
async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const prev = btn.textContent;
    btn.textContent = "복사됨!";
    btn.classList.add("done");
    setTimeout(() => { btn.textContent = prev; btn.classList.remove("done"); }, 1400);
  } catch {
    prompt("복사해서 사용하세요:", text);
  }
}
async function pollHealth() {
  try {
    const r = await fetch("/health", { cache: "no-store" });
    const d = await r.json();
    if (d && (d.chromeNativeConnected || d.chromeExtensionConnected)) {
      document.getElementById("badge").classList.add("ok");
      document.getElementById("statusText").textContent = "연결 완료! Gemini 채팅으로 이동합니다...";
      setTimeout(() => { window.location.href = "https://gemini.google.com/app"; }, 700);
      return;
    }
  } catch {}
  setTimeout(pollHealth, 1500);
}
pollHealth();
</script>
</body>
</html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }

  // ── Localhost-only Chrome Extension Relay (/ext/*) ────────────────
  if (url.pathname.startsWith("/ext/")) {
    if (!isLocalDirectRequest(req)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden: localhost only" }));
      return;
    }

    // Require custom header on /ext/poll and /ext/result to block no-cors webpage requests
    if ((url.pathname === "/ext/poll" || url.pathname === "/ext/result") && req.headers["x-gemini-bridge"] !== "1") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden: missing X-Gemini-Bridge header" }));
      return;
    }

    if (url.pathname === "/ext/poll" && req.method === "GET") {
      lastExtensionSeen = Date.now();
      if (pendingJobs.length > 0) {
        const job = pendingJobs.shift();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ job }));
        return;
      }
      const entry = { res, timer: null };
      entry.timer = setTimeout(() => {
        const i = waitingPolls.indexOf(entry);
        if (i !== -1) waitingPolls.splice(i, 1);
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ job: null }));
        }
      }, 15000);
      waitingPolls.push(entry);
      res.on("close", () => {
        clearTimeout(entry.timer);
        const i = waitingPolls.indexOf(entry);
        if (i !== -1) waitingPolls.splice(i, 1);
      });
      return;
    }

    if (url.pathname === "/ext/result" && req.method === "POST") {
      lastExtensionSeen = Date.now();
      let body;
      try { body = await readJsonBody(req); } catch { body = {}; }
      const entry = jobResolvers.get(body?.id);
      if (entry) {
        clearTimeout(entry.timer);
        jobResolvers.delete(body.id);
        entry.resolve(body);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === "/ext/enqueue" && req.method === "POST") {
      let body;
      try { body = await readJsonBody(req); } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
        return;
      }
      if (!body?.prompt) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "prompt is required" }));
        return;
      }
      const id = crypto.randomUUID();
      const timeoutMs = Number(body.timeoutMs || 180000);
      const t0 = Date.now();
      const resultPromise = new Promise((resolve) => {
        // Give extension extra 45s headroom for tab load (15s) + editor wait (12s) + streaming
        const timer = setTimeout(() => {
          jobResolvers.delete(id);
          resolve({ ok: false, error: "Timed out waiting for Chrome extension response." });
        }, timeoutMs + 45000);
        jobResolvers.set(id, { resolve, timer });
      });

      pendingJobs.push({ id, prompt: body.prompt, newChat: body.newChat !== false, timeoutMs });
      dispatchNextJob();

      const result = await resultPromise;
      res.writeHead(result.ok ? 200 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...result, elapsedMs: Date.now() - t0 }));
      return;
    }

    if (url.pathname === "/ext/open-gemini" && req.method === "POST") {
      if (Date.now() - lastExtensionSeen >= 35000) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, reason: "extension_not_connected" }));
        return;
      }
      const id = crypto.randomUUID();
      const resultPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          jobResolvers.delete(id);
          resolve({ ok: false, error: "Timed out opening Gemini tab." });
        }, 6000);
        jobResolvers.set(id, { resolve, timer });
      });
      pendingJobs.push({ id, type: "open_gemini" });
      dispatchNextJob();
      const result = await resultPromise;
      res.writeHead(result.ok ? 200 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }
  }

  // Exact match on secret MCP path (supports trailing slash too)
  if (url.pathname === MCP_PATH || url.pathname === `${MCP_PATH}/`) {
    if (req.method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error: invalid JSON" },
            id: null,
          })
        );
        return;
      }

      const mcpServer = new McpServer({
        name: "gemini-agy-bridge",
        version: "1.0.0",
      });
      registerBridgeTools(mcpServer, config);

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on("close", () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });

      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (err) {
        appendLog("requests.jsonl", { error: err?.message || String(err), pathname: url.pathname });
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32603, message: err?.message || "Internal error" },
              id: null,
            })
          );
        }
      }
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed in stateless mode" },
          id: null,
        })
      );
      return;
    }
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(config.port, config.host, () => {
  console.log(`[gemini-agy-bridge] listening on http://${config.host}:${config.port}`);
  console.log(`[gemini-agy-bridge] local MCP endpoint: http://${config.host}:${config.port}${MCP_PATH}`);
  console.log(`[gemini-agy-bridge] allowedRoots: ${config.allowedRoots.join(", ")}`);
  // Hold the one approved Chrome connection open and auto-reconnect when Chrome restarts.
  chromeAutoConnect.startKeepAlive();
  // Each agent session's Gemini tab closes after 10 quiet minutes (RAM); its chat reopens on the next question.
  setInterval(() => {
    chromeAutoConnect.closeIdleSessionTabs((key) => geminiQueue.listening(key), 10 * 60 * 1000).catch(() => {});
  }, 60000).unref();
});
