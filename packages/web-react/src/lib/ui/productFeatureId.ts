/**
 * v5 一等用户能力稳定 ID 联合类型（F0 `web-primitives` 共享类型契约）。
 *
 * 独立放在 F0，供 `components/ui/SectionNav.tsx` 与 `components/ui/Tabs.tsx` 引用，
 * 避免 F0 原语向上依赖 F1 `lib/productCapabilities.ts`。
 * `lib/productCapabilities.ts` 通过编译期双向穷尽校验确保本联合与 `PRODUCT_CAPABILITIES` 完全一致。
 */
export type ProductFeatureId =
  | "chat-basics"
  | "session-goal"
  | "sessions-history"
  | "taskboard"
  | "models-reasoning"
  | "files-media"
  | "voice-input"
  | "web-research"
  | "artifacts-download"
  | "container-web-preview"
  | "image-create-edit"
  | "github-repository"
  | "agents"
  | "team-mode"
  | "advisor-mode"
  | "memory-auto-dream"
  | "schedules-reminders"
  | "skills-training"
  | "connectors"
  | "marketplace-discovery"
  | "marketplace-publishing"
  | "inbox"
  | "preferences"
  | "billing-usage"
  | "organization"
  | "feedback-support";
