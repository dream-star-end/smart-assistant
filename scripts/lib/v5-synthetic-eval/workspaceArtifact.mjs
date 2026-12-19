/**
 * Workspace artifact verification, durable persistence, and evidence payload
 * assembly for exact synthetic V5 evaluation arms.
 */

import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync } from "node:fs";
import { dirname, posix } from "node:path";

import { SHA256_RE, fail } from "./shared.mjs";

function safeArtifactRelativePath(value) {
  return typeof value === "string"
    && value.length > 0
    && !value.includes("\0")
    && !value.startsWith("/")
    && posix.normalize(value) === value
    && value !== "."
    && value !== ".."
    && !value.startsWith("../");
}

export function verifyWorkspaceArtifactDocument(
  document,
  remote,
  expected,
) {
  if (
    !document
    || typeof document !== "object"
    || Array.isArray(document)
    || document.schemaVersion !== 1
    || document.uid !== expected.uid
    || document.engine !== expected.engine
    || document.agentId !== expected.agentId
    || document.caseId !== expected.caseId
    || document.workspaceMode !== expected.workspaceMode
    || document.containerId !== expected.containerId
    || document.manifestSha !== expected.manifestSha
    || JSON.stringify(document.identity) !== JSON.stringify(expected.identity)
    || JSON.stringify(document.identity) !== JSON.stringify(remote.identity)
    || !Array.isArray(document.entries)
    || document.entries.length !== remote.entryCount
    || document.identity?.state !== remote.state
  ) {
    fail("workspace artifact document identity is invalid");
  }
  if (
    document.identity.state === "absent"
    && document.entries.length !== 0
  ) {
    fail("absent workspace artifact document contains entries");
  }
  const seen = new Set();
  const hash = createHash("sha256");
  let files = 0;
  let directories = 0;
  let completeBytes = 0;
  for (const entry of document.entries) {
    if (
      !entry
      || typeof entry !== "object"
      || Array.isArray(entry)
      || !safeArtifactRelativePath(entry.path)
      || seen.has(entry.path)
      || !Number.isSafeInteger(entry.mode)
      || entry.mode < 0
      || entry.mode > 0o777
    ) {
      fail("workspace artifact entry identity is invalid");
    }
    seen.add(entry.path);
    if (entry.type === "directory") {
      if (
        Object.keys(entry).sort().join(",") !== "mode,path,type"
      ) {
        fail("workspace artifact directory has unexpected fields");
      }
      directories += 1;
      hash.update(`D  ${entry.path}\n`);
      continue;
    }
    if (
      entry.type !== "file"
      || Object.keys(entry).sort().join(",")
        !== "bytes,contentBase64,mode,path,sha256,type"
      || !Number.isSafeInteger(entry.bytes)
      || entry.bytes < 0
      || typeof entry.contentBase64 !== "string"
      || !SHA256_RE.test(entry.sha256 ?? "")
    ) {
      fail("workspace artifact file entry is invalid");
    }
    const bytes = Buffer.from(entry.contentBase64, "base64");
    if (
      bytes.toString("base64") !== entry.contentBase64
      || bytes.length !== entry.bytes
      || createHash("sha256").update(bytes).digest("hex") !== entry.sha256
    ) {
      fail("workspace artifact file bytes are incomplete or corrupted");
    }
    files += 1;
    completeBytes += bytes.length;
    hash.update(`F  ${entry.sha256}  ${entry.path}\n`);
  }
  const identity = document.identity;
  if (identity.state === "tree") {
    if (
      identity.files !== files
      || identity.directories !== directories
      || identity.sha256 !== hash.digest("hex")
    ) {
      fail("workspace artifact tree identity differs from complete entries");
    }
  } else if (
    identity.state !== "absent"
    || files !== 0
    || directories !== 0
  ) {
    fail("workspace artifact state is invalid");
  }
  return { files, directories, completeBytes };
}

export function durablyPersistWorkspaceArtifact(path, sync = fsyncSync) {
  for (const target of [path, dirname(path)]) {
    const fd = openSync(target, "r");
    try {
      sync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

export function buildDryRunSummary(options, evaluationCase, helpers) {
  return {
    applied: false,
    arm: options.arm,
    uid: options.uid,
    engine: options.engine,
    model: options.model,
    pairId: options.pairId,
    order: options.order,
    expectedPromptDeltaSha: options.expectedPromptDeltaSha,
    evaluationCase: {
      id: evaluationCase.id,
      category: evaluationCase.category,
      workspace: evaluationCase.workspace,
      casePackSha256: evaluationCase.sha256,
      promptSha256: evaluationCase.promptSha256,
    },
    baseCommit: options.baseCommit,
    candidateCommit: options.candidateCommit,
    helpers,
    timeoutSeconds: options.timeoutSeconds,
  };
}

export function buildArmEvidenceRecord({
  options,
  evaluationCase,
  startedAt,
  completedAt,
  helpers,
  prepareNonce,
  expectedManifestSha,
  pre,
  standardBefore,
  prepared,
  overlayContainer,
  dynamicInputsPre,
  dynamicInputsPost,
  turn,
  turnEvidence,
  efficiency,
  workspaceArtifact,
  promptEvidence,
  outputPaths,
  post,
  restored,
  restoreSnapshot,
  primaryError,
  cleanupError,
}) {
  return {
    schemaVersion: 4,
    status: primaryError || cleanupError ? "failed" : "completed",
    arm: options.arm,
    uid: options.uid,
    engine: options.engine,
    agentId: options.agentId,
    model: options.model,
    pairId: options.pairId,
    order: options.order,
    expectedPromptDeltaSha: options.expectedPromptDeltaSha,
    evaluationCase: {
      id: evaluationCase.id,
      category: evaluationCase.category,
      workspace: evaluationCase.workspace,
      casePackSha256: evaluationCase.sha256,
      promptSha256: evaluationCase.promptSha256,
    },
    baseCommit: options.baseCommit,
    candidateCommit: options.candidateCommit,
    timeoutSeconds: options.timeoutSeconds,
    startedAt,
    completedAt,
    helpers,
    prepareNonce,
    expectedManifestSha,
    pre,
    standardBefore,
    prepared,
    overlayContainer,
    dynamicInputs: dynamicInputsPre && dynamicInputsPost
      ? { pre: dynamicInputsPre, post: dynamicInputsPost }
      : null,
    turn: turn && {
      peerId: turn.peerId,
      source: turn.source,
      frames: turn.frames,
      resultSha256: turn.source.sha256,
      wallMs: turn.value.wall_ms,
      ttftMs: turn.value.ttft_ms,
      finalTextSha256: createHash("sha256")
        .update(turn.value.final_text)
        .digest("hex"),
    },
    turnEvidence,
    efficiency,
    workspaceArtifact,
    promptEvidence: promptEvidence && {
      ...promptEvidence,
      extraPrompt: {
        ...promptEvidence.extraPrompt,
        capturedPath: outputPaths.extraPrompt,
      },
    },
    post,
    restored,
    restoreSnapshot,
    error: primaryError instanceof Error ? primaryError.message : null,
    cleanupError: cleanupError instanceof Error ? cleanupError.message : null,
  };
}
