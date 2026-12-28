/**
 * Bind the master's loopback-only client relays. Read settings per request, not at
 * gateway boot; the individual handlers still own peer checks and upstream auth.
 */
import { LOCAL_RELAY_ROUTES, type LocalRelayId } from './contracts/localRelayRoutes.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Logger } from './logger.js'
import {
  handleV3CodexRelayLocal,
  readV3CodexRelayConfig,
} from './v3CodexRelay.js'
import {
  handleV5GrokRelayLocal,
  readV5GrokRelayConfig,
} from './v5GrokRelay.js'
import {
  handleV5ZcodeRelayLocal,
  readV5ZcodeRelayConfig,
} from './v5ZcodeRelay.js'
import {
  handleV5AntigravityRelayLocal,
  readV5AntigravityRelayConfig,
} from './v5AntigravityRelay.js'
import {
  handleV3MarketplaceRelayLocal,
  readV3MarketplaceRelayConfig,
} from './v3MarketplaceRelay.js'

interface RelayOutput {
  readonly log: Pick<Logger, 'error'>
  sendJson(res: ServerResponse, code: number, body: unknown): void
}

function bindRelay<Config>(
  version: 'v3' | 'v5',
  name: string,
  readConfig: () => Config | null,
  forward: (req: IncomingMessage, res: ServerResponse, config: Config) => Promise<void>,
) {
  return (io: RelayOutput, req: IncomingMessage, res: ServerResponse) => {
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
  }
}

const handlers = {
  V3_CODEX_RELAY_PREFIX: bindRelay('v3', 'codex', readV3CodexRelayConfig, handleV3CodexRelayLocal),
  V5_GROK_RELAY_PREFIX: bindRelay('v5', 'grok', readV5GrokRelayConfig, handleV5GrokRelayLocal),
  V5_ZCODE_RELAY_PREFIX: bindRelay('v5', 'zcode', readV5ZcodeRelayConfig, handleV5ZcodeRelayLocal),
  V5_ANTIGRAVITY_RELAY_PREFIX: bindRelay('v5', 'antigravity', readV5AntigravityRelayConfig, handleV5AntigravityRelayLocal),
  V3_MARKETPLACE_LOCAL_RELAY_PREFIX: bindRelay('v3', 'marketplace', readV3MarketplaceRelayConfig, handleV3MarketplaceRelayLocal),
} satisfies Record<LocalRelayId, (io: RelayOutput, req: IncomingMessage, res: ServerResponse) => boolean>

export function dispatchLocalRelay(id: LocalRelayId, io: RelayOutput, req: IncomingMessage, res: ServerResponse) {
  return handlers[id](io, req, res)
}

export const LOCAL_RELAY_BINDINGS = LOCAL_RELAY_ROUTES.map(route => ({
  ...route,
  handle: handlers[route.id],
}))
