import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectAgyBinary } from "../src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_ROOT = path.join(__dirname, ".swebench-cache");
const WORK_ROOT = path.join(__dirname, ".swebench-runs-100");
const OUT_JSON = path.join(__dirname, "swebench-100file-results.json");
const AGY_BIN = detectAgyBinary();

const DEFAULT_PY = process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
const FLASK_VENV_PY = path.join(
  CACHE_ROOT,
  "flask-venv",
  process.platform === "win32" ? "Scripts" : "bin",
  process.platform === "win32" ? "python.exe" : "python"
);

const TARGETS = [
  { id: "pallets__flask-4045", repo: "pallets/flask", cacheName: "flask-full", srcSubdir: "src", py: fs.existsSync(FLASK_VENV_PY) ? FLASK_VENV_PY : DEFAULT_PY },
  { id: "pallets__flask-4992", repo: "pallets/flask", cacheName: "flask-full", srcSubdir: "src", py: fs.existsSync(FLASK_VENV_PY) ? FLASK_VENV_PY : DEFAULT_PY },
  { id: "pallets__flask-5063", repo: "pallets/flask", cacheName: "flask-full", srcSubdir: "src", py: fs.existsSync(FLASK_VENV_PY) ? FLASK_VENV_PY : DEFAULT_PY },
  { id: "mwaskom__seaborn-3010", repo: "mwaskom/seaborn", cacheName: "seaborn-full", srcSubdir: "", py: DEFAULT_PY },
  { id: "mwaskom__seaborn-3190", repo: "mwaskom/seaborn", cacheName: "seaborn-full", srcSubdir: "", py: DEFAULT_PY },
  { id: "mwaskom__seaborn-3407", repo: "mwaskom/seaborn", cacheName: "seaborn-full", srcSubdir: "", py: DEFAULT_PY },
];

function runSync(bin, args, cwd, env = process.env, timeoutMs = 120000) {
  return spawnSync(bin, args, { cwd, env, encoding: "utf8", timeout: timeoutMs, windowsHide: true });
}

function runAsync(bin, args, cwd, env = process.env, timeoutMs = 360000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(bin, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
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
  const idx = stdout.lastIndexOf('{"conversation_id"');
  if (idx === -1) return null;
  try {
    return JSON.parse(stdout.slice(idx));
  } catch {
    return null;
  }
}

function extractTestFilesFromPatch(patchText) {
  const files = new Set();
  for (const m of patchText.matchAll(/^diff --git a\/([^\s]+) b\/([^\s]+)/gm)) {
    files.add(m[2]);
  }
  return [...files];
}

function localRetrieveContext(repoDir, repoLabel, pyCount, problemStatement, maxChars = 16000) {
  const t0 = Date.now();
  const symbols = new Set();
  for (const m of problemStatement.matchAll(/`([A-Za-z_][A-Za-z0-9_./:-]{2,60})`/g)) {
    symbols.add(m[1].replace(/^.*\./, ""));
  }
  for (const m of problemStatement.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{4,35})\b/g)) {
    const w = m[1];
    if (/^(the|that|this|with|from|should|would|could|where|which|about|issue|error|after|before|value|return|using|python|flask|seaborn|tests?)$/i.test(w)) continue;
    symbols.add(w);
  }
  const ranked = [...symbols].slice(0, 14);
  const fileScores = new Map();
  for (const sym of ranked) {
    const r = runSync("git", ["grep", "-l", "-F", sym, "--", "*.py"], repoDir, process.env, 15000);
    if (r.status === 0 && r.stdout) {
      for (const rel of r.stdout.trim().split(/\r?\n/)) {
        if (!rel || rel.startsWith("tests/") || rel.includes("/tests/") || rel.startsWith("docs/")) continue;
        fileScores.set(rel, (fileScores.get(rel) || 0) + 1);
      }
    }
  }
  const topFiles = [...fileScores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([f]) => f);

  let out = `Repository: ${repoLabel} (~${pyCount} Python files)\nCandidate keywords: ${ranked.join(", ")}\nTop retrieved source files: ${topFiles.join(", ")}\n`;
  for (const rel of topFiles) {
    if (out.length >= maxChars) break;
    const full = path.join(repoDir, rel);
    if (!fs.existsSync(full)) continue;
    const raw = fs.readFileSync(full, "utf8");
    const lines = raw.split(/\r?\n/);
    let snippet;
    if (raw.length <= 7500) {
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
      const sorted = [...picked].sort((a, b) => a - b).slice(0, 200);
      snippet = sorted.map((i) => `${i + 1}: ${lines[i]}`).join("\n");
    }
    const block = `\n--- FILE: ${rel} ---\n${snippet}\n`;
    if (out.length + block.length > maxChars) {
      out += block.slice(0, maxChars - out.length) + "\n... [truncated at 16KB budget]";
      break;
    }
    out += block;
  }
  return { text: out, files: topFiles, elapsedMs: Date.now() - t0 };
}

