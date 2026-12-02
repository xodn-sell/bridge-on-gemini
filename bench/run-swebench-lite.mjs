import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectAgyBinary } from "../src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_REPO = path.join(__dirname, ".swebench-cache", "sympy");
const WORK_ROOT = path.join(__dirname, ".swebench-runs");
const OUT_JSON = path.join(__dirname, "swebench-results.json");
const AGY_BIN = detectAgyBinary();
const PYTHON_BIN = process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");

const TARGET_IDS = [
  "sympy__sympy-24152",
  "sympy__sympy-24213",
  "sympy__sympy-24909",
];

function runSync(bin, args, cwd, timeoutMs = 120000) {
  return spawnSync(bin, args, { cwd, encoding: "utf8", timeout: timeoutMs, windowsHide: true });
}

function runAsync(bin, args, cwd, timeoutMs = 300000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - t0 });
    });
  });
}

function parseAgyJson(stdout) {
  const trimmed = (stdout || "").trim();
  try { return JSON.parse(trimmed); } catch {}
  for (const l of trimmed.split(/\r?\n/).reverse()) {
    if (l.startsWith("{") && l.endsWith("}")) {
      try { return JSON.parse(l); } catch {}
    }
  }
  return null;
}

function extractTestFilesFromPatch(testPatch) {
  const files = new Set();
  for (const m of testPatch.matchAll(/^\+\+\+ b\/(.+)$/gm)) {
    files.add(m[1].trim());
  }
  return [...files];
}

// Realistic 32KB zero-token local retrieval (simulating Gemini Web using search_code + pack_context)
function localRetrieveContext(repoDir, problemStatement, maxChars = 32000) {
  const t0 = Date.now();
  // Extract candidate code identifiers / module names from problem statement
  const tokens = new Set();
  for (const m of problemStatement.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{3,}\b/g)) {
    const w = m[0];
    if (/^(this|that|with|from|into|when|then|have|should|would|could|return|import|sympy|test|issue|error|true|false|none|print)$/i.test(w)) continue;
    tokens.add(w);
  }
  // Prefer CamelCase or snake_case symbols first
  const ranked = [...tokens].sort((a, b) => {
    const score = (s) => (/[A-Z].*[a-z]/.test(s) ? 3 : s.includes("_") ? 2 : 1) + Math.min(s.length / 10, 1);
    return score(b) - score(a);
  }).slice(0, 12);

  const fileHits = new Map();
  for (const sym of ranked) {
    const g = runSync("git", ["grep", "-l", "-F", sym, "--", "sympy/"], repoDir, 15000);
    if (g.status === 0 && g.stdout) {
      for (const f of g.stdout.trim().split(/\r?\n/)) {
        if (!f || f.includes("/tests/")) continue;
        fileHits.set(f, (fileHits.get(f) || 0) + 1);
      }
    }
  }

  const topFiles = [...fileHits.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([f]) => f);

  let out = `Repository: sympy/sympy (>1,500 files)\nCandidate keywords: ${ranked.join(", ")}\nTop retrieved source files: ${topFiles.join(", ")}\n`;
  for (const rel of topFiles) {
    if (out.length >= maxChars) break;
    const full = path.join(repoDir, rel);
    if (!fs.existsSync(full)) continue;
    const raw = fs.readFileSync(full, "utf8");
    const lines = raw.split(/\r?\n/);
    // Pack relevant windows around matching symbols if file is large
    let snippet;
    if (raw.length <= 9000) {
      snippet = lines.map((l, i) => `${i + 1}: ${l}`).join("\n");
    } else {
      const hitLines = [];
      for (let i = 0; i < lines.length; i++) {
        if (ranked.some((s) => lines[i].includes(s))) hitLines.push(i);
      }
      const picked = new Set();
      for (const h of hitLines.slice(0, 8)) {
        for (let k = Math.max(0, h - 15); k < Math.min(lines.length, h + 35); k++) picked.add(k);
      }
      const sorted = [...picked].sort((a, b) => a - b).slice(0, 220);
      snippet = sorted.map((i) => `${i + 1}: ${lines[i]}`).join("\n");
    }
    const block = `\n--- FILE: ${rel} ---\n${snippet}\n`;
    if (out.length + block.length > maxChars) {
      out += block.slice(0, maxChars - out.length) + "\n... [truncated at 32KB budget]";
      break;
    }
    out += block;
  }
  return { text: out, files: topFiles, elapsedMs: Date.now() - t0 };
}

