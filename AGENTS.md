# AI Agent Auto-Install & Auto-Apply Guide (`AGENTS.md`)

When a user sends you this repository URL and asks you to **install and apply** `bridge-on-gemini` (formerly `gemini-agy-bridge`) on their PC, execute these exact steps cleanly. It works the same whether you are agy, Claude Code or Codex. **Do NOT look for `ego-browser` or external browser extensions — this repo uses standard system Chrome/Edge with zero extra dependencies.**

## Step 1: Clone, Install, and Apply the Global MCP + `/bridge` Skill
```bash
git clone https://github.com/xodn-sell/bridge-on-gemini.git
cd bridge-on-gemini
npm install
npm run apply
```
What `npm run apply` automatically configures, for each agent that is installed:
1. Registers the local Stdio MCP server **`gemini-planner`** (`src/agy-mcp.mjs`), merged without overwriting existing servers:
   - agy: `~/.gemini/config/mcp_config.json`
   - Claude Code: `claude mcp add -s user gemini-planner ...`
   - Codex: a `[mcp_servers.gemini-planner]` block in `~/.codex/config.toml` (`tool_timeout_sec = 300`)
   - Every new session gains **`ask_gemini_planner`** (packs local code context → asks Gemini in the user's EXISTING logged-in Chrome → returns Gemini's architecture/patch spec) and **`bridge_status`**.
2. Installs the global **`/bridge` skill**: agy `~/.gemini/config/skills/bridge` (default ON, 6 inefficient scenarios auto-OFF), Claude Code `~/.claude/skills/bridge` (runs only when the user types `/bridge`), Codex `~/.agents/skills/bridge` (`$bridge`). Does NOT overwrite the user's `~/.gemini/GEMINI.md`, `CLAUDE.md` or `AGENTS.md`.
3. Tell the user to open a new session of their agent so the new MCP server and skill load.

## Step 2: Verify Everything in One Command
```bash
npm run status
```
Confirm:
- `agyToGemini.mcpConfigRegistered === true`
- `agyToGemini.bridgeSkillInstalled === true`
- `agyToGemini.chromeBinary` is detected (Chrome or Edge)

## Step 3: Connect the User's EXISTING Chrome (Zero Extension Install, No Second Browser Window, No Re-Login!)
Tell the user cleanly (takes 5 seconds):
1. **(권장, Chrome 144+)** 이미 로그인된 **기존 Chrome** 주소창에 `chrome://inspect/#remote-debugging` 입력 → **"원격 디버깅 사용"** 체크 1회
2. 새 에이전트 세션에서 `/bridge ...`(Codex는 `$bridge ...`)를 호출하면 기존 Chrome 상단에 공식 **"원격 디버깅 허용"** 팝업이 뜹니다 → **허용** 클릭으로 연결됩니다(keepalive 유지). Chrome은 새 연결마다 묻기 때문에, Chrome이나 브릿지 서버를 다시 시작하는 등 연결이 끊기면 1클릭이 다시 필요합니다(끊기면 브릿지가 허용 창을 스스로 한 번 다시 띄웁니다).
3. *(Chrome 143 이하 폴백)* `chrome://extensions` → 개발자 모드 켜기 → 압축해제된 확장 프로그램 로드 → 이 저장소의 **`extension/` 폴더** 선택
4. `npm run status`에서 `stage: "READY"` (`chromeNativeConnected: true` 또는 `existingChromeExtensionConnected: true`)가 뜨면 연동 완료!
