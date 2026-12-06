import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type { AuthSession, MarketplaceKind, MarketplaceMyPublish } from "../../lib/types";
import { useToast } from "../ui";
import { resolvePublishStatusMeta } from "./publishHelpers";

export interface ScopedPublishesState {
  items: MarketplaceMyPublish[];
  loading: boolean;
  error: string | null;
  busyVersionId: string | null;
  busySlug: string | null;
  pendingCount: number;
  activeCount: number;
  rejectedCount: number;
  refresh: () => Promise<void>;
  withdraw: (row: MarketplaceMyPublish) => Promise<boolean>;
  unlist: (row: MarketplaceMyPublish, reason?: string) => Promise<boolean>;
}

function compareCreatedAtDesc(a: MarketplaceMyPublish, b: MarketplaceMyPublish): number {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return tb - ta;
  }
  return b.createdAt.localeCompare(a.createdAt);
}

/**
 * 按品类（agent / skill / connector）加载并管理当前用户的社区发布记录。
 * 对未提供 `listMarketplaceMyPublishes` 的旧测试 mock 自动降级为空数组。
 */
export function useScopedPublishes(
  auth: AuthSession | null,
  kind: MarketplaceKind,
): ScopedPublishesState {
  const toast = useToast();
  const [items, setItems] = useState<MarketplaceMyPublish[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyVersionId, setBusyVersionId] = useState<string | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    if (!auth) {
      if (mountedRef.current) {
        setItems([]);
        setLoading(false);
        setError(null);
      }
      return;
    }

    if (typeof api.listMarketplaceMyPublishes !== "function") {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setItems([]);
        setLoading(false);
        setError(null);
      }
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const all = await api.listMarketplaceMyPublishes(auth);
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const scoped = (Array.isArray(all) ? all : [])
        .filter((row) => row.kind === kind)
        .sort(compareCreatedAtDesc);
      setItems(scoped);
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setError(apiErrorMessage(err, "加载我的发布记录失败"));
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [auth, kind]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const withdraw = useCallback(
    async (row: MarketplaceMyPublish): Promise<boolean> => {
      if (!auth || typeof api.withdrawMarketplacePublish !== "function") return false;
      setBusyVersionId(row.versionId);
      try {
        await api.withdrawMarketplacePublish(auth, row.versionId);
        toast(`已撤回「${row.name}」v${row.version} 的发布申请`, "success");
        await refresh();
        return true;
      } catch (err) {
        toast(apiErrorMessage(err, "撤回发布失败，请稍后重试"), "error");
        return false;
      } finally {
        if (mountedRef.current) setBusyVersionId(null);
      }
    },
    [auth, refresh, toast],
  );

  const unlist = useCallback(
    async (row: MarketplaceMyPublish, reason?: string): Promise<boolean> => {
      if (!auth || typeof api.unlistMarketplaceListing !== "function") return false;
      setBusySlug(row.slug);
      try {
        await api.unlistMarketplaceListing(auth, row.slug, reason);
        toast(`已下架「${row.name}」`, "success");
        await refresh();
        return true;
      } catch (err) {
        toast(apiErrorMessage(err, "下架失败，请稍后重试"), "error");
        return false;
      } finally {
        if (mountedRef.current) setBusySlug(null);
      }
    },
    [auth, refresh, toast],
  );

  const counts = useMemo(() => {
    let pendingCount = 0;
    let activeCount = 0;
    let rejectedCount = 0;
    for (const row of items) {
      const meta = resolvePublishStatusMeta(row);
      if (row.status === "pending") pendingCount += 1;
      else if (row.status === "approved" && row.isCurrent && row.listingState === "active") {
        activeCount += 1;
      } else if (meta.isRejected) {
        rejectedCount += 1;
      }
    }
    return { pendingCount, activeCount, rejectedCount };
  }, [items]);

  return {
    items,
    loading,
    error,
    busyVersionId,
    busySlug,
    pendingCount: counts.pendingCount,
    activeCount: counts.activeCount,
    rejectedCount: counts.rejectedCount,
    refresh,
    withdraw,
    unlist,
  };
}
