/**
 * 媒体签名的 React 接线层。
 *
 * 单一权威：渲染树顶层挂一个 MediaSignProvider，注入 `sign(paths)`（App 用 api.mediaSign，
 * demo 用空实现）。Provider 内置 **path→签名URL 缓存 + inflight 去重**，避免同一路径被
 * 多张卡 / 多次重渲反复签名。深层组件（用户卡媒体格、markdown 行内图）经 useSignedSrc /
 * <Media> 主动 effect 签名，替代"占位永停"。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { fetchSignedResource } from "../lib/api/resourceFetch";
import { needsSignedSrc } from "../lib/chat/media";
import { authScopedImageIdentity } from "../lib/chat/imageBytes";
import { reportClientFriction } from "../lib/clientFriction";
import {
  DOWNLOAD_STREAM_MAX_BYTES,
  fileCardSniffEnabled,
  nativeDownload,
  pickDownloadStrategy,
  saveBlob,
  sniffOfficeOrPdfMagic,
} from "../lib/chat/download";

type SignFn = (paths: string[]) => Promise<Record<string, string>>;

// 签名 URL 服务端有效期 5min(bearerless)。缓存按 4min 过期 —— 留 1min 余量,避免把
// "还差几秒就失效"的 URL 交给刚挂载的 <img>(挂载+网络请求期间过期 → 403 裂图)。
// limit-registered: web.media_sign.cache_ttl_ms
const SIGN_TTL_MS = 4 * 60_000;
/** 对齐服务端 /api/media-sign 单批上限（MEDIA_SIGN_BATCH_MAX = 32），防超批整批 400。 */
// limit-registered: web.media_sign.batch_max
const MEDIA_SIGN_BATCH_MAX = 32;
/** 对齐服务端 normalizeSignBatchInput 单路径最大长度。 */
// limit-registered: web.media_sign.max_path_len
const MEDIA_SIGN_MAX_PATH_LEN = 2048;

/** 本地预筛：对齐服务端 normalizeSignBatchInput 的结构性拒收规则，防止单条非法路径混入批签触发整批 400。 */
function isSignableMediaPath(path: string): boolean {
  if (!path || path.length > MEDIA_SIGN_MAX_PATH_LEN) return false;
  const isAbsolute = path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
  if (!isAbsolute) return false;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char screen matching backend mediaSign
  if (/[\x00-\x1F\x7F]/.test(path)) return false;
  return true;
}

function isBatchValidationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { status?: unknown; code?: unknown };
  return rec.status === 400 || rec.code === "VALIDATION";
}

type BatchEntry = [
  string,
  { resolve: (url: string | null) => void; reject: (error: unknown) => void },
];

/** 批签执行器：若多路径批次遭遇服务端 400 参数校验失败，按二分拆分隔离坏路径，不连坐同批正常媒体；401/429/5xx 不重试不放大。 */
async function executeSignChunkWithIsolation(sign: SignFn, chunk: BatchEntry[]): Promise<void> {
  const chunkPaths = chunk.map(([pendingPath]) => pendingPath);
  try {
    const urls = await sign(chunkPaths);
    for (const [pendingPath, request] of chunk) {
      request.resolve(urls?.[pendingPath] ?? null);
    }
  } catch (error) {
    if (chunk.length > 1 && isBatchValidationError(error)) {
      const mid = Math.ceil(chunk.length / 2);
      await Promise.all([
        executeSignChunkWithIsolation(sign, chunk.slice(0, mid)),
        executeSignChunkWithIsolation(sign, chunk.slice(mid)),
      ]);
      return;
    }
    for (const [, request] of chunk) request.reject(error);
  }
}

type CacheEntry = { url: string; expiresAt: number };
type SignBatch = {
  sign: SignFn;
  requests: Map<string, { resolve: (url: string | null) => void; reject: (error: unknown) => void }>;
};

