/** Build per-gateway scheduled delivery ports without opening listeners or starting timers. */
import type { GatewayLifecycleHost } from './gatewayLifecycle.js'
import type { OutboundMessage } from '@openclaude/protocol'
import { isHiddenSystemAgentId } from '@openclaude/protocol'
import { assistantOfficeScheduling } from './gatewayAssistantHost.js'
import { CronScheduler, deriveDefaultCronLabel } from './cron.js'
import { deliverCronOutput, type CronDeliverDeps } from './cronDeliver.js'
import { createTaskboardPreflight } from './taskboard/stagePreflight.js'
import { getTaskboardDb } from './taskboard/db/index.js'
import { sendV3WechatProactive, readV3WechatProactiveConfig } from './v3WechatProactive.js'
import { sendV3QqProactive, readV3QqProactiveConfig } from './v3QqProactive.js'
import { postInboxMessageDurable } from './v3InboxPost.js'
import { postInboxAlertDurable } from './v3InboxAlert.js'
import { eventBus } from './eventBus.js'
import { makePeerKey } from './gatewayTypes.js'
import type { TaskboardNotifierOptions } from './taskboard/notify.js'
import type { PatrolEngineOptions } from './taskboard/patrol.js'

type DeliveryHost = Pick<GatewayLifecycleHost,
  'channels'
  | 'clientsByPeer'
  | 'deliver'
  | 'injectCronOriginSession'
  | 'lastActiveChannel'
  | 'sessions'
>

export function createGatewayCron(this: DeliveryHost, config: GatewayLifecycleHost['deps']['config']): CronScheduler {
  // Smart delivery: push to last active channel, fallback to all webchat clients
  const wechatProactiveCfg = readV3WechatProactiveConfig()
  const qqProactiveCfg = readV3QqProactiveConfig()
  return new CronScheduler(
    config,
    this.sessions,
    async (text, job, delivery) => {
      await deliverCronOutput(text, job, delivery, {
        lastActiveChannel: this.lastActiveChannel,
        clientsByPeer: this.clientsByPeer as CronDeliverDeps['clientsByPeer'],
        channels: this.channels as CronDeliverDeps['channels'],
        deliver: (msg) => this.deliver(msg as OutboundMessage),
        makePeerKey: (userId, channel, peerId) => makePeerKey(userId, channel, peerId),
        qqProactiveCfg,
        wechatProactiveCfg,
        sendQqProactive: sendV3QqProactive,
        sendWechatProactive: sendV3WechatProactive,
        postInboxDurable: postInboxMessageDurable,
      })
    },
    (job, delivery) => this.injectCronOriginSession(job, delivery),
  )
}

type TaskBridgeHost = Pick<GatewayLifecycleHost,
  'cron'
  | 'log'
>

export function bindScheduledTaskBridge(this: TaskBridgeHost): void {
  // EventBus: bridge CCB CronCreate/CronDelete to gateway CronScheduler
  eventBus.on('task.created', (ev) => {
    if (!this.cron || ev.source !== 'cron-bridge') return
    if (isHiddenSystemAgentId(ev.agentId)) {
      this.log.warn('eventBus task.created hidden system agent rejected', {
        taskId: ev.taskId,
        agentId: ev.agentId,
      })
      return
    }
    // Use taskId directly — sessionManager already generates unique ccb-xxx IDs
    this.cron
      .addJob({
        id: ev.taskId,
        schedule: ev.schedule || '* * * * *',
        agent: ev.agentId,
        prompt: ev.prompt,
        deliver: 'webchat',
        enabled: true,
        oneshot: ev.oneshot ?? true,
        label: deriveDefaultCronLabel(ev.prompt),
        // Same creation stamp as the /api/cron path — every user-facing cron
        // entry point must set createdAt so catch-up can't backfire pre-creation.
        createdAt: Date.now(),
      })
      .then(() => this.log.info('eventBus task.created → gateway job', { taskId: ev.taskId }))
      .catch((err) => this.log.warn('eventBus task.created failed', { taskId: ev.taskId }, err))
  })
  eventBus.on('task.deleted', (ev) => {
    if (!this.cron) return
    this.cron
      .removeJob(ev.taskId)
      .then((ok) =>
        this.log.info('eventBus task.deleted', {
          taskId: ev.taskId,
          result: ok ? 'removed' : 'not found',
        }),
      )
      .catch((err) => this.log.warn('eventBus task.deleted failed', { taskId: ev.taskId }, err))
  })
}

type PatrolDeliveryHost = Pick<GatewayLifecycleHost,
  '_getAgentsConfig'
  | '_runTaskboardDelegate'
  | 'deps'
  | 'log'
>

// Called inside the taskboard enable gate only. In contrast to cron, each patrol
// re-reads the channel settings and the current model at delivery/preflight.
export function patrolDelivery(this: PatrolDeliveryHost): TaskboardNotifierOptions {
  return {
    getDb: () => getTaskboardDb(),
    log: (msg, extra) => this.log.warn(msg, extra),
    transport: {
      sendWechat: async ({ text, outboundId }) => {
        const cfg = readV3WechatProactiveConfig()
        if (!cfg) return { kind: 'fallback' as const, marked: false }
        return sendV3WechatProactive({ config: cfg, text, outboundId })
      },
      postInbox: async ({ title, bodyMd, deliveryKey }) => {
        try {
          return await postInboxMessageDurable({ title, bodyMd, deliveryKey })
        } catch (err) {
          this.log.warn('taskboard inbox durable failed', {
            deliveryKey,
            err: String(err),
          })
          return false
        }
      },
      createInboxMessage: async (args) => {
        try {
          return await postInboxAlertDurable(args)
        } catch (err) {
          this.log.warn('taskboard inbox-alert durable failed', {
            deliveryKey: args.deliveryKey,
            err: String(err),
          })
          return false
        }
      },
    },
  }
}

export function patrolExecution(this: PatrolDeliveryHost): Pick<PatrolEngineOptions,
  'preflightStages' | 'getDb' | 'delegate' | 'log'> {
  return {
    preflightStages: (stages) => createTaskboardPreflight({ getAgentsConfig: () => this._getAgentsConfig(), defaultModel: this.deps.config.defaults.model })(stages),
    getDb: () => getTaskboardDb(),
    delegate: (input) => this._runTaskboardDelegate(input),
    log: (msg, extra) => this.log.info(msg, extra),
  }
}

/** Use the very same per-gateway office for scheduled delegates and
 * patrol ordering. The office can be absent (for example on a personal CLI). */
export function bindCronOffice(this: GatewayLifecycleHost, scheduler: CronScheduler): ReturnType<typeof assistantOfficeScheduling> {
  const { office: officeBinding, rankReady } = assistantOfficeScheduling(this)
  if (officeBinding) scheduler.setAssistantOffice({ ...officeBinding, run: input => this._runDelegateTask(input) })
  return { office: officeBinding, rankReady }
}
