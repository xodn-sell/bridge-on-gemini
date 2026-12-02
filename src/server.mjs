import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { appendLog, loadConfig } from "./config.mjs";
import { registerBridgeTools } from "./tools.mjs";

const config = loadConfig();
const MCP_PATH = `/mcp/${config.secretToken}`;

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
  appendLog("requests.jsonl", {
    method: req.method,
    pathname: url.pathname,
    userAgent: req.headers["user-agent"] || "",
    accept: req.headers["accept"] || "",
    contentType: req.headers["content-type"] || "",
  });

  // Basic CORS for web clients / MCP inspectors
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version"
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
      })
    );
    return;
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