function makeWorkCopy(cacheDir, commit, dirName) {
  const dest = path.join(WORK_ROOT, dirName);
  fs.rmSync(dest, { recursive: true, force: true });
  const cl = runSync("git", ["clone", "--quiet", cacheDir, dest], __dirname, process.env, 120000);
  if (cl.status !== 0) throw new Error(`clone failed: ${cl.stderr}`);
  const co = runSync("git", ["checkout", "-f", "--quiet", commit], dest, process.env, 60000);
  if (co.status !== 0) throw new Error(`checkout failed: ${co.stderr}`);
  runSync("git", ["clean", "-fd", "--quiet"], dest, process.env, 30000);
  return dest;
}

function runOfficialPytest(repoDir, target, testPatch, failToPassList) {
  const patchFile = path.join(repoDir, ".swebench_test.patch");
  fs.writeFileSync(patchFile, testPatch, "utf8");
  const apply = runSync("git", ["apply", "--whitespace=nowarn", patchFile], repoDir, process.env, 30000);
  fs.unlinkSync(patchFile);
  if (apply.status !== 0) {
    return { ok: false, error: "test_patch apply failed: " + apply.stderr.slice(0, 300), output: "" };
  }
  const pyPath = target.srcSubdir ? path.join(repoDir, target.srcSubdir) : repoDir;
  const env = { ...process.env, PYTHONPATH: pyPath };
  const args = ["-m", "pytest", "-q", "--tb=short", ...failToPassList];
  const res = runSync(target.py, args, repoDir, env, 120000);
  return {
    ok: res.status === 0,
    exitCode: res.status,
    output: (res.stdout + "\n" + res.stderr).slice(-600),
  };
}

// 1. Fetch official SWE-bench Lite records
console.log("[100-file] Fetching official princeton-nlp/SWE-bench_Lite records...");
const targetIds = new Set(TARGETS.map((t) => t.id));
const rows = [];
for (const off of [100, 200]) {
  const resp = await fetch(`https://datasets-server.huggingface.co/rows?dataset=princeton-nlp%2FSWE-bench_Lite&config=default&split=test&offset=${off}&length=100`);
  const data = await resp.json();
  for (const r of data.rows) {
    if (targetIds.has(r.row.instance_id)) rows.push(r.row);
  }
}

fs.mkdirSync(CACHE_ROOT, { recursive: true });
fs.mkdirSync(WORK_ROOT, { recursive: true });

