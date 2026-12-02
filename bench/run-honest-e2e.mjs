import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectAgyBinary } from "../src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TASKS_ROOT = path.join(__dirname, "tasks");
const RUNS_ROOT = path.join(__dirname, ".runs-e2e");
const OUT_JSON = path.join(__dirname, "e2e-results.json");
const AGY_BIN = detectAgyBinary();

const TASKS = [
  {
    id: "bugfix_pricing",
    label: "가격·쿠폰 버그 수정",
    prompt: `Inspect pricing.mjs in the current working directory and fix all bugs directly in pricing.mjs.
Requirements for calculateOrderTotal(items, coupon):
1) Reject unknown coupon types (anything other than "percent" or "fixed") with TypeError.
2) Reject negative coupon values (< 0) with RangeError.
3) For "percent" coupons, clamp discount so total never goes below 0 (e.g. percent > 100 or subtotal 0).
4) For "fixed" coupons, clamp final total to at least 0 when fixed discount exceeds subtotal.
Keep exports intact, verify with node, then reply DONE.`,
  },
  {
    id: "lru_ttl_cache",
    label: "TTL-LRU 캐시 구현",
    prompt: `Inspect cache.mjs in the current working directory and implement TTLLRUCache(capacity, nowFn) directly in cache.mjs.
Requirements:
- Throw RangeError if capacity <= 0 or not a positive integer.
- O(1) Map-based LRU ordering.
- set(key, value, ttlMs = 0): ttlMs <= 0 means no expiration; otherwise expires when nowFn() >= createdAt + ttlMs. Updating existing key refreshes recency and TTL without evicting another key. When at capacity before inserting a new key, purge expired entries first; if still full, evict LRU entry.
- get(key): if missing or expired (delete expired), increment misses and return undefined; else refresh recency, increment hits, return value.
- has(key): return false (and delete) if expired; true if live.
- purgeExpired(): delete all expired entries and return count removed.
- stats(): return { hits, misses, size } where size is current live entry count.
Verify with node, then reply DONE.`,
  },
  {
    id: "multifile_logs",
    label: "3파일 로그 분석기",
    prompt: `Inspect parser.mjs, aggregator.mjs, and report.mjs in the current working directory, fix all bugs, and add errorRate reporting:
1) parser.mjs: skip lines whose timestamp is not a valid Date (Number.isNaN(Date.parse(timestamp))) or where latencyMs/status is NaN or negative.
2) aggregator.mjs: fix percentile(values, p) numeric ascending sort, count status >= 500 (including 500) as errors, and add errorRate to each route object: count === 0 ? 0 : Number((errors / count).toFixed(4)).
3) report.mjs: add top-level errorRate: totalRequests === 0 ? 0 : Number((totalErrors / totalRequests).toFixed(4)).
Verify with node, then reply DONE.`,
  },
  {
    id: "async_retry_queue",
    label: "비동기 재시도 큐",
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
    id: "cron_expr_parser",
    label: "5필드 Cron 파서",
    prompt: `Inspect cron.mjs in the current working directory and implement parseCron(expr) and matchesCron(expr, date):
- 5 whitespace-separated fields: minute (0-59), hour (0-23), dayOfMonth (1-31), month (1-12), dayOfWeek (0-6, also map 7 -> 0).
- Throw Error if field count !== 5. Throw RangeError for out-of-range values or invalid step (<= 0 or NaN) or invalid range (start > end).
- Support "*", "*/step", "a-b", "a-b/step", comma lists "a,b,c". Deduplicate and sort ascending.
- parseCron(expr) returns { minute, hour, dayOfMonth, month, dayOfWeek } arrays of numbers.
- matchesCron(expr, date) checks UTC components (getUTCMinutes, getUTCHours, getUTCDate, getUTCMonth()+1, getUTCDay()).
Verify with node, then reply DONE.`,
  },
  {
    id: "mini_state_store",
    label: "2파일 상태 스토어",
    prompt: `Inspect store.mjs and selector.mjs in the current working directory and implement/fix:
1) store.mjs createStore(initialState):
   - getState(), setState(partialOrFn), subscribe(fn) returning unsubscribe().
   - batch(fn): groups multiple setState calls inside fn into ONE listener notification (and ONE undo history snapshot) at the end; if no setState happened, do not notify.
   - undo(): restores previous state, notifies listeners, returns true (or false if empty).
   - redo(): restores undone state, notifies listeners, returns true (or false if empty); any new setState clears redo stack.
2) selector.mjs createSelector(inputSelectors, combiner):
   - Memoize derived result by shallow equality (===) of inputSelector outputs; only recompute combiner when at least one input selector output changes.
Verify with node, then reply DONE.`,
  },
];

