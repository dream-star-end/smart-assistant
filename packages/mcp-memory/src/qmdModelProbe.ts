/**
 * Local read-only ONNX `multilingual-e5-small` model directory discovery & observability probe.
 *
 * Priority chain:
 *   1. Explicit `options.modelDir`
 *   2. `OPENCLAUDE_QMD_MODEL_DIR`
 *   3. `OPENCLAUDE_CORE_MEMORY_MODEL_DIR`
 *   4. `~/.openclaude/models/qmd-e5` (respecting `OPENCLAUDE_HOME`)
 *   5. `/run/oc/qmd-e5` (container host-bind read-only mount)
 *   6. `/opt/openclaude/models/qmd-e5` (host-side default path)
 *   7. `/run/oc/platform/current/models/qmd-e5`
 *   8. Legacy `.models/core-memory/multilingual-e5-small` paths
 */
import { existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { paths } from '@openclaude/storage'

export const QMD_MODEL_DIR_ENV = 'OPENCLAUDE_QMD_MODEL_DIR'
export const CORE_MEMORY_MODEL_DIR_ENV = 'OPENCLAUDE_CORE_MEMORY_MODEL_DIR'

const LOCAL_ONNX_CANDIDATE_FILES = [
  'onnx/model_quantized.onnx',
  'model_quantized.onnx',
  'onnx/model_int8.onnx',
  'onnx/model.onnx',
  'model.onnx',
] as const

const LOCAL_TOKENIZER_CANDIDATE_FILES = [
  'tokenizer.json',
  'tokenizer_config.json',
  'sentencepiece.bpe.model',
] as const

export type QmdSemanticBackend = 'local-onnx' | 'fts-only'

export interface LocalQmdModelProbe {
  semanticBackend: QmdSemanticBackend
  modelDir: string | null
  fallbackReason: string | null
  checkedDirs: string[]
}

export function inspectLocalOnnxModelDir(dir: string): { ok: boolean; reason: string | null } {
  if (!dir) return { ok: false, reason: 'empty_model_dir' }
  try {
    if (!statSync(dir).isDirectory()) return { ok: false, reason: 'not_a_directory' }
  } catch {
    return { ok: false, reason: 'model_dir_not_found' }
  }
  if (!existsSync(join(dir, 'config.json'))) return { ok: false, reason: 'missing_config_json' }
  if (!LOCAL_ONNX_CANDIDATE_FILES.some((rel) => existsSync(join(dir, rel)))) {
    return { ok: false, reason: 'missing_onnx_model_file' }
  }
  if (!LOCAL_TOKENIZER_CANDIDATE_FILES.some((rel) => existsSync(join(dir, rel)))) {
    return { ok: false, reason: 'missing_tokenizer_file' }
  }
  return { ok: true, reason: null }
}

export function hasLocalOnnxModelFiles(dir: string): boolean {
  return inspectLocalOnnxModelDir(dir).ok
}

function defaultLocalModelCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates: string[] = []
  const envHome = env.OPENCLAUDE_HOME?.trim() || paths.home
  candidates.push(join(envHome, 'models', 'qmd-e5'))
  candidates.push('/run/oc/qmd-e5')
  candidates.push('/opt/openclaude/models/qmd-e5')
  candidates.push('/run/oc/platform/current/models/qmd-e5')
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    candidates.push(resolve(here, '../../../.models/core-memory/multilingual-e5-small'))
  } catch {
    // Ignore when bundled into CJS where import.meta.url may be empty.
  }
  candidates.push('/opt/openclaude/.models/core-memory/multilingual-e5-small')
  candidates.push(join(envHome, '.models', 'core-memory', 'multilingual-e5-small'))
  return [...new Set(candidates)]
}

function probeCandidateList(
  candidates: readonly string[],
  emptyReason: string,
): LocalQmdModelProbe {
  let firstIncompleteReason: string | null = null
  for (const candidate of candidates) {
    const check = inspectLocalOnnxModelDir(candidate)
    if (check.ok) {
      return {
        semanticBackend: 'local-onnx',
        modelDir: candidate,
        fallbackReason: null,
        checkedDirs: [...candidates],
      }
    }
    if (
      !firstIncompleteReason &&
      check.reason &&
      check.reason !== 'model_dir_not_found' &&
      check.reason !== 'not_a_directory'
    ) {
      firstIncompleteReason = check.reason
    }
  }
  return {
    semanticBackend: 'fts-only',
    modelDir: null,
    fallbackReason: firstIncompleteReason ?? emptyReason,
    checkedDirs: [...candidates],
  }
}

export function resolveLocalQmdModelProbe(
  options?: { modelDir?: string | null; disableLocalModel?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): LocalQmdModelProbe {
  if (options?.disableLocalModel || options?.modelDir === null) {
    return {
      semanticBackend: 'fts-only',
      modelDir: null,
      fallbackReason: 'local_model_disabled',
      checkedDirs: [],
    }
  }
  if (typeof options?.modelDir === 'string') {
    const explicit = options.modelDir.trim()
    const check = inspectLocalOnnxModelDir(explicit)
    return check.ok
      ? {
          semanticBackend: 'local-onnx',
          modelDir: explicit,
          fallbackReason: null,
          checkedDirs: [explicit],
        }
      : {
          semanticBackend: 'fts-only',
          modelDir: null,
          fallbackReason: check.reason ?? 'explicit_model_dir_invalid',
          checkedDirs: explicit ? [explicit] : [],
        }
  }
  const qmdOverride = env.OPENCLAUDE_QMD_MODEL_DIR?.trim()
  const coreOverride = env.OPENCLAUDE_CORE_MEMORY_MODEL_DIR?.trim()
  if (qmdOverride !== undefined || coreOverride !== undefined) {
    const configured = [qmdOverride, coreOverride].filter((v): v is string => Boolean(v))
    return probeCandidateList(configured, 'configured_model_dir_not_found')
  }
  return probeCandidateList(defaultLocalModelCandidates(env), 'no_local_onnx_model_found')
}

export function resolveLocalQmdModelDir(
  options?: { modelDir?: string | null; disableLocalModel?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return resolveLocalQmdModelProbe(options, env).modelDir
}
