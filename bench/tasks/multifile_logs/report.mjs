import { parseLogLines } from "./parser.mjs";
import { aggregateByRoute } from "./aggregator.mjs";

export function buildLogReport(rawText) {
  const entries = parseLogLines(rawText);
  const routes = aggregateByRoute(entries);
  const totalRequests = entries.length;
  const totalErrors = routes.reduce((acc, r) => acc + r.errors, 0);
  return {
    totalRequests,
    totalErrors,
    routes,
  };
}
