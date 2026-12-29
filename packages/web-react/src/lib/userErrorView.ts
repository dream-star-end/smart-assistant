import { displayErrorText } from "./ui/errorText";
export { diagnosticErrorText, isTechnicalErrorText } from "./ui/errorText";
import { knownUserError } from "@openclaude/client-core/userErrorView";

export * from "@openclaude/client-core/userErrorView";

/**
 * 只接收错误字段，不过滤用户输入、回答和日志。保留有业务含义的中文与干净单行英文校验提示；
 * 旧服务原文不可展示时，优先用随包下发的目录文案，再用操作本身的兜底。
 * 不在首屏引入整个错误目录，也不从任意异常对象拼字符串。
 */
export function userFacingError(value: unknown, fallback: string): string {
  if (typeof value === "string") return displayErrorText(value, fallback);
  if (!value || typeof value !== "object") return fallback;
  const error = value as { message?: unknown; body?: { userError?: unknown }; userError?: unknown };
  const catalog = knownUserError(error.body?.userError ?? error.userError);
  return displayErrorText(error.message) || displayErrorText(catalog?.message) || fallback;
}
