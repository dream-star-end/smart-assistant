import { useCallback, useEffect, useRef, useState } from "react";
import { api, apiErrorMessage, type ChangelogResponse } from "../lib/api";

const STORAGE_PREFIX = "oc_changelog_seen_v2_";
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

export function useChangelog({ demo = false, userId = null, enabled = true }: { demo?: boolean; userId?: string | null; enabled?: boolean }) {
  const [data, setData] = useState<ChangelogResponse | null>(() => (demo ? DEMO_CHANGELOG : null));
  const [loading, setLoading] = useState<boolean>(() => !demo && enabled);
  const [error, setError] = useState<string | null>(null);
  const [seenVersion, setSeenVersion] = useState<string | null>(() => readSeen(userId));
  const seqRef = useRef(0);

  useEffect(() => { setSeenVersion(readSeen(userId)); }, [userId]);

  const reload = useCallback(() => {
    const seq = ++seqRef.current;
    if (demo) { setData(DEMO_CHANGELOG); setLoading(false); setError(null); return; }
    if (!enabled) { setLoading(false); return; }
    setLoading(true);
    setError(null);
    api.getChangelog()
      .then((res) => { if (seqRef.current === seq) { setData(res); setError(null); } })
      .catch((err) => { if (seqRef.current === seq) setError(apiErrorMessage(err, "加载更新日志失败，请稍后重试")); })
      .finally(() => { if (seqRef.current === seq) setLoading(false); });
  }, [demo, enabled]);

  useEffect(() => {
    reload();
    return () => { seqRef.current += 1; };
  }, [reload]);

  const latestVersion = resolveLatestChangelogVersion(data);
  const hasUnread = Boolean(latestVersion && seenVersion !== latestVersion);
  const markSeen = useCallback((version?: string | null) => {
    const target = version?.trim() || latestVersion;
    if (!target) return;
    try { if (typeof window !== "undefined") window.localStorage.setItem(keyOf(userId), target); } catch { /* ignore */ }
    setSeenVersion(target);
  }, [userId, latestVersion]);

  return { data, loading, error, latestVersion, hasUnread, markSeen, reload };
}
