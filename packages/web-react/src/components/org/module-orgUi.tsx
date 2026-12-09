import { Check, Crown } from "lucide-react";
import type { CSSProperties } from "react";
import type { OrgAvatarColor, OrgMemberTeamBadge } from "../../lib/types";
import { cn } from "../../lib/utils";

/** 组织/团队 6 色主题元数据（零硬编码 hex，全部走 styles.css 语义变量 + oklch 混色）。 */
export const ORG_COLOR_OPTIONS: ReadonlyArray<{
  value: OrgAvatarColor;
  label: string;
}> = [
  { value: "terracotta", label: "陶土" },
  { value: "ink", label: "炭墨" },
  { value: "forest", label: "松绿" },
  { value: "ocean", label: "深海" },
  { value: "amber", label: "琥珀" },
  { value: "plum", label: "梅紫" },
];

export type OrgColorTokens = {
  solid: string;
  soft: string;
  fg: string;
  border: string;
};

/**
 * 6 色主题映射到 CSS 变量与 color-mix(in oklch, ...)，浅/暗双主题自动适配且零硬编码色值。
 */
export function orgColorVars(color: OrgAvatarColor | null | undefined): OrgColorTokens {
  switch (color) {
    case "ink":
      return {
        solid: "var(--fg)",
        soft: "color-mix(in oklch, var(--fg) 10%, transparent)",
        fg: "var(--fg)",
        border: "color-mix(in oklch, var(--fg) 22%, transparent)",
      };
    case "forest":
      return {
        solid: "var(--success)",
        soft: "var(--success-soft)",
        fg: "var(--success)",
        border: "color-mix(in oklch, var(--success) 28%, transparent)",
      };
    case "ocean":
      return {
        solid: "var(--info)",
        soft: "var(--info-soft)",
        fg: "var(--info)",
        border: "color-mix(in oklch, var(--info) 28%, transparent)",
      };
    case "amber":
      return {
        solid: "var(--warning)",
        soft: "var(--warning-soft)",
        fg: "var(--warning)",
        border: "color-mix(in oklch, var(--warning) 28%, transparent)",
      };
    case "plum":
      return {
        solid: "color-mix(in oklch, var(--accent) 52%, var(--danger))",
        soft: "color-mix(in oklch, color-mix(in oklch, var(--accent) 52%, var(--danger)) 14%, transparent)",
        fg: "color-mix(in oklch, var(--accent) 44%, var(--danger))",
        border: "color-mix(in oklch, color-mix(in oklch, var(--accent) 52%, var(--danger)) 28%, transparent)",
      };
    default:
      return {
        solid: "var(--accent)",
        soft: "var(--accent-soft)",
        fg: "var(--accent)",
        border: "color-mix(in oklch, var(--accent) 28%, transparent)",
      };
  }
}

export function orgColorBadgeStyle(color: OrgAvatarColor | null | undefined): CSSProperties {
  const vars = orgColorVars(color);
  return {
    backgroundColor: vars.soft,
    color: vars.fg,
    borderColor: vars.border,
  };
}

/** 成员所属团队胶囊徽章（支持展示负责人皇冠标识）。 */
export function TeamBadgeChip({
  team,
  compact = false,
  className,
}: {
  team: Pick<OrgMemberTeamBadge, "name" | "color" | "team_role">;
  compact?: boolean;
  className?: string;
}) {
  const vars = orgColorVars(team.color);
  return (
    <span
      className={cn(
        "inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border font-medium",
        compact ? "px-2 py-0.5 text-caption" : "px-2.5 py-0.5 text-caption",
        className,
      )}
      style={orgColorBadgeStyle(team.color)}
      title={team.team_role === "lead" ? `${team.name}（团队负责人）` : team.name}
    >
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-xs"
        style={{ backgroundColor: vars.solid }}
      />
      <span className="truncate">{team.name}</span>
      {team.team_role === "lead" && (
        <Crown size={11} strokeWidth={2} aria-label="团队负责人" className="shrink-0 opacity-90" />
      )}
    </span>
  );
}

/** 6 色色板选择器（新建/编辑团队弹窗共用，粗指针自动 44px 触控靶）。 */
export function ColorSwatchPicker({
  value,
  onChange,
  label = "主题色",
}: {
  value: OrgAvatarColor;
  onChange: (color: OrgAvatarColor) => void;
  label?: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap items-center gap-2">
      {ORG_COLOR_OPTIONS.map((opt) => {
        const active = value === opt.value;
        const vars = orgColorVars(opt.value);
        return (
          <button
            key={opt.value}
            type="button"
            // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA radiogroup color swatch button
            role="radio"
            aria-checked={active}
            aria-label={opt.label}
            onClick={() => onChange(opt.value)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-caption font-medium transition-colors",
              "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3",
              "outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active ? "border-border-strong bg-elevated text-fg shadow-soft" : "border-border bg-surface text-muted hover:bg-hover",
            )}
          >
            <span
              aria-hidden="true"
              className="flex size-4 shrink-0 items-center justify-center rounded-sm"
              style={{ backgroundColor: vars.solid, color: "var(--surface)" }}
            >
              {active && <Check size={11} strokeWidth={2.5} />}
            </span>
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export const MAX_BATCH_INVITE_EMAILS = 20;

/**
 * 解析单个或批量邀请邮箱（逗号、分号、空格、换行分隔，去重保留首次大小写顺序，最多 20 个）。
 */
export function parseBatchEmails(raw: string): { emails: string[]; truncated: boolean } {
  const parts = raw
    .split(/[\s,;，；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const p of parts) {
    const lower = p.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    unique.push(p);
  }
  const truncated = unique.length > MAX_BATCH_INVITE_EMAILS;
  return {
    emails: truncated ? unique.slice(0, MAX_BATCH_INVITE_EMAILS) : unique,
    truncated,
  };
}

/** ISO 时间串 → YYYY-MM-DD（非法值回落 "—"）。 */
export function formatDateCompact(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
