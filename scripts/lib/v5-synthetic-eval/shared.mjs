/**
 * Shared constants and filesystem/integrity helpers for exact V5 synthetic
 * evaluation arm execution.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

export const SHA256_RE = /^[0-9a-f]{64}$/;
export const COMMIT_RE = /^[0-9a-f]{40}$/;
export const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
export const CASE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
export const MODEL_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
export const PEER_ID_RE = /^[A-Za-z0-9_-]{8,160}$/;
export const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const DEFAULT_TIMEOUT_SECONDS = 900;
// One bounded capture may span the current 45-minute platform turn-lease TTL.
// The runtime can renew that lease; this cap only bounds one unattended eval.
export const MAX_TIMEOUT_SECONDS = 2_700;
export const HELPER_TIMEOUT_MS = 180_000;
// The turn timeout starts only after relay readiness. The helper also needs
// 120s for readiness, 60s for post-final billing persistence, 10s for the
// clean WebSocket close, plus 20s of process-boundary margin.
export const TURN_HELPER_FIXED_OVERHEAD_MS = 210_000;
export const EMPTY_TREE_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const SCRATCH_INPUT_NAMES = [
  "workspace",
  "browserCliScratch",
  "browserMcpScratch",
  "sharedSkillsScratch",
  "skillDraftsScratch",
  "skillEvalsScratch",
  "agentSkillsScratch",
];
export const REQUIRED_STANDARD_SCRATCH_NAMES = [
  "workspace",
  "browserCli",
  "browserMcp",
];
export const OPTIONAL_STANDARD_SKILL_STATE_NAMES = [
  "sharedSkills",
  "skillDrafts",
  "skillEvals",
  "agentSkills",
];

export function turnHelperTimeoutMs(turnTimeoutSeconds) {
  return turnTimeoutSeconds * 1_000 + TURN_HELPER_FIXED_OVERHEAD_MS;
}

export function fail(message) {
  throw new Error(message);
}

export function assertRootOwnedSafe(path, kind, exactMode) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) fail(`${path} must not be a symlink`);
  if (stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
    fail(`${path} must be root-owned and not group/other writable`);
  }
  if (kind === "file" ? !stat.isFile() : !stat.isDirectory()) {
    fail(`${path} has the wrong type`);
  }
  if (exactMode !== undefined && (stat.mode & 0o777) !== exactMode) {
    fail(`${path} must have mode ${exactMode.toString(8)}`);
  }
  return stat;
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function safeWriteExclusive(path, bytes, mode = 0o600) {
  const fd = openSync(path, "wx", mode);
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
  chmodSync(path, mode);
}