function copyTaskWithoutVerify(taskDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of fs.readdirSync(taskDir)) {
    if (name === "verify.mjs") continue;
    fs.copyFileSync(path.join(taskDir, name), path.join(destDir, name));
  }
}

function packDirectoryContext(dir) {
  const t0 = Date.now();
  const files = fs.readdirSync(dir).filter((f) => f !== "verify.mjs").sort();
  let text = `Files in workspace: ${files.join(", ")}\n`;
  for (const f of files) {
    const content = fs.readFileSync(path.join(dir, f), "utf8");
    const numbered = content.split(/\r?\n/).map((l, i) => `${i + 1}: ${l}`).join("\n");
    text += `\n--- FILE: ${f} ---\n${numbered}\n`;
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
  try {
    return JSON.parse(res.stdout.trim());
  } catch {
    return { passed: 0, total: 10, failures: [res.stderr || res.stdout || "verify error"] };
  }
}

async function runStandalone(task) {
  const taskDir = path.join(TASKS_ROOT, task.id);
  const runDir = fs.mkdtempSync(path.join(RUNS_ROOT, `${task.id}-standalone-`));
  try {
    copyTaskWithoutVerify(taskDir, runDir);
    const res = await runProcAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "auto", "--effort", "high", `--print=${task.prompt}`],
      runDir
    );
    const parsed = parseAgyJson(res.stdout);
    const u = parsed?.usage || {};
    const v = await verifyWorkspace(taskDir, runDir);
    return {
      mode: "standalone",
      taskId: task.id,
      label: task.label,
      passed: v.passed,
      total: v.total,
      failures: v.failures,
      totalElapsedMs: res.elapsedMs,
      agyInputTokens: u.input_tokens || 0,
      agyOutputTokens: u.output_tokens || 0,
      agyThinkingTokens: u.thinking_tokens || 0,
      agyCacheReadTokens: u.cache_read_tokens || 0,
      agyTotalTokens: u.total_tokens || 0,
      agyCumulativeTokens: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0),
    };
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

async function runBridgeE2E(task) {
  const taskDir = path.join(TASKS_ROOT, task.id);
  const runDir = fs.mkdtempSync(path.join(RUNS_ROOT, `${task.id}-bridge-`));
  try {
    copyTaskWithoutVerify(taskDir, runDir);

    // Stage 1: pack_context (local 0-token read) + External Planner reasoning (measures REAL planner latency!)
    const packed = packDirectoryContext(runDir);
    const plannerPrompt = `You are the external Planner (running on Gemini subscription). Do NOT call any tools or edit files.
Read the packed code below and output ONLY a concise, concrete implementation patch specification (exact file names, full function/class logic, edge cases) that a local executor can apply directly in one shot without extra exploration.

TASK:
${task.prompt}

PACKED CONTEXT:
${packed.text}`;

    const planRes = await runProcAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "plan", "--effort", "high", `--print=${plannerPrompt}`],
      runDir
    );
    const planParsed = parseAgyJson(planRes.stdout);
    const specText = (planParsed?.response || "").trim();

    // Stage 2: Local AGY Executor (consumes AGY quota, applies the real Planner's spec)
    const execPrompt = `Apply this exact specification directly to the files in the current working directory. Do not explore unrelated folders. Edit the files cleanly and reply DONE.\n\nSPECIFICATION:\n${specText}`;
    const execRes = await runProcAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "auto", "--effort", "high", `--print=${execPrompt}`],
      runDir
    );
    const execParsed = parseAgyJson(execRes.stdout);
    const u = execParsed?.usage || {};
    const v = await verifyWorkspace(taskDir, runDir);

    return {
      mode: "bridge_e2e",
      taskId: task.id,
      label: task.label,
      passed: v.passed,
      total: v.total,
      failures: v.failures,
      packMs: packed.elapsedMs,
      plannerMs: planRes.elapsedMs,
      executorMs: execRes.elapsedMs,
      totalElapsedMs: packed.elapsedMs + planRes.elapsedMs + execRes.elapsedMs,
      agyInputTokens: u.input_tokens || 0,
      agyOutputTokens: u.output_tokens || 0,
      agyThinkingTokens: u.thinking_tokens || 0,
      agyCacheReadTokens: u.cache_read_tokens || 0,
      agyTotalTokens: u.total_tokens || 0,
      agyCumulativeTokens: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0),
    };
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