function createWorktree(commit, dirName) {
  const dest = path.join(WORK_ROOT, dirName);
  fs.rmSync(dest, { recursive: true, force: true });
  runSync("git", ["worktree", "prune"], CACHE_REPO);
  const r = runSync("git", ["worktree", "add", "--detach", dest, commit], CACHE_REPO, 120000);
  if (r.status !== 0) {
    // Fetch commit explicitly if needed
    runSync("git", ["fetch", "origin", commit, "--depth=1"], CACHE_REPO, 120000);
    const r2 = runSync("git", ["worktree", "add", "--detach", dest, commit], CACHE_REPO, 120000);
    if (r2.status !== 0) throw new Error(`worktree add failed: ${r2.stderr}`);
  }
  return dest;
}

function removeWorktree(dir) {
  runSync("git", ["worktree", "remove", "--force", dir], CACHE_REPO, 30000);
  fs.rmSync(dir, { recursive: true, force: true });
}

function runOfficialTests(repoDir, testPatch, failToPassList) {
  const patchFile = path.join(repoDir, ".swebench_test.patch");
  fs.writeFileSync(patchFile, testPatch, "utf8");
  const apply = runSync("git", ["apply", "--whitespace=nowarn", patchFile], repoDir, 30000);
  fs.unlinkSync(patchFile);
  if (apply.status !== 0) {
    return { ok: false, error: "test_patch apply failed: " + apply.stderr.slice(0, 300), output: "" };
  }
  const testFiles = extractTestFilesFromPatch(testPatch);
  const kFilter = failToPassList.join(" or ");
  const args = ["-m", "pytest", "-q", "--tb=short", ...testFiles];
  if (kFilter && failToPassList.length <= 6) {
    args.push("-k", kFilter);
  }
  const res = runSync(PYTHON_BIN, args, repoDir, 120000);
  return {
    ok: res.status === 0,
    exitCode: res.status,
    testFiles,
    output: (res.stdout + "\n" + res.stderr).slice(-800),
  };
}

// 1. Fetch official SWE-bench Lite records
console.log("[swebench] Fetching official princeton-nlp/SWE-bench_Lite records...");
const resp = await fetch("https://datasets-server.huggingface.co/rows?dataset=princeton-nlp%2FSWE-bench_Lite&config=default&split=test&offset=250&length=50");
const data = await resp.json();
const instances = data.rows
  .map((r) => r.row)
  .filter((r) => TARGET_IDS.includes(r.instance_id));

if (instances.length !== TARGET_IDS.length) {
  throw new Error(`Expected ${TARGET_IDS.length} instances, found ${instances.length}`);
}

// 2. Ensure fast partial clone of sympy/sympy
fs.mkdirSync(path.dirname(CACHE_REPO), { recursive: true });
fs.mkdirSync(WORK_ROOT, { recursive: true });
if (!fs.existsSync(path.join(CACHE_REPO, ".git"))) {
  console.log("[swebench] Partial-cloning sympy/sympy (blob:none)...");
  const cl = runSync("git", ["clone", "--filter=blob:none", "--no-checkout", "https://github.com/sympy/sympy.git", CACHE_REPO], __dirname, 240000);
  if (cl.status !== 0) throw new Error(`git clone failed: ${cl.stderr}`);
}

