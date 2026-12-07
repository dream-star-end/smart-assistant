import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";

export type WorkspaceSubView = "home" | "mine";

export interface UseWorkspaceSearchAndTabsOptions<
  TCategory extends string = string,
  TMineFilter extends string = string,
  TMode extends string = string,
> {
  /** Controlled search string (e.g. when search box lives in an outer workspace header). */
  controlledSearch?: string;
  onControlledSearchChange?: (next: string) => void;
  /** Controlled category filter. */
  controlledCategory?: TCategory | "all";
  onControlledCategoryChange?: (next: TCategory | "all") => void;
  /** Controlled sub-view ("home" | "mine"). */
  controlledSubView?: WorkspaceSubView;
  onControlledSubViewChange?: (next: WorkspaceSubView) => void;
  initialSubView?: WorkspaceSubView;
  initialCategory?: TCategory | "all";
  initialMineFilter: TMineFilter;
  initialMode?: TMode;
  /** Known non-empty category IDs; effectiveCategory falls back to "all" when active disappears. */
  availableCategoryIds?: readonly TCategory[];
  /** Debounce delay in ms for debouncedQuery (default 250). Set <= 0 for immediate sync. */
  debounceMs?: number;
  /** Whether debouncedQuery should stay active (defaults to subView === "home"). */
  debounceEnabled?: boolean;
}

export interface UseWorkspaceSearchAndTabsResult<
  TCategory extends string = string,
  TMineFilter extends string = string,
  TMode extends string = string,
> {
  subView: WorkspaceSubView;
  setSubView: (next: WorkspaceSubView) => void;
  openMine: (initialFilter?: TMineFilter) => void;
  backToHome: () => void;
  mode: TMode;
  setMode: (next: TMode) => void;
  mineFilter: TMineFilter;
  setMineFilter: (next: TMineFilter) => void;
  category: TCategory | "all";
  setCategory: (next: TCategory | "all") => void;
  effectiveCategory: TCategory | "all";
  search: string;
  setSearch: (next: string) => void;
  clearSearch: () => void;
  trimmedQuery: string;
  normalizedQuery: string;
  debouncedQuery: string;
  mobileSearchOpen: boolean;
  setMobileSearchOpen: (next: boolean) => void;
  toggleMobileSearch: () => void;
  closeMobileSearch: () => void;
  mobileSearchInputRef: RefObject<HTMLInputElement | null>;
  resetFilters: () => void;
}

/**
 * Pure helper: if the active category is no longer present in available IDs, fall back to "all".
 */
export function resolveEffectiveCategory<TCategory extends string>(
  active: TCategory | "all",
  availableCategoryIds: readonly TCategory[],
): TCategory | "all" {
  if (active === "all") return "all";
  return availableCategoryIds.includes(active) ? active : "all";
}

/**
 * Keeps an uncontrolled category selection synced to "all" when available categories shrink
 * (e.g. after switching between experts and teams tabs).
 */
export function useResetStaleCategory<TCategory extends string>(
  selectedCategory: TCategory | "all",
  availableCategoryIds: readonly TCategory[],
  setCategory: (next: TCategory | "all") => void,
): TCategory | "all" {
  const effective = useMemo(
    () => resolveEffectiveCategory(selectedCategory, availableCategoryIds),
    [selectedCategory, availableCategoryIds],
  );

  useEffect(() => {
    if (selectedCategory !== "all" && effective === "all") {
      setCategory("all");
    }
  }, [effective, selectedCategory, setCategory]);

  return effective;
}

/**
 * Shared search / debounce / mobile search toggle / category filter / home-vs-mine tab hook
 * used across the Skills, Experts, and Plugins workspaces.
 */
export function useWorkspaceSearchAndTabs<
  TCategory extends string = string,
  TMineFilter extends string = string,
  TMode extends string = string,
>({
  controlledSearch,
  onControlledSearchChange,
  controlledCategory,
  onControlledCategoryChange,
  controlledSubView,
  onControlledSubViewChange,
  initialSubView = "home",
  initialCategory = "all",
  initialMineFilter,
  initialMode,
  availableCategoryIds,
  debounceMs = 250,
  debounceEnabled,
}: UseWorkspaceSearchAndTabsOptions<TCategory, TMineFilter, TMode>): UseWorkspaceSearchAndTabsResult<
  TCategory,
  TMineFilter,
  TMode
