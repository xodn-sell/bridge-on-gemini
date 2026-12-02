import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { spawnSync } from "node:child_process";
import {
  BIN_DIR,
  CONFIG_PATH,
  detectAgyBinary,
  detectCloudflaredBinary,
  loadConfig,
  saveConfig,
} from "./config.mjs";

function getCloudflaredDownloadInfo() {
  const platform = process.platform;
  const arch = process.arch;
  const base = "https://github.com/cloudflare/cloudflared/releases/latest/download";

  if (platform === "win32") {
    return {
      url: `${base}/cloudflared-windows-amd64.exe`,
      dest: path.join(BIN_DIR, "cloudflared.exe"),
      isTgz: false,
    };
  }
  if (platform === "darwin") {
    const file = arch === "arm64" ? "cloudflared-darwin-arm64.tgz" : "cloudflared-darwin-amd64.tgz";
    return { url: `${base}/${file}`, dest: path.join(BIN_DIR, "cloudflared"), isTgz: true };
  }
  if (platform === "linux") {
    const file = arch === "arm64" ? "cloudflared-linux-arm64" : "cloudflared-linux-amd64";
    return { url: `${base}/${file}`, dest: path.join(BIN_DIR, "cloudflared"), isTgz: false };
  }
  throw new Error(`Unsupported platform: ${platform}/${arch}`);
}

export async function ensureCloudflared() {
  const existing = detectCloudflaredBinary();
  if (existing) return existing;

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const { url, dest, isTgz } = getCloudflaredDownloadInfo();
  console.log(`[setup] Downloading cloudflared from ${url} ...`);

  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Failed to download cloudflared (${res.status} ${res.statusText})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());

  if (isTgz) {
    const tgzPath = path.join(BIN_DIR, "cloudflared.tgz");
    fs.writeFileSync(tgzPath, buf);
    const tar = spawnSync("tar", ["-xzf", tgzPath, "-C", BIN_DIR], { encoding: "utf8" });
    fs.unlinkSync(tgzPath);
    if (tar.status !== 0) {
      throw new Error(`Failed to extract cloudflared archive: ${tar.stderr}`);
    }
  } else {
    fs.writeFileSync(dest, buf);
  }

  if (process.platform !== "win32") {
    fs.chmodSync(dest, 0o755);
  }
  console.log(`[setup] Installed cloudflared at ${dest}`);
  return dest;
}

export function addAllowedWorkspace(cfg, dirPath) {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Directory does not exist: ${resolved}`);
  }
  const isWin = process.platform === "win32";
  const norm = (p) => (isWin ? p.toLowerCase() : p);
  const exists = (cfg.allowedRoots || []).some((r) => norm(path.resolve(r)) === norm(resolved));
  if (!exists) {
    cfg.allowedRoots = [...(cfg.allowedRoots || []), resolved];
    saveConfig(cfg);
    return true;
  }
  return false;
}

async function runCliSetup() {
  const args = process.argv.slice(2);
  const cfg = loadConfig();

  // Handle non-interactive flags
  let mutated = false;
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--add-workspace" || args[i] === "-w") && args[i + 1]) {
      const target = args[++i];
      const added = addAllowedWorkspace(cfg, target);
      console.log(added ? `[setup] Added workspace: ${path.resolve(target)}` : `[setup] Already allowed: ${path.resolve(target)}`);
      mutated = true;
    } else if (args[i] === "--effort" && args[i + 1]) {
      const eff = args[++i];
      if (!["low", "medium", "high"].includes(eff)) {
        throw new Error("--effort must be low | medium | high");
      }
      cfg.defaultEffort = eff;
      saveConfig(cfg);
      console.log(`[setup] Default effort set to: ${eff}`);
      mutated = true;
    } else if (args[i] === "--port" && args[i + 1]) {
      cfg.port = Number(args[++i]);
      saveConfig(cfg);
      console.log(`[setup] Port set to: ${cfg.port}`);
      mutated = true;
    }
  }

  // 1. Check agy
  const agyBin = detectAgyBinary();
  cfg.agyPath = agyBin;
  saveConfig(cfg);
  const agyCheck = spawnSync(agyBin, ["--version"], { encoding: "utf8", windowsHide: true });
  if (agyCheck.status === 0) {
    console.log(`[setup] OK: Antigravity CLI found (${agyBin}, v${agyCheck.stdout.trim()})`);
  } else {
    console.warn(`[setup] WARNING: Could not execute "${agyBin}". Install Antigravity CLI from https://antigravity.google and set agyPath in ${CONFIG_PATH}.`);
  }

  // 2. Ensure cloudflared
  const cfBin = await ensureCloudflared();
  console.log(`[setup] OK: cloudflared ready (${cfBin})`);

  // 3. Optional interactive workspace prompt if no flags passed
  if (!mutated && process.stdin.isTTY) {
    const rl = readline.createInterface({ input, output });
    try {
      console.log(`\nCurrent allowed workspaces:\n  - ${cfg.allowedRoots.join("\n  - ")}`);
      const extra = (await rl.question("\nAdd a project folder path to allow (Enter to skip): ")).trim();
      if (extra) {
        addAllowedWorkspace(cfg, extra);
        console.log(`[setup] Added workspace: ${path.resolve(extra)}`);
      }
    } finally {
      rl.close();
    }
  }

  console.log(`\n[setup] Config saved at: ${CONFIG_PATH}`);
  console.log(`[setup] Next step: run "npm run bridge" to start the server & get your Gemini MCP URL.`);
}

// Run only when executed directly
if (process.argv[1] && path.resolve(process.argv[1]).endsWith("setup.mjs")) {
  runCliSetup().catch((err) => {
    console.error(`[setup] Error: ${err.message}`);
    process.exit(1);
  });
}