// 3. Pre-verify FAIL_TO_PASS fails at base_commit
for (const inst of instances) {
  const f2p = JSON.parse(inst.FAIL_TO_PASS);
  const wt = createWorktree(inst.base_commit, `precheck-${inst.instance_id}`);
  const pre = runOfficialTests(wt, inst.test_patch, f2p);
  removeWorktree(wt);
  console.log(`[precheck] ${inst.instance_id} at base_commit: ok=${pre.ok} (expected false) | tests=${f2p.join(", ")}`);
  if (pre.ok) {
    console.warn(`[warn] ${inst.instance_id} unexpectedly passed at base_commit!`);
  }
}

// 4. Run Standalone vs Bridge E2E in parallel across all 3 official SWE-bench Lite tasks (6 parallel runs)
async function evalStandalone(inst) {
  const f2p = JSON.parse(inst.FAIL_TO_PASS);
  const wt = createWorktree(inst.base_commit, `st-${inst.instance_id}`);
  try {
    const prompt = `Fix the following real SymPy issue directly in this repository. Do not modify test files unless needed; make sure the fix is minimal, accurate, and verified with pytest using ${PYTHON_BIN}.\n\nISSUE:\n${inst.problem_statement}`;
    const res = await runAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "auto", "--effort", "high", `--print=${prompt}`],
      wt,
      360000
    );
    const u = parseAgyJson(res.stdout)?.usage || {};
    // Reset any test file edits so official test_patch applies cleanly
    for (const tf of extractTestFilesFromPatch(inst.test_patch)) {
      runSync("git", ["checkout", "--", tf], wt, 15000);
    }
    const diffStat = runSync("git", ["diff", "--stat"], wt, 15000).stdout.trim();
    const testRes = runOfficialTests(wt, inst.test_patch, f2p);
    return {
      instance_id: inst.instance_id,
      mode: "standalone",
      resolved: testRes.ok,
      totalElapsedMs: res.elapsedMs,
      agyOutputTokens: u.output_tokens || 0,
      agyCumulativeTokens: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0),
      diffStat,
      testOutputTail: testRes.output.slice(-300),
    };
  } finally {
    removeWorktree(wt);
  }
}

async function evalBridge(inst) {
  const f2p = JSON.parse(inst.FAIL_TO_PASS);
  const wt = createWorktree(inst.base_commit, `br-${inst.instance_id}`);
  try {
    // Stage 1: Zero-AGY-token local retrieval (16KB focused MCP budget — fits Windows argv safely) + External Planner
    const retrieved = localRetrieveContext(wt, inst.problem_statement, 16000);
    const plannerPrompt = `You are the external Planner (Gemini subscription) with NO direct file edit tools.
Based ONLY on the issue and the retrieved code snippets below, diagnose the root cause and write a concise, exact patch specification (exact file path, function name, exact before/after logic, edge cases) for the local AGY executor to apply.

ISSUE:
${inst.problem_statement.slice(0, 3500)}

RETRIEVED CONTEXT (16KB MCP BUDGET):
${retrieved.text}`;

    const planRes = await runAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "plan", "--effort", "high", `--print=${plannerPrompt}`],
      wt,
      240000
    );
    const spec = (parseAgyJson(planRes.stdout)?.response || "").trim();

    // Stage 2: Local AGY Executor applies the Planner's spec
    const execPrompt = `Apply this patch specification to the repository and verify the fix with ${PYTHON_BIN} -m pytest on the relevant unit test file. Keep the patch minimal and accurate.\n\nSPECIFICATION:\n${spec.slice(0, 18000)}`;
    const execRes = await runAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "auto", "--effort", "high", `--print=${execPrompt}`],
      wt,
      240000
    );
    const u = parseAgyJson(execRes.stdout)?.usage || {};
    for (const tf of extractTestFilesFromPatch(inst.test_patch)) {
      runSync("git", ["checkout", "--", tf], wt, 15000);
    }
    const diffStat = runSync("git", ["diff", "--stat"], wt, 15000).stdout.trim();
    const testRes = runOfficialTests(wt, inst.test_patch, f2p);

    return {
      instance_id: inst.instance_id,
      mode: "bridge_e2e",
      resolved: testRes.ok,
      retrievedFiles: retrieved.files,
      packMs: retrieved.elapsedMs,
      plannerMs: planRes.elapsedMs,
      executorMs: execRes.elapsedMs,
      totalElapsedMs: retrieved.elapsedMs + planRes.elapsedMs + execRes.elapsedMs,
      agyOutputTokens: u.output_tokens || 0,
      agyCumulativeTokens: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0),
      diffStat,
      testOutputTail: testRes.output.slice(-300),
    };
  } finally {
    removeWorktree(wt);
  }
}

