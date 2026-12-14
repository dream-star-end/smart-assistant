// One default for planning, interpretation and visual QA. Explicit project choices win.
import { DEFAULT_CODEX_ENGINE_MODEL } from '@openclaude/protocol'

export const DIRECTOR_MODEL_DEFAULT = DEFAULT_CODEX_ENGINE_MODEL

const MODEL_RE = /^[A-Za-z0-9._:-]{1,64}$/

export function directorModelOf(settings: { directorModel?: unknown } | null | undefined): string {
  const v = typeof settings?.directorModel === 'string' ? settings.directorModel.trim() : ''
  return MODEL_RE.test(v) ? v : DIRECTOR_MODEL_DEFAULT
}
