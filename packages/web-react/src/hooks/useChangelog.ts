import { useCallback, useEffect, useRef, useState } from "react";
import { api, apiErrorMessage, type ChangelogResponse } from "../lib/api";

const STORAGE_PREFIX = "oc_changelog_seen_v2_";
const RECHECK_MS = 60_000;
const DEMO_CHANGELOG: ChangelogResponse = {
  schemaVersion: 2,
  currentVersion: "1.0.0.1",
  releases: [{ version: "1.0.0.1", date: "2026-12-06", title: "更新日志上线", items: ["支持查看图文更新说明"] }],
};

const keyOf = (uid?: string | null) => `${STORAGE_PREFIX}${uid?.trim() || "anon"}`;
const readSeen = (uid?: string | null): string | null => {
  try { return typeof window !== "undefined" ? window.localStorage.getItem(keyOf(uid))?.trim() || null : null; } catch { return null; }
};

export const resolveLatestChangelogVersion = (d: ChangelogResponse | null): string | null =>
  d ? d.currentVersion?.trim() || d.releases?.[0]?.version?.trim() || null : null;

export const formatChangelogVersion = (v?: string | null): string | null => {
  const s = v?.trim();
  return s ? (s.startsWith("v") ? s : `v${s}`) : null;
};

export function useChangelog({
  demo = false,
  userId = null,
  enabled = true,
  open = false,
}: {
  demo?: boolean;
  userId?: string | null;
  enabled?: boolean;
  open?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<ChangelogResponse | null>(null);
  const data = demo ? DEMO_CHANGELOG : snapshot;
  const [loading, setLoading] = useState<boolean>(() => !demo && enabled);
  const [error, setError] = useState<string | null>(null);
  const [seenVersion, setSeenVersion] = useState<string | null>(() => readSeen(userId));
  const pending = useRef<AbortController | null>(null);
  const lastCheck = useRef(0);

  useEffect(() => { setSeenVersion(readSeen(userId)); }, [userId]);

  const reload = useCallback(() => {
    if (demo || !enabled || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    lastCheck.current = Date.now();
    const timeout = window.setTimeout(() => {
      request.abort(new DOMException("更新日志加载超时，请重试", "TimeoutError"));
    }, 15_000);
    setLoading(true);
    setError(null);
    api.getChangelog(request.signal)
      .then((res) => {
        if (pending.current === request) setSnapshot(res);
      })
      .catch((err) => {
        if (pending.current === request) {
          setError(apiErrorMessage(err, "加载更新日志失败，请稍后重试"));
        }
      })
      .finally(() => {
        window.clearTimeout(timeout);
        if (pending.current !== request) return;
        pending.current = null;
        setLoading(false);
      });
  }, [demo, enabled]);

  // 账号菜单和切回前台只检查过期数据；用户主动打开日志时始终校验。
  const refreshIfStale = useCallback(() => {
    if (Date.now() - lastCheck.current >= RECHECK_MS) reload();
  }, [reload]);

  useEffect(() => {
    if (demo || !enabled) {
      setLoading(false);
      setError(null);
      return;
    }
    reload();
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshIfStale();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      pending.current?.abort();
      pending.current = null;
    };
  }, [demo, enabled, refreshIfStale, reload]);

  useEffect(() => {
    if (open) reload();
  }, [open, reload]);

  const latestVersion = resolveLatestChangelogVersion(data);
  const hasUnread = Boolean(latestVersion && seenVersion !== latestVersion);
  const markSeen = useCallback((version?: string | null) => {
    const target = version?.trim() || latestVersion;
    if (!target) return;
    try { if (typeof window !== "undefined") window.localStorage.setItem(keyOf(userId), target); } catch { /* ignore */ }
    setSeenVersion(target);
  }, [userId, latestVersion]);

  useEffect(() => {
    if (open && enabled && latestVersion) markSeen(latestVersion);
  }, [open, enabled, latestVersion, markSeen]);

  return { data, loading, error, latestVersion, hasUnread, markSeen, reload, refreshIfStale };
}
