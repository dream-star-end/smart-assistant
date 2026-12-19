import type { HostMoveDrill, HostMovePreflight } from "@openclaude/protocol/selfhostGovernance";

// Keep future diagnostics out of the portable drill report.
const drillKeys = [
  "domain", "release", "configured", "synthetic", "canCutover", "state", "runId", "runRelease",
  "updatedAt", "phase", "reason", "evidence", "profiles", "cases", "volumes", "missed", "peakMiB",
  "peakTasks", "oom", "servicesStable", "cleaned", "sha256", "capacity", "measuredAt", "capBytes",
  "usedBytes", "coexistBytes", "shortfallBytes",
];

export function download(report: HostMovePreflight | HostMoveDrill) {
  const drill = report.domain === "oc-v5-drill/v1";
  if (drill && (report.state !== "passed" || !report.evidence || !report.runId)) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, drill ? drillKeys : null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = drill
    ? `v5-drill-${report.runId}.json`
    : `v5-preflight-${report.release.slice(0, 9)}-${Date.parse(report.capturedAt)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
