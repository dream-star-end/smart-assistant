export interface AdminCopilotPlaybook {
  id: string;
  title: string;
  subtitle: string;
  badge?: string;
  prompt: string;
}

export const ADMIN_EXPERT_SLUG = "platform-admin-ops";

export const ADMIN_COPILOT_PLAYBOOKS: readonly AdminCopilotPlaybook[] = [
  {
    id: "daily-health-patrol",
    title: "一键全局健康与经营体检",
    subtitle: "用白话汇总今日活跃、营收、成功率、告警、账号池与待审内容，列出需处理的事项",
    badge: "高频推荐",
    prompt:
      "请加载管理员运维技能（oc-system skill admin-ops），执行全局运行与经营体检（admin.ops.overview），用简单清晰的中文和原生指标卡告诉我：今天平台是否一切正常、有哪些需要我关注的告警或异常，并给出下一步一键处理建议（不要堆砌底层工程术语）。",
  },
  {
    id: "recover-cooldown-pools",
    title: "排查并恢复冷却/异常模型账号",
    subtitle: "自动找出当前冷却、禁用或额度异常的订阅账号，并生成确认卡一键解除冷却",
    badge: "一键自愈",
    prompt:
      "请加载管理员运维技能（oc-system skill admin-ops），查询模型订阅账号池异常情况（admin.pools.summary）。如果有处于冷却中的账号，请用白话列出渠道和原因，并为可恢复的账号准备解除冷却确认卡供我一键确认。",
  },
  {
    id: "lookup-adjust-user",
    title: "查用户状态并安全调整积分余额",
    subtitle: "按邮箱或昵称快速查用户余额、最近活跃与容器状态，支持确认卡安全调账",
    prompt:
      "请加载管理员运维技能（oc-system skill admin-ops），帮我查询用户【在此填入邮箱或用户ID】的账户状态、当前余额与最近活跃情况；如需调账，请生成余额变动确认卡让我核对确认。",
  },
  {
    id: "triage-alerts-incidents",
    title: "分析当前告警并一键确认",
    subtitle: "把触发中的告警翻译成白话原因与影响范围，处理完毕后代办确认告警",
    prompt:
      "请加载管理员运维技能（oc-system skill admin-ops），检查当前触发中的告警与平台运行概况（admin.ops.overview），用通俗易懂的语言解释每条告警代表什么意思、是否影响用户正常对话，以及建议的处理动作。",
  },
  {
    id: "review-models-settings",
    title: "核查已上架模型定价与系统开关",
    subtitle: "以「元/百万 Token」直观对照各模型价格与可见性，以及当前已修改的系统配置项",
    prompt:
      "请加载管理员运维技能（oc-system skill admin-ops），读取当前已启用模型与定价（admin.models.list）以及已覆盖默认值的系统设置（admin.settings.list），整理成简洁易懂的表格供我核对。",
  },
];

let activeAdminLaunchUserId: string | null = null;

/** 由 AdminShell 同步当前已鉴权管理员 ID，使各子页面一键唤起均自动绑定原发起管理员。 */
export function setAdminCopilotLaunchUserId(userId: string | number | null | undefined): void {
  activeAdminLaunchUserId = userId != null && String(userId).trim() ? String(userId).trim() : null;
}

/**
 * 从管理后台一键带上下文跳转到工作台，自动新建会话、切换到「平台运维专家」并预填运维指令（不自动发送，安全可控）。
 */
export function launchAdminOpsExpert(
  prompt: string,
  opts?: {
    agentId?: string;
    userId?: string | number | null;
    navigate?: (url: string) => void;
  },
): void {
  const cleanPrompt = prompt.trim();
  if (!cleanPrompt) return;
  const targetAgent = opts?.agentId ?? ADMIN_EXPERT_SLUG;
  const resolvedUserId =
    opts?.userId !== undefined
      ? opts.userId != null && String(opts.userId).trim()
        ? String(opts.userId).trim()
        : null
      : activeAdminLaunchUserId;
  try {
    sessionStorage.setItem(
      "oc_v5_pending_case",
      JSON.stringify({
        starterPrompt: cleanPrompt,
        source: "admin",
        agentId: targetAgent,
        ...(resolvedUserId ? { userId: resolvedUserId } : {}),
      }),
    );
  } catch {
    // sessionStorage 不可用时仍退化为普通跳转工作台
  }
  const nav = opts?.navigate ?? ((url: string) => window.location.assign(url));
  nav("/");
}