> {
  const [internalSubView, setInternalSubView] = useState<WorkspaceSubView>(initialSubView);
  const [internalSearch, setInternalSearch] = useState("");
  const [internalCategory, setInternalCategory] = useState<TCategory | "all">(initialCategory);
  const [mineFilter, setMineFilter] = useState<TMineFilter>(initialMineFilter);
  const [mode, setMode] = useState<TMode>(initialMode as TMode);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const mobileSearchInputRef = useRef<HTMLInputElement | null>(null);

  const subView = controlledSubView ?? internalSubView;
  const search = controlledSearch ?? internalSearch;
  const category = controlledCategory ?? internalCategory;

  const setSubView = useCallback(
    (next: WorkspaceSubView) => {
      if (controlledSubView === undefined) {
        setInternalSubView(next);
      }
      onControlledSubViewChange?.(next);
    },
    [controlledSubView, onControlledSubViewChange],
  );

  const setSearch = useCallback(
    (next: string) => {
      if (controlledSearch === undefined) {
        setInternalSearch(next);
      }
      onControlledSearchChange?.(next);
    },
    [controlledSearch, onControlledSearchChange],
  );

  const setCategory = useCallback(
    (next: TCategory | "all") => {
      if (controlledCategory === undefined) {
        setInternalCategory(next);
      }
      onControlledCategoryChange?.(next);
    },
    [controlledCategory, onControlledCategoryChange],
  );

  const trimmedQuery = search.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();
  const shouldDebounce = debounceEnabled ?? subView === "home";

  useEffect(() => {
    if (!shouldDebounce || !trimmedQuery) {
      setDebouncedQuery("");
      return;
    }
    if (debounceMs <= 0) {
      setDebouncedQuery(trimmedQuery);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmedQuery);
    }, debounceMs);
    return () => window.clearTimeout(timer);
  }, [debounceMs, shouldDebounce, trimmedQuery]);

  // Reset secondary mine-view filter and mobile search box when returning to home view.
  useEffect(() => {
    if (subView === "home") {
      setMineFilter(initialMineFilter);
      setMobileSearchOpen(false);
    }
  }, [subView, initialMineFilter]);

  const effectiveCategory = useMemo(
    () =>
      availableCategoryIds
        ? resolveEffectiveCategory(category, availableCategoryIds)
        : category,
    [availableCategoryIds, category],
  );

  const clearSearch = useCallback(() => {
    setSearch("");
  }, [setSearch]);

  const openMine = useCallback(
    (nextFilter?: TMineFilter) => {
      setSearch("");
      setMobileSearchOpen(false);
      setMineFilter(nextFilter ?? initialMineFilter);
      setSubView("mine");
    },
    [initialMineFilter, setSearch, setSubView],
  );

  const backToHome = useCallback(() => {
    setSubView("home");
    setMineFilter(initialMineFilter);
    setMobileSearchOpen(false);
    setSearch("");
  }, [initialMineFilter, setSearch, setSubView]);

  const toggleMobileSearch = useCallback(() => {
    setMobileSearchOpen((prev) => {
      const next = !prev;
      if (next) {
        setTimeout(() => mobileSearchInputRef.current?.focus(), 0);
      }
      return next;
    });
  }, []);

  const closeMobileSearch = useCallback(() => {
    setMobileSearchOpen(false);
  }, []);

  const resetFilters = useCallback(() => {
    setSearch("");
    setCategory("all");
  }, [setCategory, setSearch]);

  return {
    subView,
    setSubView,
    openMine,
    backToHome,
    mode,
    setMode,
    mineFilter,
    setMineFilter,
    category,
    setCategory,
    effectiveCategory,
    search,
    setSearch,
    clearSearch,
    trimmedQuery,
    normalizedQuery,
    debouncedQuery,
    mobileSearchOpen,
    setMobileSearchOpen,
    toggleMobileSearch,
    closeMobileSearch,
    mobileSearchInputRef,
    resetFilters,
  };
}
