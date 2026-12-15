import type { ChatMessage } from "../../lib/chat/model";
import { normalizeToolForDisplay } from "../tool/format";

const assistantCall = /^(?:mcp__openclaude[-_]memory__|mcp_openclaude[-_]memory_|openclaude[-_]memory:)?(assistant_dispatch_async|assistant_session_send_async|send_to_agent)$/i;

function receiptData(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string" && value.length < 64_000) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** This row is a historical receipt, not a live claim about the worker's state. */
export function assistantReceiptLabel(messages: readonly ChatMessage[]): string | null {
  let label: string | null = null;
  for (const message of messages) {
    if (message.role !== "tool" || !/assistant_|send_to_agent|mcpToolCall|ExecuteExtraTool/i.test(message.toolName ?? "")) continue;
    const { name, tool } = normalizeToolForDisplay(message);
    const call = assistantCall.exec(name)?.[1];
    if (!call) continue;
    const receipt = receiptData(tool.output) ?? receiptData(tool.outputJson) ?? receiptData(tool.text);
    if (tool.error || message._isError || message._errorCode || receipt?.ok === false) return "未能转交";
    if (receipt?.requiresConfirmation) return "待确认";
    if (receipt?.status === "needs_user") return "待补充信息";
    if (receipt?.status === "direct_reply") continue;
    if (receipt?.status === "failed") return "后台处理失败";
    if (receipt?.status === "cancelled") return "已取消";
    if (typeof receipt?.jobId === "string" && receipt.jobId &&
        (receipt.ok === true || (call === "send_to_agent" && receipt.status === "running"))) {
      label = call === "assistant_session_send_async" ? "消息已送达" : "已转交后台";
    } else {
      label ??= "后台安排";
    }
  }
  return label;
}
