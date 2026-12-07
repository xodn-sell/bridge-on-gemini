import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_ROOT = path.resolve(__dirname, "..");
export const CONFIG_PATH = path.join(BRIDGE_ROOT, "config.json");
export const LOGS_DIR = path.join(BRIDGE_ROOT, "logs");
export const BIN_DIR = path.join(BRIDGE_ROOT, "bin");
export const DEFAULT_WORKSPACE = path.join(BRIDGE_ROOT, "workspace");

export function detectAgyBinary() {
  if (process.env.AGY_PATH && fs.existsSync(process.env.AGY_PATH)) {
    return process.env.AGY_PATH;
  }

  const isWin = process.platform === "win32";
  const finder = isWin ? "where" : "which";
  const res = spawnSync(finder, ["agy"], { encoding: "utf8", windowsHide: true });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.trim().split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  }

  const candidates = isWin
    ? [
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin", "agy.exe"),
        path.join(os.homedir(), ".local", "bin", "agy.exe"),
      ]
    : [
        path.join(os.homedir(), ".local", "bin", "agy"),
        "/usr/local/bin/agy",
        "/opt/homebrew/bin/agy",
      ];

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  return isWin ? "agy.exe" : "agy";
}

export function detectCloudflaredBinary() {
  const isWin = process.platform === "win32";
  const localBin = path.join(BIN_DIR, isWin ? "cloudflared.exe" : "cloudflared");
  if (fs.existsSync(localBin)) return localBin;

  const finder = isWin ? "where" : "which";
  const res = spawnSync(finder, ["cloudflared"], { encoding: "utf8", windowsHide: true });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.trim().split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

export function loadConfig() {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.mkdirSync(DEFAULT_WORKSPACE, { recursive: true });

  if (!fs.existsSync(CONFIG_PATH)) {
    const initial = {
      port: 8787,
      host: "127.0.0.1",
      secretToken: crypto.randomBytes(24).toString("hex"),
      agyPath: detectAgyBinary(),
      defaultEffort: "high",
      defaultMode: "auto",
      execTimeoutMs: 240000,
      allowedRoots: [DEFAULT_WORKSPACE],
    };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(initial, null, 2), "utf8");
    return initial;
  }

  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  if (!raw.agyPath || (path.isAbsolute(raw.agyPath) && !fs.existsSync(raw.agyPath))) {
    raw.agyPath = detectAgyBinary();
  }
  return raw;
}

export function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
}

const BLOCKED_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  "appdata",
]);

// config.json holds the MCP secret token, logs/live-url.txt the tunnel URL. Block them for this
// install wherever it lives, and for clones under either repo name.
export function isBridgeSecretFile(p) {
  const norm = path.resolve(p).replace(/\\/g, "/").toLowerCase();
  const root = BRIDGE_ROOT.replace(/\\/g, "/").toLowerCase();
  return [root, "/gemini-agy-bridge", "/bridge-on-gemini"].some(
    (r) => norm.endsWith(`${r}/config.json`) || norm.endsWith(`${r}/logs/live-url.txt`)
  );
}

function assertNotSensitive(candidate) {
  const parts = candidate.split(path.sep).map((s) => s.toLowerCase());
  for (const seg of parts) {
    if (BLOCKED_SEGMENTS.has(seg)) {
      throw new Error(`Access denied: sensitive system/credential directory "${seg}" is blocked.`);
    }
  }
  const joined = parts.join("/");
  if (joined.includes("/.agents/private") || isBridgeSecretFile(candidate)) {
    throw new Error(`Access denied: private credential file "${path.basename(candidate)}" is blocked.`);
  }
  const base = path.basename(candidate).toLowerCase();
  if ((base === ".env" || (base.startsWith(".env.") && !base.endsWith(".example"))) || base === "id_rsa" || base === "id_ed25519") {
    throw new Error(`Access denied: secret file "${base}" is blocked.`);
  }
}

export function resolveAllowedPath(config, targetPath) {
  const roots = (config.allowedRoots || []).map((r) => path.resolve(r));
  if (roots.length === 0) {
    throw new Error("No allowedRoots configured in config.json");
  }
  const candidate =
    targetPath && path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(roots[0], targetPath || ".");

  const isWin = process.platform === "win32";
  const norm = (p) => (isWin ? p.toLowerCase() : p);
  const candNorm = norm(candidate);
  const ok = roots.some((root) => {
    const rootNorm = norm(root);
    return candNorm === rootNorm || candNorm.startsWith(rootNorm + path.sep);
  });

  if (!ok) {
    throw new Error(
      `Access denied: "${candidate}" is outside allowedRoots (${roots.join(", ")})`
    );
  }
  assertNotSensitive(candidate);
  return candidate;
}

export function appendLog(filename, entry) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
  fs.appendFileSync(path.join(LOGS_DIR, filename), line, "utf8");
}
