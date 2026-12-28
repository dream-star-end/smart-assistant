import type { IncomingMessage } from 'node:http'
import {
  ANTIGRAVITY_RELAY_PREFIX, CODEX_RELAY_PREFIX, GROK_RELAY_PREFIX,
  MARKETPLACE_LOCAL_RELAY_PREFIX, ZCODE_RELAY_PREFIX,
} from '@openclaude/protocol/portable'

function path<Id extends string>(id: Id, prefix: string) {
  return {
    id,
    match: (_req: IncomingMessage, url: URL) =>
      url.pathname === prefix || url.pathname.startsWith(`${prefix}/`),
  }
}

/** Static loopback route descriptors only. No client or process configuration. */
export const LOCAL_RELAY_ROUTES = [
  path('V3_CODEX_RELAY_PREFIX', CODEX_RELAY_PREFIX),
  path('V5_GROK_RELAY_PREFIX', GROK_RELAY_PREFIX),
  path('V5_ZCODE_RELAY_PREFIX', ZCODE_RELAY_PREFIX),
  path('V5_ANTIGRAVITY_RELAY_PREFIX', ANTIGRAVITY_RELAY_PREFIX),
  path('V3_MARKETPLACE_LOCAL_RELAY_PREFIX', MARKETPLACE_LOCAL_RELAY_PREFIX),
] as const
export type LocalRelayId = (typeof LOCAL_RELAY_ROUTES)[number]['id']
