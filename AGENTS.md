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

## Step 3: Tell the User How to Finish First-Time Google Sign-In
Tell the user clearly:
- **설치·전역 MCP 등록 완료!** 새 `agy` 세션을 열면 `ask_gemini_planner` 도구와 `/bridge`가 바로 활성화됩니다.
- **최초 1회만**: 처음 `ask_gemini_planner`가 호출될 때 열리는 Chrome 창(`~/.gemini-agy-bridge/chrome-profile`)에서 구글 계정 로그인만 한 번 하시면, 그 이후부터는 **`agy` 안에서 말만 하면 자동으로 Gemini 채팅(구독 한도)을 불러서 설계·진단하고 코드만 수정**합니다.
- *(선택)* Gemini 웹/앱에서 반대로 로컬 `agy`를 호출하고 싶을 때만 `npm run apply -- --with-http --open`을 실행해 클립보드에 복사된 URL을 커넥터에 붙여넣으면 됩니다.
