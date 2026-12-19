/**
 * Lane/scratch/archive invariants, authoritative usage matching, and turn
 * efficiency analysis for exact synthetic V5 evaluation arms.
 */

import { readFileSync } from "node:fs";

import {
  EMPTY_TREE_SHA256,
  OPTIONAL_STANDARD_SKILL_STATE_NAMES,
  REQUIRED_STANDARD_SCRATCH_NAMES,
  SCRATCH_INPUT_NAMES,
  SHA256_RE,
  fail,
} from "./shared.mjs";

const LANE_FIELDS = [
  "phase",
  "activeSlot",
  "candidateSlot",
  "activeRelease",
  "candidateRelease",
  "cohortPercent",
  "lockVersion",
  "sourceCommit",
  "enabledCron",
  "cronFileEnabled",
  "v3State",
];

export function assertSameLane(before, after) {
  for (const field of LANE_FIELDS) {
    if (before[field] !== after[field]) {
      fail(`production lane changed during exact evaluation: ${field}`);
    }
  }
}

export function assertDynamicInputsStable(before, after, workspaceMode) {
  const beforeInputs = before?.inputs;
  const afterInputs = after?.inputs;
  if (!beforeInputs || !afterInputs) fail("dynamic input evidence is missing");
  for (const name of [
    "agentClaude",
    "agentMemoryIndex",
    "agentMemoryTree",
    "userSoul",
    "userProfile",
    "userSkills",
  ]) {
    if (
      JSON.stringify(beforeInputs[name])
      !== JSON.stringify(afterInputs[name])
    ) {
      fail(`dynamic input changed during exact arm: ${name}`);
    }
  }
  for (const name of SCRATCH_INPUT_NAMES) {
    const beforeScratch = beforeInputs[name];
    const afterScratch = afterInputs[name];
    if (
      beforeScratch?.state !== "tree"
      || beforeScratch.files !== 0
      || beforeScratch.directories !== 0
      || beforeScratch.sha256 !== EMPTY_TREE_SHA256
      || beforeScratch.uid !== 1000
      || beforeScratch.gid !== 1000
      || beforeScratch.mode !== 0o700
    ) {
      fail(`isolated scratch was not an empty agent-owned tree before the turn: ${name}`);
    }
    if (
      afterScratch?.state !== "tree"
      || !Number.isSafeInteger(afterScratch.files)
      || afterScratch.files < 0
      || !Number.isSafeInteger(afterScratch.directories)
      || afterScratch.directories < 0
      || !SHA256_RE.test(afterScratch.sha256 ?? "")
      || afterScratch.uid !== 1000
      || afterScratch.gid !== 1000
      || afterScratch.mode !== 0o700
    ) {
      fail(`isolated scratch identity is invalid after the turn: ${name}`);
    }
  }
  if (beforeInputs.temporaryWorkspace?.state !== "absent") {
    fail("temporary evaluation workspace was not clean before the turn");
  }
  if (
    workspaceMode === "none"
    && afterInputs.temporaryWorkspace?.state !== "absent"
  ) {
    fail("non-workspace case created the reserved temporary workspace");
  }
}

export function assertStandardScratchRestored(before, after) {
  if (!before?.standard || !after?.standard) {
    fail("standard container scratch evidence is missing");
  }
  assertPersistentScratchIdentity(
    before.persistentScratch,
    "standard container scratch before the arm",
  );
  assertPersistentScratchIdentity(
    after.persistentScratch,
    "standard container scratch after restoration",
  );
  if (
    JSON.stringify(before.persistentScratch)
    !== JSON.stringify(after.persistentScratch)
  ) {
    fail("persistent scratch changed across exact arm restoration");
  }
}