// 2. Ensure full clones & pre-verify base fails and gold passes
const verified = [];
for (const t of TARGETS) {
  const inst = rows.find((r) => r.instance_id === t.id);
  if (!inst) continue;
  const cacheDir = path.join(CACHE_ROOT, t.cacheName);
  if (!fs.existsSync(path.join(cacheDir, ".git"))) {
    console.log(`[100-file] Cloning ${t.repo}...`);
    const cl = runSync("git", ["clone", "--quiet", `https://github.com/${t.repo}.git`, cacheDir], __dirname, process.env, 180000);
    if (cl.status !== 0) throw new Error(`git clone ${t.repo} failed: ${cl.stderr}`);
  }
  const f2p = JSON.parse(inst.FAIL_TO_PASS);
  const preDir = makeWorkCopy(cacheDir, inst.base_commit, `pre-${t.id}`);
  const pyCount = runSync("git", ["ls-files", "*.py"], preDir).stdout.trim().split(/\r?\n/).filter(Boolean).length;
  const baseRes = runOfficialPytest(preDir, t, inst.test_patch, f2p);
  // Apply gold patch
  const goldFile = path.join(preDir, ".gold.patch");
  fs.writeFileSync(goldFile, inst.patch, "utf8");
  runSync("git", ["apply", "--whitespace=nowarn", goldFile], preDir);
  fs.unlinkSync(goldFile);
  const pyPath = t.srcSubdir ? path.join(preDir, t.srcSubdir) : preDir;
  const goldRun = runSync(t.py, ["-m", "pytest", "-q", "--tb=short", ...f2p], preDir, { ...process.env, PYTHONPATH: pyPath }, 120000);
  fs.rmSync(preDir, { recursive: true, force: true });
  const okPre = !baseRes.ok && goldRun.status === 0;
  console.log(`[precheck] ${t.id} | py=${pyCount} | base_fail=${!baseRes.ok} | gold_pass=${goldRun.status === 0} => ${okPre ? "VERIFIED" : "SKIP"}`);
  if (okPre) verified.push({ target: t, inst, pyCount, f2p, cacheDir });
}

if (verified.length === 0) throw new Error("No verified ~100-file SWE-bench instances!");