fs.rmSync(RUNS_ROOT, { recursive: true, force: true });
fs.mkdirSync(RUNS_ROOT, { recursive: true });

console.log(`[e2e-bench] Running ${TASKS.length} tasks x 2 modes (true E2E timing, concurrency=3)...`);
const jobs = [];
for (const t of TASKS) {
  jobs.push(() => runStandalone(t));
  jobs.push(() => runBridgeE2E(t));
}

const results = [];
let idx = 0;
async function worker() {
  while (idx < jobs.length) {
    const my = idx++;
    const r = await jobs[my]();
    results.push(r);
    console.log(
      `[done ${results.length}/${jobs.length}] ${r.taskId} (${r.mode}): ${r.passed}/${r.total} | totalTime=${(r.totalElapsedMs / 1000).toFixed(1)}s` +
        (r.mode === "bridge_e2e" ? ` (plan=${(r.plannerMs / 1000).toFixed(1)}s + exec=${(r.executorMs / 1000).toFixed(1)}s)` : "") +
        ` | agyCum=${r.agyCumulativeTokens} | agyOut=${r.agyOutputTokens}`
    );
  }
}

await Promise.all([worker(), worker(), worker()]);

const sum = (arr, k) => arr.reduce((a, x) => a + (x[k] || 0), 0);
const st = results.filter((r) => r.mode === "standalone");
const br = results.filter((r) => r.mode === "bridge_e2e");

const summary = {
  tasks: TASKS.length,
  totalAssertions: sum(st, "total"),
  standalone: {
    passed: sum(st, "passed"),
    total: sum(st, "total"),
    totalElapsedSec: Number((sum(st, "totalElapsedMs") / 1000).toFixed(1)),
    agyCumulativeTokens: sum(st, "agyCumulativeTokens"),
    agyTotalTokens: sum(st, "agyTotalTokens"),
    agyOutputTokens: sum(st, "agyOutputTokens"),
    agyThinkingTokens: sum(st, "agyThinkingTokens"),
  },
  bridge_e2e: {
    passed: sum(br, "passed"),
    total: sum(br, "total"),
    plannerElapsedSec: Number((sum(br, "plannerMs") / 1000).toFixed(1)),
    executorElapsedSec: Number((sum(br, "executorMs") / 1000).toFixed(1)),
    totalElapsedSec: Number((sum(br, "totalElapsedMs") / 1000).toFixed(1)),
    agyCumulativeTokens: sum(br, "agyCumulativeTokens"),
    agyTotalTokens: sum(br, "agyTotalTokens"),
    agyOutputTokens: sum(br, "agyOutputTokens"),
    agyThinkingTokens: sum(br, "agyThinkingTokens"),
  },
  deltas: {
    agyCumulativePct: Number((((sum(br, "agyCumulativeTokens") - sum(st, "agyCumulativeTokens")) / sum(st, "agyCumulativeTokens")) * 100).toFixed(1)),
    agyOutputPct: Number((((sum(br, "agyOutputTokens") - sum(st, "agyOutputTokens")) / sum(st, "agyOutputTokens")) * 100).toFixed(1)),
    agyTotalPct: Number((((sum(br, "agyTotalTokens") - sum(st, "agyTotalTokens")) / sum(st, "agyTotalTokens")) * 100).toFixed(1)),
    e2eTimePct: Number((((sum(br, "totalElapsedMs") - sum(st, "totalElapsedMs")) / sum(st, "totalElapsedMs")) * 100).toFixed(1)),
    e2eSpeedupRatio: Number((sum(st, "totalElapsedMs") / sum(br, "totalElapsedMs")).toFixed(2)),
    executorSpeedupRatio: Number((sum(st, "totalElapsedMs") / sum(br, "executorMs")).toFixed(2)),
  },
  perTask: TASKS.map((t) => ({
    id: t.id,
    label: t.label,
    standalone: st.find((x) => x.taskId === t.id),
    bridge_e2e: br.find((x) => x.taskId === t.id),
  })),
};

fs.writeFileSync(OUT_JSON, JSON.stringify(summary, null, 2), "utf8");
fs.rmSync(RUNS_ROOT, { recursive: true, force: true });
console.log("\n=== HONEST E2E SUMMARY ===\n" + JSON.stringify(summary.deltas, null, 2));
console.log("Standalone:", summary.standalone);
console.log("Bridge E2E:", summary.bridge_e2e);
