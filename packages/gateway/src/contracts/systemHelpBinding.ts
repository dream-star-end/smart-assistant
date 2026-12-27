import type { BoundSystemHelpAttempt, SystemHelpRelay } from '../systemHelpRelay.js'

export const SYSTEM_HELP_LOCAL_PATH = '/api/internal/system-help'

/**
 * CLI file projection only. The cross-engine system_proposal MCP never receives
 * a System Help file, bootstrap or grant; it uses the gateway RPC below.
 * Frozen P0 allowlist of engines permitted to project per-turn System Help credentials
 * exclusively through ToolBroker's verified per-attempt binding (`BoundSystemHelpAttempt`).
 *
 * P0 B1 Trust & Exit Boundaries:
 * - Same-UID trust boundary: a malicious shell process running under the same UID reading
 *   another active `0600` `attempt-${nonce}.json` file is explicitly outside the P0 trust
 *   boundary (P0 does not rebuild a restricted broker RPC). P0 enforces that no untrusted,
 *   persistent, or non-Broker path receives a credential file projection.
 * - Legacy shared `contextFile(sessionKey)` exit boundary: `openAttempt` writes active
 *   `{ version: 1, context, nonce }` credentials ONLY to the per-attempt `0600` file
 *   `attempt-${nonce}.json`. The legacy shared `contextFile(sessionKey)` NEVER carries live
 *   credentials (remains `{ version: 1, available: false }`), preventing any fallback read.
 * - Persistent / non-Broker engine exit boundary: engines not listed here (`ccb`, `codex`,
 *   `pi`, `zcode`, `grok`, etc.) do not bind ToolBroker per-attempt execution and are denied
 *   System Help projection until migrated to ToolBroker verified per-attempt execution.
 */
export const SUPPORTED_SYSTEM_HELP_BROKER_ENGINES = Object.freeze(['antigravity'] as const)
export type SupportedSystemHelpBrokerEngine = (typeof SUPPORTED_SYSTEM_HELP_BROKER_ENGINES)[number]
const SUPPORTED_SYSTEM_HELP_BROKER_ENGINE_SET: ReadonlySet<string> = new Set(SUPPORTED_SYSTEM_HELP_BROKER_ENGINES)

export function isSystemHelpBrokerEngineSupported(engineId: string): boolean {
  return SUPPORTED_SYSTEM_HELP_BROKER_ENGINE_SET.has(engineId.trim())
}

// One weak registration per gateway owner. The boot and turn entries borrow
// this same registry; credentials, nonce checks and teardown stay with the relay.
const relays = new WeakMap<object, SystemHelpRelay>()
export function getSystemHelpRelay(owner: object): SystemHelpRelay | undefined { return relays.get(owner) }
export function setSystemHelpRelay(owner: object, relay: SystemHelpRelay): void { relays.set(owner, relay) }
export function systemHelpContextFile(owner: object, sessionKey: string): string | undefined {
  try { return relays.get(owner)?.contextFile(sessionKey) } catch { return undefined }
}
export function activeSystemHelpAttemptBinding(owner: object, sessionKey: string): BoundSystemHelpAttempt | undefined {
  try { return relays.get(owner)?.activeAttemptBinding(sessionKey) } catch { /* best-effort: no binding is granted if the session was removed */ return undefined }
}
export function activeSystemHelpAttemptContextFile(owner: object, sessionKey: string): string | undefined {
  try { return relays.get(owner)?.activeAttemptContextFile(sessionKey) } catch { /* best-effort: never expose the context path of a removed session */ return undefined }
}
