import type { HostMovePreflight } from "@openclaude/protocol/selfhostGovernance";

const ok = {
  result: "ok", fresh: true, passed: true, lastOkAt: "2026-12-18T10:01:20+00:00", receiptPresent: false,
} as const;
export const samplePreflight: HostMovePreflight = {
  domain: "oc-v5-source-preflight/v1", capturedAt: "2026-12-18T10:01:25.123456+00:00", release: "7".repeat(40),
  scopeDigest: "b".repeat(64), canCutover: false, issues: ["full", "full_receipt"], databaseBytes: 1234,
  otherDatabases: 3, dockerFreeGiB: 16.2, localSqliteCandidates: 2, commercialBackupTimerActive: true,
  neverInstalled: 3, logicalWal: false, identityGaps: 1,
  volumes: { installedUsers: 11, noActiveContainer: 10, excludedDeleted: 0, expected: 55, observed: 55, issues: {} },
  backup: { core: ok, coreOffsite: ok, full: { ...ok, result: "skipped_over_cap", passed: false, fresh: false } },
  requires: ["dependencies", "registered_target", "isolated_restore", "single_writer_fence", "owner_approval"],
};
