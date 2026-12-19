/**
 * OCV5-914 — Shared DTO contracts for the Selfhost Visual Governance Control Plane.
 *
 * Consumed by both `@openclaude/commercial` (backend service/HTTP) and `web-react`
 * (governance admin console & chat IUI card) to keep one authoritative schema with
 * zero cross-package duplication.
 */

export const GOVERNANCE_APPROVAL_ID_RE = /^gov-[a-z0-9_-]{4,80}$/;

export type GovernanceMode = "autonomous" | "debt_first" | "emergency_stop";
export type GovernanceEffectiveMode = GovernanceMode | "unknown";
export type SafetyLightLevel = "green" | "yellow" | "red" | "unknown";
export type GovernanceApprovalKind = "blast_voucher" | "a0_approval" | "breaker_unlock";
export type GovernanceApprovalMode = "agent_auto_strict" | "human_review";
export type GovernanceAgentAuditVerdict = "approve" | "reject" | "error";
export type GovernanceApprovalClassification =
  | "absolute_reject"
  | "human_review_required"
  | "auto_pass";
export type GovernanceRiskCategory = "ux_degradation" | "billing_change";

export interface GovernanceAgentAuditResult {
  verdict: GovernanceAgentAuditVerdict;
  model: string;
  summary: string;
  reason?: string;
  riskLevel?: "low" | "medium" | "high";
  error?: string;
  checkedAt: string;
  durationMs?: number;
}

export interface GovernanceApprovalPolicy {
  mode: GovernanceApprovalMode;
  strictFailClosed: boolean;
  commercialBranchHardLock: boolean;
  auditModel?: string;
}

export interface GovernanceApprovalRecommendation {
  action: "approve" | "reject" | "caution";
  label: string;
  reason: string;
}
export type GovernanceApprovalStatus =
  | "pending"
  | "approving"
  | "approved"
  | "rejected"
  | "expired"
  | "reconcile_required";
export type GovernanceSafetyLightKey =
  | "commercialIsolation"
  | "billingFormulaSafety"
  | "dataIntegrity"
  | "rollbackSafety";
export type GovernanceResumeStatus =
  | "not_started"
  | "starting"
  | "started"
  | "running"
  | "not_started_busy"
  | "head_moved"
  | "completed"
  | "failed"
  | "skipped"
  | "not_applicable";

export interface GovernanceSafetyLight {
  key: GovernanceSafetyLightKey;
  label: string;
  level: SafetyLightLevel;
  detail: string;
}

export interface GovernanceStewardVerdict {
  present: boolean;
  verdict: "approve" | "veto" | "missing" | "invalid";
  authorFamily?: string;
  stewardFamily?: string;
  stewardModel?: string;
  hmacVerified?: boolean;
  summary?: string;
  recordedAt?: string;
}

export interface GovernanceApprovalDecision {
  action: "approve" | "reject";
  decidedBy: string;
  decidedByKind?: "agent_auditor" | "human_admin" | "system";
  decidedAt: string;
  note?: string;
  issuedArtifactId?: string;
  agentAudit?: GovernanceAgentAuditResult;
  resumeStatus?: GovernanceResumeStatus;
  resumeUnit?: string;
  resumeDetail?: string;
  resumeClaimExpiresAt?: string;
}

export interface PendingGovernanceApproval {
  id: string;
  kind: GovernanceApprovalKind;
  status: GovernanceApprovalStatus;
  code: string;
  scope?: string;
  branch: string;
  sha?: string;
  trainId?: string;
  ticketId?: string;
  title: string;
  plainSummary: string;
  riskCategory?: GovernanceRiskCategory;
  whatChanged?: string;
  whyNeedYou?: string;
  recommendation?: GovernanceApprovalRecommendation;
  approveEffect: string;
  rejectEffect: string;
  files: string[];
  totalChangedFiles?: number;
  safetyLights: GovernanceSafetyLight[];
  stewardVerdict: GovernanceStewardVerdict;
  createdAt: string;
  expiresAt: string;
  version?: number;
  sha256?: string;
  classification?: GovernanceApprovalClassification;
  allowWholeCommit?: boolean;
  lastError?: string;
  agentAudit?: GovernanceAgentAuditResult;
  decision?: GovernanceApprovalDecision;
}

