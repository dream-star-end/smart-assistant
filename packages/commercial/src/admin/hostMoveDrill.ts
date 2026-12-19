/** Fixed synthetic rehearsal controller. No data or destination comes from HTTP. */
import type { HostMoveDrill } from "@openclaude/protocol/selfhostGovernance";
import { z } from "zod";
import { GovernanceServiceError, type ExecFileFn } from "./selfhostGovernanceTypes.js";

const release = z.string().regex(/^[a-f0-9]{40}$/);
const stamp = z.iso.datetime({ offset: true }).refine((v) => /(?:Z|\+00:00)$/.test(v));
const bytes = z.int().nonnegative();
const report = z.strictObject({
  domain: z.literal("oc-v5-drill/v1"),
  release,
  configured: z.boolean(),
  synthetic: z.literal(true),
  canCutover: z.literal(false),
  state: z.enum(["unconfigured", "idle", "starting", "running", "passed", "failed", "interrupted"]),
  runId: z.string().regex(/^[a-f0-9]{32}$/).nullable(),
  runRelease: release.nullable(),
  updatedAt: stamp.nullable(),
  phase: z.enum(["none", "precheck", "isolation", "transfer", "restore", "cleanup", "complete"]),
  reason: z.enum(["policy", "resources", "isolation", "transfer", "restore", "cleanup", "interrupted", "internal"]).nullable(),
  evidence: z.strictObject({
    profiles: z.literal(2), cases: z.literal(4), volumes: z.literal(10), missed: z.literal(3),
    peakMiB: z.int().positive().max(3072), peakTasks: z.int().positive().max(128),
    oom: z.literal(0), servicesStable: z.literal(true), cleaned: z.literal(true),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).nullable(),
  capacity: z.strictObject({
    measuredAt: stamp, capBytes: z.int().positive(), usedBytes: bytes, coexistBytes: bytes, shortfallBytes: bytes,
  }).nullable(),
});

function consistent(data: HostMoveDrill): boolean {
  const { state, phase, reason, capacity } = data;
  if (data.configured !== (state !== "unconfigured")) return false;
  const empty = state === "idle" || state === "unconfigured";
  if ([data.runId, data.runRelease, data.updatedAt].some((v) => (v === null) !== empty)) return false;
  if (empty !== (phase === "none") || (phase === "complete") !== (state === "passed")) return false;
  if ((state === "passed") !== (data.evidence !== null)) return false;
  if ((state === "failed" || state === "interrupted") !== (reason !== null)) return false;
  if ((state === "interrupted") !== (reason === "interrupted")) return false;
  return capacity === null || (capacity.coexistBytes >= capacity.usedBytes &&
    capacity.shortfallBytes === Math.max(0, capacity.coexistBytes - capacity.capBytes));
}

export function createHostMoveDrill(exec: ExecFileFn) {
  let pending: Promise<HostMoveDrill> | undefined;
  let starting = false;
  let nextRead = 0;
  let nextStart = 0;

  async function invoke(action: "--status" | "--start"): Promise<HostMoveDrill> {
    try {
      const { stdout } = await exec("/usr/bin/timeout", [
        "--kill-after=2s", "12s", "/usr/bin/python3", "-EsB", "scripts/host-move/rehearsal_ctl.py", action,
      ], {
        cwd: "/opt/openclaude/openclaude-v5-selfhost-live",
        env: { PATH: "/usr/bin:/usr/sbin:/bin", LC_ALL: "C" },
        timeout: 15_000, maxBuffer: 16_384,
      });
      const status = report.parse(JSON.parse(stdout));
      if (!consistent(status)) throw new Error("inconsistent drill report");
      return status;
    } catch {
      // A timeout does not prove the launch failed. Never retry a POST here.
      throw new GovernanceServiceError(503, "DRILL_UNAVAILABLE", "无法确认演练状态，请刷新状态后再决定是否重试。");
    }
  }

  return {
    async getHostMoveDrill(): Promise<HostMoveDrill> {
      if (pending) return pending;
      if (starting || Date.now() < nextRead) {
        throw new GovernanceServiceError(429, "DRILL_UNAVAILABLE", "状态查询过于频繁，请稍后再试。");
      }
      nextRead = Date.now() + 1_000;
      const read = invoke("--status");
      pending = read;
      try {
        return await read;
      } finally {
        if (pending === read) pending = undefined;
      }
    },
    async startHostMoveDrill(): Promise<HostMoveDrill> {
      // Cross-process exclusivity belongs to the controller, not the HTTP process.
      if (starting || Date.now() < nextStart) {
        throw new GovernanceServiceError(429, "DRILL_UNAVAILABLE", "刚刚已请求演练，请先查看状态。");
      }
      // A read started before this POST must not be reused after it returns.
      pending = undefined;
      starting = true;
      nextStart = Date.now() + 10_000;
      try {
        return await invoke("--start");
      } finally {
        starting = false;
      }
    },
  };
}
