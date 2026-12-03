import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectAgyBinary } from "../src/config.mjs";
import { askGeminiWeb } from "../src/ask-gemini.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_ROOT = path.join(__dirname, ".swebench-cache");
const WORK_ROOT = path.join(__dirname, ".real-chrome-20-runs");
const OUT_JSON = path.join(__dirname, "real-chrome-20-results.json");
const AGY_BIN = detectAgyBinary();
const NATURAL_GUARD_MS = 1200000; // 20-min runaway guard

function detectPythonBin() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const condaPy = path.join(os.homedir(), "anaconda3", process.platform === "win32" ? "python.exe" : "bin/python");
  if (fs.existsSync(condaPy)) return condaPy;
  return process.platform === "win32" ? "python" : "python3";
}
const PYTHON_BIN = detectPythonBin();

// All 20 locally preflight-verified (before=FAIL, gold=PASS) official SWE-bench Lite bugs
const ALL_20_IDS = [
  "mwaskom__seaborn-3010",
  "mwaskom__seaborn-3407",
  "mwaskom__seaborn-3190",
  "pallets__flask-5063",
  "sympy__sympy-20590",
  "sympy__sympy-21614",
  "sympy__sympy-22714",
  "sympy__sympy-23262",
  "sympy__sympy-24066",
  "sympy__sympy-24213",
  "sympy__sympy-24909",
  "sympy__sympy-24152",
  "sympy__sympy-24102",
  "sympy__sympy-23191",
  "sympy__sympy-23117",
  "sympy__sympy-22840",
  "sympy__sympy-22005",
  "sympy__sympy-21847",
  "sympy__sympy-21627",
  "sympy__sympy-21612",
];

function runSync(bin, args, cwd, env = process.env, timeoutMs = 120000) {
  return spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: timeoutMs, windowsHide: true });
}

function runNatural(bin, args, cwd, env = process.env) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(bin, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killedByGuard = false;
    const timer = setTimeout(() => {
      killedByGuard = true;
      child.kill("SIGTERM");
    }, NATURAL_GUARD_MS);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - t0, killedByGuard });
    });
  });
}

function parseAgyJson(stdout) {
  const idx = stdout.lastIndexOf('{"conversation_id"');
  if (idx === -1) return null;
  try { return JSON.parse(stdout.slice(idx)); } catch { return null; }
}

function extractTestFilesFromPatch(patchText) {
  return [...new Set([...patchText.matchAll(/^diff --git a\/([^\s]+) b\/([^\s]+)/gm)].map((m) => m[2]))];
}

function buildPytestArgs(inst, f2p) {
  if (inst.repo === "sympy/sympy") {
    return ["-m", "pytest", "-q", "--tb=short", ...extractTestFilesFromPatch(inst.test_patch), "-k", f2p.join(" or ")];
  }
  return ["-m", "pytest", "-q", "--tb=short", ...f2p];
}

function runOfficialPytest(inst, repoDir) {
  const f2p = JSON.parse(inst.FAIL_TO_PASS);
  const patchFile = path.join(repoDir, ".swebench_test.patch");
  fs.writeFileSync(patchFile, inst.test_patch, "utf8");
  const apply = runSync("git", ["apply", "--whitespace=nowarn", patchFile], repoDir, process.env, 30000);
  fs.unlinkSync(patchFile);
  if (apply.status !== 0) return { ok: false, exitCode: -1, applyFailed: true };
  const env = { ...process.env, PYTHONPATH: repoDir + path.delimiter + path.join(repoDir, "src") };
  const res = runSync(PYTHON_BIN, buildPytestArgs(inst, f2p), repoDir, env, 180000);
  return { ok: res.status === 0, exitCode: res.status };
}

function loadStandaloneBaselines() {
  const map = new Map();
  const uncappedPath = path.join(__dirname, "uncapped-results.json");
  if (fs.existsSync(uncappedPath)) {
    const u = JSON.parse(fs.readFileSync(uncappedPath, "utf8"));
    for (const r of u.results || []) {
      if (r.mode === "standalone" && ALL_20_IDS.includes(r.id)) {
        map.set(r.id, {
          resolved: r.resolved,
          totalElapsedMs: r.totalElapsedMs,
          agyOutputTokens: r.agyOutputTokens,
          agyCumulativeTokens: r.agyCumulativeTokens,
          killedByGuard: Boolean(r.killedByGuard),
        });
      }
    }
  }
  const expPath = path.join(__dirname, "expanded20-results.json");
  if (fs.existsSync(expPath)) {
    const e = JSON.parse(fs.readFileSync(expPath, "utf8"));
    for (const r of e.results || []) {
      if (r.standalone && ALL_20_IDS.includes(r.id)) {
        map.set(r.id, {
          resolved: r.standalone.resolved,
          totalElapsedMs: r.standalone.totalElapsedMs,
          agyOutputTokens: r.standalone.agyOutputTokens,
          agyCumulativeTokens: r.standalone.agyCumulativeTokens,
          killedByGuard: Boolean(r.standalone.killedByGuard),
        });
      }
    }
  }
  return map;
}

