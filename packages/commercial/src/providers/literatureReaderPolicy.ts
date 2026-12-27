/** Reader capability policy only. No catalog lookup, key selection, images,
 * transport or metering. An unknown provider is never eligible for admission. */
export type CloudReader = 'anthropic' | 'google'
export type CaptchaProvider = CloudReader | 'local-ocr'
interface ReaderSelection {
  readonly provider: CaptchaProvider
  readonly model: string
  readonly usageApproved: boolean
}

export function isLocalReader(provider: CaptchaProvider): boolean {
  return provider === 'local-ocr'
}

export function isCatalogReader(provider: unknown): boolean {
  return provider === 'anthropic'
}

export function supportsCatalogRoute(descriptor: { engine: unknown; providerId?: unknown }): boolean {
  return descriptor.engine === 'ccb' && isCatalogReader(descriptor.providerId)
}

export function readerDialect(provider: CloudReader): 'claude' | 'gemini' {
  return isCatalogReader(provider) ? 'claude' : 'gemini'
}

export function readerModelPrefix(provider: CloudReader): string {
  return `${readerDialect(provider)}-`
}

export function approvedReader(reader: ReaderSelection): boolean {
  if (!reader.usageApproved) return false
  if (isLocalReader(reader.provider)) return /^ddddocr(?:[-/][A-Za-z0-9.-]+)?$/.test(reader.model)
  if (isCatalogReader(reader.provider))
    return /^(?:anthropic\/)?claude-[a-z0-9.-]+$/.test(reader.model)
  if (reader.provider === 'google') return /^(?:google\/)?gemini-[a-z0-9.-]+$/.test(reader.model)
  return false // Includes OpenAI, GPT, Codex, aliases and unknown providers.
}

export function validReaderModel(provider: CloudReader, model: string, upstream: boolean): boolean {
  const prefix = readerModelPrefix(provider)
  const value = !upstream ? model.replace(/^(?:anthropic|google)\//, '') : model
  return value.length <= 128 && value.startsWith(prefix) && /^[a-z0-9.-]+$/.test(value)
}
