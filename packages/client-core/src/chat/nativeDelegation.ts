import { nativeSnapshot, nativeTerminal, type NativeDelegation } from "@openclaude/protocol/teamCards";
import { isServerAuthoredRow, type ChatMessage } from "./model";

export function nativeGroup(m: Pick<ChatMessage, "inputJson" | "_delegate" | "toolName">): NativeDelegation | undefined {
  if (m._delegate || !/^(Agent|Task)$/i.test(m.toolName ?? "")) return;
  return nativeSnapshot(m.inputJson);
}

// The block id is resolved by the caller within its session/turn. Never
// override an existing binding, downgrade a snapshot or shrink the slot list.
export function latestAgentInput(before: unknown, incoming: unknown): unknown {
  const a = nativeSnapshot(before);
  if (!a) return incoming ?? before;
  const b = nativeSnapshot(incoming);
  if (!b || a.engine !== b.engine || a.revision >= b.revision || a.members.length > b.members.length) return before;
  if (a.members.some((m, i) => nativeTerminal(m.state) && m.state !== b.members[i]?.state)) return before;
  return incoming;
}

const names = { codex: "Codex", antigravity: "Antigravity", ccb: "CCB" };

export function nativeTitle(snapshot: NativeDelegation): string {
  const n = snapshot.members.length;
  const done = snapshot.members.filter(m => m.state === "completed").length;
  return names[snapshot.engine] + (n > 1 && !snapshot.truncated ? " 并行任务 · 已完成 " + done + "/" + n : " 子任务");
}

export function nativeOutcome(m: Pick<ChatMessage, "inputJson" | "_delegate" | "toolName" | "_isError">) {
  const s = nativeGroup(m);
  if (!s) return;
  if (s.members.some(x => x.state === "failed")) return { label: "失败", tone: "danger" } as const;
  if (s.members.some(x => x.state === "interrupted") && s.members.every(x => nativeTerminal(x.state))) {
    return { label: "已中断", tone: "neutral" } as const;
  }
  if (m._isError) return { label: "调用失败", tone: "danger" } as const;
  if (s.truncated || !s.members.length || s.members.some(x => !nativeTerminal(x.state))) {
    return { label: "结果待确认", tone: "neutral" } as const;
  }
  return { label: "完成", tone: "success" } as const;
}

export function nativeMemberLabel(state: NativeDelegation["members"][number]["state"], msg: ChatMessage): string {
  if (!nativeTerminal(state) && (msg._completed || isServerAuthoredRow(msg))) return "结果待确认";
  return { accepted: "已受理", running: "执行中", completed: "已完成", interrupted: "已中断", failed: "失败", unknown: "状态待确认" }[state];
}
