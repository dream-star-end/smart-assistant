import { join } from 'node:path'
import type { WebSocket } from 'ws'
import { ASSISTANT_DEFAULT_MODEL_MAP } from '@openclaude/protocol'
import { officeFor, type OfficeBinding } from './assistant/officeControl.js'
import { assistantPromptProjector } from './assistant/promptProjector.js'
import {
  type AssistantRuntimeBundle,
  broadcastAssistantInflightToWsClients,
  buildAssistantRoutesIo,
  loadDecisionRouter,
  registerAssistantTerminalHook,
} from './assistant/runtime.js'
import { rankReady } from './assistant/workPlan.js'
import type { GatewayRouteBuilderHost } from './contracts/gatewayHostPort.js'
import { containerOwnerSetting } from './gatewayRuntimeSettings.js'
import { registerAssistantPromptProjector } from './promptSlots.js'

type AssistantInputs = Omit<Parameters<typeof buildAssistantRoutesIo>[1], 'router' | 'broadcastInflightPush'>

/** Install the route bundle and its two hooks on the same owner. The prompt
 * audience is fixed on attachment; the websocket audience is always live. */
export function attachGatewayAssistant(
  gateway: GatewayRouteBuilderHost,
  ports: AssistantInputs,
  delivery: {
    homeDir: string
    clients: () => Iterable<WebSocket>
    userId: (ws: WebSocket) => string
  },
): AssistantRuntimeBundle {
  const { homeDir } = delivery
  const routes = buildAssistantRoutesIo(gateway, {
    ...ports,
    router: loadDecisionRouter(join(homeDir, 'config', 'gcli.json'), ASSISTANT_DEFAULT_MODEL_MAP, { homeDir }),
    broadcastInflightPush: (userId, frame) => {
      broadcastAssistantInflightToWsClients(
        delivery.clients(), delivery.userId, userId, frame, containerOwnerSetting(),
      )
    },
  })
  const personal = Boolean(routes.coordination)
  registerAssistantPromptProjector(key => assistantPromptProjector(key, personal))
  registerAssistantTerminalHook(gateway, job => routes.onDelegateTerminal(job))
  return routes
}

/** Cron and patrol must use the same office. A pause/resume between two
 * sweeps takes effect without reconstructing the office or the scheduler. */
export function assistantOfficeScheduling(owner: object): {
  office: OfficeBinding | undefined
  rankReady: (...args: Parameters<typeof rankReady>) => ReturnType<typeof rankReady> | undefined
} {
  const office = officeFor(owner)
  return {
    office,
    rankReady: (db, items, now) => office?.watching() ? rankReady(db, items, now) : undefined,
  }
}

/** Resolve at notification time, not construction time: the office may attach late or be replaced.
 * The ticket transaction has already committed. A failed observer must not turn it into a failed HTTP write. */
export function notifyAssistantDecision(owner: object, warn: (error: unknown) => void): void {
  try {
    officeFor(owner)?.notifyDecisionChange?.()
  } catch (error) {
    warn(error)
  }
}
