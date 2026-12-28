// Adapt the director's persisted/SSE rows, not its presentation. Grouping, actions,
// process timing, Markdown and Intelligent UI all belong to the normal timeline.
import type { ChatMessage } from "../chat/model";
import { userFacingError } from "../userErrorView";
import type { DirectorStep, DirectorTurnRecord } from "./workflowTypes";

// The server stores intermediate rounds. An old interrupted turn must not
// keep polling the project or permanently disable later, completed cards.
export function directorInProgress(turns: readonly DirectorTurnRecord[]) {
  const last = turns.at(-1);
  return last?.role === "assistant" && last.status === "streaming" &&
    Date.now() - Date.parse(last.updatedAt) < 30 * 60_000;
}

const TOOL_LABELS: Record<string, string> = {
  inspect_workspace: "查看画布",
  apply_workflow_patch: "编排画布",
  update_node_params: "调整节点",
  run_workflow_nodes: "运行节点",
  select_node_take: "采纳版本",
  apply_template: "应用模板",
};

function visibleText(text: string): string {
  const visible = text.replace(/<studio_tool>[\s\S]*?(?:<\/studio_tool>|$)/g, "").trimStart();
  // directorStream can emit this synthesized text_delta before the failure frame,
  // then persist the same line. Do not filter the user's text or partial replies.
  const failure = /^导演(?:处理请求时遇到异常|响应失败)[:：]/.exec(visible);
  return failure
    ? userFacingError(visible.slice(failure[0].length), "导演响应中断，请核对画布后再试。")
    : visible;
}

function stepMessage(step: DirectorStep, turn: DirectorTurnRecord): ChatMessage {
  const abandoned = step.status === "running" && turn.status !== "streaming";
  const failed = step.status === "failed";
  const common = {
    id: step.id,
    ts: step.startedAt || Date.parse(turn.createdAt) || 0,
    completedAt: step.finishedAt,
    durationMs: step.durationMs,
    _completed: step.status !== "running" || abandoned,
  };
  if (step.kind === "thinking") {
    return { ...common, role: "thinking", text: step.detail || step.summary || step.title };
  }
  return {
    ...common,
    role: "tool",
    text: "",
    blockId: step.id,
    toolName: TOOL_LABELS[step.tool ?? ""] ?? "导演工具",
    inputJson: { toolSummary: step.title },
    output: failed
      ? [userFacingError(step.summary, "该步骤未完成。"), userFacingError(step.detail, "")].filter(Boolean).join("\n")
      : step.summary ?? "",
    error: failed,
    cancelled: abandoned,
  };
}

export function projectDirectorTurns(turns: readonly DirectorTurnRecord[]) {
  const messages: ChatMessage[] = [];
  const owners = new Map<string, DirectorTurnRecord>();
  const targets = new Map<string, string[]>();
  const files = new Map<string, DirectorTurnRecord["references"]>();
  let ownerId: string | undefined;
  for (const turn of turns) {
    const start = Date.parse(turn.createdAt) || 0;
    const end = Date.parse(turn.updatedAt) || start;
    if (turn.role === "user") {
      ownerId = turn.id;
      messages.push({ role: "user", id: turn.id, text: turn.text, ts: start, _clientMessageId: ownerId });
      files.set(turn.id, turn.references.filter(r => !!r.assetId || r.kind === "document"));
      targets.set(turn.id, turn.references.flatMap(r => r.nodeId ? [r.nodeId] : []));
      continue;
    }
    const lineage = { _turnOwnerId: ownerId, _clientMessageId: ownerId };
    let offset = 0;
    let ts = start;
    for (const step of turn.steps) {
      // Keep intermediate commentary in the process it introduced. No guesses
      // from whitespace in old replies: tables and code fences must stay intact.
      const split = step.textOffset;
      if (split !== undefined && split > offset && split <= turn.text.length) {
        const text = visibleText(turn.text.slice(offset, split)).trimEnd();
        if (text) {
          const id = turn.id + ":before:" + step.id;
          owners.set(id, turn);
          messages.push({ ...lineage, role: "assistant", id, text, ts });
        }
        offset = split;
      }
      messages.push({ ...lineage, ...stepMessage(step, turn) });
      if (step.targetNodeIds?.length) targets.set(step.id, step.targetNodeIds);
      ts = step.finishedAt ?? step.startedAt;
    }
    const text = visibleText(turn.text.slice(offset));
    if (!text && turn.status === "streaming") continue;
    owners.set(turn.id, turn);
    const stopped = turn.status === "canceled";
    const failed = turn.status === "failed";
    messages.push({
      ...lineage,
      role: "assistant",
      id: turn.id,
      text: text || (stopped ? "已停止。" : failed ? "导演响应中断，请核对画布后再试。" : "已处理。"),
      ts: turn.status === "streaming" ? ts : end,
      ...(turn.status === "streaming" ? {} : { usage: { costCredits: turn.costCredits } }),
      ...(stopped ? { _errorCode: "user_cancelled" } : failed
        ? { _errorCode: "studio_director_failed", _isError: true, _errorDetail: text } : {}),
    });
  }
  return { messages, owners, targets, files };
}
