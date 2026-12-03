# AI Agent Auto-Install & Auto-Apply Guide (`AGENTS.md`)

When a user sends you this repository URL and asks you to **install and apply** `gemini-agy-bridge` on their PC, execute these exact steps cleanly. **Do NOT look for `ego-browser` or external browser extensions — this repo uses standard system Chrome/Edge with zero extra dependencies.**

## Step 1: Clone, Install, and Apply Global `agy` MCP + `/bridge` Skill
```bash
git clone https://github.com/xodn-sell/gemini-agy-bridge.git
cd gemini-agy-bridge
npm install
npm run apply
```
What `npm run apply` automatically configures:
1. Registers the local Stdio MCP server **`gemini-planner`** (`src/agy-mcp.mjs`) inside `~/.gemini/config/mcp_config.json` (merged safely without overwriting existing servers).
   - Every new `agy` session natively gains **`ask_gemini_planner`** (packs local code context with 0 extra `agy` turns → sends to `https://gemini.google.com/app` via the user's EXISTING logged-in Chrome → returns Gemini's architecture/patch spec directly to `agy`) and **`bridge_status`**.
2. Installs the global **`/bridge` skill** (`~/.gemini/config/skills/bridge/SKILL.md`) with **strict opt-in via `/bridge` (default OFF in ordinary chats) + automatic exclusion of 6 inefficient scenarios**. Does NOT overwrite the user's `~/.gemini/GEMINI.md`.

## Step 2: Verify Everything in One Command
```bash
npm run status
```
Confirm:
- `agyToGemini.mcpConfigRegistered === true`
- `agyToGemini.bridgeSkillInstalled === true`
- `agyToGemini.chromeBinary` is detected (Chrome or Edge)

## Step 3: Connect the User's EXISTING Chrome (Zero Extension Install, No Second Browser Window, No Re-Login!)
Tell the user cleanly (takes 5 seconds, 1-time only):
1. **(권장, Chrome 144+)** 이미 로그인된 **기존 Chrome** 주소창에 `chrome://inspect/#remote-debugging` 입력 → **"원격 디버깅 사용"** 체크 1회
2. 새 `agy` 세션에서 `/bridge ...`를 호출하면 기존 Chrome 상단에 공식 **"원격 디버깅 허용"** 팝업이 뜹니다 → **허용** 1회 클릭으로 영구 연결(keepalive 유지)!
3. *(Chrome 143 이하 폴백)* `chrome://extensions` → 개발자 모드 켜기 → 압축해제된 확장 프로그램 로드 → 이 저장소의 **`extension/` 폴더** 선택
4. `npm run status`에서 `stage: "READY"` (`chromeNativeConnected: true` 또는 `existingChromeExtensionConnected: true`)가 뜨면 연동 완료!
