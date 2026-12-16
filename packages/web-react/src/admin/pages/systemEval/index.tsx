import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../../lib/api/http";
import {
  getSystemEvalOverview,
  type SystemEvalOverviewResponse,
  type SystemEvalWindowDays,
} from "../../../lib/api/systemEvalApi";
import { adminSession } from "../../auth";
import { getAdminPageMeta } from "../../routesMeta";
import { SystemEvalView } from "./SystemEvalView";

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback;
  return err instanceof Error && err.message ? err.message : fallback;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === "AbortError";
}

function buildExportFileName(data: SystemEvalOverviewResponse): string {
  const safeStamp = (data.generatedAt || new Date().toISOString())
    .replace(/[^0-9A-Za-z_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return `system-eval-${data.windowDays}d-${safeStamp || "snapshot"}.json`;
}

/** 导出当前系统量化评估只读快照为格式化 JSON 文件。 */
export function exportSystemEvalJson(data: SystemEvalOverviewResponse): string {
  const filename = buildExportFileName(data);
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
  return filename;
}

/**
 * 管理后台「系统量化评估」页容器（`/admin.html#tab=systemEval`）。
 * 仅负责状态编排（7d/30d 切换、刷新、并发取消保护、JSON 导出）并经唯一认证通道拉取只读总览。
 */
export function SystemEvalPage() {
  const meta = getAdminPageMeta("systemEval");
  const [windowDays, setWindowDays] = useState<SystemEvalWindowDays>(7);
  const [data, setData] = useState<SystemEvalOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const fetchOverview = useCallback((days: SystemEvalWindowDays, isRefresh: boolean) => {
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

    void getSystemEvalOverview(adminSession, {
      windowDays: days,
      signal: controller.signal,
    })
      .then((overview) => {
        if (controller.signal.aborted || seq !== reqSeqRef.current) return;
        setData(overview);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== reqSeqRef.current || isAbortError(err)) return;
        setError(describeError(err, "无法读取系统量化评估快照，请稍后重试"));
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

  const handleWindowChange = useCallback((nextDays: SystemEvalWindowDays) => {
    setWindowDays(nextDays);
  }, []);

  const handleRefresh = useCallback(() => {
    fetchOverview(windowDays, true);
  }, [fetchOverview, windowDays]);

  const handleExportJson = useCallback(() => {
    if (!data) return;
    exportSystemEvalJson(data);
  }, [data]);

  return (
    <SystemEvalView
      data={data}
      windowDays={windowDays}
      loading={loading}
      refreshing={refreshing}
      error={error}
      onWindowDaysChange={handleWindowChange}
      onRefresh={handleRefresh}
      onExportJson={handleExportJson}
      pageTitle={meta.key === "systemEval" ? meta.title : "系统量化评估"}
      pageDesc={meta.key === "systemEval" ? meta.desc : undefined}
    />
  );
}

export default SystemEvalPage;
