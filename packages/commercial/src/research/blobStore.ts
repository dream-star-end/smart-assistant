/**
 * Pure leaf blob-storage helpers shared by `research/library.ts` and `research/researchProxy.ts`.
 * Extracted to eliminate the value-import cycle between those two modules (OCV5-1152).
 */

import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { configRegistry } from "../configRegistry/index.js";

/** master-owned blob 暂存目录(ingest 输入字节;仅 master worker 读)。
 *  research/library.ts(用户会话向上传入库)与 researchProxy 共用同一目录权威。 */
export function defaultBlobDir(): string {
  return (
    configRegistry.get<string | undefined>("OC_RESEARCH_BLOB_DIR")?.trim() ||
    path.join(os.tmpdir(), "oc-research-blobs")
  );
}

/** 默认 blob 落盘实现(0600 + mkdir -p);与 resolveStore 的默认 writeBlobBytes 同一实现。 */
export async function writeBlobBytesDefault(p: string, bytes: Buffer): Promise<void> {
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, bytes, { mode: 0o600 });
}
