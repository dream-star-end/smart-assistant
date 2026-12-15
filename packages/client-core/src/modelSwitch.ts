import { contextFamilyByModelId, cursorModelById } from "@openclaude/protocol/engineModels";
import type { PublicModel } from './types'

/** 用户在「切换中…」时点取消：在途压缩切换撤回，保留原模型。 */
export const MODEL_SWITCH_CANCELLED_MESSAGE = '已取消切换，仍保留原模型'

/** 目标模型窗口安全水位比例：估算上下文超出 targetWindow * 0.75 时才要求压缩或新建会话。 */
export const MODEL_SWITCH_CONTEXT_SAFE_RATIO = 0.75
export const DEFAULT_STANDARD_CONTEXT_WINDOW = 200_000
export const DEFAULT_FRESH_SESSION_TARGET_WINDOW = 200_000

export type ModelSwitchContextInput = {
  estimatedContextTokens?: number | null
  targetWindow?: number | null
}

export type ModelSwitchCompactionReason = {
  visionDowngrade: boolean
  contextDowngrade: boolean
}

function extractEstimatedContextTokens(
  input?: number | ModelSwitchContextInput | null,
): number | null {
  const raw = typeof input === 'number' ? input : input?.estimatedContextTokens
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null
}

function extractExplicitTargetWindow(
  input?: number | ModelSwitchContextInput | null,
): number | null {
  if (typeof input !== 'object' || input === null) return null
  return typeof input.targetWindow === 'number' &&
    Number.isFinite(input.targetWindow) &&
    input.targetWindow > 0
    ? input.targetWindow
    : null
}

export function modelSwitchCompactionReason(
  models: readonly PublicModel[],
  sourceModelId: string | undefined,
  targetModelId: string,
  hasConversationContent: boolean,
  contextInput?: number | ModelSwitchContextInput | null,
): ModelSwitchCompactionReason | null {
  if (!hasConversationContent || !sourceModelId || sourceModelId === targetModelId) return null
  const source = models.find((model) => model.id === sourceModelId)
  const target = models.find((model) => model.id === targetModelId)
  if (!source || !target) return null
  const visionDowngrade = source.supports_vision === true && target.supports_vision === false
  const sourceWindow =
    typeof source.context_window === 'number' && source.context_window > 0
      ? source.context_window
      : null
  const targetWindow =
    typeof target.context_window === 'number' && target.context_window > 0
      ? target.context_window
      : null
  const family = contextFamilyByModelId(sourceModelId)
  const explicitLongToStandardVariant =
    (sourceModelId.endsWith('-1m') && sourceModelId.slice(0, -3) === targetModelId) ||
    (family && 'middleId' in family && sourceModelId === family.middleId && targetModelId === family.standardId)
  const windowShrink =
    explicitLongToStandardVariant ||
    (sourceWindow !== null && targetWindow !== null && sourceWindow > targetWindow)
  const estimatedTokens = extractEstimatedContextTokens(contextInput)
  const effectiveTargetWindow =
    targetWindow ?? extractExplicitTargetWindow(contextInput) ?? DEFAULT_STANDARD_CONTEXT_WINDOW
  const contextDowngrade =
    windowShrink &&
    (estimatedTokens === null ||
      estimatedTokens > effectiveTargetWindow * MODEL_SWITCH_CONTEXT_SAFE_RATIO)
  return visionDowngrade || contextDowngrade ? { visionDowngrade, contextDowngrade } : null
}

/**
 * Opus / Fable(Cursor 引擎的 Anthropic 家族)在长上下文非 Opus/Fable 会话中切入时，首轮需一次性重建
 * 大量历史且无法命中提示缓存；仅当未提供估算水位（兼容旧调用）或估算上下文超出目标窗口安全阈值
 * (`targetWindow * 0.75`) 时才要求新建会话，避免 1 句话短对话被一刀切拦死。Opus ↔ Fable 互切及空会话不受限。
 */
const FRESH_SESSION_ONLY_FAMILY = /^(opus|fable)(-|$)/

export function isFreshSessionOnlyModel(modelId: string | null | undefined): boolean {
  const def = cursorModelById(modelId)
  return def !== undefined && FRESH_SESSION_ONLY_FAMILY.test(def.family)
}

export function freshSessionRequiredForSwitch(
  sourceModelId: string | undefined,
  targetModelId: string,
  hasConversationContent: boolean,
  contextInput?: number | (ModelSwitchContextInput & { models?: readonly PublicModel[] }) | null,
): boolean {
  if (!hasConversationContent || !sourceModelId || sourceModelId === targetModelId) return false
  if (isFreshSessionOnlyModel(sourceModelId) || !isFreshSessionOnlyModel(targetModelId)) {
    return false
  }
  const estimatedTokens = extractEstimatedContextTokens(contextInput)
  if (estimatedTokens === null) return true
  const modelWindow =
    typeof contextInput === 'object' && contextInput !== null && Array.isArray(contextInput.models)
      ? contextInput.models.find((model) => model.id === targetModelId)?.context_window
      : undefined
  const effectiveTargetWindow =
    extractExplicitTargetWindow(contextInput) ??
    (typeof modelWindow === 'number' && modelWindow > 0
      ? modelWindow
      : DEFAULT_FRESH_SESSION_TARGET_WINDOW)
  return estimatedTokens > effectiveTargetWindow * MODEL_SWITCH_CONTEXT_SAFE_RATIO
}

export type FreshSessionSwitchNotice = {
  title: string
  paragraphs: string[]
  confirmText: string
  cancelText: string
}

export function freshSessionSwitchNotice(
  targetModelId: string,
  fallbackLabel?: string,
): FreshSessionSwitchNotice {
  const label =
    cursorModelById(targetModelId)?.familyLabel ?? fallbackLabel?.trim() ?? targetModelId
  return {
    title: `「${label}」仅支持在新会话中使用`,
    paragraphs: [
      `当前会话使用的不是 Opus / Fable 模型,已有的对话上下文无法直接交给 ${label}:首轮要一次性加载全部历史,初始上下文过大,且无法命中提示缓存,费用与等待时间都会明显增加。`,
      `请新建会话后使用 ${label}。当前会话保持原模型,历史内容与积分余额不受影响。`,
    ],
    confirmText: '新建会话',
    cancelText: '留在当前会话',
  }
}
