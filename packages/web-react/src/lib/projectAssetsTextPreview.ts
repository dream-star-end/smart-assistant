/**
 * 资料库大文本在线预览流式早停工具：
 * - 优先发 `Range: bytes=0-<maxBytes-1>`（默认 200 KB）让服务端只传头部；
 * - 无论服务端返回 206 Partial Content 还是忽略 Range 返回 200 OK，均在
 *   `ReadableStream` 读至字节上限时立即 `reader.cancel()` 早停，避免几十 MB
 *   文本整本下载进内存后再截断；
 * - 截断边界自动修剪不完整的 UTF-8 尾字节，避免出现乱码替换符。
 */

export const DEFAULT_TEXT_PREVIEW_MAX_BYTES = 200 * 1024;

export interface TextPreviewResult {
  text: string;
  truncated: boolean;
  bytesRead: number;
  totalBytes: number | null;
}

export class TextPreviewHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.name = "TextPreviewHttpError";
    this.status = status;
  }
}

export function buildTextPreviewRangeHeader(maxBytes: number = DEFAULT_TEXT_PREVIEW_MAX_BYTES): string {
  const safeMax = Math.max(1, Math.floor(maxBytes));
  return `bytes=0-${safeMax - 1}`;
}

/**
 * 解析 HTTP `Content-Range` 头：
 * - `bytes 0-204799/31457280` -> `{ start: 0, end: 204799, total: 31457280 }`
 * - `bytes 0-204799/*` -> `{ start: 0, end: 204799, total: null }`
 * - `bytes * /0` -> `{ start: null, end: null, total: 0 }`
 */
export function parseContentRange(
  header: string | null | undefined,
): { start: number | null; end: number | null; total: number | null } | null {
  if (!header) return null;
  const trimmed = header.trim();
  const unsatisfied = /^bytes\s+\*\/(\d+)$/i.exec(trimmed);
  if (unsatisfied) {
    return { start: null, end: null, total: Number(unsatisfied[1]) };
  }
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(trimmed);
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === "*" ? null : Number(match[3]),
  };
}

/**
 * 截断后的字节缓冲区末尾可能落在一个多字节 UTF-8 字符中间；
 * 向前检查最多 3 个尾字节，剥离不完整的 UTF-8 序列避免解码出 U+FFFD。
 */
export function trimIncompleteUtf8Tail(bytes: Uint8Array): Uint8Array {
  const len = bytes.length;
  if (len === 0) return bytes;

  // 从末尾向前跳过连续字节 (10xxxxxx)，找到最近一个前导字节
  let leadIdx = len - 1;
  while (leadIdx >= 0 && leadIdx >= len - 4 && (bytes[leadIdx]! & 0xc0) === 0x80) {
    leadIdx -= 1;
  }
  if (leadIdx < 0) return bytes;

  const lead = bytes[leadIdx]!;
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return bytes;

  const actualLen = len - leadIdx;
  if (actualLen < expectedLen) {
    return bytes.subarray(0, leadIdx);
  }
  return bytes;
}

function mergeChunksCapped(chunks: Uint8Array[], cap: number): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const size = Math.min(total, cap);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, size - offset);
    if (take <= 0) break;
    out.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

