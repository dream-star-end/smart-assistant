import { LogIn, MessageSquare } from "lucide-react";
import { useState } from "react";
import {
  EXPERT_CATALOG,
  type ExpertScenarioCollection,
  type ExpertTeamPreset,
} from "../../lib/expertCatalog";
import { formatInstallCount } from "../../lib/marketplace";
import { cn } from "../../lib/utils";
import { Button, EmptyState, Spinner } from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import type { ExpertStoreItem } from "./ExpertDetailView";
import { QUICK_CHAT_BTN_CLASS, isExpertQuickChatReady } from "./expertsWorkspaceCatalog";

export function ExpertGuestPreview({ onRequireLogin }: { onRequireLogin?: () => void }) {
  return (
    <div className="flex flex-col gap-6">
      <div className="mx-auto mt-4 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
        <EmptyState
          icon={LogIn}
          title="登录后即可浏览并召唤专家"
          hint="探索各领域专家与多专家协作团，一键带入对话展开专业工作。"
          action={
            onRequireLogin ? (
              <Button variant="primary" size="sm" onClick={onRequireLogin}>
                去登录
              </Button>
            ) : undefined
          }
        />
      </div>

      <section
        aria-label="精选专家预览"
        data-testid="experts-guest-preview"
        className="flex flex-col gap-3"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-section font-semibold text-fg">官方精选专家预览</h2>
          <span className="text-caption text-faint">登录后立即可用</span>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {EXPERT_CATALOG.map((meta) => (
            <article
              key={meta.slug}
              data-testid={`guest-expert-card-${meta.slug}`}
              role={onRequireLogin ? "button" : undefined}
              tabIndex={onRequireLogin ? 0 : undefined}
              onClick={() => onRequireLogin?.()}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  onRequireLogin?.();
                }
              }}
              className={cn("expert-store-card", onRequireLogin && "cursor-pointer")}
            >
              <div className="flex flex-col gap-2.5">
                <div className="flex items-start gap-3">
                  <ExpertAvatar
                    slug={meta.slug}
                    name={meta.displayName}
                    avatarUrl={meta.avatarUrl}
                    size={44}
                    shape="circle"
                  />
                  <div className="min-w-0 flex-1 pt-0.5">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-section font-semibold text-fg">
                        {meta.displayName}
                      </span>
                      <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                        {meta.slug === "main" ? "默认" : "官方"}
                      </span>
                    </div>
                    <span className="mt-0.5 block truncate text-meta text-faint">
                      {meta.nickname}
                    </span>
                  </div>
                </div>
                <p className="line-clamp-2 text-meta leading-relaxed text-muted">{meta.tagline}</p>
                <div className="flex flex-wrap gap-1.5">
                  {meta.capabilities.slice(0, 2).map((cap) => (
                    <span key={cap} className="expert-cap-tag">
                      {cap}
                    </span>
                  ))}
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

export function ExpertScenariosStrip({
  scenarios,
  availableTeamsById,
  expertsBySlug,
  onOpenScenarioItem,
}: {
  scenarios: readonly ExpertScenarioCollection[];
  availableTeamsById: ReadonlyMap<string, ExpertTeamPreset>;
  expertsBySlug: ReadonlyMap<string, ExpertStoreItem>;
  onOpenScenarioItem: (itemRef: string) => void;
}) {
  const [scenariosAtEnd, setScenariosAtEnd] = useState(false);

  return (
    <section
      aria-label="精选场景合集"
      data-testid="expert-scenarios-strip"
      className="expert-scenarios-shell relative"
    >
      <div
        className="expert-scenarios-track"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollWidth <= el.clientWidth) return;
          setScenariosAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 8);
        }}
      >
        {scenarios.map((scene) => (
          <article
            key={scene.id}
            data-testid={`expert-scenario-${scene.id}`}
            className={cn(
              "expert-scene-card w-[82vw] min-w-[240px] max-w-[300px] sm:w-[296px] sm:max-w-[296px] lg:w-auto lg:min-w-0 lg:max-w-none",
              scene.themeClass,
            )}
          >
            <img
              src={scene.backdropUrl}
              alt=""
              aria-hidden="true"
              loading="lazy"
              decoding="async"
              onError={(e) => {
                e.currentTarget.style.display = "none";
              }}
              className="expert-scene-backdrop"
            />
            <div aria-hidden="true" className="expert-scene-scrim" />

            <div className="relative z-[1] min-w-0">
              <h2 className="truncate text-lg font-bold tracking-tight text-fg">{scene.title}</h2>
              <p className="mt-0.5 truncate text-caption text-muted">{scene.subtitle}</p>
            </div>

            <div className="relative z-[1] mt-3.5 flex min-w-0 flex-col gap-1.5">
              {scene.itemSlugs.map((itemRef) => {
                const isTeamRef = itemRef.startsWith("team:");
                const team = isTeamRef ? availableTeamsById.get(itemRef.slice(5)) : undefined;
                const expertItem = !isTeamRef ? expertsBySlug.get(itemRef) : undefined;
                const label = team?.name ?? expertItem?.name ?? itemRef;
                const avatarSlug = team?.id ?? expertItem?.slug ?? itemRef;
                const avatarUrl = team?.avatarUrl ?? expertItem?.avatarUrl ?? "";

                return (
                  <button
                    key={itemRef}
                    type="button"
                    data-testid={`scenario-item-${avatarSlug}`}
                    onClick={() => onOpenScenarioItem(itemRef)}
                    className="expert-scene-row min-w-0 overflow-hidden"
                  >
                    <ExpertAvatar
                      slug={avatarSlug}
                      name={label}
                      avatarUrl={avatarUrl}
                      fallbackEmoji={expertItem?.avatarEmoji}
                      size={34}
                      shape="circle"
                      className="shrink-0 ring-2 ring-surface"
                    />
                    <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">
                      {label}
                    </span>
                  </button>
                );
              })}
            </div>
          </article>
        ))}
      </div>
      {scenarios.length > 1 && (
        <div
          aria-hidden="true"
          data-testid="expert-scenarios-fade"
          className={cn(
            "expert-scenarios-fade pointer-events-none transition-opacity duration-150 lg:hidden",
            scenariosAtEnd ? "opacity-0" : "opacity-100",
          )}
        />
      )}
    </section>
  );
}

