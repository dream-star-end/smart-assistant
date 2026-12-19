#!/usr/bin/env node
/**
 * Execute one exact synthetic V5 evaluation arm under one production-mutation
 * lease. This process owns the whole critical section:
 *
 * stable precheck → overlay prepare → supported reprovision → actual container
 * hashes → one foreground true turn with live extra-prompt capture → postcheck →
 * exact overlay recovery → supported reprovision back to standard stable.
 *
 * The two supplied helpers are immutable, root-owned files:
 *   - reprovision helper: uses the supported admin restart API, triggers a cold
 *     provision, and prints JSON containing a fresh 64-hex `id`.
 *   - turn helper: executes one true turn and prints either its JSON result or
 *     the absolute path of a JSON result containing `peer_id`.
 *
 * Helpers do not inherit the production mutation lease proof. Only this runner
 * and the fixed overlay driver can mutate the evaluation record.
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertHelperTreesUnchanged,
  hashSafeTree,
  parseRunArmArgs,
  verifyCasePack,
  verifyHelper,
} from "./lib/v5-synthetic-eval/argsAndInputs.mjs";
import {
  analyzeEfficiency,
  assertDynamicInputsStable,
  assertNoUnisolatedArchiveMutations,
  assertPersistentScratchIdentity,
  assertSameLane,
  assertStandardScratchRestored,
  assertTurnUsageMatchesFrames,
} from "./lib/v5-synthetic-eval/invariantsAndEfficiency.mjs";
import {
  HELPER_TIMEOUT_MS,
  SHA256_RE,
  assertRootOwnedSafe,
  fail,
  safeWriteExclusive,
  turnHelperTimeoutMs,
} from "./lib/v5-synthetic-eval/shared.mjs";
import {
  parseReprovisionResult,
  parseTurnResult,
} from "./lib/v5-synthetic-eval/turnVerification.mjs";
import {
  buildArmEvidenceRecord,
  buildDryRunSummary,
  durablyPersistWorkspaceArtifact,
  verifyWorkspaceArtifactDocument,
} from "./lib/v5-synthetic-eval/workspaceArtifact.mjs";
import {
  MANUAL_LEASE_PROOF,
  assertCandidateDiffAllowed,
  assertDeploySnapshot,
  assertLeaseEnvironment,
  buildCandidateBundle,
  runRemote,
} from "./v5-synthetic-eval-overlay.mjs";

export {
  analyzeEfficiency,
  assertDynamicInputsStable,
  assertNoUnisolatedArchiveMutations,
  assertPersistentScratchIdentity,
  assertSameLane,
  assertStandardScratchRestored,
  assertTurnUsageMatchesFrames,
  durablyPersistWorkspaceArtifact,
  hashSafeTree,
  parseReprovisionResult,
  parseRunArmArgs,
  parseTurnResult,
  turnHelperTimeoutMs,
  verifyCasePack,
  verifyHelper,
  verifyWorkspaceArtifactDocument,
};

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const overlayDriver = resolve(here, "v5-synthetic-eval-overlay.mjs");

function helperEnvironment(
  options,
  phase,
  evaluationCase,
  outputs,
  containerId = null,
) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        name !== "OC_V5_MANUAL_LEASE_NONCE"
        && name !== "OC_V5_MANUAL_LEASE_PROOF",
    ),
  );
  const env = {
    ...inherited,
    OC_SYNTHETIC_EVAL_ARM: options.arm,
    OC_SYNTHETIC_EVAL_UID: String(options.uid),
    OC_SYNTHETIC_EVAL_ENGINE: options.engine,
    OC_SYNTHETIC_EVAL_AGENT_ID: options.agentId,
    OC_SYNTHETIC_EVAL_MODEL: options.model,
    OC_SYNTHETIC_EVAL_CASE_ID: evaluationCase.id,
    OC_SYNTHETIC_EVAL_PAIR_ID: options.pairId,
    OC_SYNTHETIC_EVAL_ORDER: options.order,
    OC_SYNTHETIC_EVAL_CASE_PACK_SHA: evaluationCase.sha256,
    OC_SYNTHETIC_EVAL_PROMPT_SHA: evaluationCase.promptSha256,
    OC_SYNTHETIC_EVAL_PROMPT: evaluationCase.prompt,
    OC_SYNTHETIC_EVAL_TURN_PATH: outputs.turn,
    OC_SYNTHETIC_EVAL_FRAMES_PATH: outputs.frames,
    OC_SYNTHETIC_EVAL_EXTRA_PROMPT_PATH: outputs.extraPrompt,
    OC_SYNTHETIC_EVAL_TIMEOUT_SECONDS: String(options.timeoutSeconds),
    OC_SYNTHETIC_EVAL_BASE_SHA: options.baseCommit,
    OC_SYNTHETIC_EVAL_CANDIDATE_SHA: options.candidateCommit,
    OC_SYNTHETIC_EVAL_PHASE: phase,
  };
  if (containerId !== null) {
    env.OC_SYNTHETIC_EVAL_CONTAINER_ID = containerId;
  }
  return env;
}

function readProcessIdentity(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const processGroupId = Number(fields[2]);
    const startTime = fields[19];
    if (
      !Number.isSafeInteger(processGroupId)
      || processGroupId <= 0
      || !/^\d+$/.test(startTime ?? "")
    ) {
      return null;
    }
    return { pid, processGroupId, startTime };
  } catch {
    return null;
  }
}

function assertRunnerCommandGroupLeader() {
  const identity = readProcessIdentity(process.pid);
  if (!identity || identity.processGroupId !== process.pid) {
    fail("run-arm must be the exact command-group leader supervised by the lease wrapper");
  }
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function commandGroupChildren() {
  const children = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9]\d*$/.test(name)) continue;
    const identity = readProcessIdentity(Number(name));
    if (
      identity
      && identity.pid !== process.pid
      && identity.processGroupId === process.pid
    ) {
      children.push(identity);
    }
  }
  return children;
}

function signalExactProcess(identity, signal) {
  const current = readProcessIdentity(identity.pid);
  if (
    !current
    || current.startTime !== identity.startTime
    || current.processGroupId !== identity.processGroupId
  ) {
    return;
  }
  try {
    process.kill(identity.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function terminateCommandGroupChildren() {
  let found = false;
  for (let round = 0; round < 20; round += 1) {
    const children = commandGroupChildren();
    if (children.length === 0) return found;
    found = true;
    for (const child of children) signalExactProcess(child, "SIGTERM");
    sleepSync(100);
  }
  for (let round = 0; round < 20; round += 1) {
    const children = commandGroupChildren();
    if (children.length === 0) return found;
    found = true;
    for (const child of children) signalExactProcess(child, "SIGKILL");
    sleepSync(100);
  }
  fail("a helper descendant survived bounded TERM→KILL cleanup");
}

function runNodeHelper(path, env, timeoutMs) {
  const timeoutSeconds = Math.ceil(timeoutMs / 1_000);
  // --foreground is intentional: descendants stay in the outer lease wrapper's
  // exact PGID, so lease loss kills all of them. Local timeout cleanup then
  // enumerates that PGID by PID+starttime and removes every member except us.
  const result = spawnSync("timeout", [
    "--foreground",
    "--kill-after=15s",
    `${timeoutSeconds}s`,
    process.execPath,
    path,
  ], {
    encoding: "utf8",
    env,
    timeout: timeoutMs + 20_000,
    killSignal: "SIGTERM",
    maxBuffer: 16 * 1024 * 1024,
  });
  const leakedDescendant = terminateCommandGroupChildren();
  if (result.error) throw result.error;
  if (result.status !== 0) {
    fail(
      `helper ${basename(path)} failed (${result.status}): ${
        result.stderr || result.stdout
      }`.trim(),
    );
  }
  if (leakedDescendant) {
    fail(`helper ${basename(path)} left a descendant process after exit`);
  }
  return result.stdout.trim();
}

function fetchWorkspaceArtifact(remote, outputPath, expected) {
  const host = process.env.KL_HOST || "kl-mirror";
  if (!/^[A-Za-z0-9_.@-]+$/.test(host)) fail(`unsafe KL_HOST: ${host}`);
  if (
    !remote
    || typeof remote !== "object"
    || !["absent", "tree"].includes(remote.state)
    || !remote.identity
    || !Number.isSafeInteger(remote.entryCount)
    || remote.entryCount < 0
    || typeof remote.remotePath !== "string"
    || !/^\/var\/lib\/openclaude-v5\/synthetic-eval-overlay\/[0-9a-f]{64}\/evidence\/[0-9a-f]{32}-[A-Za-z0-9_-]{1,80}\.workspace\.json$/.test(
      remote.remotePath,
    )
    || !Number.isSafeInteger(remote.bytes)
    || remote.bytes < 1
    || !SHA256_RE.test(remote.sha256 ?? "")
  ) {
    fail("remote workspace artifact evidence is invalid");
  }
  if (existsSync(outputPath)) fail("workspace artifact output already exists");
  const copied = spawnSync(
    "scp",
    ["-q", `${host}:${remote.remotePath}`, outputPath],
    { encoding: "utf8" },
  );
  if (copied.error) throw copied.error;
  if (copied.status !== 0) {
    fail(`workspace artifact copy failed: ${copied.stderr || copied.stdout}`);
  }
  chmodSync(outputPath, 0o600);
  assertRootOwnedSafe(outputPath, "file", 0o600);
  if (realpathSync(outputPath) !== outputPath) {
    fail("workspace artifact output path is not canonical");
  }
  const bytes = readFileSync(outputPath);
  if (
    bytes.length !== remote.bytes
    || createHash("sha256").update(bytes).digest("hex") !== remote.sha256
  ) {
    fail("copied workspace artifact bytes differ from remote evidence");
  }
  const document = JSON.parse(bytes.toString("utf8"));
  const complete = verifyWorkspaceArtifactDocument(document, remote, expected);
  durablyPersistWorkspaceArtifact(outputPath);
  return {
    state: remote.state,
    identity: remote.identity,
    entryCount: remote.entryCount,
    capturedPath: outputPath,
    bytes: bytes.length,
    sha256: remote.sha256,
    ...complete,
  };
}

function runOverlay(args, timeoutMs = HELPER_TIMEOUT_MS) {
  const timeoutSeconds = Math.ceil(timeoutMs / 1_000);
  const result = spawnSync("timeout", [
    "--foreground",
    "--kill-after=15s",
    `${timeoutSeconds}s`,
    process.execPath,
    overlayDriver,
    ...args,
  ], {
    encoding: "utf8",
    env: process.env,
    timeout: timeoutMs + 20_000,
    killSignal: "SIGTERM",
    maxBuffer: 16 * 1024 * 1024,
  });
  const leakedDescendant = terminateCommandGroupChildren();
  if (result.error) throw result.error;
  if (result.status !== 0) {
    fail(`overlay driver failed (${result.status}): ${result.stderr || result.stdout}`.trim());
  }
  if (leakedDescendant) {
    fail("overlay driver left a descendant process after exit");
  }
  return JSON.parse(result.stdout);
}

function remoteCommon(lease) {
  return {
    apply: true,
    leaseNonce: lease.nonce,
    leaseProof: lease.proof,
  };
}

function snapshot(lease, options, expectedLockVersion) {
  const value = runRemote("snapshot", {
    ...remoteCommon(lease),
    uid: options.uid,
    expectedBase: options.baseCommit,
    ...(expectedLockVersion === undefined ? {} : { expectedLockVersion }),
  });
  return assertDeploySnapshot(value, options.baseCommit, expectedLockVersion);
}

function usage() {
  return `Usage:
  scripts/with-production-mutation-lease.sh node scripts/v5-synthetic-eval-run-arm.mjs \\
    --arm A|B --uid 247|626 --engine ccb|codex --agent-id <id> --model <id> \\
    --case-pack </absolute/root-owned-0600.json> --case-pack-sha <64hex> \\
    --case-id <id> --pair-id <id> --order A_FIRST|B_FIRST \\
    --expected-prompt-delta-sha <64hex> \\
    --base-sha <40hex> --candidate-sha <40hex> \\
    --reprovision-helper </absolute/helper.mjs> --reprovision-helper-sha <64hex> \\
    --reprovision-helper-root </absolute/frozen-tree> --reprovision-helper-tree-sha <64hex> \\
    --turn-helper </absolute/helper.mjs> --turn-helper-sha <64hex> \\
    --turn-helper-root </absolute/frozen-tree> --turn-helper-tree-sha <64hex> \\
    --evidence-file </secure/nonexistent/arm.json> [--timeout-seconds 900] --apply

Arm A requires candidate=base. Arm B requires a distinct descendant prompt-only
candidate. The entire arm and standard-container restoration run under one
official production-mutation lease.`;
}

export function main(argv = process.argv.slice(2)) {
  const options = parseRunArmArgs(argv);
  if (options.command === "help") {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const lease = assertLeaseEnvironment();
  if (lease.proof !== MANUAL_LEASE_PROOF) fail("unexpected production lease proof path");
  assertRunnerCommandGroupLeader();
  assertCandidateDiffAllowed(repoRoot, options.baseCommit, options.candidateCommit);
  const helpers = {
    reprovision: verifyHelper(
      options.reprovisionHelper,
      options.reprovisionHelperSha,
      options.reprovisionHelperRoot,
      options.reprovisionHelperTreeSha,
    ),
    turn: verifyHelper(
      options.turnHelper,
      options.turnHelperSha,
      options.turnHelperRoot,
      options.turnHelperTreeSha,
    ),
  };
  const evaluationCase = verifyCasePack(
    options.casePack,
    options.casePackSha,
    options.caseId,
    options.engine,
    options.model,
  );
  const evidenceParent = dirname(options.evidenceFile);
  assertRootOwnedSafe(evidenceParent, "dir", 0o700);
  const evidenceStem = options.evidenceFile.slice(0, -".json".length);
  const outputPaths = {
    turn: `${evidenceStem}.turn.json`,
    frames: `${evidenceStem}.frames.json`,
    extraPrompt: `${evidenceStem}.extra-prompt.md`,
    workspaceArtifact: `${evidenceStem}.workspace.json`,
  };
  for (const path of [
    options.evidenceFile,
    outputPaths.turn,
    outputPaths.frames,
    outputPaths.extraPrompt,
    outputPaths.workspaceArtifact,
  ]) {
    if (existsSync(path)) fail(`evaluation evidence path already exists: ${path}`);
  }
  if (!options.apply) {
    process.stdout.write(
      `${JSON.stringify(buildDryRunSummary(options, evaluationCase, helpers))}\n`,
    );
    return 0;
  }

  const startedAt = new Date().toISOString();
  const pre = snapshot(lease, options);
  const prepareNonce = randomBytes(16).toString("hex");
  const identityBundle = buildCandidateBundle({
    repoRoot,
    baseCommit: options.baseCommit,
    candidateCommit: options.candidateCommit,
  });
  const expectedManifestSha = identityBundle.manifestSha;
  rmSync(identityBundle.bundleRoot, { recursive: true, force: true });
  let prepareAttempted = false;
  let standardBefore = null;
  let prepared = null;
  let overlayContainer = null;
  let dynamicInputsPre = null;
  let dynamicInputsPost = null;
  let turn = null;
  let turnEvidence = null;
  let efficiency = null;
  let workspaceArtifact = null;
  let promptEvidence = null;
  let post = null;
  let restored = null;
  let restoreSnapshot = null;
  let primaryError = null;
  let cleanupError = null;

  try {
    standardBefore = runRemote("standard-container-evidence", {
      ...remoteCommon(lease),
      uid: options.uid,
      containerId: pre.syntheticContainerId,
    });
    if (standardBefore?.standard !== true) {
      fail("standard container scratch evidence is missing before the arm");
    }
    assertPersistentScratchIdentity(
      standardBefore.persistentScratch,
      "standard container scratch before the arm",
    );
    prepareAttempted = true;
    prepared = runOverlay([
      "prepare",
      "--uid",
      String(options.uid),
      "--base-sha",
      options.baseCommit,
      "--candidate-sha",
      options.candidateCommit,
      "--nonce",
      prepareNonce,
      "--ttl-seconds",
      "1500",
      "--apply",
    ]);
    if (
      prepared.uid !== options.uid
      || !SHA256_RE.test(prepared.manifestSha ?? "")
      || prepared.manifestSha !== expectedManifestSha
      || prepared.nonce !== prepareNonce
    ) {
      fail("overlay prepare result is invalid");
    }

    const reprovisionOutput = runNodeHelper(
      options.reprovisionHelper,
      helperEnvironment(options, "overlay", evaluationCase, outputPaths),
      HELPER_TIMEOUT_MS,
    );
    const reprovisioned = parseReprovisionResult(reprovisionOutput);
    assertHelperTreesUnchanged(helpers);
    overlayContainer = runRemote("container-evidence", {
      ...remoteCommon(lease),
      uid: options.uid,
      expectedBase: options.baseCommit,
      candidateCommit: options.candidateCommit,
      manifestSha: prepared.manifestSha,
      recordNonce: prepared.nonce,
      containerId: reprovisioned.id,
    });
    if (overlayContainer.containerId !== reprovisioned.id) {
      fail("container evidence differs from reprovision result");
    }
    if (
      pre.syntheticContainerId !== null
      && overlayContainer.containerId === pre.syntheticContainerId
    ) {
      fail("overlay arm did not provision a fresh Docker container");
    }
    dynamicInputsPre = runRemote("dynamic-input-evidence", {
      ...remoteCommon(lease),
      uid: options.uid,
      expectedBase: options.baseCommit,
      candidateCommit: options.candidateCommit,
      manifestSha: prepared.manifestSha,
      recordNonce: prepared.nonce,
      containerId: overlayContainer.containerId,
      agentId: options.agentId,
      caseId: evaluationCase.id,
      phase: "pre",
    });

    const turnOutput = runNodeHelper(
      options.turnHelper,
      helperEnvironment(
        options,
        "turn",
        evaluationCase,
        outputPaths,
        overlayContainer.containerId,
      ),
      turnHelperTimeoutMs(options.timeoutSeconds),
    );
    turn = parseTurnResult(
      turnOutput,
      outputPaths.turn,
      outputPaths.frames,
      {
        caseId: evaluationCase.id,
        casePackSha: evaluationCase.sha256,
        pairId: options.pairId,
        order: options.order,
        promptSha: evaluationCase.promptSha256,
        model: options.model,
        uid: options.uid,
        engine: options.engine,
        agentId: options.agentId,
        containerId: overlayContainer.containerId,
        extraPromptPath: outputPaths.extraPrompt,
      },
    );
    assertNoUnisolatedArchiveMutations(outputPaths.frames);
    assertHelperTreesUnchanged(helpers);
    const caseAfterTurn = verifyCasePack(
      options.casePack,
      options.casePackSha,
      options.caseId,
      options.engine,
      options.model,
    );
    if (
      caseAfterTurn.promptSha256 !== evaluationCase.promptSha256
      || caseAfterTurn.category !== evaluationCase.category
      || caseAfterTurn.workspace !== evaluationCase.workspace
    ) {
      fail("held-out case identity changed during the exact arm");
    }
    if (
      turn.value.container?.id !== undefined
      && turn.value.container.id !== overlayContainer.containerId
    ) {
      fail("turn result is bound to a different Docker container");
    }
    const { source: _promptSource, ...extraPrompt } = turn.prompt;
    promptEvidence = {
      ...overlayContainer,
      extraPrompt,
    };
    turnEvidence = runRemote("turn-evidence", {
      ...remoteCommon(lease),
      uid: options.uid,
      expectedBase: options.baseCommit,
      peerId: turn.peerId,
      clientMessageId: turn.value.client_message_id,
      agentId: options.agentId,
      model: options.model,
      engine: options.engine,
      traceId: turn.value.trace_id,
      usageFloor: pre.usageMaxId,
    });
    assertTurnUsageMatchesFrames(turn, turnEvidence);
    efficiency = analyzeEfficiency(turn, turnEvidence);
    dynamicInputsPost = runRemote("dynamic-input-evidence", {
      ...remoteCommon(lease),
      uid: options.uid,
      expectedBase: options.baseCommit,
      candidateCommit: options.candidateCommit,
      manifestSha: prepared.manifestSha,
      recordNonce: prepared.nonce,
      containerId: overlayContainer.containerId,
      agentId: options.agentId,
      caseId: evaluationCase.id,
      phase: "post",
    });
    assertDynamicInputsStable(
      dynamicInputsPre,
      dynamicInputsPost,
      evaluationCase.workspace,
    );
    const remoteWorkspaceArtifact = runRemote("workspace-artifact-evidence", {
      ...remoteCommon(lease),
      uid: options.uid,
      expectedBase: options.baseCommit,
      candidateCommit: options.candidateCommit,
      manifestSha: prepared.manifestSha,
      recordNonce: prepared.nonce,
      containerId: overlayContainer.containerId,
      engine: options.engine,
      agentId: options.agentId,
      caseId: evaluationCase.id,
      workspaceMode: evaluationCase.workspace,
      expectedIdentity: dynamicInputsPost.inputs.temporaryWorkspace,
    });
    workspaceArtifact = fetchWorkspaceArtifact(
      remoteWorkspaceArtifact,
      outputPaths.workspaceArtifact,
      {
        uid: options.uid,
        engine: options.engine,
        agentId: options.agentId,
        caseId: evaluationCase.id,
        workspaceMode: evaluationCase.workspace,
        containerId: overlayContainer.containerId,
        manifestSha: prepared.manifestSha,
        identity: dynamicInputsPost.inputs.temporaryWorkspace,
      },
    );
    post = snapshot(lease, options, pre.lockVersion);
    assertSameLane(pre, post);
    if (post.syntheticContainerId !== overlayContainer.containerId) {
      fail("post-turn snapshot is not bound to the evaluated container");
    }
    if (post.dispatchCount !== pre.dispatchCount + 1) {
      fail("exact arm did not create exactly one top-level turn dispatch");
    }
    if (post.usageCount !== pre.usageCount + turnEvidence.newUsage.length) {
      fail("post snapshot usage count differs from exact bound turn evidence");
    }
    const expectedUsageMaxId = Math.max(
      pre.usageMaxId,
      ...turnEvidence.newUsage.map((row) => row.id),
    );
    if (post.usageMaxId !== expectedUsageMaxId) {
      fail("post snapshot usage high-water mark differs from exact turn evidence");
    }
  } catch (error) {
    primaryError = error;
  } finally {
    if (prepareAttempted) {
      try {
        runOverlay([
          "recover",
          "--nonce",
          prepareNonce,
          "--manifest-sha",
          expectedManifestSha,
          "--apply",
        ]);
        const restoreOutput = runNodeHelper(
          options.reprovisionHelper,
          helperEnvironment(options, "restore", evaluationCase, outputPaths),
          HELPER_TIMEOUT_MS,
        );
        const restoreResult = parseReprovisionResult(restoreOutput);
        assertHelperTreesUnchanged(helpers);
        restored = runRemote("standard-container-evidence", {
          ...remoteCommon(lease),
          uid: options.uid,
          containerId: restoreResult.id,
        });
        assertStandardScratchRestored(standardBefore, restored);
        if (
          overlayContainer
          && restored.containerId === overlayContainer.containerId
        ) {
          fail("restoration did not create a fresh standard container");
        }
        restoreSnapshot = snapshot(lease, options, pre.lockVersion);
        assertSameLane(pre, restoreSnapshot);
        if (restoreSnapshot.syntheticContainerId !== restored.containerId) {
          fail("restored snapshot is not bound to the standard container");
        }
      } catch (error) {
        cleanupError = error;
      }
    }
  }

  const completedAt = new Date().toISOString();
  const evidence = buildArmEvidenceRecord({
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
  });
  safeWriteExclusive(
    options.evidenceFile,
    Buffer.from(`${JSON.stringify(evidence, null, 2)}\n`),
  );
  if (cleanupError) throw cleanupError;
  if (primaryError) throw primaryError;
  process.stdout.write(`${options.evidenceFile}\n`);
  return 0;
}

if (
  process.argv[1]
  && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(
      `v5-synthetic-eval-run-arm: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    process.exitCode = 2;
  }
}
