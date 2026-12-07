import { createContext, type HTMLAttributes, type ReactNode, useContext } from "react";
import type { SemanticTone } from "../../lib/ui/statusTone";
import { cn } from "../../lib/utils";
import { StatusPill } from "./StatusPill";

/**
 * 「安静表面」:管理中心(OCV5-344 第 3 轮)的工作面语言 —— 层级靠字号、对齐与留白,
 * 不靠卡片、渐变、彩色药丸与图标方块。规格见仓外 DESIGN-SPEC-ADMIN.md 的摘要:
 * 一个分组 = 一个 10px 圆角容器 + 发丝分隔线;状态 = 6px 圆点 + 文字;强调色只给
 * 选中指示 / 焦点环 / 开关 / 文字链接。
 *
 * 为什么用 context 而不是 CSS 覆盖:Card / Badge / EmptyState / PanelHeader / Tabs
 * 被全站共用,管理中心外的界面必须零变化;context 让原语在**渲染层**选形态,
 * 测试能直接断言,也不会出现「工具类 vs 作用域选择器」的层叠拉锯。
 * 弹窗走 portal 但仍在 React 树内,所以管理中心里打开的工作台 / 确认框同一语言。
 */
const QuietContext = createContext(false);

export function QuietSurface({ children }: { children: ReactNode }) {
  return <QuietContext.Provider value={true}>{children}</QuietContext.Provider>;
}

export function useQuiet() {
  return useContext(QuietContext);
}

/** 旧的色板式 tone(Badge / Alert 的色名)。新代码直接用 StatusPill 的语义色调。 */
export type StatusTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

/**
 * 色板 → 状态语义色调。info 是提示语气、不是状态,按「颜色只留给状态」归中性(UI-SPEC §2)。
 * 其余五个与 --status-* 别名的取值一一对应,颜色不变。
 */
const PALETTE_TONE: Record<StatusTone, SemanticTone> = {
  neutral: "idle",
  accent: "running",
  success: "done",
  warning: "attention",
  danger: "failed",
  info: "idle",
};

/** 6px 状态圆点。纯装饰(aria-hidden),状态词必须以文字出现在旁边。StatusPill 的薄封装。 */
export function StatusDot({ tone = "neutral", className }: { tone?: StatusTone; className?: string }) {
  return <StatusPill tone={PALETTE_TONE[tone]} decorative className={className} />;
}

/**
 * 分组标题:14/600 + 可选的弱化计数(等宽数字)+ 右侧可选操作。
 * 计数单独成一个 span,不再写进标题字符串的「（6）」全角括号里。
 */
export function GroupHeading({
  title,
  count,
  action,
  className,
  as: Tag = "h4",
}: {
  title: ReactNode;
  count?: number;
  action?: ReactNode;
  className?: string;
  as?: "h3" | "h4";
}) {
  return (
    <div className={cn("flex min-h-8 items-end justify-between gap-3 pb-2", className)}>
      <Tag className="flex items-baseline gap-2 text-sm font-semibold leading-5 tracking-tight text-fg">
        {title}
        {count !== undefined && (
          <span className="text-meta font-normal tabular-nums text-faint">{count}</span>
        )}
      </Tag>
      {action && <div className="flex shrink-0 items-center gap-1">{action}</div>}
    </div>
  );
}

/**
 * 分组列表容器:一个容器装一组行,行与行之间是发丝线 —— 不是「每条一张卡」。
 * 外形与 Card 默认一致(Clarvy Atelier 精雕卡片面 + 发丝描边 + 顶缘高光),不再另起 10px 平板。
 * shrink-0:放进定高的 flex 列(工作台历史页签)时不许被压缩 —— overflow-hidden 会把后面的行
 * 裁掉,外层滚动也够不着(Codex r1)。
 * 渲染成 <ul>;行用 ListRow(<li>)。
 */
export function ListGroup({ className, ...props }: HTMLAttributes<HTMLUListElement>) {
  return (
    <ul
      className={cn(
        "oc-list oc-surface-card shrink-0 overflow-hidden rounded-xl bg-surface",
        className,
      )}
      {...props}
    />
  );
}

/**
 * 分组内的一行:12/16 内距,最小 48px(≥44px 触控靶)。行与行的分隔线由 .oc-list 统一画
 * (li + li 上边框),行自身不带边框,所以展开内容可以直接接在行内、共享同一条发丝线。
 */
export function ListRow({ className, ...props }: HTMLAttributes<HTMLLIElement>) {
  return <li className={cn("oc-list-row min-h-12 px-4 py-3", className)} {...props} />;
}

/**
 * 行内的元信息行:弱化色 12px、等宽数字,子项之间自动插「·」分隔(CSS,见 .oc-meta)。
 * 用它代替一排彩色徽章。
 */
export function MetaLine({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "oc-meta flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-meta tabular-nums text-faint",
        className,
      )}
      {...props}
    />
  );
}

/**
 * 窄屏「上下文行」插槽(OCV5-360 第 4 轮)。管理中心在窄屏把分区的页面标题藏起来
 * (分段控件已经说明你在哪),PanelHeader 的右侧操作改为 portal 进这一行 —— 作用范围在左、
 * 分区操作在右,同一行,不再为一颗按钮单独占一行。值是行内的 DOM 节点;null = 不搬运。
 */
const HeaderSlotContext = createContext<HTMLElement | null>(null);
export const HeaderSlotProvider = HeaderSlotContext.Provider;
export function useHeaderSlot() {
  return useContext(HeaderSlotContext);
}