// 3. Head-to-head evaluators
async function evalStandalone(item) {
  const { target, inst, pyCount, f2p, cacheDir } = item;
  const dir = makeWorkCopy(cacheDir, inst.base_commit, `st-${target.id}`);
  const pyPath = target.srcSubdir ? path.join(dir, target.srcSubdir) : dir;
  const env = { ...process.env, PYTHONPATH: pyPath };
  try {
    const prompt = `Fix the following real ${target.repo} issue directly in this repository (~${pyCount} Python files). Keep the fix minimal and verify using: ${target.py} -m pytest\n\nISSUE:\n${inst.problem_statement.slice(0, 4000)}`;
    const res = await runAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "auto", "--effort", "high", `--print=${prompt}`],
      dir,
      env,
      300000
    );
    const u = parseAgyJson(res.stdout)?.usage || {};
    for (const tf of extractTestFilesFromPatch(inst.test_patch)) {
      runSync("git", ["checkout", "--", tf], dir, env, 15000);
    }
    const diffStat = runSync("git", ["diff", "--stat"], dir, env, 15000).stdout.trim();
    const testRes = runOfficialPytest(dir, target, inst.test_patch, f2p);
    return {
      instance_id: target.id,
      repo: target.repo,
      pyCount,
      mode: "standalone",
      resolved: testRes.ok,
      timedOut: res.elapsedMs >= 295000 && !u.output_tokens,
      totalElapsedMs: res.elapsedMs,
      agyOutputTokens: u.output_tokens || 0,
      agyCumulativeTokens: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0),
      diffStat,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function evalBridge(item) {
  const { target, inst, pyCount, f2p, cacheDir } = item;
  const dir = makeWorkCopy(cacheDir, inst.base_commit, `br-${target.id}`);
  const pyPath = target.srcSubdir ? path.join(dir, target.srcSubdir) : dir;
  const env = { ...process.env, PYTHONPATH: pyPath };
  try {
    const retrieved = localRetrieveContext(dir, target.repo, pyCount, inst.problem_statement, 16000);
    const plannerPrompt = `You are the external Planner (Gemini Chat) with NO direct file edit tools.
Based ONLY on the issue and the retrieved code snippets below, diagnose the root cause and write a concise, exact patch specification (exact file path, function/method name, exact before/after logic, edge cases) for Antigravity to apply.

ISSUE:
${inst.problem_statement.slice(0, 3500)}

RETRIEVED CONTEXT (16KB MCP BUDGET):
${retrieved.text}`;

    const planRes = await runAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "plan", "--effort", "high", `--print=${plannerPrompt}`],
      dir,
      env,
      180000
    );
    const spec = (parseAgyJson(planRes.stdout)?.response || "").trim();

    const execPrompt = `Apply this patch specification to the repository and verify the fix with ${target.py} -m pytest on the relevant test file. Keep the patch minimal and accurate.\n\nSPECIFICATION:\n${spec.slice(0, 16000)}`;
    const execRes = await runAsync(
      AGY_BIN,
      ["--output-format", "json", "--disable-slash-commands", "--mode", "auto", "--effort", "high", `--print=${execPrompt}`],
      dir,
      env,
      240000
    );
    const u = parseAgyJson(execRes.stdout)?.usage || {};
    for (const tf of extractTestFilesFromPatch(inst.test_patch)) {
      runSync("git", ["checkout", "--", tf], dir, env, 15000);
    }
    const diffStat = runSync("git", ["diff", "--stat"], dir, env, 15000).stdout.trim();
    const testRes = runOfficialPytest(dir, target, inst.test_patch, f2p);
    return {
      instance_id: target.id,
      repo: target.repo,
      pyCount,
      mode: "bridge",
      resolved: testRes.ok,
      retrieveMs: retrieved.elapsedMs,
      plannerMs: planRes.elapsedMs,
      execMs: execRes.elapsedMs,
      totalElapsedMs: retrieved.elapsedMs + planRes.elapsedMs + execRes.elapsedMs,
      agyOutputTokens: u.output_tokens || 0,
      agyCumulativeTokens: (u.input_tokens || 0) + (u.cache_read_tokens || 0) + (u.output_tokens || 0),
      retrievedFiles: retrieved.files,
      diffStat,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Run with concurrency = 4 so all 12 runs finish cleanly in ~4-6 minutes
const jobs = [];
for (const item of verified) {
  jobs.push({ label: `st:${item.target.id}`, fn: () => evalStandalone(item) });
  jobs.push({ label: `br:${item.target.id}`, fn: () => evalBridge(item) });
}

console.log(`[100-file] Running ${jobs.length} head-to-head evaluations (concurrency=4)...`);
const results = [];
let idx = 0;
async function worker() {
  while (idx < jobs.length) {
    const job = jobs[idx++];
    console.log(`[start] ${job.label}`);
    const r = await job.fn();
    results.push(r);
    console.log(`[done]  ${job.label} => resolved=${r.resolved} | out=${r.agyOutputTokens} | cum=${r.agyCumulativeTokens} | total=${(r.totalElapsedMs / 1000).toFixed(1)}s`);
  }
}
await Promise.all([worker(), worker(), worker(), worker()]);

const summary = verified.map(({ target, pyCount }) => {
  const st = results.find((r) => r.instance_id === target.id && r.mode === "standalone");
  const br = results.find((r) => r.instance_id === target.id && r.mode === "bridge");
  return { instance_id: target.id, repo: target.repo, pyCount, standalone: st, bridge: br };
});

fs.writeFileSync(OUT_JSON, JSON.stringify({ generatedAt: new Date().toISOString(), summary }, null, 2), "utf8");
console.log("\n=== ~100-FILE OFFICIAL SWE-BENCH LITE SUMMARY ===");
for (const s of summary) {
  const st = s.standalone;
  const br = s.bridge;
  const outDiff = st.agyOutputTokens ? (((br.agyOutputTokens - st.agyOutputTokens) / st.agyOutputTokens) * 100).toFixed(1) + "%" : "n/a";
  const timeDiff = (((br.totalElapsedMs - st.totalElapsedMs) / st.totalElapsedMs) * 100).toFixed(1) + "%";
  console.log(
    `${s.instance_id} (${s.pyCount}py) | ST=${st.resolved ? "PASS" : "FAIL"} (${(st.totalElapsedMs / 1000).toFixed(1)}s, out=${st.agyOutputTokens}, cum=${st.agyCumulativeTokens})` +
    ` | BR=${br.resolved ? "PASS" : "FAIL"} (${(br.totalElapsedMs / 1000).toFixed(1)}s [p=${(br.plannerMs / 1000).toFixed(1)}s+e=${(br.execMs / 1000).toFixed(1)}s], out=${br.agyOutputTokens} [${outDiff}], cum=${br.agyCumulativeTokens}, time=${timeDiff})`
  );
}
fs.rmSync(WORK_ROOT, { recursive: true, force: true });
