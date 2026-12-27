/** Key source selection is config-only. The provider registry still validates
 * entries and invokes the adapter fallback only when neither source is set. */
interface CredentialSource {
  keyFile?: string
  keyEnv?: string
}

const KEY_RE = /^[\x21-\x7e]{1,512}$/
export type KeyResolution = { key: string } | { missing: 'MISSING_KEY' | 'KEY_UNREADABLE' }

export function resolveEntryKey(
  entry: CredentialSource,
  env: NodeJS.ProcessEnv,
  read: (path: string) => string,
): KeyResolution | undefined {
  if (entry.keyFile) {
    let raw: string
    try {
      raw = read(entry.keyFile)
    } catch {
      return { missing: 'KEY_UNREADABLE' }
    }
    const key = raw.trim()
    return KEY_RE.test(key) ? { key } : { missing: 'KEY_UNREADABLE' }
  }
  if (entry.keyEnv) {
    const key = env[entry.keyEnv]?.trim()
    if (!key) return { missing: 'MISSING_KEY' }
    return KEY_RE.test(key) ? { key } : { missing: 'KEY_UNREADABLE' }
  }
  return undefined
}

export function studioCredentialReader(env: NodeJS.ProcessEnv = process.env) {
  return (entry: CredentialSource, read: (path: string) => string): KeyResolution | undefined =>
    resolveEntryKey(entry, env, read)
}
