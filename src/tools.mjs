import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { LOGS_DIR, appendLog, resolveAllowedPath } from "./config.mjs";

// MCP tool annotations. Gemini shows its confirmation prompt for destructiveHint/openWorldHint tools,
// and an unannotated tool counts as destructive by MCP default -> mark the read-only tools honestly.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const RUNS_AGY = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/**
 * Gemini queue mode: a Gemini (web/app) chat keeps calling wait_for_question and gets questions as tool
 * results — no Chrome automation involved. Every local agent session has its own key, Gemini chat and
 * queue ("lane"), so several tasks run side by side in separate chats. Key "" is the keyless lane
 * (self-test, a loop started by hand without a code).
 * ponytail: in-memory; pending questions are lost on server restart.
 */
// A live loop always has a call waiting except for a ~2s gap between calls (measured 2026-12-05), and
// Gemini ends a loop by itself after ~11 calls. 30s here made a question arriving 12s after the last
// call skip the auto-start and wait for nobody, so keep this just above the gap.
const LISTENER_ALIVE_MS = 8000;
// A queued question nobody picks up within this window means the Gemini chat stopped looping -> caller
// restarts the loop or falls back. Callers pass a shorter window when a loop looked alive (one call
// waits 20s at most); 60s covers an auto-started loop (Chrome typing + Gemini's first call).
const PICKUP_TIMEOUT_MS = 60000;
const newLane = () => ({ jobs: [], waiters: [], inFlight: new Set(), lastPollAt: 0 });
const laneIsLive = (l) => l.waiters.length > 0 || l.inFlight.size > 0 || Date.now() - l.lastPollAt < LISTENER_ALIVE_MS;

export const geminiQueue = {
  lanes: new Map(), // session key -> { jobs, waiters, inFlight (handed to Gemini, answer not back yet), lastPollAt }
  answers: new Map(), // question id -> resolve
  // question id -> session key, kept after answering so a late submit_answer still finds its lane.
  // ponytail: never pruned (a few bytes per question); prune by age if a server ever runs for months.
  sessionOf: new Map(),

  lane(session = "") {
    if (!this.lanes.has(session)) this.lanes.set(session, newLane());
    return this.lanes.get(session);
  },

  /** No session given -> is any lane live (for /health). */
  listening(session) {
    if (session === undefined) return [...this.lanes.values()].some(laneIsLive);
    return laneIsLive(this.lane(session));
  },

  ask(session, prompt, timeoutMs, pickupMs = PICKUP_TIMEOUT_MS) {
    const lane = this.lane(session);
    const id = crypto.randomBytes(4).toString("hex");
    this.sessionOf.set(id, session);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.answers.delete(id);
        lane.inFlight.delete(id);
        lane.jobs = lane.jobs.filter((j) => j.id !== id);
        resolve({ ok: false, reason: "timeout", error: "Gemini 대기열에서 제한 시간 안에 답이 오지 않았습니다." });
      }, timeoutMs);
      this.answers.set(id, (answer) => {
        clearTimeout(timer);
        resolve({ ok: true, response: answer });
      });
      const waiter = lane.waiters.shift();
      if (waiter) {
        lane.inFlight.add(id);
        waiter({ id, prompt });
        return;
      }
      lane.jobs.push({ id, prompt });
      setTimeout(() => {
        if (!lane.jobs.some((j) => j.id === id)) return; // picked up in time
        lane.jobs = lane.jobs.filter((j) => j.id !== id);
        this.answers.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, reason: "no_listener", error: "Gemini 대기열이 질문을 가져가지 않았습니다." });
      }, pickupMs);
    });
  },

  waitForQuestion(session, timeoutMs, signal) {
    const lane = this.lane(session);
    lane.lastPollAt = Date.now();
    const job = lane.jobs.shift();
    if (job) {
      lane.inFlight.add(job.id);
      return Promise.resolve(job);
    }
    return new Promise((resolve) => {
      const finish = (j) => {
        clearTimeout(timer);
        lane.waiters = lane.waiters.filter((w) => w !== waiter);
        lane.lastPollAt = Date.now();
        resolve(j);
      };
      const waiter = (j) => finish(j);
      const timer = setTimeout(() => finish(null), timeoutMs);
      // Gemini gave up on this call: stop handing questions to a dead request.
      signal?.addEventListener("abort", () => finish(null), { once: true });
      lane.waiters.push(waiter);
    });
  },

  /** Hand a question back to its lane (the call that got it was aborted). */
  requeue(session, job) {
    const lane = this.lane(session);
    lane.inFlight.delete(job.id);
    lane.jobs.unshift(job);
  },

  submit(id, answer) {
    const session = this.sessionOf.get(id) ?? "";
    const resolve = this.answers.get(id);
    if (resolve) {
      this.answers.delete(id);
      this.lane(session).inFlight.delete(id);
      resolve(answer);
    }
    return { delivered: Boolean(resolve), session };
  },
};

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
  ".runs",
  ".turbo",
  ".cache",
]);

