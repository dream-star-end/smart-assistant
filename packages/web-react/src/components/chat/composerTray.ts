import type { ReactNode } from "react";

export type ComposerTrayTone = "neutral" | "accent" | "info" | "warning" | "danger";

export type ComposerTrayAction = {
  /** 操作按钮文案 */
  label: string;
  /** 可选无障碍标签（省略时回退 label） */
  ariaLabel?: string;
  /** 可选悬停提示 */
  title?: string;
  onClick: () => void;
  disabled?: boolean;
  /** 可选测试定位符 */
  testId?: string;
};

/**
 * 输入框上方通用额外信息展示栏（Composer Tray）的单条声明。
 *
 * 约定：
 * - 没有激活功能返回任何条目时，托盘整体隐藏（零高度、零占位）；
 * - 由各功能模块各自声明本功能需要展示的摘要、动作与关闭入口，`Composer` 不再硬编码具体业务；
 * - 多条并存时按 `priority` 从高到低排序，默认展示主行，其余自动收折为 `+N` 胶囊以保护移动端视口。
 */
export type ComposerTrayItem = {
  /** 唯一标识，用于稳定排序、去重（后写入覆盖先写入）与 React key */
  id: string;
  /** 排序权重，数值越大越靠前（推荐用 COMPOSER_TRAY_PRIORITY 阶梯） */
  priority: number;
  /** 语义色调，默认 neutral */
  tone?: ComposerTrayTone;
  /** 可选前导图标 */
  icon?: ReactNode;
  /** Multiple portraits fit the normal row; a folded stack still uses one compact icon. */
  summary?: { leading: ReactNode; detail: string };
  /** 主标签（单行截断） */
  label: string;
  /** 可选副文案（如成员数、模式说明、目标状态） */
  detail?: string;
  /** 可选无障碍名称 */
  ariaLabel?: string;
  /** 可选悬停完整文案 */
  title?: string;
  /** 点击主项区域触发的回调（如打开目标弹窗、打开详情抽屉） */
  onClick?: () => void;
  /** 可选右侧快捷操作按钮（如「打开看板」「剧本模板」） */
  action?: ComposerTrayAction;
  /** 可选右侧关闭/退出按钮（如退出蜂群模式、关闭网站构建模式） */
  onDismiss?: () => void;
  /** 关闭按钮无障碍文案，默认「关闭 {label}」 */
  dismissLabel?: string;
  /** 可选自定义 data-testid（默认 composer-tray-item-${id}） */
  testId?: string;
  /**
   * 逃生口：少数需要自定义胶囊/复合组件的上下文（如 RepoPill / projectSlot）可提供自定义渲染。
   * 当 `render` 返回非空节点时直接渲染该节点；常规功能优先使用上面的结构化字段以保持统一视觉语言。
   */
  render?: () => ReactNode;
};

export const COMPOSER_TRAY_PRIORITY = {
  /** 系统即时提示/告警（如正在自动整理较早对话等） */
  ALERT: 90,
  /** 显式切换的功能模式（蜂群、团队、顾问、网站构建等） */
  ACTIVE_MODE: 60,
  /** 会话级目标 */
  GOAL: 40,
  /** 外部上下文绑定（项目、GitHub 仓库等） */
  CONTEXT: 20,
} as const;

/**
 * 合并并排序多个来源提交的托盘条目。
 * - 自动过滤 null / undefined / false；
 * - 相同 `id` 后者覆盖前者（允许外部调用方覆盖 Composer 内置条目）；
 * - 按 `priority` 降序稳定排序（同优先级保留先注册顺序）。
 */
export function resolveComposerTrayItems(
  ...groups: Array<readonly (ComposerTrayItem | null | undefined | false)[] | null | undefined>
): ComposerTrayItem[] {
  const byId = new Map<string, { item: ComposerTrayItem; order: number }>();
  let order = 0;

  for (const group of groups) {
    if (!group) continue;
    for (const raw of group) {
      if (!raw || !raw.id) continue;
      const existing = byId.get(raw.id);
      byId.set(raw.id, {
        item: raw,
        order: existing ? existing.order : order++,
      });
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => {
      if (b.item.priority !== a.item.priority) return b.item.priority - a.item.priority;
      return a.order - b.order;
    })
    .map((entry) => entry.item);
}
