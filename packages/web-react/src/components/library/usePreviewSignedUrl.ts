import { useCallback, useEffect, useRef, useState } from "react";
import { needsSignedSrc } from "../../lib/chat/media";
import type { ProjectAsset } from "../../lib/types";
import { useMediaSigner } from "../chat/media";
import { resolveAssetSources } from "./LibraryFileVisual";

/** 预览媒体触发 onError 后的最大自动重签次数（防 403/410 无限循环）。 */
export const MAX_PREVIEW_RESIGN_ATTEMPTS = 2;

export interface PreviewSignedUrlState {
  url: string | null;
  loading: boolean;
  failed: boolean;
  /** 每次重签或切备用源递增，供媒体元素 key / 文本预览重新拉取使用。 */
  attemptKey: number;
  /** 本次预览已触发的自动重签次数。 */
  resignCount: number;
  /** 绑定到 <img> / <video> / <audio> 的 onError，或在文本预览 403/410 时调用。 */
  handleMediaError: () => void;
  /** 用户手动点击「重新加载」时重置重试额度并重新签发 fresh URL。 */
  retry: () => void;
}

/**
 * 资料库预览弹窗专用的签名 URL Hook：
 * - 弹窗打开时对需签名资源主动失效旧缓存并签发 fresh URL（不再沿用卡片挂载期可能已过期的 initialUrl）；
 * - <img> / <video> / <audio> 触发 onError 或文本预览遇到 403/410 时自动重签 fresh URL，
 *   并在主源不可用时回退备用源（url ↔ containerPath）；
 * - 严格限制自动重签次数上限（MAX_PREVIEW_RESIGN_ATTEMPTS = 2），避免无限重试循环。
 */
export function usePreviewSignedUrl(asset: ProjectAsset | null): PreviewSignedUrlState {
  const { resolve, invalidate } = useMediaSigner();
  const sources = asset ? resolveAssetSources(asset) : { primary: null, fallback: null };
  const primary = sources.primary;
  const fallback = sources.fallback;
  const assetId = asset?.id ?? null;

  const initialDirectUrl = primary && !needsSignedSrc(primary) ? primary : null;

  const [url, setUrl] = useState<string | null>(initialDirectUrl);
  const [loading, setLoading] = useState<boolean>(Boolean(primary && needsSignedSrc(primary)));
  const [failed, setFailed] = useState(false);
  const [attemptKey, setAttemptKey] = useState(0);
  const [resignCount, setResignCount] = useState(0);

  const generationRef = useRef(0);
  const lastAssetIdRef = useRef<string | null>(assetId);
  const sourceIndexRef = useRef<0 | 1>(0);
  const resignCountRef = useRef(0);
  const inflightRef = useRef(false);

  const resolveSource = useCallback(
    async (src: string, forceResign: boolean): Promise<string | null> => {
      if (!needsSignedSrc(src)) return src;
      if (forceResign) invalidate(src);
      return resolve(src);
    },
    [invalidate, resolve],
  );

  const loadFromStart = useCallback(
    async (gen: number) => {
      sourceIndexRef.current = 0;
      resignCountRef.current = 0;
      inflightRef.current = false;
      setResignCount(0);
      setFailed(false);

      if (!primary) {
        setUrl(null);
        setLoading(false);
        return;
      }

      if (!needsSignedSrc(primary)) {
        setUrl(primary);
        setLoading(false);
        return;
      }

      setUrl(null);
      setLoading(true);
      inflightRef.current = true;
      try {
        // 打开预览时强制签发 fresh URL，避免复用卡片挂载期接近/已过期的 5 分钟签名
        const freshPrimary = await resolveSource(primary, true);
        if (generationRef.current !== gen) return;
        if (freshPrimary) {
          setUrl(freshPrimary);
          setLoading(false);
          return;
        }
        if (fallback) {
          sourceIndexRef.current = 1;
          const freshFallback = await resolveSource(fallback, true);
          if (generationRef.current !== gen) return;
          if (freshFallback) {
            setUrl(freshFallback);
            setLoading(false);
            return;
          }
        }
        setUrl(null);
        setLoading(false);
        setFailed(true);
      } finally {
        if (generationRef.current === gen) {
          inflightRef.current = false;
        }
      }
    },
    [primary, fallback, resolveSource],
  );

  useEffect(() => {
    lastAssetIdRef.current = assetId;
    generationRef.current += 1;
    const gen = generationRef.current;
    setAttemptKey(0);
    void loadFromStart(gen);
    return () => {
      generationRef.current += 1;
    };
  }, [assetId, loadFromStart]);

  const handleMediaError = useCallback(() => {
    if (!primary || inflightRef.current) return;
    const gen = generationRef.current;
    const activeSrc = sourceIndexRef.current === 0 ? primary : fallback;

    const tryNext = async () => {
      inflightRef.current = true;
      try {
        if (
          activeSrc &&
          needsSignedSrc(activeSrc) &&
          resignCountRef.current < MAX_PREVIEW_RESIGN_ATTEMPTS
        ) {
          resignCountRef.current += 1;
          setResignCount(resignCountRef.current);
          const resigned = await resolveSource(activeSrc, true);
          if (generationRef.current !== gen) return;
          if (resigned) {
            setUrl(resigned);
            setAttemptKey((k) => k + 1);
            setFailed(false);
            return;
          }
        }

        if (sourceIndexRef.current === 0 && fallback) {
          sourceIndexRef.current = 1;
          const fbUrl = await resolveSource(fallback, true);
          if (generationRef.current !== gen) return;
          if (fbUrl) {
            setUrl(fbUrl);
            setAttemptKey((k) => k + 1);
            setFailed(false);
            return;
          }
        }

        if (generationRef.current === gen) {
          setFailed(true);
          setLoading(false);
        }
      } finally {
        if (generationRef.current === gen) {
          inflightRef.current = false;
        }
      }
    };

    void tryNext();
  }, [primary, fallback, resolveSource]);

  const retry = useCallback(() => {
    generationRef.current += 1;
    const gen = generationRef.current;
    setAttemptKey((k) => k + 1);
    void loadFromStart(gen);
  }, [loadFromStart]);

  return {
    url,
    loading,
    failed,
    attemptKey,
    resignCount,
    handleMediaError,
    retry,
  };
}
