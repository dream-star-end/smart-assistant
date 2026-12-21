import { Command, ListChecks, PanelLeftClose, Search, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { BRAND } from "../../lib/brand";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";
import { BrandMark } from "../BrandMark";
import { IconButton } from "../ui";
import { SidebarSolarIcon } from "./SidebarSolarIcons";
import { WorkspaceLauncher } from "./WorkspaceLauncher";
import { type SidebarNavSectionsCollapsed, newTaskKeyLabel, paletteKeyLabel } from "./sidebarStorage";
import type { SidebarWorkspaceNav } from "./sidebarTypes";

export type SidebarSearchHeaderProps = {
  q: string;
  setQ: (next: string) => void;
  searchOpen: boolean;
  setSearchOpen: (next: boolean) => void;
  showViewBar: boolean;
  canBatch: boolean;
  multiSelect: boolean;
  onEnterMultiSelect: () => void;
  onCollapse?: () => void;
  collapseLabel: string;
  onNew: () => void;
  isMobileNav: boolean;
  navSectionsCollapsed: SidebarNavSectionsCollapsed;
  workspaceNav?: SidebarWorkspaceNav;
};

function SidebarBrandTopRow({
  isSearchVisible,
  searchToggleRef,
  onToggleSearch,
  showMultiselectBtn,
  onEnterMultiSelect,
  onCollapse,
  collapseLabel,
}: {
  isSearchVisible: boolean;
  searchToggleRef: React.RefObject<HTMLButtonElement | null>;
  onToggleSearch: () => void;
  showMultiselectBtn: boolean;
  onEnterMultiSelect: () => void;
  onCollapse?: () => void;
  collapseLabel: string;
}) {
  return (
    <div className="mb-2 flex h-9 items-center justify-between pl-1.5 pr-0.5 max-sm:min-h-11 [@media(hover:none)]:min-h-11">
      <div className="flex min-w-0 items-center gap-2.5">
        <BrandMark className="size-[26px]" rounded="rounded-md" fontSize="text-section" flat />
        <span className="truncate text-title font-semibold tracking-tight text-fg">{BRAND.name}</span>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          ref={searchToggleRef}
          type="button"
          data-product-control
          data-testid="sidebar-search-toggle"
          aria-label={isSearchVisible ? "收起搜索" : "搜索会话"}
          title={isSearchVisible ? "收起搜索" : "搜索会话"}
          aria-expanded={isSearchVisible}
          onClick={onToggleSearch}
          className={cn(
            "oc-mobile-target oc-btn-tactile flex size-8 items-center justify-center rounded-lg outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11",
            isSearchVisible ? "bg-hover/85 text-fg" : "text-muted hover:bg-hover/75 hover:text-fg",
          )}
        >
          <Search size={16} strokeWidth={1.65} aria-hidden />
        </button>
        {showMultiselectBtn && (
          <IconButton
            data-product-control
            data-sidebar-multiselect
            aria-label="多选"
            title="多选（批量归档 / 移动 / 删除）"
            variant="muted"
            size="sm"
            shape="square"
            className="oc-btn-tactile rounded-lg"
            onClick={onEnterMultiSelect}
          >
            <ListChecks size={15} strokeWidth={1.65} />
          </IconButton>
        )}
        {onCollapse && (
          <IconButton
            data-product-control
            onClick={onCollapse}
            aria-label={collapseLabel}
            title={collapseLabel}
            variant="muted"
            size="sm"
            shape="square"
            className="oc-btn-tactile rounded-lg"
          >
            <PanelLeftClose size={16} strokeWidth={1.65} />
          </IconButton>
        )}
      </div>
    </div>
  );
}

function SidebarInlineSearchBar({
  q,
  setQ,
  setSearchOpen,
  searchInputRef,
  searchToggleRef,
  onOpenPalette,
  showMultiselectBtn,
  onEnterMultiSelect,
}: {
  q: string;
  setQ: (next: string) => void;
  setSearchOpen: (next: boolean) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  searchToggleRef: React.RefObject<HTMLButtonElement | null>;
  onOpenPalette?: () => void;
  showMultiselectBtn: boolean;
  onEnterMultiSelect: () => void;
}) {
  return (
    <div className="group/search mb-2 flex h-9 min-w-0 items-center gap-2 rounded-lg border border-border/55 bg-surface/85 pl-2.5 pr-1 text-muted transition-colors duration-150 hover:border-border/80 focus-within:border-border-strong focus-within:bg-surface [@media(hover:none)]:min-h-11">
      <Search
        size={15}
        strokeWidth={1.65}
        aria-hidden
        className="size-4 shrink-0 text-faint transition-colors group-focus-within/search:text-fg"
      />
      <input
        ref={searchInputRef}
        data-product-feature={PRODUCT_CAPABILITIES.sessions.id}
        data-sidebar-search
        aria-label="搜索标题或消息"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          // Escape 有字先清空，已空再按收起搜索条并把焦点还给放大镜按钮（S-07）。
          if (e.key === "Escape") {
            e.preventDefault();
            if (q) {
              setQ("");
            } else {
              setSearchOpen(false);
              searchToggleRef.current?.focus();
            }
          }
        }}
        placeholder="搜索标题或消息"
        // 输入字号移动端保持 16px（iOS 输入框 <16px 聚焦会整页放大）；占位符单独取导航行字号。
        className="h-full w-full min-w-0 bg-transparent text-base text-fg outline-none placeholder:text-body placeholder:text-faint md:text-body"
      />
      {q && (
        <IconButton
          data-product-control
          aria-label="清除搜索"
          title="清除搜索"
          variant="muted"
          size="xs"
          shape="round"
          onClick={() => setQ("")}
        >
          <X size={13} strokeWidth={1.65} />
        </IconButton>
      )}
      {onOpenPalette && !q && (
        <button
          type="button"
          data-product-control
          data-sidebar-palette
          aria-label="搜索与跳转（项目、会话、文件）"
          title={`搜索与跳转 (${paletteKeyLabel()})`}
          onClick={(e) => {
            e.preventDefault();
            onOpenPalette();
          }}
          className="oc-btn-tactile flex h-6 shrink-0 items-center justify-center rounded-md px-0.5 text-faint outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11 [@media(hover:none)]:px-0"
        >
          <kbd className="oc-kbd [@media(hover:none)]:hidden">{paletteKeyLabel()}</kbd>
          <Command size={15} strokeWidth={1.65} aria-hidden className="hidden [@media(hover:none)]:block" />
        </button>
      )}
      {showMultiselectBtn && (
        <IconButton
          data-product-control
          data-sidebar-multiselect
          aria-label="多选"
          title="多选（批量归档 / 移动 / 删除）"
          variant="muted"
          size="xs"
          shape="square"
          className="oc-btn-tactile rounded-md"
          onClick={onEnterMultiSelect}
        >
          <ListChecks size={15} strokeWidth={1.65} />
        </IconButton>
      )}
    </div>
  );
}

