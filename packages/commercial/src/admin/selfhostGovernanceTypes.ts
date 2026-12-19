/**
 * OCV5-914 — Shared types, validators, and error model for the Selfhost Visual
 * Governance Control Plane (L3 admin-ops).
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  GOVERNANCE_APPROVAL_ID_RE, type AutoAuditGovernanceApprovalRequest, type DecideGovernanceApprovalRequest,
  type GovernanceAgentAuditResult, type GovernanceAgentAuditVerdict, type GovernanceApprovalClassification,
  type GovernanceApprovalDecision, type GovernanceApprovalKind, type GovernanceApprovalMode,
  type GovernanceApprovalPolicy, type GovernanceApprovalRecommendation, type GovernanceApprovalStatus,
  type GovernanceAuditItem, type GovernanceBreakerState, type GovernanceCockpitGauge, type GovernanceCockpitSummary,
  type GovernanceEffectiveMode, type GovernanceMode, type GovernanceModeState, type GovernanceOverviewResponse,
  type GovernanceResumeStatus, type GovernanceRiskCategory, type GovernanceSafetyLight,
  type GovernanceSafetyLightKey, type GovernanceStewardVerdict, type PendingGovernanceApproval,
  type SafetyLightLevel,
} from "@openclaude/protocol/selfhostGovernance";

export {
  GOVERNANCE_APPROVAL_ID_RE, type AutoAuditGovernanceApprovalRequest, type DecideGovernanceApprovalRequest,
  type GovernanceAgentAuditResult, type GovernanceAgentAuditVerdict, type GovernanceApprovalClassification,
  type GovernanceApprovalDecision, type GovernanceApprovalKind, type GovernanceApprovalMode,
  type GovernanceApprovalPolicy, type GovernanceApprovalRecommendation, type GovernanceApprovalStatus,
  type GovernanceAuditItem, type GovernanceBreakerState, type GovernanceCockpitGauge, type GovernanceCockpitSummary,
  type GovernanceEffectiveMode, type GovernanceMode, type GovernanceModeState, type GovernanceOverviewResponse,
  type GovernanceResumeStatus, type GovernanceRiskCategory, type GovernanceSafetyLight,
  type GovernanceSafetyLightKey, type GovernanceStewardVerdict, type PendingGovernanceApproval,
  type SafetyLightLevel,
};

export type DecideGovernanceApprovalInput = DecideGovernanceApprovalRequest;

export interface ExecFileOptions {
  timeout: number;
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  maxBuffer?: number;
}
export interface ExecFileResult { stdout: string; stderr: string; }
export type ExecFileFn = (file: string, args: readonly string[], options: ExecFileOptions) => Promise<ExecFileResult>;
export type CheckDeployBusyFn = (lockPath: string) => Promise<{ busy: boolean; detail?: string }>;
export type ReadRepoHeadShaFn = (repoRoot: string) => Promise<string | null>;
export interface ProbeUnitStatusResult {
  status: "running" | "completed" | "failed" | "unknown";
  detail?: string;
}
export type ProbeUnitStatusFn = (unitName: string) => Promise<ProbeUnitStatusResult>;

export interface SpawnDetachedDeployInput {
  unitName: string;
  deployScriptPath: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd?: string;
  approvalId?: string;
  targetSha?: string;
  governorBin?: string;
  governorRoot?: string;
}
export interface SpawnDetachedDeployResult { started: boolean; unitName: string; detail?: string; }
export type SpawnDetachedDeployFn = (input: SpawnDetachedDeployInput) => Promise<SpawnDetachedDeployResult>;

export interface SelfhostGovernanceConfig {
  governorRoot: string;
  governorBin: string;
  cockpitDir?: string;
  deployScriptPath?: string;
  repoRoot?: string;
  deployLockPath?: string;
  systemdRunBin?: string;
  systemctlBin?: string;
  commandTimeoutMs?: number;
  auditModel?: string;
  auditTimeoutMs?: number;
  commandPath?: string;
  commandEnv?: Readonly<Record<string, string>>;
  githubRepo?: string;
  hostname?: string;
  execFileFn?: ExecFileFn;
  checkDeployBusyFn?: CheckDeployBusyFn;
  readRepoHeadShaFn?: ReadRepoHeadShaFn;
  probeUnitStatusFn?: ProbeUnitStatusFn;
  spawnDetachedDeployFn?: SpawnDetachedDeployFn;
  now?: () => Date;
}

export interface SelfhostGovernanceService {
  getOverview(): Promise<GovernanceOverviewResponse>;
  getHostMoveDrill(): Promise<import("@openclaude/protocol/selfhostGovernance").HostMoveDrill>;
  startHostMoveDrill(): Promise<import("@openclaude/protocol/selfhostGovernance").HostMoveDrill>;
  inspectHostMove(): Promise<import("@openclaude/protocol/selfhostGovernance").HostMovePreflight>;
  getApproval(id: string): Promise<PendingGovernanceApproval>;
  setMode(mode: GovernanceMode, reason: string, actor: string): Promise<GovernanceModeState>;
  unlockBreaker(reason: string, actor: string): Promise<GovernanceBreakerState>;
  decideApproval(id: string, input: DecideGovernanceApprovalInput, actor: string): Promise<PendingGovernanceApproval>;
  resumeApproval(id: string, actor: string): Promise<PendingGovernanceApproval>;
  autoAuditApproval(id: string, input: AutoAuditGovernanceApprovalRequest, actor: string): Promise<PendingGovernanceApproval>;
  autoAuditBreaker(reason: string | undefined, actor: string): Promise<{ breaker: GovernanceBreakerState; approval?: PendingGovernanceApproval }>;
}

export type GovernanceErrorCode =
  | "VALIDATION"
  | "NOT_FOUND"
  | "CONFLICT_ALREADY_RESOLVED"
  | "RESUME_ALREADY_CLAIMED"
  | "COMMERCIAL_BRANCH_FORBIDDEN"
  | "BREAKER_TRIPPED_USE_UNLOCK"
  | "PREFLIGHT_UNAVAILABLE"
  | "DRILL_UNAVAILABLE"
  | "GOVERNOR_FAILED"
  | "INVALID_APPROVAL_FILE";

export class GovernanceServiceError extends Error {
  readonly status: number;
  readonly code: GovernanceErrorCode;
  readonly approval?: PendingGovernanceApproval;
  constructor(
    status: number,
    code: GovernanceErrorCode,
    message: string,
    options?: { approval?: PendingGovernanceApproval },
  ) {
    super(message);
    this.name = "GovernanceServiceError";
    this.status = status;
    this.code = code;
    this.approval = options?.approval;
  }
}

const VALID_MODES: ReadonlySet<string> = new Set<GovernanceMode>(["autonomous", "debt_first", "emergency_stop"]);
const SHA64_RE = /^[0-9a-f]{64}$/;
const PROD_HOST_BLACKLIST: ReadonlySet<string> = new Set(["kl-mirror", "ser135234097086"]);
const MAX_SINGLE_TRUNK_CONFIG_BYTES = 64 * 1024;

function isUnderOptOpenclaude(p: string): boolean {
  return p === "/opt/openclaude" || p.startsWith("/opt/openclaude/");
}

function isOptOpenclaudeRoot(governorRoot: string): boolean {
  const trimmed = governorRoot.trim();
  if (!trimmed) return false;
  const norm = path.normalize(trimmed);
  const abs = path.resolve(norm);
  let real = abs;
  try {
    real = realpathSync(abs);
  } catch {
    real = abs;
  }
  return isUnderOptOpenclaude(norm) || isUnderOptOpenclaude(abs) || isUnderOptOpenclaude(real);
}

export function isValidGovernanceApprovalId(id: string): boolean { return GOVERNANCE_APPROVAL_ID_RE.test(id); }
export function isValidGovernanceMode(value: string): value is GovernanceMode { return VALID_MODES.has(value); }
export function isCommercialGovernanceBranch(branch: string): boolean {
  const norm = branch.trim().replace(/^(?:refs\/heads\/|origin\/)/, "");
  return norm === "feat/v5-aurora-rewrite" || norm.includes("v5-aurora-rewrite");
}

/**
 * Fail-closed validator for `<governorRoot>/control/single-trunk-dogfood.json`.
 * Mirrors `oc-governor.sh` / `agent-audit-approval.sh`:
 *   - Real OS hostname in PROD_HOST_BLACKLIST (`kl-mirror`, `ser135234097086`) always returns null.
 *   - Hostname test overrides are forbidden whenever `governorRoot` (or its realpath) is under `/opt/openclaude/`.
 *   - Walks every directory component verifying non-symlink/directory (and root owner + non-group/world-writable
 *     under `/opt/openclaude/` regardless of caller uid), opens config with `O_NOFOLLOW | O_RDONLY | O_NONBLOCK`,
 *     validates `fstatSync(fd)` and reads directly from the same fd.
 */
