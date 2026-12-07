import { useState, useSyncExternalStore } from "react";
import { archivedExpandedStorageKey } from "../../hooks/useChatProjects";
import type { ChatProject } from "../../lib/types";
import type { SidebarViewMode } from "./flattenItems";

export const SIDEBAR_NAV_SECTIONS_STORAGE_KEY = "oc_v5_sidebar_nav_sections_v1";
export const SIDEBAR_MOBILE_NAV_SECTIONS_STORAGE_KEY = "oc_v5_sidebar_nav_sections_mobile_v1";
export const SIDEBAR_VIEW_MODE_STORAGE_KEY = "oc_v5_sidebar_view_mode_v1";
export const SIDEBAR_MOBILE_VIEW_MODE_STORAGE_KEY = "oc_v5_sidebar_view_mode_mobile_v1";

export type SidebarNavSectionsCollapsed = {
  projects: boolean;
};

function navSectionsStorageKey(isMobile: boolean): string {
  return isMobile ? SIDEBAR_MOBILE_NAV_SECTIONS_STORAGE_KEY : SIDEBAR_NAV_SECTIONS_STORAGE_KEY;
}

export function readNavSectionsCollapsed(isMobile: boolean): SidebarNavSectionsCollapsed {
  const fallback: SidebarNavSectionsCollapsed = { projects: false };
  try {
    const raw = localStorage.getItem(navSectionsStorageKey(isMobile));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SidebarNavSectionsCollapsed>;
    return {
      projects: typeof parsed.projects === "boolean" ? parsed.projects : fallback.projects,
    };
  } catch (err) {
    void err;
    return fallback;
  }
}

export function writeNavSectionsCollapsed(
  isMobile: boolean,
  next: SidebarNavSectionsCollapsed,
): void {
  try {
    localStorage.setItem(navSectionsStorageKey(isMobile), JSON.stringify(next));
  } catch (err) {
    void err;
  }
}

function viewModeStorageKey(isMobile: boolean): string {
  return isMobile ? SIDEBAR_MOBILE_VIEW_MODE_STORAGE_KEY : SIDEBAR_VIEW_MODE_STORAGE_KEY;
}

export function readViewMode(
  isMobile: boolean,
  fallback: SidebarViewMode = "recent",
): SidebarViewMode {
  try {
    const raw = localStorage.getItem(viewModeStorageKey(isMobile));
    if (raw === "recent" || raw === "projects") return raw;
    return fallback;
  } catch (err) {
    void err;
    return fallback;
  }
}

export function writeViewMode(isMobile: boolean, mode: SidebarViewMode): void {
  try {
    localStorage.setItem(viewModeStorageKey(isMobile), mode);
  } catch (err) {
    void err;
  }
}

export function readArchivedExpanded(userId: string | undefined): boolean {
  if (!userId) return false;
  try {
    return localStorage.getItem(archivedExpandedStorageKey(userId)) === "1";
  } catch (err) {
    void err;
    return false;
  }
}

export function writeArchivedExpanded(userId: string | undefined, expanded: boolean): void {
  if (!userId) return;
  try {
    localStorage.setItem(archivedExpandedStorageKey(userId), expanded ? "1" : "0");
  } catch (err) {
    void err;
  }
}

function subscribeCoarsePointer(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => {};
  const mq = window.matchMedia("(hover: none)");
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

function getCoarsePointerSnapshot(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(hover: none)").matches;
}

export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeCoarsePointer, getCoarsePointerSnapshot, () => false);
}

function isApplePlatform(): boolean {
  const platform =
    typeof navigator === "undefined"
      ? ""
      : `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  return /Mac|iPhone|iPad|iPod/i.test(platform);
}

/** 「Ctrl K」/「⌘K」 hint for the palette button (Mac-family shows ⌘). */
export function paletteKeyLabel(): string {
  return isApplePlatform() ? "⌘K" : "Ctrl K";
}

/** 「⌘⇧O」/「Ctrl+Shift+O」 hint for the New Task button. */
export function newTaskKeyLabel(): string {
  return isApplePlatform() ? "⌘⇧O" : "Ctrl+Shift+O";
}

export function useSidebarViewPersistence({
  isMobileNav,
  defaultViewMode,
  activeProjectId,
  projects,
}: {
  isMobileNav: boolean;
  defaultViewMode: SidebarViewMode;
  activeProjectId: string | null;
  projects: ChatProject[] | undefined;
}) {
  const [navMode, setNavMode] = useState(isMobileNav);
  const [navSectionsCollapsed, setNavSectionsCollapsed] = useState(() =>
    readNavSectionsCollapsed(isMobileNav),
  );
  const [viewMode, setViewMode] = useState<SidebarViewMode>(() =>
    readViewMode(isMobileNav, defaultViewMode),
  );
  const [prevActiveProjectId, setPrevActiveProjectId] = useState(activeProjectId);
  const [orderOverride, setOrderOverride] = useState<string[] | null>(null);
  const [prevProjects, setPrevProjects] = useState(projects);

  if (navMode !== isMobileNav) {
    setNavMode(isMobileNav);
    setNavSectionsCollapsed(readNavSectionsCollapsed(isMobileNav));
    setViewMode(readViewMode(isMobileNav, defaultViewMode));
  }
  if (prevActiveProjectId !== activeProjectId) {
    setPrevActiveProjectId(activeProjectId);
    if (activeProjectId && viewMode !== "projects") setViewMode("projects");
  }
  if (prevProjects !== projects) {
    setPrevProjects(projects);
    setOrderOverride(null);
  }

  const toggleNavSection = (key: keyof SidebarNavSectionsCollapsed) => {
    setNavSectionsCollapsed((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      writeNavSectionsCollapsed(isMobileNav, next);
      return next;
    });
  };
  const selectViewMode = (next: SidebarViewMode) => {
    setViewMode(next);
    writeViewMode(isMobileNav, next);
  };

  return {
    navSectionsCollapsed,
    viewMode,
    orderOverride,
    setOrderOverride,
    toggleNavSection,
    selectViewMode,
  };
}