export interface DecideGovernanceApprovalRequest {
  decision: "approve" | "reject";
  note?: string;
  autoResumeTrain?: boolean;
  expectedVersion?: number;
  expectedSha256?: string;
  allowWholeCommit?: boolean;
}

export interface AutoAuditGovernanceApprovalRequest {
  autoResumeTrain?: boolean;
  expectedVersion?: number;
  expectedSha256?: string;
}

export interface GovernanceCockpitGauge {
  id: string;
  title: string;
  light: SafetyLightLevel;
  summary: string;
  metrics: Array<{ label: string; value: string }>;
}

export interface GovernanceAuditItem {
  ts: string;
  action: string;
  label: string;
  actor: string;
  outcome: string;
  detail: string;
}

export interface GovernanceModeState {
  mode: GovernanceMode;
  effectiveMode?: GovernanceEffectiveMode;
  corrupt?: boolean;
  uninitialized?: boolean;
  autoMergeFrozen: boolean;
  reason: string;
  updatedAt: string;
  updatedBy: string;
}

export interface GovernanceBreakerState {
  tripped: boolean;
  reason?: string;
  train?: string;
  triggeredAt?: string;
  cardLines: string[];
  costTripped: boolean;
  costReason?: string;
  recentRollbacks: number;
  readError?: boolean;
  readErrorMessage?: string;
}

export interface GovernanceCockpitSummary {
  available: boolean;
  generatedAt?: string;
  overallLight: SafetyLightLevel;
  gauges: GovernanceCockpitGauge[];
}

export interface GovernanceOverviewResponse {
  enabled: true;
  approvalPolicy?: GovernanceApprovalPolicy;
  mode: GovernanceModeState;
  breaker: GovernanceBreakerState;
  pendingApprovals: PendingGovernanceApproval[];
  recentDecisions: PendingGovernanceApproval[];
  cockpit: GovernanceCockpitSummary;
  auditTrail: GovernanceAuditItem[];
}

/** Redacted source observations only. Never a plan, approval or activation receipt. */
export type HostMoveTier = "core" | "coreOffsite" | "full";
export type HostMoveIssue = HostMoveTier | "full_receipt" | "volumes" | "topology";
export interface HostMovePreflight {
  domain: "oc-v5-source-preflight/v1";
  capturedAt: string;
  release: string;
  scopeDigest: string;
  canCutover: false;
  issues: HostMoveIssue[];
  databaseBytes: number;
  otherDatabases: number;
  dockerFreeGiB: number;
  localSqliteCandidates: number;
  commercialBackupTimerActive: boolean;
  neverInstalled: number;
  volumes: {
    installedUsers: number;
    noActiveContainer: number;
    excludedDeleted: number;
    expected: number;
    observed: number;
    issues: Record<string, number>;
  };
  backup: Record<HostMoveTier, {
    result: "ok" | "skipped_over_cap" | "skipped_deploy_busy" | "skipped_low_disk" | "unavailable";
    fresh: boolean;
    passed: boolean;
    lastOkAt: string | null;
    receiptPresent: boolean;
  }>;
  logicalWal: boolean;
  identityGaps: number;
  requires: ["dependencies", "registered_target", "isolated_restore", "single_writer_fence", "owner_approval"];
}

/** Only a synthetic isolated drill, never a snapshot, approval or cutover capability. */
export interface HostMoveDrill {
  domain: "oc-v5-drill/v1";
  release: string;
  configured: boolean;
  synthetic: true;
  canCutover: false;
  state: "unconfigured" | "idle" | "starting" | "running" | "passed" | "failed" | "interrupted";
  runId: string | null;
  runRelease: string | null;
  updatedAt: string | null;
  phase: "none" | "precheck" | "isolation" | "transfer" | "restore" | "cleanup" | "complete";
  reason: "policy" | "resources" | "isolation" | "transfer" | "restore" | "cleanup" | "interrupted" | "internal" | null;
  evidence: {
    profiles: 2;
    cases: 4;
    volumes: 10;
    missed: 3;
    peakMiB: number;
    peakTasks: number;
    oom: 0;
    servicesStable: true;
    cleaned: true;
    sha256: string;
  } | null;
  capacity: {
    measuredAt: string;
    capBytes: number;
    usedBytes: number;
    coexistBytes: number;
    shortfallBytes: number;
  } | null;
}
