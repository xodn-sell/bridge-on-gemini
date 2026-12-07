import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import { chromeAutoConnect, pickMenuItem } from "./chrome-autoconnect.mjs";

// Gemini's model / tool names are matched against the live menu labels (2026-12 Korean UI labels below).
{
  const tools = ["Google 검색", "이미지 만들기", "동영상 만들기", "음악 만들기", "Canvas", "Deep Research", "가이드 학습"];
  const models = ["자동 모드 사용자의 요구에 맞게 조정", "일상생활 지원 4 Hydrogen", "심층 분석 4 Neon", "코드 및 복잡한 작업 4 카본"];
  const tool = (w) => tools[pickMenuItem(w, tools)];
  const model = (w) => models[pickMenuItem(w, models)];
  assert.equal(tool("딥리서치"), "Deep Research");
  assert.equal(tool("deep research"), "Deep Research");
  assert.equal(tool("search"), "Google 검색"); // whole words: not "Deep Re-search"
  assert.equal(tool("image"), "이미지 만들기");
  assert.equal(tool("영상"), "동영상 만들기");
  assert.equal(tool("캔버스"), "Canvas");
  assert.equal(tool("없는 도구"), undefined);
  assert.equal(model("neon"), "심층 분석 4 Neon");
  assert.equal(model("Gemini 4 Neon 모델"), "심층 분석 4 Neon");
  assert.equal(model("carbon"), "코드 및 복잡한 작업 4 카본");
  assert.equal(model("auto"), "자동 모드 사용자의 요구에 맞게 조정");
  assert.equal(model(models[0]), models[0]); // a full label finds itself (used to put the model back)
  assert.equal(model("pro"), undefined);
  console.log("--- menu name matching OK ---");
}

// A dropped connection raises Chrome's Allow dialog again by itself, once (fake Chrome: a bare WebSocket handshake).
{
  let refuse = false;
  let requests = 0;
  const sockets = [];
  const fake = http.createServer().on("upgrade", (req, socket) => {
    requests++;
    if (refuse) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.push(socket);
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const portFile = path.join(os.tmpdir(), `bridge-self-test-${process.pid}-DevToolsActivePort`);
  fs.writeFileSync(portFile, `${fake.address().port}\n/devtools/browser/self-test\n`);
  process.env.CHROME_DEVTOOLS_ACTIVE_PORT = portFile;
  const drop = async () => {
    sockets.pop().destroy();
    for (let i = 0; i < 100 && chromeAutoConnect.ws; i++) await new Promise((r) => setTimeout(r, 20));
  };
  try {
    assert.equal((await chromeAutoConnect.connect(5000, { foreground: false })).ok, true);
    await drop();
    await chromeAutoConnect._keepAliveTick();
    assert.equal(chromeAutoConnect.isConnected(), true); // asked again by itself, and "Allow" brought it back
    assert.equal(requests, 2);
    refuse = true;
    await drop();
    await chromeAutoConnect._keepAliveTick(); // asked again once, the user said no
    await chromeAutoConnect._keepAliveTick(); // ...so it does not keep asking
    assert.equal(requests, 3);
    assert.equal(chromeAutoConnect.isConnected(), false);
  } finally {
    delete process.env.CHROME_DEVTOOLS_ACTIVE_PORT; // the server spawned below must look at the real Chrome
    fs.rmSync(portFile, { force: true });
    fake.close();
  }
  console.log("--- Allow dialog comes back after a dropped connection OK ---");
}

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

  const listed = JSON.parse(listRes.text).result.tools;
  if (listed.find((t) => t.name === "pack_context")?.annotations?.readOnlyHint !== true) {
    throw new Error("pack_context is missing readOnlyHint (Gemini would ask for confirmation)");
  }

  // Queue mode round trip: wait_for_question (Gemini side) <- /queue/ask (agy side) -> submit_answer
  const waitP = rpc("tools/call", { name: "wait_for_question", arguments: { wait_seconds: 10 } }, 4);
  await new Promise((r) => setTimeout(r, 300));
  const askP = fetch(`http://${cfg.host}:${cfg.port}/queue/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "ping", timeoutMs: 10000 }),
  }).then((r) => r.json());
  const waitText = JSON.parse((await waitP).text).result.content[0].text;
  const qid = /id=([0-9a-f]+)/.exec(waitText)?.[1];
  if (!qid || !waitText.includes("ping")) throw new Error("wait_for_question did not receive the queued question");
  const submitRes = await rpc("tools/call", { name: "submit_answer", arguments: { id: qid, answer: "pong", wait_seconds: 5 } }, 5);
  const ask = await askP;
  if (ask.response !== "pong") throw new Error("queue answer not delivered: " + JSON.stringify(ask));
  const submitText = JSON.parse(submitRes.text).result.content[0].text;
  if (!submitText.startsWith("previous=delivered\nstatus=idle")) throw new Error("submit_answer result unexpected: " + submitText);
  console.log("--- queue round trip OK ---");

  // Sessions stay apart: a question for session t2 must not reach the Gemini chat serving t1.
  const waitT1 = rpc("tools/call", { name: "wait_for_question", arguments: { wait_seconds: 5, session: "selftest-t1" } }, 6);
  await new Promise((r) => setTimeout(r, 300));
  const askT2 = await fetch(`http://${cfg.host}:${cfg.port}/queue/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "for t2 only", session: "selftest-t2", loopStarting: true, pickupMs: 2000, timeoutMs: 5000 }),
  }).then((r) => r.json());
  const t1Text = JSON.parse((await waitT1).text).result.content[0].text;
  if (askT2.reason !== "no_listener" || !t1Text.startsWith("status=idle")) {
    throw new Error("queue sessions leaked: " + JSON.stringify({ askT2, t1Text }));
  }
  console.log("--- queue sessions isolated OK ---");
  console.log("\nSELF-TEST PASSED");
} finally {
  proc.kill();
}
