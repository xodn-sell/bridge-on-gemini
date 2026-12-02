import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const proc = spawn(process.execPath, [path.join(root, "src", "server.mjs")], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
});

proc.stdout.on("data", (d) => process.stdout.write("[server] " + d.toString()));
proc.stderr.on("data", (d) => process.stderr.write("[server-err] " + d.toString()));

const cfg = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
const healthUrl = `http://${cfg.host}:${cfg.port}/health`;
const endpoint = `http://${cfg.host}:${cfg.port}/mcp/${cfg.secretToken}`;

let ready = false;
for (let i = 0; i < 20; i++) {
  try {
    const r = await fetch(healthUrl);
    if (r.ok) { ready = true; break; }
  } catch {}
  await new Promise((r) => setTimeout(r, 400));
}
if (!ready) {
  proc.kill();
  throw new Error("Server did not become ready on " + healthUrl);
}

async function rpc(method, params, id) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await res.text();
  return { status: res.status, contentType: res.headers.get("content-type"), text };
}

try {
  const health = await (await fetch(`http://${cfg.host}:${cfg.port}/health`)).text();
  console.log("--- health ---", health);

  const init = await rpc(
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "self-test", version: "1.1.0" },
    },
    1
  );
  console.log("--- initialize ---", init.status, init.contentType);

  const listRes = await rpc("tools/list", {}, 2);
  const tools = JSON.parse(listRes.text).result.tools.map((t) => t.name);
  console.log("--- tools ---", tools);
  if (!tools.includes("pack_context")) {
    throw new Error("pack_context missing from tools/list");
  }

  const packRes = await rpc(
    "tools/call",
    { name: "pack_context", arguments: { path: "demo-app", max_chars: 12000 } },
    3
  );
  const packText = JSON.parse(packRes.text).result.content[0].text;
  console.log("--- pack_context preview (first 600 chars) ---\n" + packText.slice(0, 600));
  if (!packText.includes("pricing.mjs") || !packText.includes("pricing.test.mjs")) {
    throw new Error("pack_context did not bundle demo-app files");
  }
  console.log("\nSELF-TEST PASSED");
} finally {
  proc.kill();
}
