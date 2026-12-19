/**
 * Reprovision and turn-capture result/frame/prompt evidence verification for
 * exact synthetic V5 evaluation arms.
 */

import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, posix, resolve } from "node:path";

import {
  CLIENT_MESSAGE_ID_RE,
  PEER_ID_RE,
  SHA256_RE,
  assertRootOwnedSafe,
  fail,
  sha256File,
} from "./shared.mjs";

function parseJsonOutput(stdout, label) {
  const lastLine = stdout.split("\n").filter(Boolean).at(-1) ?? "";
  if (isAbsolute(lastLine)) {
    const path = resolve(lastLine);
    if (path !== lastLine) fail(`${label} result path is not normalized`);
    assertRootOwnedSafe(path, "file");
    return {
      value: JSON.parse(readFileSync(path, "utf8")),
      source: { path, sha256: sha256File(path) },
    };
  }
  return { value: JSON.parse(lastLine), source: null };
}

export function parseReprovisionResult(stdout) {
  const parsed = parseJsonOutput(stdout, "reprovision");
  const value = parsed.value;
  if (
    !value
    || typeof value !== "object"
    || typeof value.id !== "string"
    || !/^[0-9a-f]{64}$/.test(value.id)
    || typeof value.started_at !== "string"
    || !Number.isFinite(Date.parse(value.started_at))
  ) {
    fail("reprovision helper result is invalid");
  }
  return { ...parsed, id: value.id, startedAt: value.started_at };
}

function readEvidenceFile(path, label) {
  assertRootOwnedSafe(path, "file", 0o600);
  if (realpathSync(path) !== path) fail(`${label} path must already be canonical`);
  const bytes = readFileSync(path);
  return {
    value: JSON.parse(bytes),
    source: {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    },
  };
}

function verifyTurnPromptEvidence(value, identity) {
  const extra = value?.extra_prompt;
  const sessionKey = `agent:${identity.agentId}:webchat:dm:${value?.peer_id}`;
  if (
    !extra
    || typeof extra !== "object"
    || extra.type !== "captured"
    || extra.schemaVersion !== 1
    || extra.containerId !== identity.containerId
    || extra.engine !== identity.engine
    || extra.sessionKey !== sessionKey
    || typeof extra.path !== "string"
    || !posix.isAbsolute(extra.path)
    || posix.normalize(extra.path) !== extra.path
    || posix.basename(extra.path) !== "extra-prompt.md"
    || extra.captured_path !== identity.extraPromptPath
    || Object.hasOwn(extra, "contentBase64")
    || !Number.isSafeInteger(extra.bytes)
    || extra.bytes < 1
    || extra.bytes > 2 * 1024 * 1024
    || !SHA256_RE.test(extra.sha256 ?? "")
    || !Number.isSafeInteger(extra.candidateCount)
    || extra.candidateCount < 1
    || extra.selection !== (
      identity.engine === "ccb"
        ? "exact-session-process"
        : "exact-session-unique-prompt-path"
    )
    || !Array.isArray(extra.processes)
    || extra.processes.length !== extra.candidateCount
  ) {
    fail("turn helper extra-prompt identity/evidence is invalid");
  }
  if (identity.engine === "ccb" && extra.candidateCount !== 1) {
    fail("turn helper CCB prompt evidence is not process-unique");
  }
  let priorPid = 0;
  let aliveAtOpen = 0;
  for (const processIdentity of extra.processes) {
    if (
      !Number.isSafeInteger(processIdentity?.pid)
      || processIdentity.pid <= priorPid
      || !/^[1-9][0-9]*$/.test(processIdentity.startTime ?? "")
      || !SHA256_RE.test(processIdentity.cmdlineSha256 ?? "")
      || typeof processIdentity.aliveAtOpen !== "boolean"
      || typeof processIdentity.aliveAfter !== "boolean"
    ) {
      fail("turn helper extra-prompt process evidence is invalid");
    }
    priorPid = processIdentity.pid;
    if (processIdentity.aliveAtOpen) aliveAtOpen += 1;
  }
  if (aliveAtOpen < 1) {
    fail("turn helper extra-prompt evidence lacks a live engine process");
  }
  assertRootOwnedSafe(identity.extraPromptPath, "file", 0o600);
  if (realpathSync(identity.extraPromptPath) !== identity.extraPromptPath) {
    fail("captured extra-prompt path must already be canonical");
  }
  const bytes = readFileSync(identity.extraPromptPath);
  if (
    bytes.length !== extra.bytes
    || createHash("sha256").update(bytes).digest("hex") !== extra.sha256
  ) {
    fail("captured extra-prompt bytes differ from live-turn evidence");
  }
  const { captured_path: _capturedPath, ...evidence } = extra;
  return {
    ...evidence,
    source: {
      path: identity.extraPromptPath,
      bytes: bytes.length,
      sha256: extra.sha256,
    },
  };
}

