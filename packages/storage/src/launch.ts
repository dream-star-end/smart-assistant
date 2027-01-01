// Engine startup needs a projection, not the storage index, DB or remote readers.
// This import is erased: constructing a process environment must not trigger admission.
import type { IdentityCompatRuntimeContext } from './identityCompatRuntime.js'
export type { IdentityCompatRuntimeContext }
export { isProjectSearchEnabled, mediaProbeEnvironment } from './storageRuntimeSettings.js'

/** Preserve the raw child-process identity field; the separate admission check uses the trimmed id. */
function identityCompatUserId(): string | undefined {
  return process.env.OC_USER_ID
}

/** Explicit empty value clears inherited/stale derived context on every engine. */
export function identityCompatEnvironment(context?: IdentityCompatRuntimeContext): Record<string, string> {
  const profile = context?.assets ? JSON.stringify(context.assets.profile) : ''
  const uid = context?.assets ? identityCompatUserId() : undefined
  return { OC_IDENTITY_COMPAT_PROFILE: profile, ...(uid ? { OC_USER_ID: uid } : {}) }
}

// 记忆文件名白名单:首字母数字,其后 [A-Za-z0-9_-] 最多 63 个,以 .md 结尾。
// - 禁止 `.`(除 .md 后缀)→ 备份文件 `MEMORY.md.pre-memdir.bak` 天然不匹配;
// - 禁止 `/`、`..` → 防路径穿越(与 path.basename 双保险)。
export const MEMORY_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/
