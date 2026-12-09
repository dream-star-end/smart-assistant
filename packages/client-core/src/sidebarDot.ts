/** 侧栏行首唯一状态点（F0 共享枚举，纯类型；statusTone 与 sessionStatus 共同引用）。 */
export type SidebarDotKind =
  | "needs_you"
  | "running"
  | "unread"
  | "stopped"
  | "error"
  | "service_restart"
  | "none";