console.log("[swebench] Launching 6 parallel SWE-bench Lite evaluations (3 SymPy issues x standalone/bridge)...");
const results = await Promise.all(
  instances.flatMap((inst) => [
    evalStandalone(inst).then((r) => {
      console.log(`[done] ${r.instance_id} (standalone): resolved=${r.resolved} | ${(r.totalElapsedMs / 1000).toFixed(1)}s | agyOut=${r.agyOutputTokens} | agyCum=${r.agyCumulativeTokens}`);
      return r;
    }),
    evalBridge(inst).then((r) => {
      console.log(`[done] ${r.instance_id} (bridge_e2e): resolved=${r.resolved} | ${(r.totalElapsedMs / 1000).toFixed(1)}s (plan=${(r.plannerMs / 1000).toFixed(1)}s + exec=${(r.executorMs / 1000).toFixed(1)}s) | agyOut=${r.agyOutputTokens} | agyCum=${r.agyCumulativeTokens}`);
      return r;
    }),
  ])
);

const st = results.filter((r) => r.mode === "standalone");
const br = results.filter((r) => r.mode === "bridge_e2e");
const sum = (arr, k) => arr.reduce((a, x) => a + (x[k] || 0), 0);

const summary = {
  benchmark: "princeton-nlp/SWE-bench_Lite (3 official SymPy issues, >1,500 files)",
  standalone: {
    resolved: st.filter((r) => r.resolved).length,
    total: st.length,
    totalElapsedSec: Number((sum(st, "totalElapsedMs") / 1000).toFixed(1)),
    agyOutputTokens: sum(st, "agyOutputTokens"),
    agyCumulativeTokens: sum(st, "agyCumulativeTokens"),
  },
  bridge_e2e: {
    resolved: br.filter((r) => r.resolved).length,
    total: br.length,
    plannerElapsedSec: Number((sum(br, "plannerMs") / 1000).toFixed(1)),
    executorElapsedSec: Number((sum(br, "executorMs") / 1000).toFixed(1)),
    totalElapsedSec: Number((sum(br, "totalElapsedMs") / 1000).toFixed(1)),
    agyOutputTokens: sum(br, "agyOutputTokens"),
    agyCumulativeTokens: sum(br, "agyCumulativeTokens"),
  },
  deltas: {
    agyOutputPct: Number((((sum(br, "agyOutputTokens") - sum(st, "agyOutputTokens")) / sum(st, "agyOutputTokens")) * 100).toFixed(1)),
    agyCumulativePct: Number((((sum(br, "agyCumulativeTokens") - sum(st, "agyCumulativeTokens")) / sum(st, "agyCumulativeTokens")) * 100).toFixed(1)),
    e2eTimePct: Number((((sum(br, "totalElapsedMs") - sum(st, "totalElapsedMs")) / sum(st, "totalElapsedMs")) * 100).toFixed(1)),
  },
  results,
};

fs.writeFileSync(OUT_JSON, JSON.stringify(summary, null, 2), "utf8");
console.log("\n=== OFFICIAL SWE-BENCH LITE SUMMARY ===");
console.log(JSON.stringify(summary.deltas, null, 2));
console.log("Standalone:", summary.standalone);
console.log("Bridge E2E:", summary.bridge_e2e);
