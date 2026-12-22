import { createLimitRegistry, type LimitDeclaration } from "@openclaude/kernel";

function bound(id: string, value: number, unit: string, rationale: string,
  tier: "L1_protocol" | "L2_budget" = "L2_budget"): LimitDeclaration {
  return { id: "science." + id, domain: "science", owner: "research", value, unit, tier, rationale,
    onHit: unit === "jobs" ? "backpressure" : "fail_loud" };
}

// Transport and capacity budgets are distinct from execution time. There is
// deliberately no queue expiry or inactivity deadline for a running program.
const registry = createLimitRegistry({ initial: [
  bound("csv_bytes", 1024 ** 2, "bytes", "Match the ScienceBoard numeric CSV reader and bound each durable result", "L1_protocol"),
  bound("script_bytes", 65536, "bytes", "Bound per-job source payload in the persistent queue and sandbox handoff"),
  bound("body_bytes", 2 * 1024 ** 2, "bytes", "Permit a full input CSV plus JSON escaping and bounded source", "L1_protocol"),
  bound("pending", 64, "jobs", "Bound queued source and data storage for the single local execution slot"),
  bound("pending_user", 4, "jobs", "Reserve queue capacity for other owners and apply backpressure to one client"),
  bound("notice_attempts", 24, "attempts", "Allow exponential redelivery beyond three hours without permanent orphan retries"),
  bound("execution_seconds", 3 * 3600, "seconds", "Requested wall time from actual execution start; waiting and observation do not consume it"),
] });
export const csvBytes = registry.resolve("science.csv_bytes");
export const scriptBytes = registry.resolve("science.script_bytes");
export const bodyBytes = registry.resolve("science.body_bytes");
export const pendingCapacity = registry.resolve("science.pending");
export const ownerCapacity = registry.resolve("science.pending_user");
export const noticeAttempts = registry.resolve("science.notice_attempts");
export const executionSeconds = registry.resolve("science.execution_seconds");