const TEXT_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".py", ".go", ".rs", ".java", ".kt", ".cs", ".cpp", ".c", ".h",
  ".json", ".yaml", ".yml", ".toml", ".md", ".txt", ".html", ".css", ".scss",
  ".sql", ".sh", ".ps1", ".bat", ".env.example", ".xml", ".svelte", ".vue",
]);

function walkTree(dir, maxDepth, currentDepth = 0, prefix = "", out = [], maxEntries = 250) {
  if (currentDepth > maxDepth || out.length >= maxEntries) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  for (const entry of entries) {
    if (out.length >= maxEntries) {
      out.push(`${prefix}... (truncated at ${maxEntries} entries)`);
      break;
    }
    if (entry.isDirectory() && IGNORE_DIRS.has(entry.name)) continue;
    const label = entry.isDirectory() ? `${entry.name}/` : entry.name;
    out.push(`${prefix}${label}`);
    if (entry.isDirectory() && currentDepth < maxDepth) {
      walkTree(
        path.join(dir, entry.name),
        maxDepth,
        currentDepth + 1,
        prefix + "  ",
        out,
        maxEntries
      );
    }
  }
  return out;
}

function collectTextFiles(rootDir, maxDepth = 4, maxFiles = 25) {
  const found = [];
  function visit(dir, depth) {
    if (depth > maxDepth || found.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= maxFiles) return;
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue;
        visit(path.join(dir, entry.name), depth + 1);
      } else {
        const ext = path.extname(entry.name).toLowerCase();
        if (!TEXT_EXTS.has(ext)) continue;
        // Skip likely secrets
        if (/^\.env($|\.)/i.test(entry.name) && !/example|sample|template/i.test(entry.name)) continue;
        if (/secret|credential|private|token/i.test(entry.name) && ext === ".json") continue;
        const full = path.join(dir, entry.name);
        try {
          const stat = fs.statSync(full);
          if (stat.size <= 128 * 1024) {
            found.push(full);
          }
        } catch {}
      }
    }
  }
  visit(rootDir, 0);
  return found;
}

function searchFiles(rootDir, query, isRegex, maxMatches = 60) {
  const matches = [];
  const regex = isRegex ? new RegExp(query, "i") : null;
  const qLower = query.toLowerCase();

  function visit(dir) {
    if (matches.length >= maxMatches) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= maxMatches) return;
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue;
        visit(path.join(dir, entry.name));
      } else {
        const full = path.join(dir, entry.name);
        let stat;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat.size > 512 * 1024) continue;
        let text;
        try {
          text = fs.readFileSync(full, "utf8");
        } catch {
          continue;
        }
        if (text.includes("\u0000")) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const hit = regex ? regex.test(line) : line.toLowerCase().includes(qLower);
          if (hit) {
            const rel = path.relative(rootDir, full).replace(/\\/g, "/");
            matches.push(`${rel}:${i + 1}: ${line.slice(0, 200)}`);
            if (matches.length >= maxMatches) return;
          }
        }
      }
    }
  }

  visit(rootDir);
  return matches;
}