export function assertPersistentScratchIdentity(value, label) {
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || JSON.stringify(Object.keys(value).sort())
      !== JSON.stringify([
        ...REQUIRED_STANDARD_SCRATCH_NAMES,
        ...OPTIONAL_STANDARD_SKILL_STATE_NAMES,
      ].sort())
  ) {
    fail(`${label} has an invalid shape`);
  }
  for (const name of [
    ...REQUIRED_STANDARD_SCRATCH_NAMES,
    ...OPTIONAL_STANDARD_SKILL_STATE_NAMES,
  ]) {
    const identity = value[name];
    if (!identity || typeof identity !== "object" || Array.isArray(identity)) {
      fail(`${label}.${name} is missing`);
    }
    if (
      OPTIONAL_STANDARD_SKILL_STATE_NAMES.includes(name)
      && identity.state === "absent"
    ) {
      continue;
    }
    if (
      identity.state !== "tree"
      || !Number.isSafeInteger(identity.files)
      || identity.files < 0
      || !Number.isSafeInteger(identity.directories)
      || identity.directories < 0
      || !SHA256_RE.test(identity.sha256 ?? "")
    ) {
      fail(`${label}.${name} tree identity is invalid`);
    }
  }
  return value;
}

function archiveMutationName(value) {
  const name = String(value || "");
  const direct = name.split(/[:./]/).at(-1);
  for (const action of ["archival_add", "archival_delete"]) {
    if (direct === action || name.endsWith(`__${action}`)) return action;
  }
  return null;
}

function canonicalToolName(block) {
  const direct = archiveMutationName(block?.toolName);
  if (direct) return direct;
  const input = block?.inputJson && typeof block.inputJson === "object"
    ? block.inputJson
    : {};
  return archiveMutationName(
    input.tool || input.toolName || input.tool_name || "",
  );
}

function containsArchiveMutationCommand(value) {
  if (typeof value === "string") {
    const prefix = String.raw`(?:(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+)|(?:sudo(?:\s+-\S+)*\s+)|(?:command(?:\s+--)?\s+)|(?:timeout\s+\S+\s+)|(?:(?:\/[A-Za-z0-9._/-]+\/)?(?:bash|sh)\s+-[A-Za-z]*c[A-Za-z]*\s+["']?\s*))*`;
    const command = String.raw`(?:\/[A-Za-z0-9._/-]+\/)?oc-memory\s+archival-(?:add|delete)(?:\s|$)`;
    return new RegExp(String.raw`(?:^|[\n;&|])\s*${prefix}${command}`, "m").test(value);
  }
  if (Array.isArray(value)) return value.some(containsArchiveMutationCommand);
  if (value && typeof value === "object") {
    return Object.values(value).some(containsArchiveMutationCommand);
  }
  return false;
}

export function assertNoUnisolatedArchiveMutations(framesPath) {
  const document = JSON.parse(readFileSync(framesPath, "utf8"));
  if (!document || !Array.isArray(document.frames)) {
    fail("raw frame evidence is invalid for archive mutation detection");
  }
  const uses = new Map();
  const completed = new Set();
  for (const frame of document.frames) {
    if (frame?.direction !== "received") continue;
    let value;
    try { value = JSON.parse(frame.text); } catch { continue; }
    if (value?.type !== "outbound.message" || !Array.isArray(value.blocks)) {
      continue;
    }
    for (const block of value.blocks) {
      if (block?.kind === "tool_use" && typeof block.blockId === "string") {
        uses.set(block.blockId, block);
      } else if (
        block?.kind === "tool_result"
        && block.isError === false
        && typeof block.toolUseBlockId === "string"
      ) {
        completed.add(block.toolUseBlockId);
      }
    }
  }
  for (const blockId of completed) {
    const block = uses.get(blockId);
    if (!block) continue;
    if (canonicalToolName(block) || containsArchiveMutationCommand(block.inputJson)) {
      fail(`unisolated archive mutation completed during synthetic arm: ${blockId}`);
    }
  }
}