function parsePositiveHeaderInt(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function decodePreviewBytes(bytes: Uint8Array, truncated: boolean): string {
  const clean = truncated ? trimIncompleteUtf8Tail(bytes) : bytes;
  return new TextDecoder("utf-8", { fatal: false }).decode(clean).replace(/^\uFEFF/, "");
}

/**
 * 从 Response 中以流式早停方式读取最多 `maxBytes` 字节并解码为 UTF-8 文本。
 */
export async function readTextPreviewResponse(
  res: Response,
  maxBytes: number = DEFAULT_TEXT_PREVIEW_MAX_BYTES,
): Promise<TextPreviewResult> {
  const safeMax = Math.max(1, Math.floor(maxBytes));
  const contentRange = parseContentRange(res.headers?.get?.("content-range"));
  const contentLength = parsePositiveHeaderInt(res.headers?.get?.("content-length"));
  const declaredTotal =
    contentRange?.total ?? (res.status === 200 ? contentLength : null);
  const partialTruncated =
    res.status === 206 &&
    contentRange !== null &&
    contentRange.end !== null &&
    (contentRange.total !== null
      ? contentRange.end + 1 < contentRange.total
      : contentRange.end - (contentRange.start ?? 0) + 1 >= safeMax);

  // 1) 流式读取：达到 safeMax 即 reader.cancel() 早停，不把超大响应体全部拉入内存
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    let streamOverflow = false;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        chunks.push(value);
        loaded += value.byteLength;

        if (loaded > safeMax) {
          streamOverflow = true;
          await reader.cancel().catch(() => {});
          break;
        }
        if (
          loaded === safeMax &&
          (partialTruncated || (declaredTotal !== null && declaredTotal > safeMax))
        ) {
          streamOverflow = true;
          await reader.cancel().catch(() => {});
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }

    const bytes = mergeChunksCapped(chunks, safeMax);
    const truncated =
      streamOverflow ||
      partialTruncated ||
      (declaredTotal !== null && declaredTotal > bytes.byteLength);
    return {
      text: decodePreviewBytes(bytes, truncated),
      truncated,
      bytesRead: bytes.byteLength,
      totalBytes: declaredTotal,
    };
  }

  // 2) 无 ReadableStream（如 jsdom / 简化 Response mock）回退路径
  if (typeof res.arrayBuffer === "function") {
    const all = new Uint8Array(await res.arrayBuffer());
    const overflow = all.byteLength > safeMax;
    const bytes = overflow ? all.subarray(0, safeMax) : all;
    const truncated =
      overflow ||
      partialTruncated ||
      (declaredTotal !== null && declaredTotal > bytes.byteLength);
    return {
      text: decodePreviewBytes(bytes, truncated),
      truncated,
      bytesRead: bytes.byteLength,
      totalBytes: declaredTotal ?? all.byteLength,
    };
  }

  const raw = await res.text();
  const encoded = new TextEncoder().encode(raw);
  const overflow = encoded.byteLength > safeMax;
  const bytes = overflow ? encoded.subarray(0, safeMax) : encoded;
  const truncated =
    overflow ||
    partialTruncated ||
    (declaredTotal !== null && declaredTotal > bytes.byteLength);
  return {
    text: overflow ? decodePreviewBytes(bytes, true) : raw.replace(/^\uFEFF/, ""),
    truncated,
    bytesRead: bytes.byteLength,
    totalBytes: declaredTotal ?? encoded.byteLength,
  };
}

export async function fetchTextPreviewImpl(
  url: string,
  fetchFn: (input: RequestInfo | URL, init: RequestInit) => Promise<Response>,
  options?: AbortSignal | { signal?: AbortSignal; maxBytes?: number },
): Promise<TextPreviewResult> {
  const signal = options && "aborted" in options ? options : options?.signal;
  const maxBytes =
    options && !("aborted" in options) && typeof options.maxBytes === "number"
      ? options.maxBytes
      : DEFAULT_TEXT_PREVIEW_MAX_BYTES;
  let res = await fetchFn(url, {
    signal,
    headers: { Range: buildTextPreviewRangeHeader(maxBytes) },
  });
  if (res.status === 416) {
    const contentRange = parseContentRange(res.headers?.get?.("content-range"));
    if (contentRange?.total === 0) {
      return { text: "", truncated: false, bytesRead: 0, totalBytes: 0 };
    }
    res = await fetchFn(url, { signal });
  }
  if (!res.ok) throw new TextPreviewHttpError(res.status);
  return readTextPreviewResponse(res, maxBytes);
}
