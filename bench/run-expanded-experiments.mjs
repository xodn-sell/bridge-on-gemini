import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectAgyBinary } from "../src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TASKS_ROOT = path.join(__dirname, "tasks");
const RUNS_ROOT = path.join(__dirname, ".runs-exp");
const OUT_JSON = path.join(__dirname, "expanded-results.json");
const AGY_BIN = detectAgyBinary();

const PRIOR_5_TASKS = [
  { mode: "standalone", effort: "high", taskId: "bugfix_pricing", label: "가격·쿠폰 버그 수정", passed: 8, total: 8, totalElapsedMs: 146100, agyOutputTokens: 4142, agyCumulativeTokens: 100115 },
  { mode: "bridge_e2e", effort: "high", taskId: "bugfix_pricing", label: "가격·쿠폰 버그 수정", passed: 8, total: 8, packMs: 2, plannerMs: 38900, executorMs: 89200, totalElapsedMs: 128100, agyOutputTokens: 2752, agyCumulativeTokens: 78555 },
  { mode: "standalone", effort: "high", taskId: "lru_ttl_cache", label: "TTL-LRU 캐시 구현", passed: 10, total: 10, totalElapsedMs: 186600, agyOutputTokens: 10271, agyCumulativeTokens: 172291 },
  { mode: "bridge_e2e", effort: "high", taskId: "lru_ttl_cache", label: "TTL-LRU 캐시 구현", passed: 10, total: 10, packMs: 2, plannerMs: 67700, executorMs: 82800, totalElapsedMs: 150500, agyOutputTokens: 3164, agyCumulativeTokens: 71115 },
  { mode: "standalone", effort: "high", taskId: "multifile_logs", label: "3파일 로그 분석기", passed: 9, total: 9, totalElapsedMs: 176900, agyOutputTokens: 4790, agyCumulativeTokens: 108335 },
  { mode: "bridge_e2e", effort: "high", taskId: "multifile_logs", label: "3파일 로그 분석기", passed: 9, total: 9, packMs: 2, plannerMs: 45100, executorMs: 84400, totalElapsedMs: 129500, agyOutputTokens: 2938, agyCumulativeTokens: 108517 },
  { mode: "standalone", effort: "high", taskId: "cron_expr_parser", label: "5필드 Cron 파서", passed: 10, total: 10, totalElapsedMs: 140177, agyOutputTokens: 9465, agyCumulativeTokens: 99371 },
  { mode: "bridge_e2e", effort: "high", taskId: "cron_expr_parser", label: "5필드 Cron 파서", passed: 10, total: 10, packMs: 3, plannerMs: 68361, executorMs: 143748, totalElapsedMs: 212112, agyOutputTokens: 3735, agyCumulativeTokens: 129784 },
  { mode: "standalone", effort: "high", taskId: "mini_state_store", label: "2파일 상태 스토어", passed: 10, total: 10, totalElapsedMs: 146000, agyOutputTokens: 7633, agyCumulativeTokens: 117510 },
  { mode: "bridge_e2e", effort: "high", taskId: "mini_state_store", label: "2파일 상태 스토어", passed: 10, total: 10, packMs: 2, plannerMs: 71800, executorMs: 87100, totalElapsedMs: 159000, agyOutputTokens: 3438, agyCumulativeTokens: 88309 },
];

