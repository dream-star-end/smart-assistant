/**
 * Bind the master's loopback-only client relays. Read settings per request, not at
 * gateway boot; the individual handlers still own peer checks and upstream auth.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Logger } from './logger.js'
import {
  handleV3CodexRelayLocal,
  readV3CodexRelayConfig,
  V3_CODEX_RELAY_PREFIX,
} from './v3CodexRelay.js'
import {
  handleV5GrokRelayLocal,
  readV5GrokRelayConfig,
  V5_GROK_RELAY_PREFIX,
} from './v5GrokRelay.js'
import {
  handleV5ZcodeRelayLocal,
  readV5ZcodeRelayConfig,
  V5_ZCODE_RELAY_PREFIX,
} from './v5ZcodeRelay.js'
import {
  handleV5AntigravityRelayLocal,
  readV5AntigravityRelayConfig,
  V5_ANTIGRAVITY_RELAY_PREFIX,
} from './v5AntigravityRelay.js'
import {
  handleV3MarketplaceRelayLocal,
  readV3MarketplaceRelayConfig,
  V3_MARKETPLACE_LOCAL_RELAY_PREFIX,
} from './v3MarketplaceRelay.js'

interface RelayOutput {
  readonly log: Pick<Logger, 'error'>
  sendJson(res: ServerResponse, code: number, body: unknown): void
}

function bindRelay<Config>(
  id: string,
  prefix: string,
  version: 'v3' | 'v5',
  name: string,
  readConfig: () => Config | null,
  forward: (req: IncomingMessage, res: ServerResponse, config: Config) => Promise<void>,
) {
  return {
    id,
    match: (_req: IncomingMessage, url: URL) =>
      url.pathname === prefix || url.pathname.startsWith(`${prefix}/`),
    handle(io: RelayOutput, req: IncomingMessage, res: ServerResponse) {
      const config = readConfig()
      if (!config) {
        io.sendJson(res, 404, {
          error: {
            code: `${name.toUpperCase()}_RELAY_NOT_CONFIGURED`,
            message: `${name} relay not configured`,
          },
        })
        return true
      }
      void forward(req, res, config).catch((err) => {
        io.log.error(`${version} ${name} local relay crashed`, undefined, err)
        try {
          if (res.headersSent) res.end()
          else io.sendJson(res, 500, { error: { code: 'INTERNAL', message: `${name} relay crashed` } })
        } catch {
          // A disconnected local client cannot receive a second response.
          return
        }
      })
      return true
    },
  }
}

// The gateway mounts these between system help and skill routes. Preserve both
// the pre-auth dispatch order and the stable diagnostic IDs.
export const LOCAL_RELAY_BINDINGS = [
  bindRelay('V3_CODEX_RELAY_PREFIX', V3_CODEX_RELAY_PREFIX, 'v3', 'codex',
    readV3CodexRelayConfig, handleV3CodexRelayLocal),
  bindRelay('V5_GROK_RELAY_PREFIX', V5_GROK_RELAY_PREFIX, 'v5', 'grok',
    readV5GrokRelayConfig, handleV5GrokRelayLocal),
  bindRelay('V5_ZCODE_RELAY_PREFIX', V5_ZCODE_RELAY_PREFIX, 'v5', 'zcode',
    readV5ZcodeRelayConfig, handleV5ZcodeRelayLocal),
  bindRelay('V5_ANTIGRAVITY_RELAY_PREFIX', V5_ANTIGRAVITY_RELAY_PREFIX, 'v5', 'antigravity',
    readV5AntigravityRelayConfig, handleV5AntigravityRelayLocal),
  bindRelay('V3_MARKETPLACE_LOCAL_RELAY_PREFIX', V3_MARKETPLACE_LOCAL_RELAY_PREFIX, 'v3', 'marketplace',
    readV3MarketplaceRelayConfig, handleV3MarketplaceRelayLocal),
] as const
