import { fileLimit } from "./csv";

const CONTAINER_ROOT = "/home/agent/.openclaude/";
const EXTENSIONS = {
  data: /\.(?:csv|tsv|json)$/i,
  script: /\.(?:py|r|jl|sh|m|ipynb)$/i,
} as const;
const SEGMENT_RE = /^[\p{L}\p{N}_-][\p{L}\p{N}_. ()-]*$/u;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export type ScienceAssetKind = keyof typeof EXTENSIONS;
export type ResolvedSciencePath = {
  /** Canonical container path passed to /api/media-sign. */
  path: string;
  /** Logical workspace-relative path (generated/... or uploads/...). */
  relative: string;
  /** Final filename segment. */
  basename: string;
};

// Mirror MediaCanvas.tsx path canonicalization: accept only generated/ or
// uploads/ files under /home/agent/.openclaude/, reject URLs, traversal,
// hidden segments, control characters, and non-whitelisted extensions.
export function resolveSciencePath(raw: unknown, kind: ScienceAssetKind): ResolvedSciencePath | null {
  if (typeof raw !== "string" || !raw || raw.length > 512) return null;
  const relative = raw.startsWith(CONTAINER_ROOT) ? raw.slice(CONTAINER_ROOT.length) : raw;
  if (
    !/^(generated|uploads)\//.test(relative) ||
    relative.includes("..") ||
    !EXTENSIONS[kind].test(relative)
  ) {
    return null;
  }
  const parts = relative.split("/");
  if (parts.some((part) => !SEGMENT_RE.test(part))) return null;
  const basename = parts[parts.length - 1];
  if (!basename) return null;
  return { path: `${CONTAINER_ROOT}${relative}`, relative, basename };
}

export function normalizeSha256(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return SHA256_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  let digest: ArrayBuffer;
  try {
    digest = await subtle.digest("SHA-256", copy);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    const HostUint8Array = new TextEncoder().encode("").constructor as typeof Uint8Array;
    const hostBytes = new HostUint8Array(bytes.byteLength);
    hostBytes.set(bytes);
    digest = await subtle.digest("SHA-256", hostBytes as unknown as BufferSource);
  }
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function readResponseBytes(response: Response, limit = fileLimit): Promise<Uint8Array> {
  const contentLength = response.headers?.get?.("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > limit) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore stream cancellation failures on already-closed bodies.
      }
      throw new Error("数据文件超过 1 MiB 上限");
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          throw new Error("数据文件超过 1 MiB 上限");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (total === 0) throw new Error("数据文件为空");
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0) throw new Error("数据文件为空");
  if (bytes.byteLength > limit) throw new Error("数据文件超过 1 MiB 上限");
  return bytes;
}