const NEW_TASKS = [
  {
    id: "async_retry_queue",
    label: "비동기 재시도 큐",
    runLowAblation: false,
    prompt: `Inspect queue.mjs in the current working directory and implement AsyncTaskQueue({ concurrency = 2, retries = 0, retryDelayMs = 10 }):
- Throw RangeError if concurrency <= 0 or not a positive integer.
- add(taskFn, { retries, signal } = {}): returns Promise resolving/rejecting with taskFn() result.
- Respect max concurrency and FIFO start order.
- Retry failing task up to task-level retries (or queue default retries), waiting retryDelayMs between attempts.
- If AbortSignal is already aborted when added, or aborted while waiting in queue before starting, reject immediately without executing taskFn.
- stats(): return { completed, failed, active, pending }.
Verify with node, then reply DONE.`,
  },
  {
    id: "mini_sql_engine",
    label: "미니 SQL 쿼리 엔진",
    runLowAblation: true,
    prompt: `Inspect engine.mjs in the current working directory and implement runQuery(rows, queryString):
- Supports: SELECT <cols|*|aggregates> [WHERE <conditions>] [ORDER BY <col> [ASC|DESC]] [LIMIT n] [OFFSET n]
- Columns: "*" returns shallow copies of full row objects; comma-separated column names project only those fields.
- Aggregates: COUNT(*), SUM(col), AVG(col) (can combine e.g. "SELECT SUM(salary), AVG(salary) ..."). Return a single-element array with exact uppercase aggregate expression keys (e.g. { "COUNT(*)": 2 }). For empty match on COUNT(*), return [{ "COUNT(*)": 0 }].
- WHERE: supports =, !=, >, <, >=, <= with single-quoted strings, numbers, and boolean literals (true/false), combined with AND and OR (AND binds tighter than OR).
- ORDER BY: numeric or string comparison, ASC (default) or DESC.
- LIMIT and OFFSET applied after sorting.
Verify with node, then reply DONE.`,
  },
  {
    id: "multifolder_shop",
    label: "8파일 멀티폴더 커머스",
    runLowAblation: true,
    prompt: `Inspect the entire multi-folder codebase under src/ (models, services, utils, index.mjs) and fix all cross-file bugs:
1) src/utils/currency.mjs: fix toCents(amount) so floating-point amounts round accurately to nearest cent (e.g., 19.99 -> 1999, 1.005 -> 101; avoid Math.floor truncation drift).
2) src/services/discount.mjs: validate negative coupon values (throw RangeError if coupon.value < 0) and cap total combined discount (VIP 10% + percent/fixed coupon) at maximum 50% of subtotalCents (and never negative).
3) src/services/checkout.mjs: make checkout atomic with respect to inventory — validate coupon/discount BEFORE or roll back ALL reserved items cleanly if any SKU fails stock check (including duplicate SKUs in cart) or if coupon validation throws.
Verify all 3 fixes together with node, then reply DONE.`,
  },
];

function copyRecursiveWithoutVerify(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "verify.mjs") continue;
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyRecursiveWithoutVerify(s, d);
    else fs.copyFileSync(s, d);
  }
}

function packRecursiveContext(rootDir) {
  const t0 = Date.now();
  const files = [];
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "verify.mjs") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else files.push(full);
    }
  }
  walk(rootDir);
  files.sort();
  let text = `Files (${files.length}): ${files.map((f) => path.relative(rootDir, f).replace(/\\/g, "/")).join(", ")}\n`;
  for (const f of files) {
    const rel = path.relative(rootDir, f).replace(/\\/g, "/");
    const numbered = fs.readFileSync(f, "utf8").split(/\r?\n/).map((l, i) => `${i + 1}: ${l}`).join("\n");
    text += `\n--- FILE: ${rel} ---\n${numbered}\n`;
  }
  return { text, elapsedMs: Date.now() - t0 };
}

function runProcAsync(bin, args, cwd, timeoutMs = 240000) {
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

async function verifyWorkspace(taskDir, runDir) {
  fs.copyFileSync(path.join(taskDir, "verify.mjs"), path.join(runDir, "verify.mjs"));
  const res = await runProcAsync("node", ["verify.mjs"], runDir, 20000);
  try { return JSON.parse(res.stdout.trim()); } catch {
    return { passed: 0, total: 10, failures: [res.stderr || res.stdout || "verify error"] };
  }
}

async function runStandalone(task) {
  const taskDir = path.join(TASKS_ROOT, task.id);
  const runDir = fs.mkdtempSync(path.join(RUNS_ROOT, `${task.id}-standalone-`));
  try {
    copyRecursiveWithoutVerify(taskDir, runDir);
    const res = await runProcAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "auto", "--effort", "high", `--print=${task.prompt}`],
      runDir
    );
    const u = parseAgyJson(res.stdout)?.usage || {};
    const v = await verifyWorkspace(taskDir, runDir);
    return {
      mode: "standalone",
      effort: "high",
      taskId: task.id,
      label: task.label,
      passed: v.passed,
      total: v.total,
      failures: v.failures,
      totalElapsedMs: res.elapsedMs,
      agyOutputTokens: u.output_tokens || 0,
      agyCumulativeTokens: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0),
    };
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

