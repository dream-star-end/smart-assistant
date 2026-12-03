/**
 * OCV5-914 — Shared types, validators, and error model for the Selfhost Visual
 * Governance Control Plane (L3 admin-ops).
 */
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
  execFileFn?: ExecFileFn;
  checkDeployBusyFn?: CheckDeployBusyFn;
  readRepoHeadShaFn?: ReadRepoHeadShaFn;
  probeUnitStatusFn?: ProbeUnitStatusFn;
  spawnDetachedDeployFn?: SpawnDetachedDeployFn;
  now?: () => Date;
}

export interface SelfhostGovernanceService {
  getOverview(): Promise<GovernanceOverviewResponse>;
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

export function isValidGovernanceApprovalId(id: string): boolean { return GOVERNANCE_APPROVAL_ID_RE.test(id); }
export function isValidGovernanceMode(value: string): value is GovernanceMode { return VALID_MODES.has(value); }
export function isCommercialGovernanceBranch(branch: string): boolean {
  const norm = branch.trim().replace(/^(?:refs\/heads\/|origin\/)/, "");
  return norm === "feat/v5-aurora-rewrite" || norm.includes("v5-aurora-rewrite");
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
