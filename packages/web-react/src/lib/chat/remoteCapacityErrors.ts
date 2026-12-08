import { normalizeTurnErrorCode } from "@openclaude/protocol/turnErrorTaxonomy";
import type { UserError } from "../userErrorView";

/** 远端执行节点/通道并发槽位已满错误码（与网关/远端池约定，温和提醒色调 + 可重试/换模型）。 */
export const REMOTE_CAPACITY_EXHAUSTED_CODES: ReadonlySet<string> = new Set([
  "remote_node_profile_capacity_exhausted",
  "remote_lane_capacity_exhausted",
]);

export const REMOTE_CAPACITY_EXHAUSTED_TITLE = "远端执行并发已满";
export const REMOTE_CAPACITY_EXHAUSTED_MESSAGE =
  "当前远端执行节点并发槽位已满，请稍后重试或切换其他模型。";

export function isRemoteCapacityExhaustedCode(code: unknown): boolean {
  return REMOTE_CAPACITY_EXHAUSTED_CODES.has(normalizeTurnErrorCode(code));
}

export function remoteCapacityUserError(code: unknown): UserError | undefined {
  const normalized = normalizeTurnErrorCode(code);
  if (!REMOTE_CAPACITY_EXHAUSTED_CODES.has(normalized)) return undefined;
  return {
    code: normalized,
    category: "capacity",
    retryable: true,
    userMessageKey: `errors.${normalized}`,
    message: REMOTE_CAPACITY_EXHAUSTED_MESSAGE,
    actions: ["retry", "switch_model"],
  };
}