export function resolveTrustedSingleTrunkBranch(
  governorRoot: string,
  options?: { hostname?: string },
): string | null {
  const realHost = os.hostname();
  if (PROD_HOST_BLACKLIST.has(realHost)) return null;
  if (typeof governorRoot !== "string" || !governorRoot.trim()) return null;

  const trimmedRoot = governorRoot.trim();
  if (trimmedRoot.split(/[\\/]/).includes("..")) return null;
  const normRoot = path.normalize(trimmedRoot);
  const absRoot = path.resolve(normRoot);
  const inOpt = isOptOpenclaudeRoot(trimmedRoot);
  const hostNow = (!inOpt && options?.hostname?.trim()) || realHost;
  if (PROD_HOST_BLACKLIST.has(hostNow)) return null;

  const ctrlDir = path.join(absRoot, "control");
  const segments = ctrlDir.split(path.sep).filter(Boolean);
  const verifiedAncestors: Array<{ dirPath: string; dev: number; ino: number }> = [];
  let curPath: string = path.sep;
  try {
    for (const seg of segments) {
      curPath = curPath === path.sep ? `${path.sep}${seg}` : `${curPath}${path.sep}${seg}`;
      const dst = lstatSync(curPath);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
      if (isUnderOptOpenclaude(curPath)) {
        if (dst.uid !== 0 || (dst.mode & 0o022) !== 0) return null;
      } else if (curPath === absRoot || curPath === ctrlDir) {
        if ((dst.mode & 0o022) !== 0) return null;
      }
      verifiedAncestors.push({ dirPath: curPath, dev: dst.dev, ino: dst.ino });
    }
  } catch {
    return null;
  }

  const cfgPath = path.join(ctrlDir, "single-trunk-dogfood.json");
  let fd = -1;
  try {
    const openFlags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(cfgPath, openFlags);
    const fst = fstatSync(fd);
    if (!fst.isFile()) return null;
    if ((fst.mode & 0o022) !== 0) return null;
    if (inOpt && fst.uid !== 0) return null;
    if (fst.size > MAX_SINGLE_TRUNK_CONFIG_BYTES) return null;

    // Re-verify every ancestor directory inode + parent realpath + leaf inode to close TOCTOU window
    for (const anc of verifiedAncestors) {
      const reSt = lstatSync(anc.dirPath);
      if (reSt.isSymbolicLink() || !reSt.isDirectory() || reSt.dev !== anc.dev || reSt.ino !== anc.ino) {
        return null;
      }
    }
    if (realpathSync(ctrlDir) !== ctrlDir) return null;
    const lst = lstatSync(cfgPath);
    if (lst.isSymbolicLink() || lst.dev !== fst.dev || lst.ino !== fst.ino) return null;

    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(8192);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_SINGLE_TRUNK_CONFIG_BYTES) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const doc = parsed as Record<string, unknown>;
    if (typeof doc.schemaVersion !== "number" || doc.schemaVersion !== 1) return null;
    if (doc.enabled !== true) return null;
    if (
      typeof doc.host !== "string" ||
      !doc.host.trim() ||
      PROD_HOST_BLACKLIST.has(doc.host) ||
      doc.host !== hostNow
    ) {
      return null;
    }
    if (typeof doc.trunkBranch !== "string" || !doc.trunkBranch.trim()) return null;
    return doc.trunkBranch.trim();
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

export function isBlockedGovernanceBranch(
  branch: string,
  governorRoot: string,
  options?: { hostname?: string },
): boolean {
  const realHost = os.hostname();
  if (PROD_HOST_BLACKLIST.has(realHost)) return true;
  const inOpt = isOptOpenclaudeRoot(governorRoot);
  const hostNow = (!inOpt && options?.hostname?.trim()) || realHost;
  if (PROD_HOST_BLACKLIST.has(hostNow)) return true;

  if (!isCommercialGovernanceBranch(branch)) return false;
  const norm = branch.trim().replace(/^(?:refs\/heads\/|origin\/)/, "");
  const trustedTrunk = resolveTrustedSingleTrunkBranch(governorRoot, options);
  return trustedTrunk !== norm;
}

export function validateGovernanceReason(raw: string, fieldName: string): string {
  if (typeof raw !== "string" || /[\r\n\0]/.test(raw)) {
    throw new GovernanceServiceError(400, "VALIDATION", `${fieldName} must be a single-line string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length < 4 || trimmed.length > 400) {
    throw new GovernanceServiceError(400, "VALIDATION", `${fieldName} must be between 4 and 400 characters`);
  }
  return trimmed;
}

export function validateGovernanceOptionalText(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || /[\r\n\0]/.test(raw)) {
    throw new GovernanceServiceError(400, "VALIDATION", `${fieldName} must be a single-line string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > 400) throw new GovernanceServiceError(400, "VALIDATION", `${fieldName} must be <= 400 characters`);
  return trimmed;
}

export function validateGovernanceExpectedLocks(id: string, input: { expectedVersion?: number; expectedSha256?: string }): void {
  if (!isValidGovernanceApprovalId(id)) throw new GovernanceServiceError(400, "VALIDATION", "invalid approval id");
  if (input.expectedVersion !== undefined && (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1)) {
    throw new GovernanceServiceError(400, "VALIDATION", "expectedVersion must be a positive integer");
  }
  if (input.expectedSha256 !== undefined && !SHA64_RE.test(input.expectedSha256)) {
    throw new GovernanceServiceError(400, "VALIDATION", "expectedSha256 must be a 64-char lowercase hex digest");
  }
}

export function validateGovernanceDecideInput(id: string, input: DecideGovernanceApprovalInput): { note?: string } {
  validateGovernanceExpectedLocks(id, input);
  if (input.decision !== "approve" && input.decision !== "reject") {
    throw new GovernanceServiceError(400, "VALIDATION", "decision must be 'approve' or 'reject'");
  }
  return { note: validateGovernanceOptionalText(input.note, "note") };
}

export function assertGovernanceExpectedMatch(
  current: PendingGovernanceApproval,
  input: { expectedVersion?: number; expectedSha256?: string },
): { expVer?: number; expSha?: string } {
  if (
    (input.expectedVersion !== undefined && current.version !== undefined && current.version !== input.expectedVersion) ||
    (input.expectedSha256 !== undefined && current.sha256 !== undefined && current.sha256 !== input.expectedSha256)
  ) {
    throw new GovernanceServiceError(409, "CONFLICT_ALREADY_RESOLVED", `approval ${current.id} changed since it was loaded`, { approval: current });
  }
  return { expVer: input.expectedVersion ?? current.version, expSha: input.expectedSha256 ?? current.sha256 };
}
