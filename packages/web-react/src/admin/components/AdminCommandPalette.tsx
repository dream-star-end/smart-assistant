import {
  Bot,
  Clock,
  CornerDownLeft,
  MessageSquare,
  PanelLeft,
  Search,
  Sparkles,
  SunMoon,
  type LucideIcon,
} from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Modal } from "../../components/ui";
import type { Theme } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { ADMIN_COPILOT_PLAYBOOKS, launchAdminOpsExpert } from "../lib/adminCopilotLaunch";
import { ADMIN_TAB_ALIASES, type AdminPageMeta, listVisibleAdminPageMetas } from "../routesMeta";

/** ⌘K 面板「最近访问」持久化键（最多保留 4 项）。 */
export const ADMIN_RECENT_TABS_STORAGE_KEY = "oc_admin_recent_tabs";
const RECENT_TAB_SLOTS = 4;

export function readRecentAdminTabs(): string[] {
  try {
    const raw = window.localStorage.getItem(ADMIN_RECENT_TABS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || !item.trim()) continue;
      const key = ADMIN_TAB_ALIASES[item] ?? item;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(key);
      if (out.length >= RECENT_TAB_SLOTS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function recordRecentAdminTab(tab: string): void {
  const key = (ADMIN_TAB_ALIASES[tab] ?? tab).trim();
  if (!key) return;
  try {
    const next = [key, ...readRecentAdminTabs().filter((k) => k !== key)].slice(0, RECENT_TAB_SLOTS);
    window.localStorage.setItem(ADMIN_RECENT_TABS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 隐私模式等不可写场景忽略
  }
}

type PaletteSection = "最近访问" | "页面" | "快捷操作" | "AI 运维专家";

type PaletteItem = {
  id: string;
  section: PaletteSection;
  title: string;
  subtitle: string;
  icon: LucideIcon;
  badge?: string;
  run: () => void;
};

type QuickActionDef = {
  id: string;
  title: string;
  subtitle: string;
  icon: LucideIcon;
  keywords: readonly string[];
  run: () => void;
};

function normalize(text: string): string {
  return text.trim().toLowerCase();
}

function pageHaystack(p: AdminPageMeta): string {
  return normalize(
    [p.title, p.desc, p.group, p.simpleGroup ?? "", p.hubLabel ?? "", p.key, ...(p.keywords ?? [])].join(" "),
  );
}

/** 0 = 不匹配；数值越大越靠前。 */
function scorePage(p: AdminPageMeta, tokens: string[]): number {
  if (tokens.length === 0) return 1;
  const hay = pageHaystack(p);
  if (!tokens.every((t) => hay.includes(t))) return 0;
  const title = normalize(p.title);
  const hubLabel = normalize(p.hubLabel ?? "");
  const keywords = (p.keywords ?? []).map(normalize);
  let score = 1;
  for (const t of tokens) {
    if (title.startsWith(t)) score += 6;
    else if (title.includes(t) || hubLabel.includes(t)) score += 4;
    else if (keywords.some((k) => k.includes(t))) score += 3;
  }
  if (p.essential) score += 1;
  return score;
}

const THEME_LABEL: Record<Theme, string> = {
  system: "跟随系统",
  light: "浅色",
  dark: "深色",
};

function buildQuickActionItems({
  tokens,
  visiblePageCount,
  theme,
  navSimple,
  close,
  onCycleTheme,
  onToggleNavSimple,
  onReturnWorkspace,
}: {
  tokens: string[];
  visiblePageCount: number;
  theme?: Theme;
  navSimple?: boolean;
  close: () => void;
  onCycleTheme?: () => void;
  onToggleNavSimple?: () => void;
  onReturnWorkspace?: () => void;
}): PaletteItem[] {
  const actionDefs: QuickActionDef[] = [];
  if (onCycleTheme) {
    actionDefs.push({
      id: "action:theme",
      title: "切换主题外观",
      subtitle: theme ? `当前：${THEME_LABEL[theme]}，点击轮换浅色 / 深色 / 跟随系统` : "轮换浅色 / 深色 / 跟随系统主题",
      icon: SunMoon,
      keywords: ["主题", "切主题", "换主题", "深色", "浅色", "暗黑", "夜间", "外观", "theme", "dark", "light"],
      run: () => {
        close();
        onCycleTheme();
      },
    });
  }
  if (onToggleNavSimple) {
    actionDefs.push({
      id: "action:nav-mode",
      title: navSimple ? "展开全部导航菜单" : "切回简洁导航菜单",
      subtitle: navSimple
        ? `显示全部 ${visiblePageCount} 个管理页完整分组`
        : "仅保留高频核心页，降低侧栏干扰",
      icon: PanelLeft,
      keywords: ["导航", "切导航", "侧栏", "菜单", "简洁", "完整", "高级", "nav", "sidebar"],
      run: () => {
        close();
        onToggleNavSimple();
      },
    });
  }
  actionDefs.push({
    id: "action:workspace",
    title: "返回工作台",
    subtitle: "离开管理后台，回到主对话工作台",
    icon: MessageSquare,
    keywords: ["工作台", "返回", "对话", "首页", "workspace", "chat"],
    run: () => {
      close();
      if (onReturnWorkspace) onReturnWorkspace();
      else window.location.assign("/");
    },
  });

  return actionDefs
    .filter((act) => {
      if (tokens.length === 0) return true;
      const hay = normalize([act.title, act.subtitle, ...act.keywords].join(" "));
      return tokens.every((t) => hay.includes(t));
    })
    .map<PaletteItem>((act) => ({
      id: act.id,
      section: "快捷操作",
      title: act.title,
      subtitle: act.subtitle,
      icon: act.icon,
      run: act.run,
    }));
}

/**
 * ⌘K 全局快捷操作面板：空查询置顶「最近访问」+「常用页面」+「快捷操作」+「AI 运维专家」；
 * 搜索时跨页面（标题 + 白话同义词）、快捷操作与运维剧本实时匹配，也支持把白话需求交给专家代办。
 */
export function AdminCommandPalette({
  open,
  onOpenChange,
  onNavigate,
  activeTab,
  selfhostGovernance = false,
  onOpenCopilot,
  onLaunchExpert = launchAdminOpsExpert,
  theme,
  onCycleTheme,
  navSimple,
  onToggleNavSimple,
  onReturnWorkspace,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNavigate: (tab: string) => void;
  activeTab?: string;
  selfhostGovernance?: boolean;
  onOpenCopilot?: () => void;
  onLaunchExpert?: (prompt: string) => void;
  theme?: Theme;
  onCycleTheme?: () => void;
  navSimple?: boolean;
  onToggleNavSimple?: () => void;
  onReturnWorkspace?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [recentTabs, setRecentTabs] = useState<string[]>(readRecentAdminTabs);
  const listRef = useRef<HTMLDivElement>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const keyboardNavRef = useRef(false);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      setRecentTabs(readRecentAdminTabs());
      lastPointerRef.current = null;
      keyboardNavRef.current = false;
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const close = () => onOpenChange(false);
    const tokens = normalize(query).split(/\s+/).filter(Boolean);
    const visiblePages = listVisibleAdminPageMetas({ selfhostGovernance });
    const pageByKey = new Map(visiblePages.map((p) => [p.key, p]));
    const activeKey = activeTab ? (ADMIN_TAB_ALIASES[activeTab] ?? activeTab) : undefined;

    const makePageItem = (p: AdminPageMeta, section: "最近访问" | "页面"): PaletteItem => ({
      id: `${section === "最近访问" ? "recent" : "page"}:${p.key}`,
      section,
      title: p.title,
      subtitle: p.desc,
      icon: section === "最近访问" ? Clock : p.icon,
      badge: p.key === activeKey ? "当前" : p.essential === true ? undefined : "高级",
      run: () => {
        recordRecentAdminTab(p.key);
        close();
        onNavigate(p.key);
      },
    });

    const recentItems: PaletteItem[] = [];
    const recentKeySet = new Set<string>();
    if (tokens.length === 0) {
      for (const key of recentTabs) {
        const meta = pageByKey.get(key);
        if (!meta) continue;
        recentKeySet.add(meta.key);
        recentItems.push(makePageItem(meta, "最近访问"));
        if (recentItems.length >= RECENT_TAB_SLOTS) break;
      }
    }

    const pages = visiblePages
      .map((p, i) => ({ p, i, score: scorePage(p, tokens) }))
      .filter(({ p, score }) => {
        if (score <= 0) return false;
        if (tokens.length === 0) return p.essential === true && !recentKeySet.has(p.key);
        return true;
      })
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .map<PaletteItem>(({ p }) => makePageItem(p, "页面"));

    const quickActions = buildQuickActionItems({
      tokens,
      visiblePageCount: visiblePages.length,
      theme,
      navSimple,
      close,
      onCycleTheme,
      onToggleNavSimple,
      onReturnWorkspace,
    });

    const playbooks = ADMIN_COPILOT_PLAYBOOKS.filter((pb) => {
      if (tokens.length === 0) return true;
      const hay = normalize(`${pb.title} ${pb.subtitle} ${pb.badge ?? ""}`);
      return tokens.every((t) => hay.includes(t));
    }).map<PaletteItem>((pb) => ({
      id: `playbook:${pb.id}`,
      section: "AI 运维专家",
      title: pb.title,
      subtitle: pb.subtitle,
      icon: Sparkles,
      badge: pb.badge,
      run: () => {
        close();
        onLaunchExpert(pb.prompt);
      },
    }));

    const extras: PaletteItem[] = [];
    const raw = query.trim();
    if (raw) {
      extras.push({
        id: "ask",
        section: "AI 运维专家",
        title: `交给 AI 运维专家处理：「${raw}」`,
        subtitle: "跳转到工作台并带入这条指令，确认后再发送",
        icon: Bot,
        run: () => {
          close();
          onLaunchExpert(raw);
        },
      });
    } else if (onOpenCopilot) {
      extras.push({
        id: "copilot",
        section: "AI 运维专家",
        title: "打开 AI 运维专家面板",
        subtitle: "浏览一键运维剧本，或用白话描述你想办的事",
        icon: Bot,
        run: () => {
          close();
          onOpenCopilot();
        },
      });
    }
    return [...recentItems, ...pages, ...quickActions, ...playbooks, ...extras];
  }, [
    query,
    recentTabs,
    activeTab,
    selfhostGovernance,
    theme,
    navSimple,
    onNavigate,
    onOpenChange,
    onOpenCopilot,
    onLaunchExpert,
    onCycleTheme,
    onToggleNavSimple,
    onReturnWorkspace,
  ]);

  const safeIndex = items.length === 0 ? -1 : Math.min(activeIndex, items.length - 1);
  const activeId = safeIndex >= 0 ? items[safeIndex]?.id : undefined;

  useEffect(() => {
    if (!activeId) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-item-id="${activeId}"]`);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      keyboardNavRef.current = true;
      if (items.length) setActiveIndex((safeIndex + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      keyboardNavRef.current = true;
      if (items.length) setActiveIndex((safeIndex - 1 + items.length) % items.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (safeIndex >= 0) items[safeIndex]?.run();
    }
  };

  const handleOptionMouseMove = (e: MouseEvent<HTMLButtonElement>, it: PaletteItem) => {
    const prev = lastPointerRef.current;
    if (prev && prev.x === e.clientX && prev.y === e.clientY) return;
    if (!prev && keyboardNavRef.current) {
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
      return;
    }
    lastPointerRef.current = { x: e.clientX, y: e.clientY };
    keyboardNavRef.current = false;
    const idx = items.indexOf(it);
    if (idx !== safeIndex) setActiveIndex(idx);
  };

  const sections: PaletteSection[] = ["最近访问", "页面", "快捷操作", "AI 运维专家"];

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      srTitle="搜索功能 / 快捷跳转"
      size="lg"
      mobile="sheet"
      bodyClassName="p-0"
    >
      <div className="flex min-h-0 flex-col">
        <div className="flex items-center gap-2.5 border-b border-border/80 px-4">
          <Search size={16} className="shrink-0 text-faint" aria-hidden="true" />
          <input
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="admin-command-palette-list"
            aria-activedescendant={activeId ? `admin-cmd-${activeId}` : undefined}
            aria-label="搜索管理功能"
            placeholder="搜功能、快捷操作或白话需求，如：调余额、切主题、清冷却…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={onKeyDown}
            className="h-12 min-w-0 flex-1 bg-transparent text-body text-fg outline-none placeholder:text-faint"
          />
          <kbd className="hidden shrink-0 rounded-md border border-border px-1.5 py-0.5 text-caption text-faint sm:inline">
            Esc
          </kbd>
        </div>

        <div
          ref={listRef}
          id="admin-command-palette-list"
          // biome-ignore lint/a11y/useSemanticElements: W3C ARIA combobox popup listbox
          role="listbox"
          tabIndex={-1}
          aria-label="搜索结果"
          className="max-h-[min(60dvh,28rem)] overflow-y-auto px-2 py-2"
        >
          {items.length === 0 && (
            <p className="px-3 py-8 text-center text-body text-muted">没有找到匹配的功能，换个说法试试</p>
          )}
          {sections.map((section) => {
            const sectionItems = items.filter((it) => it.section === section);
            if (sectionItems.length === 0) return null;
            return (
              <div key={section} role="presentation" className="flex flex-col gap-0.5 pb-1.5">
                <p role="presentation" className="px-2.5 pb-1 pt-1.5 text-caption font-semibold uppercase tracking-wider text-faint">
                  {section === "页面" && !query.trim() ? "常用页面" : section}
                </p>
                {sectionItems.map((it) => {
                  const Icon = it.icon;
                  const selected = it.id === activeId;
                  return (
                    <button
                      key={it.id}
                      id={`admin-cmd-${it.id}`}
                      data-item-id={it.id}
                      type="button"
                      // biome-ignore lint/a11y/useSemanticElements: W3C ARIA combobox popup option
                      role="option"
                      aria-selected={selected}
                      tabIndex={-1}
                      onMouseMove={(e) => handleOptionMouseMove(e, it)}
                      onClick={it.run}
                      className={cn(
                        "oc-btn-tactile flex min-h-11 w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left outline-none transition-colors sm:min-h-10",
                        selected ? "bg-hover text-fg" : "text-fg",
                      )}
                    >
                      <span
                        className={cn(
                          "oc-icon-badge flex size-8 shrink-0 items-center justify-center rounded-lg",
                          it.section === "AI 运维专家" ? "oc-icon-badge-accent" : "text-muted",
                        )}
                      >
                        <Icon size={15} strokeWidth={1.9} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className="truncate text-body font-medium">{it.title}</span>
                          {it.badge && (
                            <Badge tone={it.section === "AI 运维专家" ? "accent" : "neutral"} size="sm" className="shrink-0">
                              {it.badge}
                            </Badge>
                          )}
                        </span>
                        <span className="block truncate text-meta text-muted">{it.subtitle}</span>
                      </span>
                      {selected && <CornerDownLeft size={14} className="shrink-0 text-faint" aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>

        <div className="hidden items-center gap-3 border-t border-border/80 bg-bg/45 px-4 py-2 text-caption text-faint sm:flex">
          <span>↑↓ 选择</span>
          <span>Enter 打开</span>
          <span>Esc 关闭</span>
          <span className="ml-auto">⌘K / Ctrl+K 随时唤起 · / 聚焦页内搜索</span>
        </div>
      </div>
    </Modal>
  );
}