function pctDelta(before, after) {
  if (!before) return 0;
  return Number((((after - before) / before) * 100).toFixed(1));
}

function saveProgress(results) {
  const done = results.filter((r) => !r.error);
  const paired = done.filter((r) => r.standalone);
  const validTok = paired.filter((r) => r.standalone.agyOutputTokens > 0);
  const stPass = paired.filter((r) => r.standalone.resolved).length;
  const brPass = paired.filter((r) => r.realChromeBridge.resolved).length;
  const stOut = validTok.reduce((s, r) => s + r.standalone.agyOutputTokens, 0);
  const brOut = validTok.reduce((s, r) => s + r.realChromeBridge.agyOutputTokens, 0);
  const stCum = validTok.reduce((s, r) => s + r.standalone.agyCumulativeTokens, 0);
  const brCum = validTok.reduce((s, r) => s + r.realChromeBridge.agyCumulativeTokens, 0);
  const stTime = paired.reduce((s, r) => s + r.standalone.totalElapsedMs, 0);
  const brTime = paired.reduce((s, r) => s + r.realChromeBridge.totalElapsedMs, 0);

  const summary = {
    updatedAt: new Date().toISOString(),
    completed: done.length,
    totalTarget: ALL_20_IDS.length,
    pairedCount: paired.length,
    standalonePass: stPass,
    realChromeBridgePass: brPass,
    validTokenPairs: validTok.length,
    standaloneOutputTokens: stOut,
    realChromeOutputTokens: brOut,
    outputDeltaPct: pctDelta(stOut, brOut),
    standaloneCumulativeTokens: stCum,
    realChromeCumulativeTokens: brCum,
    cumulativeDeltaPct: pctDelta(stCum, brCum),
    standaloneTotalSec: Number((stTime / 1000).toFixed(1)),
    realChromeTotalSec: Number((brTime / 1000).toFixed(1)),
    timeDeltaPct: pctDelta(stTime, brTime),
    results,
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(summary, null, 2), "utf8");
  return summary;
}

// Verify (or establish) live Chrome Native Auto-Connect before starting!
let healthRes = await fetch("http://127.0.0.1:8787/health").then((r) => r.json()).catch(() => null);
if (!healthRes?.chromeNativeConnected && !healthRes?.chromeExtensionConnected) {
  console.log("[INIT] Requesting 1-time Chrome Native Auto-Connect approval (please click 'Allow / 허용' in Chrome)...");
  const conn = await fetch("http://127.0.0.1:8787/chrome/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ timeoutMs: 300000, foreground: true }),
    signal: AbortSignal.timeout(305000),
  }).then((r) => r.json()).catch((e) => ({ ok: false, error: e.message }));
  if (!conn?.ok) {
    console.error("ERROR: Failed to connect to Chrome:", conn);
    process.exit(1);
  }
  healthRes = await fetch("http://127.0.0.1:8787/health").then((r) => r.json()).catch(() => null);
}
if (!healthRes?.chromeNativeConnected && !healthRes?.chromeExtensionConnected) {
  console.error("ERROR: Local bridge server is not connected to Chrome yet:", healthRes);
  process.exit(1);
}
console.log("[INIT] Live Chrome bridge health:", JSON.stringify({
  chromeNativeConnected: healthRes.chromeNativeConnected,
  chromeExtensionConnected: healthRes.chromeExtensionConnected,
}));

// Load existing progress if resuming
let existingResults = [];
if (fs.existsSync(OUT_JSON)) {
  try {
    const prev = JSON.parse(fs.readFileSync(OUT_JSON, "utf8"));
    if (Array.isArray(prev.results)) existingResults = prev.results.filter((r) => !r.error);
  } catch {}
}
const doneIds = new Set(existingResults.map((r) => r.id));

// Fetch official SWE-bench Lite dataset rows
const rowMap = new Map();
for (const off of [0, 100, 200]) {
  const r = await fetch(`https://datasets-server.huggingface.co/rows?dataset=princeton-nlp%2FSWE-bench_Lite&config=default&split=test&offset=${off}&length=100`);
  const d = await r.json();
  for (const x of d.rows || []) {
    if (ALL_20_IDS.includes(x.row.instance_id)) rowMap.set(x.row.instance_id, x.row);
  }
}

fs.mkdirSync(WORK_ROOT, { recursive: true });
const baselines = loadStandaloneBaselines();
console.log(`[INIT] Loaded ${rowMap.size}/20 SWE-bench Lite specs, ${baselines.size}/20 standalone baselines, ${doneIds.size} already completed.`);

