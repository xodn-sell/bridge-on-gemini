# AI Agent Auto-Install & Auto-Apply Guide (`AGENTS.md`)

When a user sends you this repository URL and asks you to **install and apply** `gemini-agy-bridge` on their machine, follow these exact steps automatically without asking unnecessary questions:

## Step 1: Clone, Install, Start Bridge, and Auto-Connect via Chrome/Edge
```bash
git clone https://github.com/xodn-sell/gemini-agy-bridge.git
cd gemini-agy-bridge
npm install
npm run apply
```
- `npm run apply` automatically:
  - Detects the local `agy` binary across Windows / macOS / Linux.
  - Downloads `cloudflared` into `bin/` if missing.
  - Generates a 256-bit secret path token and starts the MCP server + Cloudflare HTTPS tunnel in the background.
  - Writes the live HTTPS MCP URL to `logs/live-url.txt` and copies it to the system clipboard.
  - Installs the global **`/bridge` skill** (`~/.gemini/config/skills/bridge/SKILL.md`) with **default ON + automatic OFF for 6 inefficient scenarios** (1-2 line edits, >3-turn live debugging, already-read files, local media/browser tools, sensitive files, large multi-file edit loops). Does NOT overwrite the user's existing `~/.gemini/GEMINI.md`.
  - Uses the user's normal **Google Chrome / Microsoft Edge** (zero extra dependencies, via Node built-in WebSocket + Chrome DevTools Protocol in `src/connect-chrome.mjs`) to open `https://gemini.google.com/customize/connectors` and automatically click **Create custom app → paste MCP URL → Next → consent → Connect → Save**.
  - Because Gemini Connectors are stored on the user's Google account, **Gemini Web, Gemini Desktop App (`Alt+G`), and Gemini Mobile App sync immediately**.
- Pass `--autostart` to register OS startup persistence (Windows Startup / macOS LaunchAgent / Linux systemd), `--tunnel-token <token>` for a fixed Cloudflare Named Tunnel, or `--workspace "/path/to/project"` to allow additional repositories.
- If the user is not signed in yet on the bridge Chrome profile (`~/.gemini-agy-bridge/chrome-profile`), wait while they sign into Google once; `src/connect-chrome.mjs` automatically finishes registration right after sign-in and keeps the session for future runs.

## Step 2: Verify
- Check `logs/live-url.txt` exists and starts with `https://`.
- If port `8787` is not already serving, run `npm test` to verify `SELF-TEST PASSED`.
- *(Optional)* Offer to paste `GEMINI_RULES.md` into the user's Gemini Saved Info / Gems.

## Security Rules
- Never expose `logs/live-url.txt` or `config.json` (`secretToken`) in public commits or logs.
- Never broaden `allowedWorkspaces` beyond folders the user actually works in.