function runCommandAsync(bin, args, cwd, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(bin, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        stdout,
        stderr: stderr + "\n" + err.message,
        elapsedMs: Date.now() - started,
        timedOut,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? -1,
        stdout,
        stderr,
        elapsedMs: Date.now() - started,
        timedOut,
      });
    });
  });
}

function parseAgyJson(stdout) {
  const trimmed = stdout.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      if (line.startsWith("{") && line.endsWith("}")) {
        try {
          return JSON.parse(line);
        } catch {}
      }
    }
    return null;
  }
}

export function registerBridgeTools(server, config) {
  server.tool(
    "pack_context",
    "PREFERRED FIRST STEP (zero agy tokens): Bundle directory tree, multiple source files (with line numbers), and optional git diff into ONE response so you avoid multiple round-trips before planning.",
    {
      path: z.string().optional().default(".").describe("Project or subdirectory inside allowedRoots"),
      files: z
        .array(z.string())
        .optional()
        .describe("Optional explicit file list (relative to path). If omitted, auto-packs source files up to max_chars."),
      max_depth: z.number().int().min(1).max(6).optional().default(3),
      max_chars: z.number().int().min(2000).max(80000).optional().default(32000),
      include_git: z.boolean().optional().default(true),
    },
    READ_ONLY,
    async ({ path: relPath, files, max_depth, max_chars, include_git }) => {
      const t0 = Date.now();
      const absRoot = resolveAllowedPath(config, relPath || ".");
      const budget = max_chars ?? 32000;
      const chunks = [];
      let used = 0;

      const pushChunk = (text) => {
        if (used >= budget) return false;
        const remain = budget - used;
        const part = text.length > remain ? text.slice(0, remain) + "\n... [truncated by max_chars]" : text;
        chunks.push(part);
        used += part.length;
        return text.length <= remain;
      };

      const treeLines = walkTree(absRoot, max_depth ?? 3);
      pushChunk(`=== PACK CONTEXT: ${absRoot} ===\n--- TREE ---\n${treeLines.join("\n") || "(empty)"}\n`);

      if (include_git) {
        const st = await runCommandAsync("git", ["status", "--short", "--branch"], absRoot, 8000);
        if (st.exitCode === 0) {
          const diff = await runCommandAsync("git", ["diff", "--stat"], absRoot, 8000);
          pushChunk(`--- GIT STATUS ---\n${st.stdout.trim() || "(clean)"}\n${diff.stdout.trim() ? "--- GIT DIFF STAT ---\n" + diff.stdout.trim() + "\n" : ""}`);
        }
      }

      const targetFiles =
        files && files.length > 0
          ? files.map((f) => resolveAllowedPath(config, path.isAbsolute(f) ? f : path.join(absRoot, f)))
          : collectTextFiles(absRoot, max_depth ?? 3, 25);

      let packedCount = 0;
      for (const filePath of targetFiles) {
        if (used >= budget) break;
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) continue;
        let raw;
        try {
          raw = fs.readFileSync(filePath, "utf8");
        } catch {
          continue;
        }
        if (raw.includes("\u0000")) continue;
        const rel = path.relative(absRoot, filePath).replace(/\\/g, "/");
        const numbered = raw
          .split(/\r?\n/)
          .map((l, idx) => `${idx + 1}: ${l}`)
          .join("\n");
        const header = `\n--- FILE: ${rel} ---\n`;
        if (!pushChunk(header + numbered + "\n")) {
          packedCount++;
          break;
        }
        packedCount++;
      }

      appendLog("calls.jsonl", {
        tool: "pack_context",
        kind: "read_zero_agy",
        path: absRoot,
        filesPacked: packedCount,
        chars: used,
        elapsedMs: Date.now() - t0,
      });

      return {
        content: [{ type: "text", text: chunks.join("") }],
      };
    }
  );

  server.tool(
    "repo_tree",
    "List files and directories inside an allowed local workspace (zero agy tokens). Tip: prefer pack_context when you also need to read files.",
    {
      path: z.string().optional().describe("Directory path relative to workspace root or absolute path inside allowedRoots"),
      max_depth: z.number().int().min(1).max(6).optional().default(3),
    },
    READ_ONLY,
    async ({ path: relPath, max_depth }) => {
      const t0 = Date.now();
      const abs = resolveAllowedPath(config, relPath || ".");
      const lines = walkTree(abs, max_depth ?? 3);
      appendLog("calls.jsonl", { tool: "repo_tree", kind: "read_zero_agy", path: abs, elapsedMs: Date.now() - t0 });
      return {
        content: [{ type: "text", text: `Root: ${abs}\n` + (lines.join("\n") || "(empty)") }],
      };
    }
  );

  server.tool(
    "read_file",
    "Read a specific file or line range inside an allowed workspace (zero agy tokens).",
    {
      path: z.string().describe("File path relative to workspace root or absolute path inside allowedRoots"),
      start_line: z.number().int().min(1).optional().default(1),
      end_line: z.number().int().min(1).optional().default(250),
    },
    READ_ONLY,
    async ({ path: filePath, start_line, end_line }) => {
      const t0 = Date.now();
      const abs = resolveAllowedPath(config, filePath);
      const raw = fs.readFileSync(abs, "utf8");
      const lines = raw.split(/\r?\n/);
      const s = Math.max(1, start_line ?? 1);
      const e = Math.min(lines.length, end_line ?? Math.min(lines.length, s + 249));
      const slice = lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join("\n");
      appendLog("calls.jsonl", { tool: "read_file", kind: "read_zero_agy", path: abs, lines: e - s + 1, elapsedMs: Date.now() - t0 });
      return {
        content: [{ type: "text", text: `File: ${abs} (lines ${s}-${e} of ${lines.length})\n${slice}` }],
      };
    }
  );

  server.tool(
    "search_code",
    "Search text or regex across files inside an allowed workspace (zero agy tokens).",
    {
      query: z.string().min(1).describe("Substring or regex pattern"),
      path: z.string().optional().describe("Subdirectory to scope search"),
      is_regex: z.boolean().optional().default(false),
    },
    READ_ONLY,
    async ({ query, path: subPath, is_regex }) => {
      const t0 = Date.now();
      const abs = resolveAllowedPath(config, subPath || ".");
      const matches = searchFiles(abs, query, Boolean(is_regex));
      appendLog("calls.jsonl", { tool: "search_code", kind: "read_zero_agy", path: abs, matches: matches.length, elapsedMs: Date.now() - t0 });
      return {
        content: [{ type: "text", text: matches.length ? matches.join("\n") : "No matches found." }],
      };
    }
  );

  server.tool(
    "git_status_diff",
    "Inspect git status and diff inside an allowed workspace (zero agy tokens).",
    {
      path: z.string().optional().describe("Repository directory inside allowedRoots"),
      include_diff: z.boolean().optional().default(true),
    },
    READ_ONLY,
    async ({ path: repoPath, include_diff }) => {
      const t0 = Date.now();
      const abs = resolveAllowedPath(config, repoPath || ".");
      const status = await runCommandAsync("git", ["status", "--short", "--branch"], abs, 15000);
      let out = `=== git status (${abs}) ===\n${status.stdout || status.stderr}`;
      if (include_diff) {
        const diff = await runCommandAsync("git", ["diff", "--stat"], abs, 15000);
        const fullDiff = await runCommandAsync("git", ["diff"], abs, 15000);
        out += `\n=== git diff --stat ===\n${diff.stdout || "(no unstaged diff)"}`;
        if (fullDiff.stdout) {
          out += `\n=== git diff (truncated to 12KB) ===\n${fullDiff.stdout.slice(0, 12000)}`;
        }
      }
      appendLog("calls.jsonl", { tool: "git_status_diff", kind: "read_zero_agy", path: abs, elapsedMs: Date.now() - t0 });
      return { content: [{ type: "text", text: out }] };
    }
  );

  server.tool(
    "agy_exec",
    "EXECUTION STEP (consumes agy tokens): Call ONLY AFTER reading context (via pack_context) and writing a concrete patch spec (exact files, functions/lines, edge cases, and verification command). Avoid vague prompts.",
    {
      task: z.string().min(1).describe("Concrete, self-contained patch specification and verification command"),
      workspace: z.string().optional().describe("Working directory inside allowedRoots"),
      effort: z.enum(["low", "medium", "high"]).optional().default("high"),
      mode: z.enum(["accept-edits", "auto", "plan"]).optional().default("auto"),
      model: z.string().optional().describe("Optional agy model override"),
    },
    RUNS_AGY,
    async ({ task, workspace, effort, mode, model }) => {
      const cwd = resolveAllowedPath(config, workspace || ".");
      const chosenEffort = effort || config.defaultEffort || "high";
      const chosenMode = mode || config.defaultMode || "auto";
      const args = [
        "--output-format",
        "json",
        "--disable-slash-commands",
        "--mode",
        chosenMode,
        "--effort",
        chosenEffort,
      ];
      if (model) {
        args.push("--model", model);
      }
      args.push(`--print=${task}`);

      const res = await runCommandAsync(
        config.agyPath,
        args,
        cwd,
        config.execTimeoutMs || 240000
      );
      const parsed = parseAgyJson(res.stdout);
      const usage = parsed?.usage || null;

      appendLog("calls.jsonl", {
        tool: "agy_exec",
        kind: "agy_execution",
        cwd,
        effort: chosenEffort,
        exitCode: res.exitCode,
        elapsedMs: res.elapsedMs,
        conversation_id: parsed?.conversation_id || null,
        usage,
      });

      const summary = {
        ok: res.exitCode === 0 && parsed?.status === "SUCCESS",
        exit_code: res.exitCode,
        timed_out: res.timedOut,
        elapsed_ms: res.elapsedMs,
        conversation_id: parsed?.conversation_id || null,
        num_turns: parsed?.num_turns || null,
        usage,
        response: parsed?.response || res.stdout.slice(0, 8000),
        stderr: res.stderr ? res.stderr.slice(0, 2000) : "",
      };

      return {
        content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
      };
    }
  );

  server.tool(
    "agy_resume",
    "Continue an existing agy conversation by conversation_id for quick follow-up fixes without re-sending full context.",
    {
      conversation_id: z.string().min(1),
      task: z.string().min(1),
      workspace: z.string().optional(),
      effort: z.enum(["low", "medium", "high"]).optional().default("high"),
    },
    RUNS_AGY,
    async ({ conversation_id, task, workspace, effort }) => {
      const cwd = resolveAllowedPath(config, workspace || ".");
      const chosenEffort = effort || config.defaultEffort || "high";
      const args = [
        "--conversation",
        conversation_id,
        "--output-format",
        "json",
        "--disable-slash-commands",
        "--mode",
        config.defaultMode || "auto",
        "--effort",
        chosenEffort,
        `--print=${task}`,
      ];
      const res = await runCommandAsync(
        config.agyPath,
        args,
        cwd,
        config.execTimeoutMs || 240000
      );
      const parsed = parseAgyJson(res.stdout);
      appendLog("calls.jsonl", {
        tool: "agy_resume",
        kind: "agy_execution",
        cwd,
        effort: chosenEffort,
        exitCode: res.exitCode,
        elapsedMs: res.elapsedMs,
        conversation_id: parsed?.conversation_id || conversation_id,
        usage: parsed?.usage || null,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: res.exitCode === 0 && parsed?.status === "SUCCESS",
                elapsed_ms: res.elapsedMs,
                conversation_id: parsed?.conversation_id || conversation_id,
                usage: parsed?.usage || null,
                response: parsed?.response || res.stdout.slice(0, 8000),
                stderr: res.stderr ? res.stderr.slice(0, 2000) : "",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "bridge_stats",
    "Return telemetry on zero-token read calls vs agy execution calls and total agy tokens used.",
    {},
    READ_ONLY,
    async () => {
      const logFile = path.join(LOGS_DIR, "calls.jsonl");
      let readCalls = 0;
      let agyCalls = 0;
      let totalInput = 0;
      let totalOutput = 0;
      let totalThinking = 0;
      let totalTokens = 0;
      if (fs.existsSync(logFile)) {
        const lines = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
          try {
            const row = JSON.parse(line);
            if (row.kind === "read_zero_agy") readCalls++;
            if (row.kind === "agy_execution") {
              agyCalls++;
              if (row.usage) {
                totalInput += row.usage.input_tokens || 0;
                totalOutput += row.usage.output_tokens || 0;
                totalThinking += row.usage.thinking_tokens || 0;
                totalTokens += row.usage.total_tokens || 0;
              }
            }
          } catch {}
        }
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                zero_agy_token_read_calls: readCalls,
                agy_execution_calls: agyCalls,
                agy_tokens: {
                  input_tokens: totalInput,
                  output_tokens: totalOutput,
                  thinking_tokens: totalThinking,
                  total_tokens: totalTokens,
                },
                allowed_roots: config.allowedRoots,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // Gemini gives up on a tool call somewhere between 20s and 25s (measured 2026-12-04): stay well under it.
  const waitSeconds = z.number().int().min(5).max(20).optional().default(15).describe("How long to wait for the next question");

  // Results carry data only: imperative text in a tool result looks like prompt injection to Gemini,
  // which then refuses the next call (PERMISSION_DENIED, 2026-12-04). The loop rules live in the descriptions.
  async function nextQuestion(session, seconds, extra) {
    const job = await geminiQueue.waitForQuestion(session, (seconds ?? 15) * 1000, extra?.signal);
    if (job && extra?.signal?.aborted) {
      geminiQueue.requeue(session, job); // the call died while the question was being handed over
      return { job: null, text: "status=aborted" };
    }
    const tag = session ? `\nsession=${session}` : "";
    return { job, text: job ? `status=question${tag}\nid=${job.id}\n\n${job.prompt}` : `status=idle${tag}` };
  }

  server.tool(
    "wait_for_question",
    "QUEUE MODE (local coding agent -> you). Start it when the user says 시작/start for this app. " +
      "If the start message has a session code after 시작 (e.g. '시작 k3f9a2c'), pass that exact code as `session` on every wait_for_question call in this chat: " +
      "this chat then serves only that agent session. " +
      "Waits for the next question from the user's local coding agent. On status=question: answer it fully and send the answer with submit_answer " +
      "(which also returns the next question). On status=idle: call wait_for_question again without writing anything. Keep looping until the user says stop.",
    {
      wait_seconds: waitSeconds,
      session: z.string().max(40).optional().default("").describe("Session code from the start message (the word after 시작); empty if there was none"),
    },
    READ_ONLY,
    async ({ wait_seconds, session }, extra) => {
      const key = String(session || "").trim();
      const { job, text } = await nextQuestion(key, wait_seconds, extra);
      appendLog("calls.jsonl", { tool: "wait_for_question", kind: "queue", session: key, got: job ? job.id : null, chars: job ? job.prompt.length : 0 });
      return { content: [{ type: "text", text }] };
    }
  );

  // One call per question (answer + fetch next): Gemini allows only ~11 tool calls per reply (measured 2026-12-04).
  server.tool(
    "submit_answer",
    "QUEUE MODE: Send your full answer for the question with this id back to the local agent, then wait for the next question. " +
      "On status=question: answer it and call submit_answer again. On status=idle: call wait_for_question. Keep looping until the user says stop.",
    {
      id: z.string().min(1).describe("The id of the question you are answering"),
      answer: z.string().min(1).describe("Your complete answer, exactly as the local agent should read it"),
      wait_seconds: waitSeconds,
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    // The answered id tells which session this chat serves, so the schema stays as Gemini already approved it.
    async ({ id, answer, wait_seconds }, extra) => {
      const { delivered, session } = geminiQueue.submit(id, answer);
      const { job, text } = await nextQuestion(session, wait_seconds, extra);
      appendLog("calls.jsonl", { tool: "submit_answer", kind: "queue", session, id, delivered, chars: answer.length, got: job ? job.id : null });
      return { content: [{ type: "text", text: `previous=${delivered ? "delivered" : "expired"}\n${text}` }] };
    }
  );
}
