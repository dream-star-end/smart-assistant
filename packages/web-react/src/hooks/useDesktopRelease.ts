import { useCallback, useEffect, useState } from "react";
import { api, type DesktopReleaseLatest } from "../lib/api";

const CACHE_TTL_MS = 120_000;

let cachedRelease: DesktopReleaseLatest | null = null;
let cachedAt = 0;
let inflightRequest: Promise<DesktopReleaseLatest> | null = null;

/** 单测复位缓存用。 */
export function resetDesktopReleaseCacheForTest(): void {
  cachedRelease = null;
  cachedAt = 0;
  inflightRequest = null;
}

function loadDesktopRelease(force = false): Promise<DesktopReleaseLatest> {
  const now = Date.now();
  if (!force && cachedRelease && now - cachedAt < CACHE_TTL_MS) {
    return Promise.resolve(cachedRelease);
  }
  if (!force && inflightRequest) {
    return inflightRequest;
  }
  const req = api
    .getDesktopReleaseLatest()
    .then((data) => {
      cachedRelease = data;
      cachedAt = Date.now();
      return data;
    })
    .finally(() => {
      if (inflightRequest === req) inflightRequest = null;
    });
  inflightRequest = req;
  return req;
}

export function useDesktopRelease(options?: { enabled?: boolean }) {
  const enabled = options?.enabled !== false;
  const freshCache =
    cachedRelease && Date.now() - cachedAt < CACHE_TTL_MS ? cachedRelease : null;
  const [release, setRelease] = useState<DesktopReleaseLatest | null>(freshCache);
  const [loading, setLoading] = useState<boolean>(enabled && !freshCache);
  const [error, setError] = useState<unknown>(null);

  const refresh = useCallback(async (force = true) => {
    setLoading(true);
    setError(null);
    try {
      const data = await loadDesktopRelease(force);
      setRelease(data);
      return data;
    } catch (err) {
      setRelease(null);
      setError(err);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let alive = true;
    const hasFresh = Boolean(cachedRelease && Date.now() - cachedAt < CACHE_TTL_MS);
    if (hasFresh && cachedRelease) {
      setRelease(cachedRelease);
      setLoading(false);
      return;
    }
    setLoading(true);
    void loadDesktopRelease(false)
      .then((data) => {
        if (!alive) return;
        setRelease(data);
        setError(null);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [enabled]);

  return { release, loading, error, refresh };
}
