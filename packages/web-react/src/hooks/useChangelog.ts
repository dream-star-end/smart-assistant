import { useCallback, useEffect, useRef, useState } from "react";
import { api, apiErrorMessage, type ChangelogResponse } from "../lib/api";

const STORAGE_PREFIX = "oc_changelog_seen_v2_";

const DEMO_CHANGELOG: ChangelogResponse = {
  schemaVersion: 2,
  currentVersion: "1.0.0.1",
  releases: [
    {
      version: "1.0.0.1",
      date: "2026-12-06",
      title: "更新日志全新亮相，体验更从容",
      summary: "现在你可以随时在账号菜单中翻阅产品更新记录，第一时间了解每一项新能力与细节打磨。",
      cover: {
        src: "/changelog/v1-0-0-1-whats-new.webp",
        alt: "从简账号菜单与图文更新日志界面示意",
        caption: "在左下角菜单「意见反馈」下方即可随时打开图文更新日志",
      },
      highlights: [
        {
          tag: "feature",
          title: "图文并茂的更新日志",
          description: "支持按新功能、体验优化、问题修复快速筛选，配图支持点击放大细看。",
          tip: "点击左下角头像，在「意见反馈」下方即可随时打开更新日志。",
        },
        {
          tag: "improvement",
          title: "更轻快的菜单与工作区体验",
          description: "优化了菜单结构与常用入口排布，进入工作区更干脆利落。",
        },
      ],
    },
  ],
};

function seenStorageKey(userId: string | null | undefined): string {
  return `${STORAGE_PREFIX}${userId?.trim() ? userId.trim() : "anon"}`;
}

function readSeenVersion(userId: string | null | undefined): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(seenStorageKey(userId));
    return raw?.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writeSeenVersion(userId: string | null | undefined, version: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(seenStorageKey(userId), version);
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}

export function resolveLatestChangelogVersion(data: ChangelogResponse | null): string | null {
  if (!data) return null;
  const current = data.currentVersion?.trim();
  if (current) return current;
  const first = data.releases?.[0]?.version?.trim();
  return first || null;
}

export function formatChangelogVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

export function useChangelog(input: { demo?: boolean; userId?: string | null; enabled?: boolean }) {
  const { demo = false, userId = null, enabled = true } = input;
  const [data, setData] = useState<ChangelogResponse | null>(() => (demo ? DEMO_CHANGELOG : null));
  const [loading, setLoading] = useState<boolean>(() => !demo && enabled);
  const [error, setError] = useState<string | null>(null);
  const [seenVersion, setSeenVersion] = useState<string | null>(() => readSeenVersion(userId));
  const reqSeqRef = useRef(0);

  useEffect(() => {
    setSeenVersion(readSeenVersion(userId));
  }, [userId]);

  const fetchChangelog = useCallback(() => {
    const seq = ++reqSeqRef.current;
    if (demo) {
      setData(DEMO_CHANGELOG);
      setLoading(false);
      setError(null);
      return;
    }
    if (!enabled) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    api
      .getChangelog()
      .then((res) => {
        if (reqSeqRef.current !== seq) return;
        setData(res);
        setError(null);
      })
      .catch((err) => {
        if (reqSeqRef.current !== seq) return;
        setError(apiErrorMessage(err, "加载更新日志失败，请稍后重试"));
      })
      .finally(() => {
        if (reqSeqRef.current === seq) {
          setLoading(false);
        }
      });
  }, [demo, enabled]);

  useEffect(() => {
    fetchChangelog();
    return () => {
      reqSeqRef.current += 1;
    };
  }, [fetchChangelog]);

  const latestVersion = resolveLatestChangelogVersion(data);
  const hasUnread = Boolean(latestVersion && seenVersion !== latestVersion);

  const markSeen = useCallback(
    (version?: string | null) => {
      const target = version?.trim() || latestVersion;
      if (!target) return;
      writeSeenVersion(userId, target);
      setSeenVersion(target);
    },
    [userId, latestVersion],
  );

  return {
    data,
    loading,
    error,
    latestVersion,
    hasUnread,
    markSeen,
    reload: fetchChangelog,
  };
}