type MediaSignCtx = {
  /** 返回 path→签名URL（命中未过期缓存直接回；未命中/已过期走 sign 并缓存）。被 ACL 拒的 path 缺失。 */
  resolve: (path: string) => Promise<string | null>;
  /** 主动失效(媒体元素 onerror 重签用):删缓存条目,下次 resolve 重签。 */
  invalidate: (path: string) => void;
  /** 同步读缓存:有未过期条目回 URL,否则 null(不触发签名)。点击手势内的快路径用 —— 锚点原生导航前校正 href。 */
  peek: (path: string) => string | null;
  /** 图片字节缓存的租户命名空间；与签名 URL 缓存共用同一 authKey 边界。 */
  authKey: string | number | null;
};

const noop: MediaSignCtx = {
  resolve: async () => null,
  invalidate: () => {},
  peek: () => null,
  authKey: null,
};
const Ctx = createContext<MediaSignCtx>(noop);

export function MediaSignProvider({
  sign,
  authKey,
  children,
}: {
  sign: SignFn | null;
  // P5 fix(Codex):商业签名 URL 是 5min bearerless、token 内含 user/path。同浏览器换账号后
  // 旧账号 signed URL 不能命中(隐私)。authKey 随登录用户变化(登出→null),变即清缓存。
  authKey?: string | number | null;
  children: React.ReactNode;
}) {
  // 缓存与 inflight 跨重渲存活；sign 或 authKey 变化（登录态/账号切换）时重置。
  const cacheRef = useRef<Map<string, CacheEntry>>(new Map());
  const inflightRef = useRef<Map<string, Promise<string | null>>>(new Map());
  const batchRef = useRef<SignBatch | null>(null);
  const signRef = useRef<SignFn | null>(sign);
  const ownerRef = useRef(authKey);
  useEffect(() => {
    // 只在 sign/authKey **变化**时重置,首挂载跳过 —— 子组件 effect 先于本 effect 跑,
    // 首挂载也换 Map 会把首批 resolve 的缓存写进被丢弃的旧 Map(首批媒体点击时被迫重签)。
    if (ownerRef.current === authKey && signRef.current === sign) return;
    ownerRef.current = authKey;
    signRef.current = sign;
    // P5 fix(Codex R2):换 Map 实例,**非** .clear()。resolve() 在 .then 里用调用时捕获的 cache
    // 引用 cache.set(url);若只 clear() 同一 Map,账号切换期间旧 inflight 晚返回会把旧账号
    // bearerless signed URL 重新写回当前 cache → 隐私泄漏。换实例后旧 inflight 只写进已弃用的旧
    // Map(被 GC),新 resolve() 读到的是干净的新 Map,同 path 走新账号 token 重签。
    cacheRef.current = new Map();
    inflightRef.current = new Map();
    batchRef.current = null;
  }, [sign, authKey]);

  const enqueueSign = (path: string, fn: SignFn): Promise<string | null> =>
    new Promise((resolve, reject) => {
      let batch = batchRef.current;
      if (!batch || batch.sign !== fn) {
        batch = { sign: fn, requests: new Map() };
        batchRef.current = batch;
        const scheduled = batch;
        queueMicrotask(() => {
          if (batchRef.current === scheduled) batchRef.current = null;
          const entries = [...scheduled.requests.entries()];
          for (let i = 0; i < entries.length; i += MEDIA_SIGN_BATCH_MAX) {
            const chunk = entries.slice(i, i + MEDIA_SIGN_BATCH_MAX);
            void executeSignChunkWithIsolation(scheduled.sign, chunk);
          }
        });
      }
      batch.requests.set(path, { resolve, reject });
    });

  const ctxRef = useRef<MediaSignCtx>({
    resolve: async (path: string) => {
      if (!isSignableMediaPath(path)) return null;
      const cache = cacheRef.current;
      const hit = cache.get(path);
      // TTL:过期条目视为 miss(此前缓存永不过期 → 长会话 >5min 后重挂载的媒体拿到
      // 过期 URL,403 永久裂图且无重签路径)。
      if (hit && hit.expiresAt > Date.now()) return hit.url;
      if (hit) cache.delete(path);
      const inflight = inflightRef.current;
      const pending = inflight.get(path);
      if (pending) return pending;
      const fn = signRef.current;
      if (!fn) return null;
      const p = enqueueSign(path, fn)
        .then((url) => {
          if (url) cache.set(path, { url, expiresAt: Date.now() + SIGN_TTL_MS });
          return url;
        })
        .catch(() => null)
        .finally(() => inflight.delete(path));
      inflight.set(path, p);
      return p;
    },
    invalidate: (path: string) => {
      cacheRef.current.delete(path);
    },
    peek: (path: string) => {
      const hit = cacheRef.current.get(path);
      return hit && hit.expiresAt > Date.now() ? hit.url : null;
    },
    authKey: authKey ?? null,
  });

  // resolve/invalidate/peek 跨重渲稳定；authKey 变时换 context value，让子树在同一 render
  // 立即得到新字节缓存命名空间。旧异步闭包则保留旧 identity，只能写旧账号 key。
  const value = useMemo<MediaSignCtx>(
    () => ({ ...ctxRef.current, authKey: authKey ?? null }),
    [authKey],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/**
 * 把一个"待签名的容器路径"解析为可用 URL。direct（http/data/已签名）原样回；
 * 容器路径走 provider 主动签名。url 为 null 时调用方渲染占位/降级。
 * onError:接到媒体元素的 onError —— 签名 URL 过期(403)时失效缓存并重签**一次**
 * (retriedRef 防 403 循环;真 ACL 拒绝重签一次后停在占位)。
 */
/** 命令式签名(htmlpreview 文件桥):要取哪个文件由嵌入内容在运行时提出,用不了按 src 挂载的 hook。 */
export function useMediaSigner(): Pick<MediaSignCtx, "resolve" | "invalidate"> & {
  authKey?: MediaSignCtx["authKey"];
} {
  const { resolve, invalidate, authKey } = useContext(Ctx);
  return useMemo(() => ({ resolve, invalidate, authKey }), [resolve, invalidate, authKey]);
}

export function useSignedSrc(src: string | null | undefined): {
  url: string | null;
  settled: boolean;
  onError: () => void;
  retry: () => void;
} {
  const signer = useContext(Ctx);
  const { resolve, invalidate, peek } = signer;
  const [url, setUrl] = useState<string | null>(() =>
    !src ? null : needsSignedSrc(src) ? peek(src) : src,
  );
  const [settled, setSettled] = useState<boolean>(() =>
    !src || !needsSignedSrc(src) || Boolean(peek(src)),
  );
  const [attempt, setAttempt] = useState(0);
  const retriedRef = useRef<string | null>(null);
  const forceResignRef = useRef(false);
  useEffect(() => {
    let alive = true;
    if (!src) {
      setUrl(null);
      setSettled(true);
      return;
    }
    if (!needsSignedSrc(src)) {
      setUrl(src);
      setSettled(true);
      return;
    }
    const skipCache = forceResignRef.current || (attempt > 0 && retriedRef.current === src);
    forceResignRef.current = false;
    const cached = skipCache ? null : signer.peek(src);
    if (cached) {
      setUrl(cached);
      setSettled(true);
      return;
    }
    setUrl(null);
    setSettled(false);
    void resolve(src).then((u) => {
      if (alive) {
        setUrl(u);
        setSettled(true);
      }
    });
    return () => {
      alive = false;
    };
  }, [src, resolve, signer, attempt]);
  // src 变化重置一次性重试额度。
  useEffect(() => {
    if (retriedRef.current !== src) retriedRef.current = null;
  }, [src]);
  const onError = () => {
    if (retriedRef.current === src || !src || !needsSignedSrc(src)) return;
    retriedRef.current = src;
    invalidate(src);
    setAttempt((n) => n + 1); // 触发重签 effect
  };
  const retry = () => {
    if (!src || !needsSignedSrc(src)) return;
    retriedRef.current = null;
    forceResignRef.current = true;
    invalidate(src);
    setAttempt((n) => n + 1);
  };
  return { url, settled, onError, retry };
}

/**
 * 点击时签名权威:交互(下载/开原图)发生的**那一刻**解析签名 URL,而不是复用组件
 * 挂载时签的旧 URL。签名 URL 服务端 TTL 仅 5min,而"看完回复过几分钟再点下载"是
 * 常态路径 —— 挂载时签名在这类交互上必然过期(2026-07-10 用户 175 "下载不了文件"
 * 410 死循环根因)。所有"用户手势触发的取媒体"都必须经此 helper,禁止直接冻结
 * useSignedSrc 的挂载态 URL。
 *
 * - get():provider 缓存未过期(≤4min,留 1min 服务端余量)直接命中,过期自动重签;
 *   forceResign 先删缓存强制重签(fetch 已拿到 410/403 的场景 —— 本地钟认为没过期
 *   但服务端裁决已死,以服务端为准)。
 * - peek():同步读缓存,点击手势内校正锚点 href 用(异步 get 会脱离手势激活窗口,
 *   Safari 弹窗拦截风险,能同步就同步)。
 * - 非容器路径(http/data:)原样返回,无过期概念。
 */
export function useFreshSignedUrl(src: string | null | undefined): {
  get: (opts?: { forceResign?: boolean }) => Promise<string | null>;
  peek: () => string | null;
  cacheIdentity: string | null;
} {
  const { resolve, invalidate, peek, authKey } = useContext(Ctx);
  const get = useCallback(
    async (opts?: { forceResign?: boolean }) => {
      if (!src) return null;
      if (!needsSignedSrc(src)) return src;
      if (opts?.forceResign) invalidate(src);
      return resolve(src);
    },
    [src, resolve, invalidate],
  );
  const peekFresh = useCallback(
    () => (src ? (needsSignedSrc(src) ? peek(src) : src) : null),
    [src, peek],
  );
  const cacheIdentity = authScopedImageIdentity(authKey, src && needsSignedSrc(src) ? src : null);
  return { get, peek: peekFresh, cacheIdentity };
}

export function useMediaAuthKey() {
  return useContext(Ctx).authKey;
}

/** 下载态机（SignedFileCard 用）：idle=可点；downloading=流式进度；error=失败(留重试+直接下载)。*/
export type DownloadState =
  | { phase: "idle"; handed?: boolean }
  | { phase: "downloading"; loaded: number; total: number | null }
  | { phase: "error"; reason?: "changed" | "expired" };

/**
 * 大文件下载接线：点击 idle 卡 → **点击时**经 useFreshSignedUrl 解析签名 URL → fetch →
 * 按 Content-Length 决策（见 pickDownloadStrategy）。仅 3MB~100MB 走 body.getReader()
 * 流读 + Blob 存盘并渲染进度；小/超大/未知一律回落原生 `<a download>`（nativeDownload）。
 * fetch 拿到 410(过期)/403(签名失效) → 强制重签一次再试(服务端裁决优先于本地缓存钟)。
 * 其余异常 → error 态（重试 + 直接下载兜底,两者同样走点击时签名）。
 */
function artifactDownloadFriction(
  code: "EMPTY_OR_MAGIC" | "RESIGN" | "EXPIRED" | "SAVE",
  outcome: "failed" | "recovered" | "succeeded",
  filename: string,
): void {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  reportClientFriction({
    surface: "artifacts",
    stage: "download",
    code,
    outcome,
    entitySlug: /^[a-z0-9]{1,10}$/.test(ext) ? ext : undefined,
  });
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/** A delivery list may outlive its modal. Its owner, not a transient card,
 * manages the in-flight controller and progress. Ordinary cards remain local. */
export interface SignedDownloadSlot {
  /** Version-bound files may only use the signed preview, not a workspace lookup. */
  preview?: false | (() => void);
  state: DownloadState;
  begin(): { controller: AbortController; update: (state: DownloadState) => void } | null;
  cancel(): void;
}

export function useSignedDownload(src: string | null, name: string, slot?: SignedDownloadSlot) {
  const { get } = useFreshSignedUrl(src);
  const [state, setLocalState] = useState<DownloadState>({ phase: "idle" });
  const abortRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);
  // 卸载即中止在途下载，防 setState-after-unmount。
  useEffect(() => () => abortRef.current?.abort(), []);

  const run = useCallback(async (direct: boolean) => {
    if (!src) return;
    const task = slot?.begin();
    if (slot && !task) return;
    cancelledRef.current = false;
    const controller = task?.controller ?? new AbortController();
    const setState = task?.update ?? setLocalState;
    if (!slot) abortRef.current = controller;
    setState({ phase: "downloading", loaded: 0, total: null });
    const sniff = fileCardSniffEnabled();
    try {
      if (direct && !sniff) {
        const url = await get();
        controller.signal.throwIfAborted();
        if (!url) throw new Error("sign failed");
        nativeDownload(url, name);
        setState({ phase: "idle" });
        return;
      }
      const fetched = await fetchSignedResource(get, { signal: controller.signal });
      controller.signal.throwIfAborted();
      if (!fetched) throw new Error("sign failed");
      const { response: res, resigned: didResign, url } = fetched;
      if (sniff && didResign && res.ok) artifactDownloadFriction("RESIGN", "recovered", name);
      if (!res.ok) {
        if (sniff && didResign) artifactDownloadFriction("EXPIRED", "failed", name);
        if (slot && (res.status === 409 || res.status === 410)) {
          setState({ phase: "error", reason: res.status === 409 ? "changed" : "expired" });
          return;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const total = Number(res.headers.get("content-length")) || null;
      const type = res.headers.get("content-type") || "application/octet-stream";
      // A stream may close cleanly after a partial body. Compare lengths only
      // for unencoded transfers: fetch exposes decoded bytes for compressed data.
      const encoding = res.headers.get("content-encoding");
      const checkLength = (loaded: number) => {
        if (slot && total && (!encoding || encoding === "identity") && loaded !== total)
          throw new Error("incomplete delivery");
      };
      const finishBytes = (bytes: Uint8Array, mime: string) => {
        if (sniff) {
          const verdict = sniffOfficeOrPdfMagic(bytes, name);
          if (!verdict.ok) {
            artifactDownloadFriction("EMPTY_OR_MAGIC", "failed", name);
            throw new Error(`magic ${verdict.reason}`);
          }
        }
        saveBlob(new Blob([bytes as BlobPart], { type: mime }), name);
        if (sniff) artifactDownloadFriction("SAVE", "succeeded", name);
        setState({ phase: "idle" });
      };
      // sniff 开：小文件读第一次 200 body 直接 saveBlob，禁止 abort 后再 native GET（会漏嗅 410 JSON）。
      // ≥100MB 仍交原生，避免整包进 JS 内存。flag 关：字节级走现网 abort+nativeDownload。
      if (pickDownloadStrategy(total) === "native" || !res.body) {
        if (sniff && (total == null || total < DOWNLOAD_STREAM_MAX_BYTES) && res.arrayBuffer) {
          const bytes = new Uint8Array(await res.arrayBuffer());
          controller.signal.throwIfAborted();
          checkLength(bytes.byteLength);
          finishBytes(bytes, type);
          return;
        }
        controller.abort(); // 放弃流式：小文件几乎未下正文；超大文件不入 JS 内存
        nativeDownload(url, name);
        setState({ phase: "idle" });
        return;
      }
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let loaded = 0;
      for (;;) {
        const { done, value } = await reader.read();
        controller.signal.throwIfAborted();
        if (done) break;
        if (value) {
          chunks.push(value);
          loaded += value.length;
          setState({ phase: "downloading", loaded, total });
        }
      }
      checkLength(loaded);
      if (sniff) {
        finishBytes(concatChunks(chunks, loaded), type);
        return;
      }
      saveBlob(new Blob(chunks as BlobPart[], { type }), name);
      setState({ phase: "idle" });
    } catch {
      // 用户取消 → 回 idle；真失败(网络/中断/blob 异常)→ error（重试 + 直接下载兜底）。
      setState(cancelledRef.current ? { phase: "idle" } : { phase: "error" });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [src, get, name, slot]);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    abortRef.current?.abort();
  }, []);

  const start = useCallback(() => run(false), [run]);
  // Direct download still uses a fresh signature and can't bypass magic sniffing.
  const direct = useCallback(() => run(true), [run]);

  return { state: slot?.state ?? state, start, cancel: slot?.cancel ?? cancel, direct };
}