export function ExpertStoreCard({
  item,
  currentAgentId,
  summoning,
  summoningTargetKey,
  onOpenDetail,
  onQuickChat,
}: {
  item: ExpertStoreItem;
  currentAgentId: string;
  summoning: boolean;
  summoningTargetKey: string | null;
  onOpenDetail: (slug: string) => void;
  onQuickChat: (slug: string) => void;
}) {
  const isActive = item.slug === currentAgentId;
  const canQuickChat = isExpertQuickChatReady(item);
  const isSummoningThis = summoning && summoningTargetKey === `expert:${item.slug}`;
  const quickChatLabel = isActive ? "继续对话" : "对话";
  const identityBadge = item.isDefault
    ? { label: "默认", className: "bg-accent-soft text-accent" }
    : item.source === "private"
      ? { label: "私用", className: "bg-hover text-muted" }
      : item.preset
        ? { label: "官方", className: "bg-hover text-muted" }
        : item.installed
          ? { label: "已安装", className: "bg-hover text-fg" }
          : { label: "社区", className: "bg-hover text-faint" };

  return (
    <article
      data-testid={`expert-card-${item.slug}`}
      data-expert-card="true"
      onClick={() => onOpenDetail(item.slug)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onOpenDetail(item.slug);
        }
      }}
      className="expert-store-card cursor-pointer"
    >
      <div className="expert-card-top">
        <div className="expert-card-avatar">
          <ExpertAvatar
            slug={item.slug}
            name={item.name}
            avatarUrl={item.avatarUrl}
            fallbackEmoji={item.avatarEmoji}
            size={48}
            shape="circle"
          />
        </div>
        <div className="expert-card-heading min-w-0 pt-0.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenDetail(item.slug);
              }}
              className="expert-card-title-btn line-clamp-2 text-left text-section font-semibold leading-snug text-fg outline-none focus-visible:underline"
            >
              {item.name}
            </button>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
            <span className="truncate text-meta text-faint">{item.nickname}</span>
            <span
              data-testid={`expert-identity-badge-${item.slug}`}
              className={cn(
                "shrink-0 rounded-full px-1.5 py-0.5 text-micro font-medium",
                identityBadge.className,
              )}
            >
              {identityBadge.label}
            </span>
            {isActive && (
              <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                当前
              </span>
            )}
            {item.hasUpdate && (
              <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                可更新
              </span>
            )}
          </div>
        </div>

        <p className="expert-card-desc line-clamp-2 text-meta leading-relaxed text-muted">
          {item.tagline || item.description}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {item.capabilities.slice(0, 2).map((cap) => (
            <span key={cap} className="expert-cap-tag">
              {cap}
            </span>
          ))}
          {item.needsAuthorization.length > 0 && (
            <span className="rounded-md bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
              待授权
            </span>
          )}
          {!item.preset &&
            !item.isDefault &&
            item.source !== "private" &&
            (typeof item.installCount === "number" && item.installCount > 0 ? (
              <span className="text-micro text-faint">
                {formatInstallCount(item.installCount)} 安装
              </span>
            ) : typeof item.users30d === "number" && item.users30d > 0 ? (
              <span className="text-micro text-faint">近 30 日 {item.users30d} 人</span>
            ) : null)}
        </div>
        {canQuickChat && (
          <button
            type="button"
            disabled={summoning}
            data-active={isActive ? "true" : undefined}
            data-loading={isSummoningThis ? "true" : undefined}
            data-testid={`expert-quick-chat-${item.slug}`}
            aria-label={`${quickChatLabel}：${item.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onQuickChat(item.slug);
            }}
            className={QUICK_CHAT_BTN_CLASS}
          >
            {isSummoningThis ? (
              <Spinner size={12} />
            ) : (
              <MessageSquare size={12} strokeWidth={2} aria-hidden="true" />
            )}
            <span>{isSummoningThis ? "召唤中…" : quickChatLabel}</span>
          </button>
        )}
      </div>
    </article>
  );
}
