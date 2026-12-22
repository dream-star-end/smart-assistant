/**
 * v5 WS wire 帧类型 —— 唯一权威是 packages/protocol（OCV5-1151 / P1-3 起彻底归位）。
 *
 * 本文件**不再手写任何帧定义**：全部运行期增强字段（`WireRuntimeFields` 的 frameSeq/ts/sessionKey、
 * `CronPushMeta`、`OutboundMessageMeta` 的 interrupted/reconcile/reconcileSource）与聚合判别联合
 * （`OutboundWire` / `InboundWire`，含 pong/ack/cost_charged/cold_start/repo_status 等轻量控制帧）
 * 均定义在 `@openclaude/protocol/framesTypes`（纯类型 + 零 TypeBox 运行时，不进首屏 bundle），
 * TypeBox 校验侧对应 `@openclaude/protocol/framesSchema`（仅 Node 端使用）。
 * 这里只做 type-only re-export，保持既有调用方零改动；唯一的运行期代码是下方 `isOutboundFrame` 守卫。
 *
 * codex 帧（outbound.codex_billing / conversationMode:'plan'）v5 P1f 已删、不会到达，
 * 故不纳入消费联合；inbound 仍保留 protocol 的 model/effortLevel 顶层字段语义。
 */
import type { OutboundWire } from "@openclaude/protocol/framesTypes";

export type {
  CallTokenUsageSnapshot,
  InboundControlStop,
  InboundMessage,
  InboundPermissionResponse,
  InboundPromptQueueDelete,
  InboundPromptQueueEdit,
  InboundPromptQueueEnqueue,
  InboundPromptQueueInterject,
  InboundPromptQueueReorder,
  MediaRef,
  OutboundContentBlock,
  Peer,
  PromptQueueSnapshot,
  TurnTokenUsageSnapshot,
  WireRuntimeFields,
  CronPushMeta,
  OutboundMessageMeta,
  OutboundMessageWire,
  OutboundErrorWire,
  OutboundPermissionRequestWire,
  OutboundPermissionSettledWire,
  OutboundResumeFailedWire,
  OutboundSessionSnapshotWire,
  OutboundTurnStatusWire,
  OutboundTurnUsageWire,
  OutboundCallUsageWire,
  OutboundModelSwitchPreparedWire,
  OutboundControlReceiptWire,
  LegacyBridgeErrorWire,
  CostChargedWire,
  CostWaivedWire,
  ColdStartWire,
  RelayReadyWire,
  RuntimeYieldWire,
  FrontendBuildWire,
  ContextRebuiltWire,
  ContextPressureBreakdown,
  SessionContextPressureWire,
  SysContextCompactedWire,
  OutboundSessionCompactResultWire,
  GoalSnapshotWire,
  IncidentWire,
  StudioEventWire,
  AssistantInflightWire,
  MuseResultWire,
  ScienceResultWire,
  MediaJobWire,
  RecoveryDecisionWire,
  AckWire,
  RecoveryStatusWire,
  PongWire,
  RepoStatusWire,
  RepoBindErrorWire,
  OutboundWire,
  InboundHelloWire,
  InboundPingWire,
  InboundRepoBindWire,
  InboundRepoUnbindWire,
  ControlSessionCompactWire,
  InboundWire,
  ClientDeviceClass,
} from "@openclaude/protocol/framesTypes";

// ─── narrowing 守卫（onmessage 分发用）────────────────────────────────
export function isOutboundFrame(f: unknown): f is OutboundWire {
  return !!f && typeof (f as { type?: unknown }).type === "string";
}
