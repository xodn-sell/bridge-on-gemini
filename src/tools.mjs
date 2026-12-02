import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { LOGS_DIR, appendLog, resolveAllowedPath } from "./config.mjs";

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
}
