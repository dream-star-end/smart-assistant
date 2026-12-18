/** Fixed, read-only inventory. Do not expose a path, shell, key, mode or destination. */
import type { HostMoveIssue, HostMovePreflight } from "@openclaude/protocol/selfhostGovernance";
import { z } from "zod";
import { GovernanceServiceError, type ExecFileFn } from "./selfhostGovernanceTypes.js";

const count = z.int().nonnegative();
const stamp = z.iso.datetime({ offset: true });
const tier = z.strictObject({
  result: z.enum(["ok", "skipped_over_cap", "skipped_deploy_busy", "skipped_low_disk", "unavailable"]),
  fresh: z.boolean(),
  passed: z.boolean(),
  lastOkAt: stamp.nullable(),
  receiptPresent: z.boolean(),
});
const volumeCodes = new Set([
  "unresolved_account", "no_installed_history", "ambiguous_hosts", "unfinished_install",
  "unclassified", "retained_after_deletion", "orphan", "duplicate", "ownership_mismatch",
  "newer_than_install", "missing",
]);

// Reject schema changes rather than accidentally publishing new diagnostic fields.
const report = z.strictObject({
  domain: z.literal("oc-v5-source-preflight/v1"),
  capturedAt: stamp,
  release: z.string().regex(/^[a-f0-9]{40}$/),
  scopeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  canCutover: z.literal(false),
  issues: z.array(z.enum(["core", "coreOffsite", "full", "full_receipt", "volumes", "topology"])),
  databaseBytes: count,
  otherDatabases: count,
  dockerFreeGiB: z.number().nonnegative(),
  localSqliteCandidates: count,
  commercialBackupTimerActive: z.boolean(),
  neverInstalled: count,
  volumes: z.strictObject({
    installedUsers: count, noActiveContainer: count, excludedDeleted: count,
    expected: count, observed: count,
    issues: z.record(z.string().refine((k) => volumeCodes.has(k)), z.int().positive()),
  }),
  backup: z.strictObject({ core: tier, coreOffsite: tier, full: tier }),
  logicalWal: z.boolean(),
  identityGaps: count,
  requires: z.tuple([
    z.literal("dependencies"), z.literal("registered_target"), z.literal("isolated_restore"),
    z.literal("single_writer_fence"), z.literal("owner_approval"),
  ]),
});

function consistent(data: HostMovePreflight): boolean {
  const { volumes, backup, issues } = data;
  if (volumes.expected !== 5 * volumes.installedUsers || volumes.noActiveContainer > volumes.installedUsers) return false;
  const badVolumes = Object.keys(volumes.issues).length > 0;
  if (!badVolumes && (!volumes.expected || volumes.observed !== volumes.expected)) return false;
  const expected: HostMoveIssue[] = [];
  for (const key of ["core", "coreOffsite", "full"] as const) {
    const item = backup[key];
    if (item.passed && !(item.result === "ok" && item.fresh && item.lastOkAt)) return false;
    if (!item.passed) expected.push(key);
  }
  if (!backup.full.receiptPresent) expected.push("full_receipt");
  if (badVolumes) expected.push("volumes");
  if (issues.includes("topology")) expected.push("topology");
  return expected.length === issues.length && expected.every((k, i) => k === issues[i]);
}

export function createHostMoveInspector(exec: ExecFileFn) {
  let pending: Promise<HostMovePreflight> | undefined;
  let nextAllowed = 0;
  async function inspect(): Promise<HostMovePreflight> {
    try {
      // timeout manages the whole process group, including psql/docker, before
      // execFile's independent ceiling. No inherited service secrets or PYTHONPATH.
      const { stdout } = await exec("/usr/bin/timeout", [
        "--kill-after=2s", "12s", "/usr/bin/python3", "-EsB",
        "scripts/host-move/source_plan.py", "--selfhost",
      ], {
        cwd: "/opt/openclaude/openclaude-v5-selfhost-live",
        env: { PATH: "/usr/bin:/usr/sbin:/bin", LC_ALL: "C" },
        timeout: 15_000, maxBuffer: 16_384,
      });
      const data = report.parse(JSON.parse(stdout));
      if (!consistent(data)) throw new Error("inconsistent source inspection");
      return data;
    } catch {
      // exec errors may contain stderr, argv or private metadata. Never forward.
      throw new GovernanceServiceError(503, "PREFLIGHT_UNAVAILABLE", "本次未能完整核对源机，请稍后重新检查。");
    }
  }
  return (): Promise<HostMovePreflight> => {
    if (pending) return pending;
    if (Date.now() < nextAllowed) {
      return Promise.reject(new GovernanceServiceError(429, "PREFLIGHT_UNAVAILABLE", "检查过于频繁，请稍后重试。"));
    }
    nextAllowed = Date.now() + 5_000;
    pending = inspect().finally(() => { pending = undefined; });
    return pending;
  };
}
