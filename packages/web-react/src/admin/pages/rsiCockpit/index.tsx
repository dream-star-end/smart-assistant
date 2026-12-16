import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../../lib/api/http";
import {
  type RsiCockpitOverviewResponse,
  type RsiWindowDays,
  getRsiCockpitOverview,
} from "../../../lib/api/rsiCockpitApi";
import { adminSession } from "../../auth";
import { getAdminPageMeta } from "../../routesMeta";
import { RsiCockpitView } from "./RsiCockpitView";

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback;
  return err instanceof Error && err.message ? err.message : fallback;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === "AbortError";
}

/**
 * 管理后台「RSI 评测闭环」页容器（`/admin.html#tab=rsiCockpit`）。
 * 负责 7d/30d 时间窗切换、并发取消保护与只读快照拉取。
 */
export function RsiCockpitPage() {
  const meta = getAdminPageMeta("rsiCockpit");
  const [windowDays, setWindowDays] = useState<RsiWindowDays>(7);
  const [data, setData] = useState<RsiCockpitOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const fetchOverview = useCallback((days: RsiWindowDays, isRefresh: boolean) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = ++reqSeqRef.current;

    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);

    void getRsiCockpitOverview(adminSession, {
      windowDays: days,
      signal: controller.signal,
    })
      .then((overview) => {
        if (controller.signal.aborted || seq !== reqSeqRef.current) return;
        setData(overview);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== reqSeqRef.current || isAbortError(err)) return;
        setError(describeError(err, "无法读取 RSI 评测闭环概览，请稍后重试"));
      })
      .finally(() => {
        if (controller.signal.aborted || seq !== reqSeqRef.current) return;
        setLoading(false);
        setRefreshing(false);
      });
  }, []);

  useEffect(() => {
    fetchOverview(windowDays, false);
    return () => {
      controllerRef.current?.abort();
    };
  }, [windowDays, fetchOverview]);

  const handleWindowChange = useCallback((nextDays: RsiWindowDays) => {
    setWindowDays(nextDays);
  }, []);

  const handleRefresh = useCallback(() => {
    fetchOverview(windowDays, true);
  }, [fetchOverview, windowDays]);

  return (
    <RsiCockpitView
      data={data}
      windowDays={windowDays}
      loading={loading}
      refreshing={refreshing}
      error={error}
      onWindowDaysChange={handleWindowChange}
      onRefresh={handleRefresh}
      pageTitle={meta.key === "rsiCockpit" ? meta.title : "RSI 评测闭环"}
      pageDesc={meta.key === "rsiCockpit" ? meta.desc : undefined}
    />
  );
}

export default RsiCockpitPage;
