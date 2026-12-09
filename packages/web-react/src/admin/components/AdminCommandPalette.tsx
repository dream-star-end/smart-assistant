import { Bot, CornerDownLeft, Search, Sparkles, type LucideIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Modal } from "../../components/ui";
import { cn } from "../../lib/utils";
import { ADMIN_COPILOT_PLAYBOOKS, launchAdminOpsExpert } from "../lib/adminCopilotLaunch";
import { type AdminPageMeta, listVisibleAdminPageMetas } from "../routesMeta";

type PaletteSection = "页面" | "AI 运维专家";

type PaletteItem = {
  id: string;
  section: PaletteSection;
  title: string;
  subtitle: string;
  icon: LucideIcon;
  badge?: string;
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

/**
 * ⌘K 全局快捷操作面板：搜索全部可见管理页（标题 + 白话同义词），一键跳转；
 * 同时可直接唤起「AI 运维专家」高频剧本，或把输入的白话需求交给专家代办（跳工作台预填，不自动发送）。
 */
export function AdminCommandPalette({
  open,
  onOpenChange,
  onNavigate,
  selfhostGovernance = false,
  onOpenCopilot,
  onLaunchExpert = launchAdminOpsExpert,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNavigate: (tab: string) => void;
  selfhostGovernance?: boolean;
  onOpenCopilot?: () => void;
  onLaunchExpert?: (prompt: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const close = () => onOpenChange(false);
    const tokens = normalize(query).split(/\s+/).filter(Boolean);
    const pages = listVisibleAdminPageMetas({ selfhostGovernance })
      .map((p, i) => ({ p, i, score: scorePage(p, tokens) }))
      .filter(({ p, score }) => score > 0 && (tokens.length > 0 || p.essential === true))
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .map<PaletteItem>(({ p }) => ({
        id: `page:${p.key}`,
        section: "页面",
        title: p.title,
        subtitle: p.desc,
        icon: p.icon,
        badge: p.essential === true ? undefined : "高级",
        run: () => {
          close();
          onNavigate(p.key);
        },
      }));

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
    return [...pages, ...playbooks, ...extras];
  }, [query, selfhostGovernance, onNavigate, onOpenChange, onOpenCopilot, onLaunchExpert]);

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
      if (items.length) setActiveIndex((safeIndex + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length) setActiveIndex((safeIndex - 1 + items.length) % items.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (safeIndex >= 0) items[safeIndex]?.run();
    }
  };

  const sections: PaletteSection[] = ["页面", "AI 运维专家"];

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
            placeholder="搜功能或白话需求，如：调余额、封号、清冷却、开票…"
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
                      onMouseMove={() => {
                        const idx = items.indexOf(it);
                        if (idx !== safeIndex) setActiveIndex(idx);
                      }}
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
          <span className="ml-auto">⌘K / Ctrl+K 随时唤起</span>
        </div>
      </div>
    </Modal>
  );
}