async function runBridgeE2E(task, execEffort = "high") {
  const taskDir = path.join(TASKS_ROOT, task.id);
  const runDir = fs.mkdtempSync(path.join(RUNS_ROOT, `${task.id}-bridge-${execEffort}-`));
  try {
    copyRecursiveWithoutVerify(taskDir, runDir);
    const packed = packRecursiveContext(runDir);
    const plannerPrompt = `You are the external Planner (running on Gemini subscription). Do NOT call any tools or edit files.
Read the packed code below and output ONLY a concise, concrete implementation patch specification (exact file paths, exact logic, edge cases) that a local executor can apply directly in one shot without extra exploration.

TASK:
${task.prompt}

PACKED CONTEXT:
${packed.text}`;

    const planRes = await runProcAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "plan", "--effort", "high", `--print=${plannerPrompt}`],
      runDir
    );
    const specText = (parseAgyJson(planRes.stdout)?.response || "").trim();

    const execPrompt = `Apply this exact specification directly to the files in the current working directory. Do not explore unrelated folders. Edit the files cleanly and reply DONE.\n\nSPECIFICATION:\n${specText}`;
    const execRes = await runProcAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "auto", "--effort", execEffort, `--print=${execPrompt}`],
      runDir
    );
    const u = parseAgyJson(execRes.stdout)?.usage || {};
    const v = await verifyWorkspace(taskDir, runDir);

    return {
      mode: execEffort === "low" ? "bridge_e2e_low" : "bridge_e2e",
      effort: execEffort,
      taskId: task.id,
      label: task.label,
      passed: v.passed,
      total: v.total,
      failures: v.failures,
      packMs: packed.elapsedMs,
      plannerMs: planRes.elapsedMs,
      executorMs: execRes.elapsedMs,
      totalElapsedMs: packed.elapsedMs + planRes.elapsedMs + execRes.elapsedMs,
      agyOutputTokens: u.output_tokens || 0,
      agyCumulativeTokens: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0),
    };
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

fs.rmSync(RUNS_ROOT, { recursive: true, force: true });
fs.mkdirSync(RUNS_ROOT, { recursive: true });

console.log("[expanded-e2e] Launching 8 parallel runs (3 tasks x standalone/bridge-high + 2 hard tasks x bridge-low)...");
const promises = [];
for (const t of NEW_TASKS) {
  promises.push(
    runStandalone(t).then((r) => {
      console.log(`[done] ${r.taskId} (standalone-high): ${r.passed}/${r.total} | ${(r.totalElapsedMs / 1000).toFixed(1)}s | agyOut=${r.agyOutputTokens} | agyCum=${r.agyCumulativeTokens}`);
      return r;
    })
  );
  promises.push(
    runBridgeE2E(t, "high").then((r) => {
      console.log(`[done] ${r.taskId} (bridge-high): ${r.passed}/${r.total} | ${(r.totalElapsedMs / 1000).toFixed(1)}s (plan=${(r.plannerMs / 1000).toFixed(1)}s + exec=${(r.executorMs / 1000).toFixed(1)}s) | agyOut=${r.agyOutputTokens} | agyCum=${r.agyCumulativeTokens}`);
      return r;
    })
  );
  if (t.runLowAblation) {
    promises.push(
      runBridgeE2E(t, "low").then((r) => {
        console.log(`[done] ${r.taskId} (bridge-low): ${r.passed}/${r.total} | ${(r.totalElapsedMs / 1000).toFixed(1)}s (plan=${(r.plannerMs / 1000).toFixed(1)}s + exec=${(r.executorMs / 1000).toFixed(1)}s) | agyOut=${r.agyOutputTokens} | agyCum=${r.agyCumulativeTokens}`);
        return r;
      })
    );
  }
}

const newRuns = await Promise.all(promises);
const all8 = [...PRIOR_5_TASKS, ...newRuns.filter((r) => r.mode !== "bridge_e2e_low")];
const lowAblation = newRuns.filter((r) => r.mode === "bridge_e2e_low");

const st = all8.filter((r) => r.mode === "standalone");
const br = all8.filter((r) => r.mode === "bridge_e2e");
const sum = (arr, k) => arr.reduce((a, x) => a + (x[k] || 0), 0);

const report = {
  tasks: 8,
  totalAssertions: sum(st, "total"),
  standalone: {
    passed: sum(st, "passed"),
    total: sum(st, "total"),
    totalElapsedSec: Number((sum(st, "totalElapsedMs") / 1000).toFixed(1)),
    agyOutputTokens: sum(st, "agyOutputTokens"),
    agyCumulativeTokens: sum(st, "agyCumulativeTokens"),
  },
  bridge_e2e: {
    passed: sum(br, "passed"),
    total: sum(br, "total"),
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
  runs: all8,
  lowAblation,
};

fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2), "utf8");
fs.rmSync(RUNS_ROOT, { recursive: true, force: true });
console.log("\n=== FULL 8-TASK (77 TESTS) HONEST E2E SUMMARY ===");
console.log(JSON.stringify(report.deltas, null, 2));
console.log("Standalone:", report.standalone);
console.log("Bridge E2E:", report.bridge_e2e);
console.log("Low Effort Ablation:", lowAblation.map((r) => ({ id: r.taskId, pass: `${r.passed}/${r.total}`, agyOut: r.agyOutputTokens, agyCum: r.agyCumulativeTokens, sec: Number((r.totalElapsedMs / 1000).toFixed(1)) })));