const results = [...existingResults];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < ALL_20_IDS.length; i++) {
  const id = ALL_20_IDS[i];
  if (doneIds.has(id)) {
    console.log(`[SKIP ${i + 1}/20] ${id} (already completed)`);
    continue;
  }
  const inst = rowMap.get(id);
  if (!inst) {
    console.error(`[MISSING ${i + 1}/20] ${id} not found in HuggingFace dataset`);
    continue;
  }

  // Refresh baselines dynamically in case task-2233 finished the last task while we run
  const latestBaselines = loadStandaloneBaselines();
  const st = latestBaselines.get(id) || baselines.get(id) || null;

  const cacheDir = path.join(CACHE_ROOT, inst.repo.replace("/", "__"));
  const dir = path.join(WORK_ROOT, id);
  fs.rmSync(dir, { recursive: true, force: true });
  runSync("git", ["clone", "--quiet", cacheDir, dir], WORK_ROOT);
  runSync("git", ["checkout", "-f", "--quiet", inst.base_commit], dir);
  const env = { ...process.env, PYTHONPATH: dir + path.delimiter + path.join(dir, "src") };

  try {
    console.log(`\n[START ${i + 1}/20] ${id} (${inst.repo}) -> LIVE Chrome gemini.google.com/app`);
    const t0 = Date.now();

    let plan = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        plan = await askGeminiWeb({
          workspace: dir,
          question: `Issue in ${inst.repo}:\n${inst.problem_statement.slice(0, 3200)}\n\nProvide a concise, exact patch specification (exact file path, function/class, exact code change, edge cases).`,
          maxChars: 16000,
          newChat: true,
          timeoutMs: 240000,
        });
        if (plan.response && plan.response.length >= 120) break;
        throw new Error(`Response too short (${plan.response?.length || 0} chars)`);
      } catch (err) {
        lastErr = err;
        console.warn(`[WARN] ${id} attempt ${attempt} failed: ${err.message}`);
        if (attempt < 2) await sleep(8000);
      }
    }
    if (!plan) throw lastErr || new Error("Chrome planner failed");

    console.log(`[CHROME-OK] ${id} via=${plan.via} in ${(plan.elapsedMs / 1000).toFixed(1)}s (${plan.response.length} chars, packed ${plan.contextChars} chars)`);

    const execPrompt = `[/bridge off — Do NOT call ask_gemini_planner or any MCP tool.]
Apply this exact patch specification from external Gemini Web Chat directly to the repository, then verify minimally with ${PYTHON_BIN} -m pytest. Do NOT re-explore unrelated files.

PATCH SPECIFICATION FROM LIVE GEMINI WEB CHAT:
${plan.response.slice(0, 6000)}

ISSUE SUMMARY:
${inst.problem_statement.slice(0, 1200)}`;

    const execRes = await runNatural(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--dangerously-skip-permissions", "--effort", "high", `--print=${execPrompt}`],
      dir,
      env
    );
    const parsed = parseAgyJson(execRes.stdout) || {};
    const u = parsed.usage || {};

    for (const tf of extractTestFilesFromPatch(inst.test_patch)) {
      runSync("git", ["checkout", "--", tf], dir, env, 15000);
    }
    const testRes = runOfficialPytest(inst, dir);
    const totalElapsedMs = Date.now() - t0;

    const br = {
      via: plan.via,
      resolved: testRes.ok,
      chromePlannerMs: plan.elapsedMs,
      agyExecutorMs: execRes.elapsedMs,
      totalElapsedMs,
      plannerResponseChars: plan.response.length,
      packedContextChars: plan.contextChars,
      agyOutputTokens: u.output_tokens || 0,
      agyCumulativeTokens: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0),
      killedByGuard: execRes.killedByGuard,
    };

    const rec = {
      id,
      repo: inst.repo,
      standalone: st,
      realChromeBridge: br,
      outDeltaPct: st && st.agyOutputTokens > 0 ? pctDelta(st.agyOutputTokens, br.agyOutputTokens) : null,
      cumDeltaPct: st && st.agyCumulativeTokens > 0 ? pctDelta(st.agyCumulativeTokens, br.agyCumulativeTokens) : null,
      timeDeltaPct: st ? pctDelta(st.totalElapsedMs, br.totalElapsedMs) : null,
    };

    results.push(rec);
    const snap = saveProgress(results);
    console.log(
      `[DONE ${snap.completed}/20] ${id} | PASS: st=${st?.resolved} br=${br.resolved} | Out: ${st?.agyOutputTokens ?? "?"} -> ${br.agyOutputTokens} (${rec.outDeltaPct ?? "?"}%) | Cum: ${st?.agyCumulativeTokens ?? "?"} -> ${br.agyCumulativeTokens} (${rec.cumDeltaPct ?? "?"}%) | Time: ${st ? (st.totalElapsedMs / 1000).toFixed(1) : "?"}s -> ${(br.totalElapsedMs / 1000).toFixed(1)}s (Chrome ${(br.chromePlannerMs / 1000).toFixed(1)}s + Exec ${(br.agyExecutorMs / 1000).toFixed(1)}s)`
    );

    // Polite pause between Gemini Web Chat prompts
    if (i < ALL_20_IDS.length - 1) await sleep(5000);
  } catch (err) {
    console.error(`[ERROR] ${id}: ${err.message}`);
    results.push({ id, repo: inst.repo, error: err.message });
    saveProgress(results);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

fs.rmSync(WORK_ROOT, { recursive: true, force: true });
const finalSummary = saveProgress(results);
console.log("\n=== REAL CHROME 20-TASK SWE-BENCH LITE COMPLETE ===");
console.log(JSON.stringify({ ...finalSummary, results: `[${finalSummary.results.length} rows]` }, null, 2));