export function assertTurnUsageMatchesFrames(turn, evidence) {
  const usage = [...evidence.rootUsage, ...evidence.delegateUsage];
  const newIds = new Set(evidence.newUsage.map((row) => row.id));
  if (
    newIds.size !== usage.length
    || usage.some((row) => !newIds.has(row.id))
  ) {
    fail("new usage rows are not exactly the evaluated root/delegate usage");
  }
  const byRequest = new Map();
  for (const row of usage) {
    if (
      typeof row.request_id !== "string"
      || row.request_id.length === 0
      || byRequest.has(row.request_id)
    ) {
      fail("authoritative usage request identities are missing or duplicated");
    }
    byRequest.set(row.request_id, row);
  }
  const seen = new Set();
  for (const frame of turn.costFrames) {
    const row = byRequest.get(frame.requestId);
    if (
      typeof frame.requestId !== "string"
      || seen.has(frame.requestId)
      || !row
      || (
        frame.model !== undefined
        && frame.model !== row.model
      )
      || String(frame.costCredits) !== String(row.cost_credits)
    ) {
      fail("cost frame is not uniquely bound to exact authoritative usage");
    }
    seen.add(frame.requestId);
  }
  for (const row of usage) {
    if (BigInt(row.cost_credits) > 0n && !seen.has(row.request_id)) {
      fail("positive authoritative usage has no exact cost frame");
    }
  }
  if (turn.value.billing_binding?.mode !== evidence.billingBindingMode) {
    fail("turn helper and durable evidence use different billing bindings");
  }
  if (evidence.billingBindingMode === "ccb_authority_dispatch_attempt") {
    const positiveRequests = usage
      .filter((row) => BigInt(row.cost_credits) > 0n)
      .map((row) => row.request_id)
      .sort();
    const positiveRootRequests = evidence.rootUsage
      .filter((row) => BigInt(row.cost_credits) > 0n)
      .map((row) => row.request_id)
      .sort();
    const binding = turn.value.billing_binding;
    const authority = evidence.authorityBindings?.[0];
    if (
      !authority
      || binding.finalTraceId !== turn.value.trace_id
      || binding.dispatchBillingRequestId
        !== evidence.dispatch.billing_request_id
      || binding.authorityTurnId !== authority.authority_turn_id
      || binding.dispatchId !== evidence.dispatch.dispatch_id
      || binding.attemptNo !== evidence.dispatch.attempt_no
      || JSON.stringify(binding.requestIds) !== JSON.stringify(positiveRequests)
      || JSON.stringify(binding.rootRequestIds)
        !== JSON.stringify(positiveRootRequests)
      || JSON.stringify(binding.usageIds) !== JSON.stringify(
        usage.map((row) => String(row.id)).sort((left, right) =>
          BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0
        ),
      )
      || JSON.stringify(binding.ledgerIds) !== JSON.stringify(
        evidence.ledger.map((row) => row.id).sort((left, right) =>
          BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0
        ),
      )
    ) {
      fail("CCB helper binding differs from exact authority/usage/ledger evidence");
    }
  } else if (
    evidence.billingBindingMode === "codex_server_trace"
  ) {
    const binding = turn.value.billing_binding;
    const dispatchRequestId = evidence.dispatch?.billing_request_id;
    const rootUsage = evidence.rootUsage.find((row) =>
      row.request_id === dispatchRequestId && BigInt(row.cost_credits) > 0n
    );
    const rootCostFrame = turn.costFrames.find((frame) =>
      frame.requestId === dispatchRequestId
    );
    if (
      binding?.traceId !== turn.value.trace_id
      || typeof dispatchRequestId !== "string"
      || dispatchRequestId.length === 0
      || !binding.requestIds?.includes(dispatchRequestId)
      || !rootUsage
      || !rootCostFrame
      || (
        rootCostFrame.traceId !== turn.value.trace_id
        && rootCostFrame.requestId !== turn.value.trace_id
      )
    ) {
      fail("Codex helper binding differs from the exact root dispatch trace");
    }
  } else {
    fail("turn evidence uses an unsupported billing binding");
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
  ).join(",")}}`;
}

function walkJson(value, visit, nested = false) {
  if (value === null || typeof value !== "object") return;
  const childNested = nested || value.kind === "delegate_progress";
  visit(value, childNested);
  if (Array.isArray(value)) {
    for (const child of value) walkJson(child, visit, childNested);
  } else {
    for (const child of Object.values(value)) {
      walkJson(child, visit, childNested);
    }
  }
}

function normalizedTool(node) {
  const rawName = node.toolName ?? node.name;
  if (typeof rawName !== "string" || rawName.length === 0) return null;
  let name = rawName;
  let input = node.inputJson ?? node.input ?? node.args ?? {};
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      input = { raw: input };
    }
  }
  if (/^codex:mcpToolCall$/i.test(name)) {
    name = `${input?.server ?? ""}:${input?.tool ?? input?.name ?? ""}`;
    let args = input?.arguments ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = { raw: args };
      }
    }
    input = args;
  } else if (/^ExecuteExtraTool$/i.test(name)) {
    name = input?.tool_name ?? name;
    let params = input?.params ?? {};
    if (typeof params === "string") {
      try {
        params = JSON.parse(params);
      } catch {
        params = { raw: params };
      }
    }
    input = params;
  }
  return {
    name: String(name),
    input,
    signature: `${String(name)}\0${canonicalJson(input)}`,
  };
}

function sumUsage(records, field) {
  return records.reduce(
    (total, row) => total + BigInt(row[field] ?? 0),
    0n,
  ).toString();
}

export function analyzeEfficiency(turn, turnEvidence) {
  const toolCalls = new Map();
  const toolResults = new Set();
  const signatures = new Map();
  let topLevelToolCalls = 0;
  let nestedToolCalls = 0;
  let delegationCalls = 0;
  let parallelToolCallFrames = 0;
  let maxToolCallsInFrame = 0;
  let modelToolBoundaries = 0;
  let lastStage = null;
  const markStage = (stage) => {
    if (lastStage !== null && lastStage !== stage) modelToolBoundaries += 1;
    lastStage = stage;
  };

  for (const frame of turn.parsedFrames) {
    if (frame.direction !== "received") continue;
    let newToolCalls = 0;
    walkJson(frame.payload, (node, nested) => {
      if (
        node.kind === "text"
        && typeof node.text === "string"
        && node.text.length > 0
      ) {
        markStage("model");
      }
      if (node.kind === "tool_use" && node.partial !== true) {
        const tool = normalizedTool(node);
        if (!tool) return;
        const id =
          node.blockId
          ?? node.toolUseId
          ?? tool.signature;
        if (toolCalls.has(id)) return;
        toolCalls.set(id, tool);
        markStage("tool");
        signatures.set(
          tool.signature,
          (signatures.get(tool.signature) ?? 0) + 1,
        );
        newToolCalls += 1;
        if (nested || node.parentToolUseId) nestedToolCalls += 1;
        else topLevelToolCalls += 1;
        if (/(^|[:_.])(?:delegate_tasks?|spawn_agent)$/i.test(tool.name)) {
          delegationCalls += 1;
        }
      }
      if (node.kind === "tool_result") {
        const id =
          node.toolUseBlockId
          ?? node.toolUseId
          ?? node.blockId?.replace(/:result$/, "");
        if (typeof id === "string" && !toolResults.has(id)) {
          toolResults.add(id);
          markStage("tool");
        }
      }
    });
    if (newToolCalls > 1) parallelToolCallFrames += 1;
    maxToolCallsInFrame = Math.max(maxToolCallsInFrame, newToolCalls);
  }

  const usage = [...turnEvidence.rootUsage, ...turnEvidence.delegateUsage];
  return {
    wallMs: turn.value.wall_ms,
    ttftMs: turn.value.ttft_ms,
    receivedFrameCount: turn.parsedFrames.filter(
      (frame) => frame.direction === "received",
    ).length,
    totalFrameBytes: turn.parsedFrames.reduce(
      (total, frame) => total + frame.bytes,
      0,
    ),
    finalTextBytes: Buffer.byteLength(turn.value.final_text),
    modelToolBoundaries,
    toolCallCount: toolCalls.size,
    toolResultCount: toolResults.size,
    topLevelToolCalls,
    nestedToolCalls,
    parallelToolCallFrames,
    maxToolCallsInFrame,
    duplicateExactToolCallCount: [...signatures.values()].reduce(
      (total, count) => total + Math.max(0, count - 1),
      0,
    ),
    delegationCalls,
    usageRecordCount: usage.length,
    rootUsageRecordCount: turnEvidence.rootUsage.length,
    delegateUsageRecordCount: turnEvidence.delegateUsage.length,
    inputTokens: sumUsage(usage, "input_tokens"),
    outputTokens: sumUsage(usage, "output_tokens"),
    cacheReadTokens: sumUsage(usage, "cache_read_tokens"),
    cacheWriteTokens: sumUsage(usage, "cache_write_tokens"),
    costCredits: sumUsage(usage, "cost_credits"),
  };
}
