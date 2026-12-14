/** OCV5-1167: moved to @openclaude/client-core (zero-DOM). Thin wrapper keeps legacy import paths stable and maps desktop execution model errors cleanly. */
import { resolveUserError as baseResolveUserError } from "@openclaude/client-core/chat/userErrorLookup";
import {
  DESKTOP_REQUIRES_REMOTE_POOL_MODEL_CODE,
  DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE,
} from "../modelExecutionEnv";
import type { UserError } from "../userErrorView";

export function resolveUserError(userError: unknown, code: unknown): UserError {
  const resolved = baseResolveUserError(userError, code);
  const rawCode = typeof code === "string" ? code.trim().toUpperCase() : "";
  const resolvedCode = typeof resolved.code === "string" ? resolved.code.trim().toUpperCase() : "";
  if (
    (rawCode === DESKTOP_REQUIRES_REMOTE_POOL_MODEL_CODE ||
      resolvedCode === DESKTOP_REQUIRES_REMOTE_POOL_MODEL_CODE) &&
    (resolved.code === "unexpected_error" || !resolved.message.includes("远程服务池"))
  ) {
    return {
      code: DESKTOP_REQUIRES_REMOTE_POOL_MODEL_CODE,
      category: "model",
      retryable: false,
      userMessageKey: "errors.desktop_requires_remote_pool_model",
      message: DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE,
      actions: ["switch_model"],
    };
  }
  return resolved;
}
