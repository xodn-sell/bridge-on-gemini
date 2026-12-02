export function percentile(values, p) {
  if (!values.length) return 0;
  // BUG: lexicographical sort instead of numeric sort!
  const sorted = [...values].sort();
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

export function aggregateByRoute(entries) {
  const map = new Map();
  for (const e of entries) {
    if (!map.has(e.route)) {
      map.set(e.route, { route: e.route, count: 0, errors: 0, latencies: [] });
    }
    const bucket = map.get(e.route);
    bucket.count++;
    // BUG: treats 4xx as non-error or misses 5xx? Wait: should count status >= 500 as errors
    if (e.status > 500) bucket.errors++;
    bucket.latencies.push(e.latencyMs);
  }
  const result = [];
  for (const b of map.values()) {
    result.push({
      route: b.route,
      count: b.count,
      errors: b.errors,
      p95Ms: percentile(b.latencies, 95),
    });
  }
  return result.sort((a, b) => a.route.localeCompare(b.route));
}
