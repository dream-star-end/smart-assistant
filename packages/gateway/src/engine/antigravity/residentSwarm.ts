import { injectSwarmDirective } from '../../swarmCommand.js'
import { engineSwarmReads } from '../swarmMcpView.js'
import { GATEWAY_STALL_MONITOR_AGENT } from '../swarmStallTypes.js'
import type { AntigravityLifecycleHost } from './turnLifecycle.js'

// A turn watcher may report stalls, not submit human steer commands, override
// the monitor identity, change the lock budget or bind an HTTP replay receipt.
// Keep the abort and wake callbacks live through the original commit fence.
const postStallAlert: AntigravityLifecycleHost['injectSwarmDirective'] = (alert) =>
  injectSwarmDirective({
    brainDir: alert.brainDir,
    conversationId: alert.conversationId,
    target: alert.target,
    message: alert.message,
    channel: alert.channel,
    sender: GATEWAY_STALL_MONITOR_AGENT,
    controlKind: 'stall',
    shouldAbort: alert.shouldAbort,
    ...(alert.wakeTarget ? { wakeTarget: alert.wakeTarget } : {}),
  })

export const residentSwarm = Object.freeze({
  lookupMcpContext: engineSwarmReads.lookupMcpContext,
  delegates: engineSwarmReads.delegates,
  postStallAlert,
})
