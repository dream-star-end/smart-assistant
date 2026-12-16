import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../../lib/api/http";
import {
  type TraceWaterfallLookupResponse,
  isValidTraceId,
  lookupTraceWaterfall,
  normalizeTraceId,
} from "../../../lib/api/traceWaterfallApi";
import { adminSession } from "../../auth";
import { navigateAdmin } from "../../router";
import { getAdminPageMeta } from "../../routesMeta";
import { TraceWaterfallView } from "./TraceWaterfallView";
import { buildDiagnosticSummary } from "./types";

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback;
  return err instanceof Error && err.message ? err.message : fallback;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === "AbortError";
}

/**
 * 从 URL hash（支持 `#tab=traceWaterfall&traceId=...` 及 `#tab=traceWaterfall?traceId=...`）
 * 或 `window.location.search` 提取初始 traceId。
 */
export function extractTraceIdFromLocation(hash: string, search = ""): string {
  const hashQueryMatch = /[?&]traceId=([^&#]+)/.exec(hash);
  if (hashQueryMatch?.[1]) {
    try {
      return normalizeTraceId(decodeURIComponent(hashQueryMatch[1]));
    } catch {
      return normalizeTraceId(hashQueryMatch[1]);
    }
  }
  if (search) {
    const sp = new URLSearchParams(search);
    const fromSearch = sp.get("traceId");
    if (fromSearch) return normalizeTraceId(fromSearch);
  }
  return "";
}

/**
 * 管理后台「Trace 分阶段瀑布」页容器（`/admin.html#tab=traceWaterfall`）。
 * 支持手工输入 traceId 与 URL hash `?traceId=...` / `&traceId=...` 自动反查、
 * 并发取消保护与一键复制诊断摘要。
 */
export function TraceWaterfallPage() {
  const meta = getAdminPageMeta("traceWaterfall");
  const [query, setQuery] = useState<string>(() =>
    typeof window !== "undefined"
      ? extractTraceIdFromLocation(window.location.hash, window.location.search)
      : "",
  );
  const [activeTraceId, setActiveTraceId] = useState<string | null>(null);
  const [data, setData] = useState<TraceWaterfallLookupResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedSummary, setCopiedSummary] = useState(false);

  const reqSeqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeTraceRef = useRef<string | null>(null);

  const runLookup = useCallback((rawId: string, syncHash: boolean) => {
    const id = normalizeTraceId(rawId);
    if (!id) {
      setError("请输入请求 ID（trace_id）");
      return;
    }
    if (!isValidTraceId(id)) {
      controllerRef.current?.abort();
      controllerRef.current = null;
      reqSeqRef.current += 1;
      activeTraceRef.current = id;
      setActiveTraceId(id);
      setData(null);
      setLoading(false);
      setNotFound(false);
      setError("Trace ID 格式无效：需为 8–128 位字母、数字、下划线或连字符。");
      return;
    }

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = ++reqSeqRef.current;

    activeTraceRef.current = id;
    setActiveTraceId(id);
    setLoading(true);
    setNotFound(false);
    setError(null);

    if (syncHash && typeof window !== "undefined") {
      navigateAdmin("traceWaterfall", { traceId: id });
    }

    void lookupTraceWaterfall(adminSession, id, { signal: controller.signal })
      .then((resp) => {
        if (controller.signal.aborted || seq !== reqSeqRef.current) return;
        setData(resp);
        setNotFound(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== reqSeqRef.current || isAbortError(err)) return;
        setData(null);
        if (err instanceof ApiError && err.status === 404) {
          setNotFound(true);
          setError(null);
        } else {
          setNotFound(false);
          setError(describeError(err, "无法反查该 Trace，请稍后重试"));
        }
      })
      .finally(() => {
        if (controllerRef.current === controller) {
          controllerRef.current = null;
        }
        if (controller.signal.aborted || seq !== reqSeqRef.current) return;
        setLoading(false);
      });
  }, []);

  // 初次挂载与 hashchange 时自动响应 URL 中的 traceId（跳过本页刚同步写入的同 ID，防重复请求）
  useEffect(() => {
    const syncFromUrl = () => {
      const fromUrl = extractTraceIdFromLocation(window.location.hash, window.location.search);
      if (!fromUrl || fromUrl === activeTraceRef.current) return;
      setQuery(fromUrl);
      runLookup(fromUrl, false);
    };
    syncFromUrl();
    window.addEventListener("hashchange", syncFromUrl);
    return () => {
      window.removeEventListener("hashchange", syncFromUrl);
      const inFlight = controllerRef.current;
      if (inFlight && !inFlight.signal.aborted) {
        inFlight.abort();
        controllerRef.current = null;
        activeTraceRef.current = null;
        setLoading(false);
      }
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [runLookup]);

  const handleSubmit = useCallback(() => {
    runLookup(query, true);
  }, [query, runLookup]);

  const handleClear = useCallback(() => {
    controllerRef.current?.abort();
    reqSeqRef.current += 1;
    activeTraceRef.current = null;
    setQuery("");
    setActiveTraceId(null);
    setData(null);
    setLoading(false);
    setNotFound(false);
    setError(null);
  }, []);

  const handleRefresh = useCallback(() => {
    const target = activeTraceId ?? normalizeTraceId(query);
    if (!target) return;
    runLookup(target, false);
  }, [activeTraceId, query, runLookup]);

  const handleCopySummary = useCallback(() => {
    if (!data) return;
    const summary = buildDiagnosticSummary(data);
    void navigator.clipboard?.writeText(summary).then(() => {
      setCopiedSummary(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedSummary(false), 1600);
    }).catch(() => {
      // 忽略剪贴板权限拒绝
    });
  }, [data]);

  return (
    <TraceWaterfallView
      query={query}
      activeTraceId={activeTraceId}
      data={data}
      loading={loading}
      notFound={notFound}
      error={error}
      copiedSummary={copiedSummary}
      onQueryChange={setQuery}
      onSubmit={handleSubmit}
      onClear={handleClear}
      onRefresh={handleRefresh}
      onCopySummary={handleCopySummary}
      pageTitle={meta.key === "traceWaterfall" ? meta.title : "Trace 分阶段瀑布"}
      pageDesc={meta.key === "traceWaterfall" ? meta.desc : undefined}
    />
  );
}

export default TraceWaterfallPage;