export function parseTurnResult(stdout, resultPath, framesPath, identity) {
  const lastLine = stdout.split("\n").filter(Boolean).at(-1) ?? "";
  if (lastLine !== resultPath) {
    fail("turn helper did not return the runner-assigned result path");
  }
  const parsed = readEvidenceFile(resultPath, "turn result");
  const frames = readEvidenceFile(framesPath, "turn frames");
  const value = parsed.value;
  if (
    !value
    || typeof value !== "object"
    || value.schema_version !== 2
    || typeof value.peer_id !== "string"
    || !PEER_ID_RE.test(value.peer_id)
    || !CLIENT_MESSAGE_ID_RE.test(value.client_message_id ?? "")
    || value.case_id !== identity.caseId
    || value.case_pack_sha !== identity.casePackSha
    || value.pair_id !== identity.pairId
    || value.order !== identity.order
    || value.prompt_sha !== identity.promptSha
    || value.model !== identity.model
    || value.uid !== identity.uid
    || value.engine !== identity.engine
    || value.agent_id !== identity.agentId
    || value.frames_path !== framesPath
    || value.frames_sha256 !== frames.source.sha256
    || value.frames_bytes !== frames.source.bytes
    || !Number.isSafeInteger(value.frame_count)
    || value.frame_count < 1
    || !Number.isFinite(value.wall_ms)
    || value.wall_ms < 0
    || typeof value.billing_evidence_at !== "string"
    || !Number.isFinite(Date.parse(value.billing_evidence_at))
    || typeof value.prompt_captured_at !== "string"
    || !Number.isFinite(Date.parse(value.prompt_captured_at))
    || !Number.isFinite(value.billing_evidence_wait_ms)
    || value.billing_evidence_wait_ms < 0
    || value.billing_evidence_wait_ms > 66_000
    || Date.parse(value.finished_at) - Date.parse(value.started_at)
      !== value.wall_ms
    || Date.parse(value.billing_evidence_at) - Date.parse(value.finished_at)
      !== value.billing_evidence_wait_ms
    || (
      value.ttft_ms !== null
      && (!Number.isFinite(value.ttft_ms) || value.ttft_ms < 0)
    )
    || typeof value.final_text !== "string"
    || value.billing_binding?.mode !== (
      identity.engine === "ccb"
        ? "ccb_authority_dispatch_attempt"
        : "codex_server_trace"
    )
    || (
      identity.engine === "ccb"
      && (
        value.billing_binding.finalTraceId !== value.trace_id
        || typeof value.billing_binding.dispatchBillingRequestId !== "string"
        || value.billing_binding.dispatchBillingRequestId.length === 0
        || !/^[0-9a-f]{32}$/.test(value.billing_binding.authorityTurnId ?? "")
        || typeof value.billing_binding.dispatchId !== "string"
        || !Number.isSafeInteger(value.billing_binding.attemptNo)
        || value.billing_binding.attemptNo < 1
        || !Array.isArray(value.billing_binding.requestIds)
        || value.billing_binding.requestIds.length < 1
        || !Array.isArray(value.billing_binding.rootRequestIds)
        || value.billing_binding.rootRequestIds.length < 1
        || !Array.isArray(value.billing_binding.usageIds)
        || value.billing_binding.usageIds.length < 1
        || !Array.isArray(value.billing_binding.ledgerIds)
        || value.billing_binding.ledgerIds.length < 1
      )
    )
    || (
      identity.engine === "codex"
      && value.billing_binding.traceId !== value.trace_id
    )
  ) {
    fail("turn helper result identity/evidence is invalid");
  }
  const prompt = verifyTurnPromptEvidence(value, identity);
  const frameValue = frames.value;
  if (
    !frameValue
    || frameValue.schema_version !== 2
    || frameValue.peer_id !== value.peer_id
    || frameValue.client_message_id !== value.client_message_id
    || frameValue.case_id !== identity.caseId
    || frameValue.case_pack_sha !== identity.casePackSha
    || frameValue.pair_id !== identity.pairId
    || frameValue.order !== identity.order
    || frameValue.prompt_sha !== identity.promptSha
    || frameValue.uid !== identity.uid
    || frameValue.engine !== identity.engine
    || frameValue.agent_id !== identity.agentId
    || frameValue.model !== identity.model
    || !Array.isArray(frameValue.frames)
    || frameValue.connection?.opens !== 1
    || frameValue.connection?.closes !== 1
    || frameValue.connection?.reconnects !== 0
    || !frameValue.runtime
    || typeof frameValue.runtime !== "object"
    || Object.keys(frameValue.runtime).sort().join(",")
      !== "admin_access_token_issues,binding_queries,finals,inbound_messages,login_requests,matching_costs,prompt_captures,prompt_ready,prompt_watchers,session_puts,user_access_token_issues,websocket_instances"
    || frameValue.runtime.login_requests !== 0
    || frameValue.runtime.user_access_token_issues !== 1
    || frameValue.runtime.admin_access_token_issues !== 0
    || frameValue.runtime?.session_puts !== 1
    || frameValue.runtime?.websocket_instances !== 1
    || frameValue.runtime?.inbound_messages !== 1
    || frameValue.runtime?.finals !== 1
    || frameValue.runtime?.prompt_watchers !== 1
    || frameValue.runtime?.prompt_ready !== 1
    || frameValue.runtime?.prompt_captures !== 1
    || !Number.isSafeInteger(frameValue.runtime?.binding_queries)
    || frameValue.runtime.binding_queries < 0
    || (identity.engine === "ccb" && frameValue.runtime.binding_queries < 1)
    || (identity.engine === "codex" && frameValue.runtime.binding_queries !== 0)
    || !Number.isSafeInteger(frameValue.runtime?.matching_costs)
    || frameValue.runtime.matching_costs < 1
    || JSON.stringify(value.connection) !== JSON.stringify(frameValue.connection)
    || JSON.stringify(value.runtime) !== JSON.stringify(frameValue.runtime)
    || JSON.stringify(value.billing_binding)
      !== JSON.stringify(frameValue.billing_binding)
  ) {
    fail("raw turn frame evidence does not prove one WebSocket connection");
  }
  const parsedFrames = frameValue.frames.map((frame, index) => {
    if (
      frame?.seq !== index
      || !["sent", "received"].includes(frame.direction)
      || typeof frame.at !== "string"
      || !Number.isFinite(Date.parse(frame.at))
      || !Number.isSafeInteger(frame.bytes)
      || frame.bytes < 0
      || typeof frame.text !== "string"
      || Buffer.byteLength(frame.text) !== frame.bytes
    ) {
      fail("raw turn frames are incomplete or out of order");
    }
    let payload;
    try {
      payload = JSON.parse(frame.text);
    } catch {
      fail("raw turn frame is not exact JSON protocol text");
    }
    return { ...frame, payload };
  });
  const sentInbound = parsedFrames.filter(
    (frame) =>
      frame?.direction === "sent"
      && frame?.payload?.type === "inbound.message",
  );
  if (sentInbound.length !== 1) {
    fail("raw turn frames do not prove exactly one inbound.message send");
  }
  const sent = sentInbound[0].payload;
  const sentText = sent?.content?.text;
  if (
    sent?.peer?.id !== value.peer_id
    || sent?.clientMessageId !== value.client_message_id
    || sent?.agentId !== identity.agentId
    || sent?.model !== identity.model
    || typeof sentText !== "string"
    || createHash("sha256").update(sentText).digest("hex")
      !== identity.promptSha
  ) {
    fail("actual sent prompt/routing differs from the frozen case identity");
  }
  const received = parsedFrames.filter(
    (frame) => frame?.direction === "received",
  );
  const finalFrames = received.filter(
    (frame) =>
      frame?.payload?.type === "outbound.message"
      && frame?.payload?.peer?.id === value.peer_id
      && frame?.payload?.isFinal === true,
  );
  const costFrames = received.filter(
    (frame) => frame?.payload?.type === "outbound.cost_charged",
  );
  const errorFrames = received.filter(
    (frame) => {
      if (
        !["outbound.error", "outbound.turn_error", "error"].includes(
          frame?.payload?.type,
        )
      ) {
        return false;
      }
      const errorPeerId = frame.payload?.peer?.id;
      const errorClientMessageId = frame.payload?.clientMessageId;
      const hasPeerId = typeof errorPeerId === "string";
      const hasClientMessageId = typeof errorClientMessageId === "string";
      if (!hasPeerId && !hasClientMessageId) return true;
      if (hasPeerId && errorPeerId !== value.peer_id) return false;
      if (
        hasClientMessageId
        && errorClientMessageId !== value.client_message_id
      ) {
        return false;
      }
      return true;
    },
  );
  if (finalFrames.length !== 1 || costFrames.length < 1 || errorFrames.length) {
    fail("raw turn frames do not prove a clean final plus authoritative cost");
  }
  const exactCostFrames = costFrames.filter((frame) =>
    identity.engine === "ccb"
      ? value.billing_binding.requestIds.includes(frame.payload.requestId)
      : frame.payload.traceId === value.trace_id
        || frame.payload.requestId === value.trace_id
  );
  if (
    exactCostFrames.length !== frameValue.runtime.matching_costs
    || (identity.engine === "ccb" && exactCostFrames.length !== costFrames.length)
  ) {
    fail("raw cost frames differ from the engine-specific billing binding");
  }
  const final = finalFrames[0].payload;
  const finalTrace = final.traceId ?? final.requestId;
  const reconstructedText = received
    .filter(
      (frame) =>
        frame.payload?.type === "outbound.message"
        && frame.payload?.peer?.id === value.peer_id,
    )
    .flatMap((frame) => frame.payload.blocks ?? [])
    .filter(
      (block) => block?.kind === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("")
    .trim();
  if (
    value.frame_count !== parsedFrames.length
    || !/^[0-9a-f]{32}$/.test(value.trace_id ?? "")
    || finalTrace !== value.trace_id
    || reconstructedText !== value.final_text
  ) {
    fail("turn result is not an exact projection of the raw protocol frames");
  }
  return {
    ...parsed,
    peerId: value.peer_id,
    frames: frames.source,
    parsedFrames,
    sent,
    costFrames: costFrames.map((frame) => frame.payload),
    prompt,
  };
}
