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
   - Every new `agy` session natively gains **`ask_gemini_planner`** (packs local code context with 0 extra `agy` turns → sends to `https://gemini.google.com/app` via system Chrome/Edge → returns Gemini's architecture/patch spec directly to `agy`) and **`bridge_status`**.
2. Installs the global **`/bridge` skill** (`~/.gemini/config/skills/bridge/SKILL.md`) with **default ON + automatic OFF for 6 inefficient scenarios**. Does NOT overwrite the user's `~/.gemini/GEMINI.md`.

## Step 2: Verify Everything in One Command
```bash
npm run status
```
Confirm:
- `agyToGemini.mcpConfigRegistered === true`
- `agyToGemini.bridgeSkillInstalled === true`
- `agyToGemini.chromeBinary` is detected (Chrome or Edge)

## Step 3: Connect the User's EXISTING Chrome (No Second Browser Window, No Re-Login!)
Tell the user cleanly (takes 10 seconds, 1-time only):
1. 이미 로그인된 **기존 Chrome** 주소창에 `chrome://extensions` 입력
2. 우측 상단 **개발자 모드** 켜기 → **압축해제된 확장 프로그램을 로드합니다** 클릭 → 이 저장소 안의 **`extension/` 폴더** 선택
3. 완료! 이제 새 Chrome 창을 띄우거나 구글 재로그인할 필요 없이, 새 `agy` 세션에서 말하면 **기존 로그인된 Chrome의 Gemini 탭**으로 자동 연결됩니다.
4. `npm run status`에서 `existingChromeExtensionConnected: true`가 뜨면 연동 완료!
