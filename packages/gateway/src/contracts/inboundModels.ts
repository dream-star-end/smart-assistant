/**
 * Shared baked allowlist for callers without an authoritative runtime catalog.
 * Imported by routing and execution so both observe a single set instance.
 */
import {
  ANTIGRAVITY_ENGINE_MODEL_IDS,
  CODEX_ENGINE_MODEL_IDS,
  CURSOR_ENGINE_MODEL_IDS,
  GROK_ENGINE_MODEL_IDS,
  PI_ENGINE_MODEL_IDS,
  STATIC_KEY_INBOUND_MODEL_IDS,
  ZCODE_ENGINE_MODEL_IDS,
} from '@openclaude/protocol/portable'

export const ALLOWED_INBOUND_MODELS = new Set<string>([
  ...CODEX_ENGINE_MODEL_IDS,
  ...GROK_ENGINE_MODEL_IDS,
  ...CURSOR_ENGINE_MODEL_IDS,
  ...ZCODE_ENGINE_MODEL_IDS,
  ...ANTIGRAVITY_ENGINE_MODEL_IDS,
  ...PI_ENGINE_MODEL_IDS,
  ...STATIC_KEY_INBOUND_MODEL_IDS,
])

/**
 * delegate_task(s) 未显式指定 model 时的默认优先模型(OCV5-1090):
 * 个人版反重力池额度充裕，默认强模型统一优先 Antigravity Gemini 4 系列
 * (Neon 主力 / Carbon 备选)，移除退役的 grok-build 与下线的 Hydrogen。
 * 只在 selfhost 豁免门(isEngineLocalTurnExempt)开着时插入候选;显式 model 完全不受影响。
 */
export const DELEGATE_DEFAULT_PREFERRED_MODELS = [
  'antigravity-gemini-4-neon',
  'antigravity-gemini-4-carbon',
] as const
