import type { StaticProviderKeys } from '@openclaude/protocol'

// ── 平台静态 key seam(commercial 启动注入;个人版恒 null)────────────────────
let _hostStaticProviderKeys: StaticProviderKeys | null = null

/** commercial 启动时注入平台静态 provider key 表;shutdown 时传 null 清理。 */
export function setHostStaticProviderKeys(keys: StaticProviderKeys | null): void {
  _hostStaticProviderKeys = keys
}

export function getHostStaticProviderKeys(): StaticProviderKeys | null {
  return _hostStaticProviderKeys
}
