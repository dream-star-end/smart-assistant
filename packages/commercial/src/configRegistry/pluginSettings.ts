import { isAbsolute } from 'node:path'

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** env `OC_PLUGINS_DEFAULT_OFF` 里的合法 slug；未设置或为空 = 空集。 */
export function defaultOffPlugins(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  return new Set(
    (env.OC_PLUGINS_DEFAULT_OFF ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => SLUG.test(s)),
  )
}

/** null allows the default filesystem probe; explicit invalid paths disable that probe. */
export function literatureCaptchaDirectory(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.OPENCLAUDE_LITERATURE_CAPTCHA_BUNDLE_ROOT
  if (raw === undefined) return null
  const trimmed = raw.trim()
  return trimmed && isAbsolute(trimmed) ? trimmed : ''
}

/** Report presence only; the existing KMS loader is the sole consumer of key bytes. */
export function hasLiteratureKmsKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.OPENCLAUDE_KMS_KEY)
}

export function literatureDownstreamProxy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.LITERATURE_DOWNSTREAM_PROXY_URL
}
