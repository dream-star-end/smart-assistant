import { useCallback, useEffect, useRef } from "react";
import { api } from "../lib/api";
import type { MediaRef } from "../lib/chat/frames";
import type { AuthSession, User } from "../lib/types";
import { authScopedImageIdentity, byteCacheKey, detachBlobToMemory, imageByteCache, isBrowserRenderableImageMime } from "../lib/chat/imageBytes";
import { needsSignedSrc } from "../lib/chat/media";

export function useComposerMediaUpload(
  authRef: React.RefObject<AuthSession>,
  userRef: React.RefObject<User | null>,
  userId: string | null,
) {
  const blobUrlsRef = useRef<Set<string>>(new Set());
  const revokeAllBlobUrls = useCallback(() => {
    for (const url of blobUrlsRef.current) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore invalid/already-revoked object URL
      }
    }
    blobUrlsRef.current.clear();
  }, []);
  const owner = useRef(userId);
  useEffect(() => {
    if (owner.current !== userId) revokeAllBlobUrls();
    owner.current = userId;
  }, [userId, revokeAllBlobUrls]);
  useEffect(() => revokeAllBlobUrls, [revokeAllBlobUrls]);

  // 上传单文件 → MediaRef（kind 以服务端 mimeType 为准，退回 file.type）。供 Composer 附件。
  return useCallback(async (file: File, onProgress?: (sent: number, total: number) => void): Promise<MediaRef> => {
    const cacheEpoch = imageByteCache.captureEpoch();
    const uploadAuthKey = userRef.current?.id ?? "anon";
    const r = await api.uploadFile(authRef.current, file, { onProgress });
    const mime = r.mimeType || file.type || "";
    const kind: MediaRef["kind"] = mime.startsWith("image/")
      ? "image"
      : mime.startsWith("audio/")
        ? "audio"
        : mime.startsWith("video/")
          ? "video"
          : "file";
    // 刚上传的浏览器可渲染图片写入共享字节缓存(orig)并复用同一 objectURL:
    // 服务端回显/切换会话剥离 localSrc 后,气泡与查看器零请求命中同一 blob URL,
    // 不再回落 /api/media-sign + /api/media-signed 重下刚刚上传的图片。
    let cachedLocalSrc: string | undefined;
    if (kind === "image" && r.url && needsSignedSrc(r.url) && isBrowserRenderableImageMime(mime)) {
      const cacheKey = byteCacheKey(authScopedImageIdentity(uploadAuthKey, r.url), null);
      // 脱离 iOS Safari/WebKit 相册 File 临时文件句柄：拷贝为独立纯字节 Blob 再写入内存与 IndexedDB，
      // 防止页面挂后台或重载后 blob URL 底层句柄失效触发裂图。
      const detachedBlob = cacheKey ? await detachBlobToMemory(file, mime) : null;
      if (cacheKey && detachedBlob && imageByteCache.setIfCurrentEpoch(cacheKey, detachedBlob, cacheEpoch)) {
        cachedLocalSrc = imageByteCache.getWithObjectUrl(cacheKey)?.objectUrl;
      }
    }
    // 乐观本地渲染:上传时 File 字节在手,建 blob URL 让气泡先渲(消除服务端回显/签名前的裂图
    // 窗口)。仅可预览媒体(image/video/audio)需要;file 走下载卡无预览。localSrc 仅本机 UI:
    // socket.sendMessage 出站帧 + 跨设备持久化 + toStored(IndexedDB)都显式剥离,刷新即回落签名管线。
    const localSrc =
      cachedLocalSrc ?? (kind !== "file" ? URL.createObjectURL(file) : undefined);
    if (localSrc && !cachedLocalSrc) {
      blobUrlsRef.current.add(localSrc);
      if (blobUrlsRef.current.size > 48) {
        const oldest = blobUrlsRef.current.values().next().value;
        if (oldest) {
          blobUrlsRef.current.delete(oldest);
          try { URL.revokeObjectURL(oldest); } catch { /* ignore */ }
        }
      }
    }
    return {
      kind,
      url: r.url,
      mimeType: mime || undefined,
      filename: file.name,
      ...(localSrc ? { localSrc } : {}),
    };
  }, [authRef, userRef]);
}
