/** Pure admin presentation policy. No credentials, requests or server-side admission decisions. */
export const accountProviderOptions = [
  { id: "cursor", label: "Cursor" },
  { id: "claude", label: "CCB" },
  { id: "codex", label: "Codex" },
  { id: "grok", label: "Grok Build" },
] as const;

export type AccountProvider = (typeof accountProviderOptions)[number]["id"];

const codeFlow = { login: "authorization-code", requiresEgress: true, quota: "upstream" } as const;
const deviceFlow = { login: "device-code", requiresEgress: true, quota: "weekly-credits" } as const;
const directFlow = { login: "key-or-session", requiresEgress: false, quota: "sand" } as const;

/** Both the account list and service pools must use the same source as the editor.
 * Unrecognised rows keep the historical OAuth form and upstream quota windows. */
export function accountProviderPolicy(provider: string) {
  if (provider === "cursor") return directFlow;
  if (provider === "grok") return deviceFlow;
  return codeFlow;
}

/** The form always keeps the original provider value for submission and group filtering. */
export function accountCredentials(
  policy: ReturnType<typeof accountProviderPolicy>,
  kind: "api_key" | "session" | null | undefined,
  creating: boolean,
) {
  const supportsSand = policy.login === "key-or-session";
  const isCursorSession = supportsSand && kind === "session";
  const name = isCursorSession ? "Cursor 会话 accessToken" : supportsSand ? "Cursor API Key" : "oauth_token";
  return {
    supportsSand,
    isCursorSession,
    showRefreshFields: !supportsSand || isCursorSession,
    requiredHint: isCursorSession
      ? "请先完成 Cursor 账号登录，会话凭证会自动填入"
      : supportsSand ? "Cursor API Key 必填" : "oauth_token 必填",
    label: `${name} ${!creating ? "(留空则不修改)" : isCursorSession ? "(由登录自动填入)" : "(必填)"}`,
    placeholder: !creating ? "不动 → 留空"
      : isCursorSession ? "登录完成后自动填入"
      : supportsSand ? "粘贴 crsr_ 开头的 Cursor API Key" : "粘贴 OAuth access token",
  };
}

export interface EmailDelivery {
  disabled: boolean;
  warning: boolean;
  hint: string;
}

/** A stub warns without disabling the checkbox. Only an inactive worker prevents submission. */
export function emailDeliveryPolicy(cfg: { enabled: boolean; provider: string }): EmailDelivery {
  if (cfg.enabled === false) {
    return { disabled: true, warning: true, hint: "邮件 worker 已禁用（COMMERCIAL_INBOX_EMAIL_DISABLED=1），勾选无效。" };
  }
  if (cfg.provider === "stub") {
    return { disabled: false, warning: true, hint: "当前为 stub mailer（未配 RESEND_API_KEY），邮件只打日志，不真发出。" };
  }
  return {
    disabled: false,
    warning: false,
    hint: `已启用，provider=${cfg.provider}。富内容在邮件中降级为登录查看提示。`,
  };
}
