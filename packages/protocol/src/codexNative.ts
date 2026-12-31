/** Personal Codex management. No filesystem paths, bearer tokens or generic RPC parameters cross the bridge. */
export type CodexNativePlugin = {
  /** Only set for the reviewed local adapters. Catalog labels alone confer no access. */
  source?: 'clarvy-studio'
  /** Both the plugin and its single verified entry skill are currently enabled. */
  studioReady?: boolean
  name: string
  title: string
  description: string
  category: string
  version: string
  installedVersion: string | null
  installed: boolean
  enabled: boolean
  hasSkills: boolean
  hasApps: boolean
  hasMcp: boolean
  /** Non-null means installation is blocked, not that the package is absent. */
  blocked: string | null
}

export type CodexNativeSkill = {
  /** Opaque identity; only use as a selector for a new server-side lookup. */
  id: string
  name: string
  description: string
  scope: 'system' | 'user' | 'repo' | 'admin' | 'plugin'
  enabled: boolean
  toggleable: boolean
  explicitOnly: boolean
}

export type CodexNativeCatalog = {
  plugins: CodexNativePlugin[]
  /** Non-plugin skills. */
  skills: CodexNativeSkill[]
  skillErrors: number
}

export type CodexNativeDetail = {
  plugin: CodexNativePlugin
  skills: CodexNativeSkill[]
  apps: string[]
  mcpServers: string[]
  /** Review fingerprint, required by install, update and uninstall. */
  revision: string
}

export type CodexNativeAction =
  | { action: 'install' | 'update' | 'uninstall' | 'enable' | 'disable'; name: string; revision: string; confirmed: true }
  | { action: 'skill'; id: string; enabled: boolean; confirmed: true }

export type CodexNativeConnections = {
  remote: 'unavailable' | 'unverified'
  apps: { name: string; enabled: boolean; callable: boolean }[]
  /** Null means the probe was not authoritative. */
  toolCount: number | null
  message: string
}
