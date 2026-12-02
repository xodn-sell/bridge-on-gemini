import crypto from "node:crypto";
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { appendLog, loadConfig } from "./config.mjs";
import { registerBridgeTools } from "./tools.mjs";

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

  // Strict Origin check on /ext/* (block arbitrary websites from calling localhost relay!)
  const origin = req.headers["origin"] || "";
  if (url.pathname.startsWith("/ext/")) {
    if (origin && !origin.startsWith("chrome-extension://")) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden origin for /ext/*" }));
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
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "gemini-agy-bridge",
        allowedRoots: config.allowedRoots,
        chromeExtensionConnected: Date.now() - lastExtensionSeen < 35000,
      })
    );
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
});
