import type { SwarmMemberSnapshot } from "@openclaude/protocol/browser";
import { userFacingError } from "../../lib/userErrorView";

export * from "../../lib/chat/swarmUtils";

/** 圆桌和蜂群共用，标题、摘要和悬浮提示均不直接展示工作进程的诊断。 */
export function memberFailureText(member: Pick<SwarmMemberSnapshot, "lastError" | "activity">): string {
  const raw = member.lastError?.trim() ?? "";
  if (/quota exceeded|insufficient_quota/i.test(raw)) return "模型服务的可用额度不足。";
  if (/auth(?:entication)?[_ ](?:error|failed)|invalid[_ ]api[_ ]key/i.test(raw)) return "模型服务认证未通过。";
  if (/\b(?:429|too many requests|rate[_ ]limited)\b/i.test(raw)) return "模型请求较多，请稍后再试。";
  if (/model[_ ]unavailable/i.test(raw)) return "模型暂不可用。";
  return userFacingError(raw, member.activity === "本轮超时" || /timeout/i.test(raw) ? "本轮思考或检索超时" : "该成员未能完成本轮任务。");
}
