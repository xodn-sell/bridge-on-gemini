const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

function detectAgyBin() {
  if (process.env.AGY_PATH && fs.existsSync(process.env.AGY_PATH)) return process.env.AGY_PATH;
  const isWin = process.platform === "win32";
  const found = spawnSync(isWin ? "where" : "which", ["agy"], { encoding: "utf8", windowsHide: true });
  if (found.status === 0 && found.stdout) {
    const first = found.stdout.trim().split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  }
  if (isWin) {
    const local = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin", "agy.exe");
    if (fs.existsSync(local)) return local;
  }
  return isWin ? "agy.exe" : "agy";
}

const AGY_BIN = detectAgyBin();
const TASKS_ROOT = path.join(__dirname, "tasks");
const RUNS_ROOT = path.join(__dirname, ".runs");
const METRICS_FILE = path.join(__dirname, "results-metrics.jsonl");

function copyTaskWithoutVerify(taskDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of fs.readdirSync(taskDir)) {
    if (name === "verify.mjs") continue;
    fs.copyFileSync(path.join(taskDir, name), path.join(destDir, name));
  }
}

function parseAgyJson(stdout) {
  const trimmed = (stdout || "").trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const l of lines) {
      if (l.startsWith("{") && l.endsWith("}")) {
        try {
          return JSON.parse(l);
        } catch {}
      }
    }
    return null;
  }
}

class AgyBridgeBenchProvider {
  constructor(options) {
    this.config = options.config || {};
    this.mode = this.config.mode || "standalone"; // "standalone" | "bridge_split"
    this.effort = this.config.effort || "high"; // "low" | "medium" | "high"
    this.providerId = options.label || `${this.mode}-${this.effort}`;
  }

  id() {
    return this.providerId;
  }

  async callApi(_prompt, context) {
    const vars = context?.vars || {};
    const taskId = vars.taskId;
    const taskDir = path.join(TASKS_ROOT, taskId);
    fs.mkdirSync(RUNS_ROOT, { recursive: true });
    const safeTag = this.providerId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const runDir = fs.mkdtempSync(path.join(RUNS_ROOT, `${taskId}-${safeTag}-`));

    try {
      copyTaskWithoutVerify(taskDir, runDir);

      const instruction =
        this.mode === "bridge_split"
          ? vars.bridgeSpecPrompt
          : vars.standalonePrompt;

      const t0 = Date.now();
      const proc = spawnSync(
        AGY_BIN,
        [
          "--output-format",
          "json",
          "--disable-slash-commands",
          "--mode",
          "auto",
          "--effort",
          this.effort,
          `--print=${instruction}`,
        ],
        {
          cwd: runDir,
          encoding: "utf8",
          timeout: 240000,
          windowsHide: true,
        }
      );
      const elapsedMs = Date.now() - t0;
      const parsed = parseAgyJson(proc.stdout);
      const usage = parsed?.usage || {};

      // Copy hidden verify.mjs and execute automated tests
      fs.copyFileSync(path.join(taskDir, "verify.mjs"), path.join(runDir, "verify.mjs"));
      const verifyProc = spawnSync("node", ["verify.mjs"], {
        cwd: runDir,
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true,
      });

      let verifyResult = {
        passed: 0,
        total: 1,
        failures: [verifyProc.stderr || verifyProc.stdout || "verify failed"],
      };
      try {
        verifyResult = JSON.parse((verifyProc.stdout || "").trim());
      } catch {}

      // Net new tokens (totalTokens) + cacheReadTokens for full transparency
      const record = {
        ts: new Date().toISOString(),
        provider: this.providerId,
        mode: this.mode,
        effort: this.effort,
        taskId,
        passed: verifyResult.passed,
        total: verifyResult.total,
        passRate: verifyResult.total ? verifyResult.passed / verifyResult.total : 0,
        failures: verifyResult.failures,
        elapsedMs,
        numTurns: parsed?.num_turns ?? null,
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        thinkingTokens: usage.thinking_tokens ?? 0,
        cacheReadTokens: usage.cache_read_tokens ?? 0,
        totalTokens: usage.total_tokens ?? 0,
        billableContextTokens: (usage.input_tokens ?? 0) + (usage.cache_read_tokens ?? 0) + (usage.output_tokens ?? 0),
        agyStatus: parsed?.status ?? `EXIT_${proc.status}`,
        responsePreview: (parsed?.response || proc.stderr || "").slice(0, 200),
      };
      fs.appendFileSync(METRICS_FILE, JSON.stringify(record) + "\n", "utf8");

      return {
        output: JSON.stringify(record),
        tokenUsage: {
          prompt: record.inputTokens,
          completion: record.outputTokens,
          total: record.totalTokens,
        },
        metadata: record,
      };
    } finally {
      try {
        fs.rmSync(runDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

module.exports = AgyBridgeBenchProvider;
