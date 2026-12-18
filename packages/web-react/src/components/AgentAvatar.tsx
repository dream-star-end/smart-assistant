import type { Agent } from "../lib/agents";
import { resolveExpertMeta } from "../lib/expertCatalog";
import { cn } from "../lib/utils";
import { AtelierIcon } from "./ui/AtelierIcons";
import { ExpertAvatar } from "./ui/ExpertAvatar";

/**
 * 专家/助手头像：有 `id` 或 `avatarUrl` 时优先使用定制圆框插画头像（复用 F0 `ExpertAvatar`
 * + `resolveExpertMeta`），无 `id`/`avatarUrl` 时兼容渲染 emoji 或 Lucide/Sparkles 图标。
 *
 * 可访问性(tools 审计 T-25):传 `name` 时整枚头像是 `role="img"` + aria-label,读屏念一次名字;
 * 不传则 `aria-hidden` —— 旁边通常已有可见名字,emoji/图片再被朗读只是噪音。
 * `overflow-hidden leading-none`:多码点/宽 emoji 在不支持 ZWJ 的平台不会溢出圆角框。
 */
export function AgentAvatar({
  agent,
  className,
  iconSize = 16,
  name,
  tone = "vivid",
}: {
  agent: Pick<Agent, "icon" | "grad" | "avatarEmoji"> &
    Partial<Pick<Agent, "id" | "name" | "avatarUrl">>;
  className?: string;
  iconSize?: number;
  /** 可及名;有则 role="img",无则对读屏隐藏。 */
  name?: string;
  /** 顶栏等高克制区域传 `subtle`：去掉刺眼高饱和渐变球，改为编辑风暖灰微框，仍保留头像识别度。 */
  tone?: "vivid" | "subtle";
}) {
  const grad = agent.grad ?? "from-accent to-accent-strong";
  const Icon = agent.icon;
  const a11y = name
    ? { role: "img" as const, "aria-label": name }
    : { "aria-hidden": true as const };
  const subtle = tone === "subtle";
  const expertMeta = agent.id ? resolveExpertMeta(agent.id) : null;
  const resolvedAvatarUrl = agent.avatarUrl?.trim() || expertMeta?.avatarUrl || null;
  const useExpertAvatar = Boolean(
    resolvedAvatarUrl || (agent.id && !agent.avatarEmoji && !agent.icon),
  );

  if (useExpertAvatar) {
    const shape = className?.includes("rounded-full") ? "circle" : "rounded";
    const resolvedSize = Math.max(iconSize + 10, 20);
    return (
      <span
        {...a11y}
        data-avatar-tone={tone}
        className={cn(
          "relative flex shrink-0 select-none items-center justify-center overflow-hidden leading-none transition-transform duration-150 ease-standard",
          subtle
            ? "bg-fg/[0.06] text-muted ring-1 ring-inset ring-border/80"
            : "ring-1 ring-inset ring-black/5 dark:ring-white/10",
          className,
        )}
      >
        <ExpertAvatar
          slug={agent.id}
          name={name ?? agent.name ?? expertMeta?.displayName ?? "专家"}
          avatarUrl={resolvedAvatarUrl}
          fallbackEmoji={agent.avatarEmoji}
          size={resolvedSize}
          shape={shape}
          className="size-full"
        />
      </span>
    );
  }

  return (
    <span
      {...a11y}
      data-avatar-tone={tone}
      className={cn(
        "relative flex shrink-0 select-none items-center justify-center overflow-hidden leading-none transition-transform duration-150 ease-standard",
        subtle
          ? "bg-fg/[0.06] text-muted ring-1 ring-inset ring-border/80"
          : cn("bg-gradient-to-br text-accent-fg ring-1 ring-inset ring-white/20", grad),
        className,
      )}
    >
      {agent.avatarEmoji ? (
        <span className="relative z-[1]" style={{ fontSize: iconSize + 1, lineHeight: 1 }}>
          {agent.avatarEmoji}
        </span>
      ) : Icon ? (
        <Icon
          size={iconSize}
          strokeWidth={subtle ? 1.65 : 1.75}
          className="relative z-[1]"
          aria-hidden="true"
        />
      ) : (
        <AtelierIcon name="sparkles" size={iconSize} className="relative z-[1]" />
      )}
    </span>
  );
}
