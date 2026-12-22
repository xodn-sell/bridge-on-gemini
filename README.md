**English** | [한국어](README.ko.md)

# Bridge on Gemini (`bridge-on-gemini`)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-xodn-sell-bridge-on-gemini-980c57e8/badge.svg)](https://www.tensorblock.co/mcp/servers/github-xodn-sell-bridge-on-gemini-980c57e8)

[![MCP](https://img.shields.io/badge/MCP-Compatible-111827)](https://modelcontextprotocol.io/)
[![Agents](https://img.shields.io/badge/Works%20with-Claude%20Code%20%7C%20Codex%20%7C%20agy-2563EB)](#quick-start-agy--claude-code--codex)
[![SWE-bench Tokens](https://img.shields.io/badge/SWE--bench%20Tokens-56.9%25%20Saved-16A34A)](#benchmarks--performance-verification-real-chrome-geminigooglecomapp--20-official-swe-bench-lite-tasks)
[![SWE-bench Speed](https://img.shields.io/badge/Wall%20Time-2.20%C3%97%20Faster-0EA5E9)](#benchmarks--performance-verification-real-chrome-geminigooglecomapp--20-official-swe-bench-lite-tasks)
[![Node](https://img.shields.io/badge/Node.js-20%2B-339933)](https://nodejs.org/)
[![Glama MCP Server](https://glama.ai/mcp/servers/xodn-sell/bridge-on-gemini/badges/score.svg)](https://glama.ai/mcp/servers/xodn-sell/bridge-on-gemini)

**Stop burning Claude Code, Codex, or `agy` quota on codebase exploration.**
`bridge-on-gemini` is an MCP bridge that offloads repository exploration, architecture design, and root-cause analysis to **Gemini (Google AI Pro/Ultra subscription) in your already-logged-in Chrome**, while keeping only code edits and verification local. Use `/bridge <question>` in Claude Code & `agy` (`$bridge` in Codex).

> Formerly `gemini-agy-bridge` (Gemini ↔ AGY Bridge).

| Metric *(20 Official SWE-bench Lite Bugs · Real Chrome · Same `high` Effort)* | Solo (`agy`) | With Bridge | Impact |
| :--- | :---: | :---: | :---: |
| **Official `pytest` Accuracy** | 16 / 20 (80.0%) | **16 / 20 (80.0%)** | **0% accuracy loss** *(Flask 5063 fixed via bridge)* |
| **Agent Output Tokens** *(18 pairs)* | 674,362 | **290,896** | **`-56.9%`** (`2.32×` efficiency) |
| **Cumulative Context** *(18 pairs)* | 38.32M | **12.21M** | **`-68.1%`** (`3.14×` efficiency) |
| **Total Wall Time** *(Chrome + local exec)* | 222m 53s | **101m 13s** | **`-54.6%`** (`2.20×` faster · 20/20 tasks) |

<sub>Measured end-to-end with <code>agy</code> against real Chrome <code>gemini.google.com/app</code> (<a href="BENCHMARK.md">full 20-task table &amp; reproduction script</a>). The same MCP server &amp; <code>/bridge</code> skill work across Claude Code, Codex, and <code>agy</code>.</sub>

![Bridge on Gemini Preview](media/bridge-on-gemini-preview.png)

> 📱 **Reels / Shorts vertical demo video (9:16 · 1080×1920 30fps · 36.4s · with voiceover)**: [`media/bridge-on-gemini-reels-v10.mp4`](media/bridge-on-gemini-reels-v10.mp4)

- **Zero-token exploration (`pack_context`, `repo_tree`, `read_file`, `search_code`, `git_status_diff`)**: **0** local agent tokens spent reading the repo; works with Claude Code, Codex, and `agy`
- **One-shot local execution (`agy_exec`, `agy_resume`)**: optional bidirectional mode lets Gemini delegate finalized patch specs straight back to local `agy`
- **Built-in Gemini models & tools**: call **Deep Research**, **Canvas**, or specific Gemini models right from your coding agent
- **Cross-platform**: auto-detects Windows / macOS / Linux (`agy` binary discovery + automatic `cloudflared` download)

---

## Quick Start (agy · Claude Code · Codex)

No manual commands needed — paste the line below into your coding agent. It reads [`AGENTS.md`](AGENTS.md) in this repo and automatically registers the **global MCP server (`gemini-planner`) + `/bridge` skill** for every installed agent on your machine:

```text
Install and apply https://github.com/xodn-sell/bridge-on-gemini on my PC.
```

| Agent | Install Location | How to Invoke |
| :--- | :--- | :--- |
| `agy` | `~/.gemini/config/mcp_config.json`, `~/.gemini/config/skills/bridge` | Automatic for design/analysis tasks (no command needed) |
| Claude Code | `claude mcp add -s user`, `~/.claude/skills/bridge` | Type `/bridge` once → stays ON for the entire session |
| Codex | `~/.codex/config.toml`, `~/.agents/skills/bridge` | Type `$bridge` once → stays ON for the entire session |

Use `/bridge <question>` to send a single question, `/bridge off` to disable for the current session, or `/bridge stop` to shut down the bridge server itself.

> - **Connects to your EXISTING Chrome via official security approval (no second Chrome window, no re-login, no cookie extraction)**:
>   - **① Chrome 144+ native connection (recommended · zero extensions)**: Open `chrome://inspect/#remote-debugging` in your already-logged-in Chrome and check **Use remote debugging** once. The bridge server keeps the connection alive with keepalive pings. Under Chrome's official security policy, each new connection requires approval, so **whenever the connection drops (e.g., restarting Chrome or the bridge server), you click "Allow remote debugging" once**. When disconnected, the bridge automatically triggers the prompt once so you can click it ahead of time without waiting for your next question.
>   - **② Built-in extension one-time load (optional · zero clicks even after restarts)**: On Chrome 143 or earlier, or if you want zero approval clicks across restarts, open `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select this repo's **`extension/`** folder once for permanent auto-connection. *(Consumer web UI integration is intended for personal experimental workflows.)*
> - **6 inefficient scenarios auto-excluded (OFF)**: 1–2 line edits, 3+ round live debugging loops, files already read in the current session, local media/browser automation, sensitive files, and large-scale repetitive edits bypass the bridge and run directly on your local agent without needing to toggle it off.
> - **Bidirectional support (optional)**: To call local `agy` from Gemini Web or the Gemini desktop app (`Alt+G`), start the HTTPS MCP connector too with `npm run apply -- --with-http --open`.
> - **Queue mode (automatic once Gemini's HTTPS connector has called the bridge; until then questions go through Chrome)**: Gemini receives your agent's questions directly through connector tools (`wait_for_question` → `submit_answer`) instead of scraping the page, making it much faster. Measured (2026-12-05): 2–3s when the loop is already running, ~11s when idle (the bridge automatically types `@Gemini Agy Bridge 시작 <session-code>` into a new chat to start the loop).
>   - **Isolated Gemini chat per session (queue mode and native Chrome connection)**: Each agent session (window) gets its own dedicated Gemini chat and background tab running concurrently. Follow-up questions in the same session stay in the same chat and retain context; pass `new_chat: true` to open a fresh chat for an unrelated task. Tabs close automatically after 10 minutes of inactivity and reopen the same chat on the next question. Measured in queue mode: 2 concurrent sessions answered in 11.4s and 17.2s (both correct), follow-up in 3.3s. Click **Always allow** on Gemini's first `submit_answer` permission prompt and it runs hands-free from then on; if queue mode fails, it automatically falls back to the existing Chrome path.
> - **Cancelling stops Gemini too**: When your agent cancels a question (MCP cancellation), the bridge presses Gemini's stop button. A question that was still waiting its turn is never sent.

### Verify / Toggle / Stop After Setup
- **Full health check in one command**: `npm run status` (or `/bridge status` in your agent — checks MCP registration, Chrome connection, local server, and external tunnel)
- **Manual test**: `npm run ask-gemini -- --workspace "." --prompt "Summarize this project's architecture"`
- **Turn off**: `/bridge off` to disable in the current session only; `/bridge stop` (or `Ctrl+C`) to stop the bridge process completely

### Using Gemini's Built-in Models & Tools (Deep Research · Canvas · Image …)
Ask your agent to use a specific Gemini model or tool by name — such as "run **Deep Research** via bridge" or "ask **Neon**" — and the bridge selects that item in Gemini's model picker or tool menu before sending your prompt.

| Goal | From Your Agent | From the Terminal |
| :--- | :--- | :--- |
| Select a model | `ask_gemini_planner({ question, model: "Neon" })` | `npm run ask-gemini -- --model neon --prompt "…"` |
| Set its thinking level | add `thinking_level: "high"` (`low` · `medium` · `high`) | add `--thinking high` |
| List the models you can pick (sends no question) | `check_gemini_options({})` | `npm run ask-gemini -- --check` |
| Select a tool | `ask_gemini_planner({ question, tool: "Canvas" })` | `npm run ask-gemini -- --tool canvas --prompt "…"` |
| Deep Research | `tool: "Deep Research"` or `deep_research: true` | `npm run ask-gemini -- --deep-research --prompt "…"` |

- **Matches whatever appears in Gemini's menu**: Partial label matches work (in English or Korean, e.g., `"Deep Research"`, `"Canvas"`, `"딥리서치"`). If a name isn't found, the error returns the currently available menu items — no code changes needed when Google adds or renames models/tools.
- **Model override applies only to that question**: Because Gemini remembers the last selected model for future chats, the bridge automatically restores your previous model right after sending.
- **Deep Research**: Automatically clicks **Start research** (`연구 시작`) on the plan card. From your agent it runs as a background job: you get a job ID right away, `get_gemini_research({ job_id })` returns the progress and then the full report plus source URLs (5–30 minutes), and `cancel_gemini_research({ job_id })` stops the research. The terminal command waits for the report. For non-text outputs (images, video, music), the bridge returns the Gemini chat URL.
- **Non-blocking across sessions**: Other agent sessions are not blocked while Gemini answers. Model and tool questions stay in the session's own chat; Deep Research gets a separate chat and tab, so the same session can keep asking meanwhile.
- **Requirement**: Requires the existing Chrome connection (remote debugging). Queue mode and the extension path cannot click Gemini's UI menus. UI selectors were verified against Gemini Web (Korean UI, 2026-12), with both English and Korean `Start research` buttons supported.

### Manual Installation (3 Steps)

#### Prerequisites
- [Node.js 20+](https://nodejs.org/)
- [Antigravity CLI (`agy`)](https://antigravity.google/) installed and logged in
- A Google account with access to `gemini.google.com` connectors (**Create custom app**)

#### Step 1: Clone, Install & Configure
```bash
git clone https://github.com/xodn-sell/bridge-on-gemini.git
cd bridge-on-gemini
npm install
npm run setup
```
- Automatically locates `agy` and downloads the matching `cloudflared` binary into `bin/`.
- To add a project directory you want to work on:
```bash
npm run setup -- --add-workspace "/path/to/your/project"
```

#### Step 2: Start the Bridge (Auto-Issues HTTPS MCP URL)
```bash
npm run bridge
# Windows PowerShell: .\start-bridge.ps1
# macOS / Linux:      ./start-bridge.sh
```
The terminal prints a dedicated HTTPS MCP URL:
```text
https://<random>.trycloudflare.com/mcp/<secretToken>
```

> **Fixed domain (optional)**: To use a Cloudflare Named Tunnel instead of a temporary Quick Tunnel:
> ```bash
> npm run bridge -- --tunnel-token <YOUR_CLOUDFLARE_TUNNEL_TOKEN>
> ```

#### Step 3: Register the Gemini Connector & Apply Rules
1. Open [gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors) → click **Create custom app**
2. Paste the `https://.../mcp/<secretToken>` URL from Step 2 → **Next** → check the consent box → **Connect** → **Save**
3. Paste the system instructions from [GEMINI_RULES.md](GEMINI_RULES.md) into **Gemini Gems** or **Saved Info**
4. Mention `@Gemini Agy Bridge` in Gemini Web or the desktop app (`Alt+G`)

---

## Available MCP Tools (10)

| Tool | AGY Tokens | Role |
| :--- | :---: | :--- |
| **`pack_context`** | **0** | **(Recommended first call)** Bundles repo tree + key source files (with line numbers) + `git status/diff` in one call |
| `repo_tree` | 0 | Lists directory tree |
| `read_file` | 0 | Reads a specific file or line range |
| `search_code` | 0 | Searches text or regex across the workspace |
| `git_status_diff` | 0 | Checks `git status` and `git diff` |
| `agy_exec` | Consumes | Runs a finalized patch spec via local `agy --print` (returns token usage & `conversation_id`) |
| `agy_resume` | Consumes | Resumes a previous `conversation_id` for fast follow-up edits |
| `bridge_stats` | 0 | Shows cumulative zero-token read count vs. `agy` call count & token usage |
| `wait_for_question` | 0 | *(Queue mode)* Waits for the next question from the local agent (up to 20s per call) |
| `submit_answer` | 0 | *(Queue mode)* Returns the answer to the local agent and waits for the next question |

---

## Benchmarks & Performance Verification (Real Chrome `gemini.google.com/app` · 20 Official SWE-bench Lite Tasks)
Reproduce the benchmarks locally:
```bash
npm test                                  # Local MCP server & pack_context self-test
node bench/run-real-chrome-20.mjs         # 20 official SWE-bench Lite tasks via real Chrome gemini.google.com/app
node bench/run-honest-e2e.mjs             # 5 coding tasks (47 tests) end-to-end benchmark
```

### Main Benchmark: Real Chrome `gemini.google.com/app` × 20 Official SWE-bench Lite Bugs (Same Model · Same `--effort high`)

Without any simulation, we ran 20 official bugs across 3 open-source repositories (`mwaskom/seaborn` ×3, `pallets/flask` ×1, `sympy/sympy` ×16; 83–1,610 `.py` files) through **an actual logged-in Chrome `gemini.google.com/app`** (`via=chrome-native-autoconnect`) and graded every patch against the **hidden official `pytest` suite**.

| Metric (20 tasks · 18 completed token pairs) | `Antigravity Only` (`high`) | `Real Chrome Bridge` (`high`) | Change |
| :--- | :---: | :---: | :---: |
| **Accuracy (official `pytest`)** | **16 / 20 (80.0%)** | **16 / 20 (80.0%)** | **100% identical** *(Flask 5063 failed solo → passed via bridge)* |
| **AGY Output Tokens** | `674,362` | **`290,896`** | **`-56.9%` (2.32× efficiency)** |
| **AGY Cumulative Context** | `38,321,844` | **`12,209,578`** | **`-68.1%` (3.14× efficiency)** |
| **Total Wall Time (Chrome planning + local execution)** | `222m 53s` (13,373.4s) | **`101m 13s` (6,073.4s)** | **`-54.6%` (2.20× faster · faster on 20/20 tasks)** |
| **Chrome Connection Reliability** | — | **20 / 20 (100%)** | 0 errors · avg 40.1s · 0 extra clicks |

- **Auxiliary Benchmarks (small 1–8 file repos, uncapped)**:
  - **5 practical coding tasks (1–3 files, 47 automated tests)**: Accuracy **`47/47 → 47/47 (100%)`**, AGY output tokens **`-55.9%`**, total time **`-2.1%`**
  - **8-file multi-folder commerce app (`effort="low"` option)**: Accuracy **`10/10` identical**, AGY output tokens **`-61.8%`**, total time **`-23.6%`**
- See [**BENCHMARK.md**](BENCHMARK.md) for the full 20-task table, per-task variance, and limitations, and [**GEMINI_RULES.md**](GEMINI_RULES.md) for operating rules.

## License

Source-available, not an open-source license. See [LICENSE](LICENSE) for full terms.

- **Allowed**: Download, install, and run; modify for personal or internal organizational use; fork on GitHub to submit pull requests.
- **Not allowed without permission**: Redistribute or re-upload the original or modified versions to another repo, package registry, or website; sell or offer as a paid/hosted service; remove copyright notices or present it as your own work.
