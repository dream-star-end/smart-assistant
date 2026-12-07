import { api } from "./api";
import type { AuthSession, PatchProjectAssetInput, ProjectAsset } from "./types";

const DEFAULT_BATCH_CONCURRENCY = 4;

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const next = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      try {
        const value = await worker(items[idx]!);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => next()));
  return results;
}

/** 查询单个产出物同源路径的全部版本（新→旧）。 */
export function listAssetVersions(
  auth: AuthSession,
  assetId: string,
): Promise<ProjectAsset[]> {
  return api.listProjectAssetVersions(auth, assetId);
}

/** 将指定历史版本恢复为最新版本（服务端以旧版副本重新登记，不覆盖历史）。 */
export function restoreAssetVersion(
  auth: AuthSession,
  assetId: string,
): Promise<{ asset: ProjectAsset; created: boolean }> {
  return api.restoreProjectAssetVersion(auth, assetId);
}

/** 批量更新资产元数据（如归属项目或未归属），返回成功资产与失败项。 */
export async function batchPatchProjectAssets(
  auth: AuthSession,
  assetIds: readonly string[],
  patch: PatchProjectAssetInput,
  concurrency = DEFAULT_BATCH_CONCURRENCY,
): Promise<{
  updated: ProjectAsset[];
  failed: Array<{ id: string; error: unknown }>;
}> {
  if (assetIds.length === 0) return { updated: [], failed: [] };
  const settled = await runWithConcurrency(assetIds, concurrency, (id) =>
    api.patchProjectAsset(auth, id, patch),
  );
  const updated: ProjectAsset[] = [];
  const failed: Array<{ id: string; error: unknown }> = [];
  settled.forEach((res, idx) => {
    if (res.status === "fulfilled") updated.push(res.value);
    else failed.push({ id: assetIds[idx]!, error: res.reason });
  });
  return { updated, failed };
}

/** 批量删除资产（底层复用全版本软删语义），返回成功删除的 ID 与失败项。 */
export async function batchDeleteProjectAssets(
  auth: AuthSession,
  assetIds: readonly string[],
  concurrency = DEFAULT_BATCH_CONCURRENCY,
): Promise<{
  deletedIds: string[];
  failed: Array<{ id: string; error: unknown }>;
}> {
  if (assetIds.length === 0) return { deletedIds: [], failed: [] };
  const settled = await runWithConcurrency(assetIds, concurrency, async (id) => {
    await api.deleteProjectAsset(auth, id);
    return id;
  });
  const deletedIds: string[] = [];
  const failed: Array<{ id: string; error: unknown }> = [];
  settled.forEach((res, idx) => {
    if (res.status === "fulfilled") deletedIds.push(res.value);
    else failed.push({ id: assetIds[idx]!, error: res.reason });
  });
  return { deletedIds, failed };
}
