import { engineUiHints } from "./engineCapabilityHints";
import type { PublicModel } from "./types";

export type ExecutionEnv = "desktop" | "cloud";

export const DESKTOP_REQUIRES_REMOTE_POOL_MODEL_CODE = "DESKTOP_REQUIRES_REMOTE_POOL_MODEL";

export const DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE =
  "当前模型暂不支持在本机对话中使用，请换用其他模型或切到云端继续";

export type ModelExecutionPlacementInput = Pick<PublicModel, "id"> & {
  placement?: PublicModel["placement"] | string;
};

const VARIANT_SUFFIX_RE = /-(?:1m|300k|fast|ultrafast|low|medium|high|xhigh|max)$/i;

function stripVariantSuffixes(modelId: string): string {
  let base = modelId.trim().replace(/-remote$/i, "");
  while (VARIANT_SUFFIX_RE.test(base)) {
    const next = base.replace(VARIANT_SUFFIX_RE, "");
    if (!next || next === base) break;
    base = next;
  }
  return base;
}

function tokenizeModelStem(stem: string): string[] {
  return stem
    .toLowerCase()
    .split(/[-_]+/)
    .filter((token) => token.length > 0);
}

function scoreFamilyAffinity(
  sourceTokens: readonly string[],
  sourceTokenSet: ReadonlySet<string>,
  sourceEngine: PublicModel["engine"] | undefined,
  candidate: PublicModel,
): number {
  const candTokens = tokenizeModelStem(stripVariantSuffixes(candidate.id));
  let prefixMatches = 0;
  const minLen = Math.min(sourceTokens.length, candTokens.length);
  for (let i = 0; i < minLen; i += 1) {
    if (sourceTokens[i] === candTokens[i]) prefixMatches += 1;
    else break;
  }
  let sharedCount = 0;
  for (const token of candTokens) {
    if (sourceTokenSet.has(token)) sharedCount += 1;
  }
  const sameEngine = Boolean(sourceEngine && candidate.engine && sourceEngine === candidate.engine);
  if (!sameEngine && sharedCount < 2) return 0;
  return prefixMatches * 3 + sharedCount + (sameEngine ? 2 : 0);
}

function findBestFamilyRemoteCandidate(
  trimmedId: string,
  baseStem: string,
  models: readonly PublicModel[],
  pool: readonly PublicModel[],
): PublicModel | null {
  const currentEngine = models.find((model) => model.id === trimmedId)?.engine;
  const sourceTokens = tokenizeModelStem(baseStem || trimmedId);
  const sourceTokenSet = new Set(sourceTokens);
  let bestCandidate: PublicModel | null = null;
  let bestScore = 0;
  for (const candidate of pool) {
    const score = scoreFamilyAffinity(sourceTokens, sourceTokenSet, currentEngine, candidate);
    if (score > bestScore) {
      bestScore = score;
      bestCandidate = candidate;
    }
  }
  return bestCandidate;
}

/**
 * 权威判断模型是否属于远程服务池：
 * 优先认服务端投影的 `placement === "remote_pool"`，同时兼容 `-remote` 后缀约定。
 */
export function isRemotePoolModel(model: ModelExecutionPlacementInput): boolean {
  return model.placement === "remote_pool" || model.id.endsWith("-remote");
}

/** Only a menu hint: the plugin catalog still verifies installation and availability. */
export function supportsStudioPluginMenu(model: PublicModel | null | undefined, env: ExecutionEnv): boolean {
  if (!model || env !== "cloud") return false;
  return engineUiHints(model.engine)?.studioPlugins === true && !isRemotePoolModel(model);
}

/** 判断模型 ID 在当前目录中是否归属远程服务池。 */
export function isModelIdRemotePool(
  modelId: string | undefined,
  models: readonly PublicModel[],
): boolean {
  if (!modelId) return false;
  const row = models.find((model) => model.id === modelId);
  return row ? isRemotePoolModel(row) : isRemotePoolModel({ id: modelId });
}

/**
 * 按当前执行环境过滤可见模型列表：
 * - `desktop`：仅保留远程服务池模型；
 * - `cloud`：返回全量模型。
 */
export function filterModelsForExecutionEnv<T extends ModelExecutionPlacementInput>(
  models: readonly T[],
  env: ExecutionEnv,
): T[] {
  if (env === "desktop") {
    return models.filter((model) => isRemotePoolModel(model));
  }
  return models.slice();
}

/**
 * 切换至本机执行环境且当前模型不在远程服务池时，智能回落至最匹配的远程服务池模型：
 * 1. 优先同 ID 远程孪生（如 `antigravity-gemini-4-neon` → `antigravity-gemini-4-neon-remote`、
 *    `gpt-6.2-sol` → `gpt-6.2-sol-remote`）；
 * 2. 剥离上下文/档位后缀后的同族远程孪生（如 `gpt-6.2-sol-1m` → `gpt-6.2-sol-remote`）；
 * 3. 同引擎 / 高同族词元重合的健康远程模型；
 * 4. 首个健康（非降级）远程服务池模型；
 * 5. 若全部降级，退而取首个远程服务池模型；无远程模型返回 `null`。
 */
export function pickRemotePoolFallbackModel(
  currentModelId: string,
  models: readonly PublicModel[],
): PublicModel | null {
  const remoteModels = models.filter((model) => isRemotePoolModel(model));
  if (remoteModels.length === 0) return null;

  const healthyRemote = remoteModels.filter((model) => model.degraded !== true);
  const pool = healthyRemote.length > 0 ? healthyRemote : remoteModels;
  const trimmed = currentModelId.trim();
  if (!trimmed) return pool[0] ?? null;

  const exact = pool.find((model) => model.id === trimmed);
  if (exact) return exact;

  const directTwinId = trimmed.endsWith("-remote") ? trimmed : `${trimmed}-remote`;
  const directTwin = pool.find((model) => model.id === directTwinId);
  if (directTwin) return directTwin;

  const baseStem = stripVariantSuffixes(trimmed);
  if (baseStem) {
    const strippedTwin = pool.find(
      (model) => model.id === `${baseStem}-remote` || stripVariantSuffixes(model.id) === baseStem,
    );
    if (strippedTwin) return strippedTwin;
  }

  return findBestFamilyRemoteCandidate(trimmed, baseStem, models, pool) ?? pool[0] ?? null;
}
