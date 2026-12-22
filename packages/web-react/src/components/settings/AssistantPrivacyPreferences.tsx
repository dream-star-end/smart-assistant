import type { PromptPrivacySupport } from "@openclaude/protocol/promptPrivacy";
import type { AutoDreamFeatureView, PrefsView } from "../../lib/modelPreferences";
import type { AuthSession } from "../../lib/types";

type Profile = NonNullable<PrefsView["system_assistant_profile"]>;

/**
 * 全局通用设置已移除单会话临时称呼开关与重复的自动学习记忆（Auto-Dream）开关；
 * 自动学习记忆统一归口至「设置 → 记忆与个性化」，保留导出签名以兼容外部类型引用。
 */
export function AssistantPrivacyPreferences(_props: {
  privacySupport?: PromptPrivacySupport;
  auth: AuthSession;
  sessionId?: string;
  profile?: Profile;
  autoDreamEnabled?: boolean;
  autoDreamFeature?: AutoDreamFeatureView | null;
  onPatch: (patch: Record<string, unknown>) => Promise<void>;
}) {
  return null;
}
