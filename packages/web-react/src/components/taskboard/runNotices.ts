import type { TicketRun } from "../../lib/taskboard";
import { isTechnicalErrorText, userFacingError } from "../../lib/userErrorView";

// Patrol uses this exact prefix only for acknowledged stops. A nested
// DELEGATE_FAILED: USER_CANCELLED: ... is still a real failure.
export function wasStopped(error?: string | null): boolean {
  return typeof error === "string" && error.startsWith("USER_CANCELLED:");
}

export function runNotice(run: { error: string | null; status: string }): string {
  if (wasStopped(run.error)) return "本次执行已停止，已保留生成内容和已发生用量。";
  return userFacingError(run.error, run.status === "timeout" ? "执行超时，请查看任务进度。" : "执行失败，请查看任务进度。");
}

// A blocked reason may be written by a person (including in English). Only
// replace recognisable internal errors, not arbitrary free text.
export function blockedReasonText(reason: string): string {
  return isTechnicalErrorText(reason) ? "执行遇到问题，请查看任务进度。" : reason;
}

// When there was no output, patrol can repeat the error as a clipped summary
// and as an automatic comment. Never discard distinct content or paid output.
export function isErrorCopy(run: TicketRun, text?: string | null): boolean {
  if (typeof run.error !== "string" || !run.error || typeof text !== "string" || !text) return false;
  if (typeof run.outputMd === "string" && run.outputMd.trim()) return false;
  const source = run.error.trim().replace(/\s+/g, " ");
  const copy = text.trim().replace(/\s+/g, " ");
  return source === copy || (copy.length > 1 && copy.endsWith("…") && source.startsWith(copy.slice(0, -1)));
}