function SidebarNewChatRow({ onNew }: { onNew: () => void }) {
  return (
    <div
      data-sidebar-new
      className="group/new oc-btn-tactile flex h-9 w-full items-stretch rounded-lg text-section transition-colors duration-150 ease-standard hover:bg-hover/75 [@media(hover:none)]:h-11 max-sm:h-11"
    >
      <button
        type="button"
        data-product-feature={PRODUCT_CAPABILITIES.chatBasics.id}
        onClick={onNew}
        className="oc-icon-nudge flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 text-left font-medium text-fg outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex size-[18px] shrink-0 items-center justify-center" aria-hidden="true">
          <SidebarSolarIcon name="newChat" size={18} />
        </span>
        <span className="truncate">新建会话</span>
        <span
          aria-hidden="true"
          data-testid="sidebar-new-shortcut"
          className="ml-auto shrink-0 font-mono text-micro font-normal tracking-tight text-faint/80 transition-opacity group-hover/new:text-muted [@media(hover:none)]:hidden"
        >
          {newTaskKeyLabel()}
        </span>
      </button>
    </div>
  );
}

function usePrimaryNavScrollHint(
  navSectionsCollapsed: SidebarNavSectionsCollapsed,
  workspaceModeTick: number,
  isSearchVisible: boolean,
) {
  const primaryNavRef = useRef<HTMLDivElement | null>(null);
  const [primaryHasMoreBelow, setPrimaryHasMoreBelow] = useState(false);

  const syncPrimaryScrollHint = useCallback(() => {
    const el = primaryNavRef.current;
    if (!el) {
      setPrimaryHasMoreBelow(false);
      return;
    }
    const more = el.scrollHeight - el.clientHeight - el.scrollTop > 4;
    setPrimaryHasMoreBelow((prev) => (prev === more ? prev : more));
  }, []);

  useEffect(() => {
    void navSectionsCollapsed;
    void workspaceModeTick;
    void isSearchVisible;
    syncPrimaryScrollHint();
    const el = primaryNavRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncPrimaryScrollHint);
    ro.observe(el);
    return () => ro.disconnect();
  }, [navSectionsCollapsed, workspaceModeTick, isSearchVisible, syncPrimaryScrollHint]);

  return { primaryNavRef, primaryHasMoreBelow, syncPrimaryScrollHint };
}

