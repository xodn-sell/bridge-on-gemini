// Parses lines of format: "2026-12-01T10:00:00Z | INFO | /api/users | 42ms | 200"
export function parseLogLines(rawText) {
  const entries = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split("|").map((p) => p.trim());
    if (parts.length !== 5) continue;
    const [timestamp, level, route, latencyRaw, statusRaw] = parts;
    // BUG: parseInt fails cleanly only if valid, and timestamp is not validated
    const latencyMs = Number(latencyRaw.replace("ms", ""));
    const status = Number(statusRaw);
    entries.push({ timestamp, level, route, latencyMs, status });
  }
  return entries;
}