export function SidebarSearchHeader(props: SidebarSearchHeaderProps) {
  const {
    q, setQ, searchOpen, setSearchOpen, showViewBar, canBatch, multiSelect,
    onEnterMultiSelect, onCollapse, collapseLabel, onNew, isMobileNav,
    navSectionsCollapsed, workspaceNav,
  } = props;
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchToggleRef = useRef<HTMLButtonElement | null>(null);
  const [workspaceModeTick, setWorkspaceModeTick] = useState(0);
  const isSearchVisible = searchOpen || q.length > 0;
  const { primaryNavRef, primaryHasMoreBelow, syncPrimaryScrollHint } = usePrimaryNavScrollHint(
    navSectionsCollapsed,
    workspaceModeTick,
    isSearchVisible,
  );
  const toggleSearchBar = () => {
    if (isSearchVisible) {
      setQ("");
      setSearchOpen(false);
    } else {
      setSearchOpen(true);
      window.requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  };
  const onOpenManage = workspaceNav?.onOpenManage;
  const openSkills =
    workspaceNav?.onOpenSkills ?? (onOpenManage ? () => onOpenManage("skills") : undefined);
  const openPlugins =
    workspaceNav?.onOpenPlugins ?? (onOpenManage ? () => onOpenManage("connectors") : undefined);
  const pluginsActive = Boolean(
    workspaceNav?.isPluginsActive ?? (!workspaceNav?.isSkillsActive && workspaceNav?.isPluginsSkillsActive),
  );

  return (
    <div
      ref={primaryNavRef}
      onScroll={syncPrimaryScrollHint}
      className="relative flex max-h-[62%] shrink-0 flex-col overflow-x-hidden overflow-y-auto overscroll-contain px-2.5 pb-1.5 [scrollbar-width:thin] sidebar-head-safe-t"
      data-product-entry-scope="sidebar-primary"
    >
      <SidebarBrandTopRow
        isSearchVisible={isSearchVisible}
        searchToggleRef={searchToggleRef}
        onToggleSearch={toggleSearchBar}
        showMultiselectBtn={!showViewBar && !isSearchVisible && canBatch && !multiSelect}
        onEnterMultiSelect={onEnterMultiSelect}
        onCollapse={onCollapse}
        collapseLabel={collapseLabel}
      />
      {isSearchVisible && (
        <SidebarInlineSearchBar
          q={q}
          setQ={setQ}
          setSearchOpen={setSearchOpen}
          searchInputRef={searchInputRef}
          searchToggleRef={searchToggleRef}
          onOpenPalette={workspaceNav?.onOpenPalette}
          showMultiselectBtn={!showViewBar && canBatch && !multiSelect}
          onEnterMultiSelect={onEnterMultiSelect}
        />
      )}
      <div className="flex flex-col gap-0.5">
        <SidebarNewChatRow onNew={onNew} />
        <WorkspaceLauncher
          isMobile={isMobileNav}
          onOpenLibrary={workspaceNav?.onOpenLibrary}
          isLibraryActive={workspaceNav?.isLibraryActive}
          onOpenBoard={workspaceNav?.onOpenBoard ? () => workspaceNav.onOpenBoard?.() : undefined}
          boardActive={workspaceNav?.boardActive}
          tasksBadgeCount={workspaceNav?.tasksBadgeCount}
          onOpenStudio={workspaceNav?.onOpenStudio}
          isStudioActive={workspaceNav?.isStudioActive}
          onOpenSites={workspaceNav?.onOpenSites}
          sitesActive={workspaceNav?.sitesActive}
          onOpenExperts={workspaceNav?.onOpenExperts}
          isExpertsActive={workspaceNav?.isExpertsActive}
          onOpenSkills={openSkills}
          isSkillsActive={Boolean(workspaceNav?.isSkillsActive)}
          onOpenPlugins={openPlugins}
          isPluginsActive={pluginsActive}
          pluginsBadgeCount={workspaceNav?.pluginsBadgeCount}
          isPluginsSkillsActive={workspaceNav?.isPluginsSkillsActive}
          onCollapsedChange={() => setWorkspaceModeTick((t) => t + 1)}
        />
      </div>
      {primaryHasMoreBelow && (
        <div
          aria-hidden="true"
          data-testid="sidebar-primary-scroll-hint"
          className="pointer-events-none sticky bottom-0 -mx-2.5 -mb-1.5 -mt-5 h-5 shrink-0 bg-linear-to-t from-sidebar via-sidebar/85 to-transparent"
        />
      )}
    </div>
  );
}
