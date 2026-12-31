import { preheatRequiresRoute } from './contracts/enginePreheat.js'
import { gatewayBridgeIp, dispatchSweepPeriod, isEngineLocalTurnExempt } from './gatewayRuntimeSettings.js'
import { startLogTimingReporter } from '@openclaude/protocol/nodeLogTiming'
/**
 * Gateway lifecycle: start-up, shutdown, boot auto-resume, turn-dispatch inbox recovery, notifier and scheduler ticks
 *
 * Moved verbatim out of Gateway (server.ts) — FINDINGS §7.6, OCV5-493. The class
 * keeps one-line forwarders that call these with the instance as `this`, so behaviour, closures and
 * `this.x` reads/writes are unchanged. GatewayLifecycleHost lists exactly the Gateway members this code
 * touches (typed from the class itself).
 */
import { wsPayloadBytes } from './contracts/wsPayload.js'
import { createGatewayListener } from './transport/gatewayListener.js'
import { join, resolve } from 'node:path'
import type { ChannelContext } from '@openclaude/plugin-sdk'
import type { OutboundMessage } from '@openclaude/protocol'
import { resolveGatewayListen } from './gatewayBind.js'
import { type AgentDef, paths, healConfigModelPointers, readAgentsConfig, readConfig, turnDispatchInboxStats } from '@openclaude/storage'
import { isHiddenSystemAgentId } from '@openclaude/protocol'
import { WebSocketServer } from 'ws'
import { isTaskboardEnabled } from './taskboard/feature.js'
import { wsPayloadSettings } from './settings/sessionPolicy.js'
import { eventBus } from './eventBus.js'
import { buildSessionCrashNotice } from './contracts/sessionCrashNotice.js'
import { outboundRingSizeBytes } from './metrics.js'
import { WebhookRouter } from './webhooks.js'
import type { LocalCatalogView, ModelCatalogClient } from './modelCatalogClient.js'
import { localExecutionRejectCode } from './contracts/executionRejection.js'
import { PENDING_PERMISSION_SWEEP_MS } from './gatewayTypes.js'
import type { GatewayHostPort as Gateway } from './contracts/gatewayHostPort.js'

// Only the application's private/protected fields prevent structural
// assignability. This projection is an identity (not a proxy): callbacks,
// receiver checks, and the original promises must all see the same owner.
type PrivateHost =
  | GatewayLifecycleHost
  | import('./turnHost.js').TurnHandlerHost
  | import('./turnHost.js').DecisionOwner
  | import('./turnHost.js').SkillWorkOwner
  | import('./delegateRuntime.js').DelegateRuntimeHost
  | import('./delegateGatewayWork.js').DelegationOwner
  | import('./agentHandlers.js').AgentHandlersHost
  | import('./channelHandlers.js').ChannelHandlersHost
  | import('./cronTaskWebhook.js').CronTaskWebhookHost
  | import('./gatewayHttp.js').GatewayHttpHost
  | import('./httpMiscHandlers.js').HttpMiscHandlersHost
  | import('./wsConnection.js').WsConnectionHost

export function gatewayHostView<T extends PrivateHost>(owner: import('./gatewayApplication.js').Gateway): T {
  return owner as unknown as T
}

export interface GatewayLifecycleHost {
  readonly autoDream: Pick<Gateway['autoDream'], 'wakeDueProjects'>
  readonly turnLifecycle: ReturnType<typeof import('./turnHost.js').bindTurnLifecycle>
  readonly delegatedWork: Pick<ReturnType<typeof import('./delegateGatewayWork.js').bindDelegatedWork>, 'recoverAtBoot'>
  startScheduling(config: Gateway['deps']['config']): ReturnType<typeof import('./cronTaskWebhook.js').startGatewayScheduling>
  readonly _localExecution: Gateway['_localExecution']
  readonly catalogUpdates: Pick<ModelCatalogClient, 'configured' | 'onCatalogUpdated' | 'getView'>
  readonly boardAutomation: ReturnType<typeof import('./taskboard/hostBindings.js').bindBoardAutomation>
  readonly uploadMaintenance: typeof import('./gatewayUploadLifecycle.js').gatewayUploadMaintenance
  _activeSendToAgentCallbacks: Gateway['_activeSendToAgentCallbacks']
  _agentsConfigCache: Gateway['_agentsConfigCache']
  _agentsConfigMtime: Gateway['_agentsConfigMtime']
  _armNotifyRetryScheduler: Gateway['_armNotifyRetryScheduler']
  _containerPreview: Gateway['_containerPreview']
  _delegateJobs: Gateway['_delegateJobs']
  _deliverInterruptedSendToAgentIntent: Gateway['_deliverInterruptedSendToAgentIntent']
  _doShutdown: Gateway['_doShutdown']
  _drainFlagOffCronOriginNotifies: Gateway['_drainFlagOffCronOriginNotifies']
  _durableTurnDispatchReady: Gateway['_durableTurnDispatchReady']
  _engineNotifier: Gateway['_engineNotifier']
  _ensureDelegateInflightSurface: Gateway['_ensureDelegateInflightSurface']
  _ensureDelegateJobStore: Gateway['_ensureDelegateJobStore']
  _ensureDurableSendToAgentCallback: Gateway['_ensureDurableSendToAgentCallback']
  _getAgentsConfig: Gateway['_getAgentsConfig']
  _getCachedTasks: Gateway['_getCachedTasks']
  _invalidateTaskCache: Gateway['_invalidateTaskCache']
  _kickV3RetryDrainer: Gateway['_kickV3RetryDrainer']
  _notifyRetryTimer: Gateway['_notifyRetryTimer']
  _oauthRefreshTimer: Gateway['_oauthRefreshTimer']
  _outboundRing: Gateway['_outboundRing']
  _pendingPermissionSweepTimer: Gateway['_pendingPermissionSweepTimer']
  _persistAndCloseDelegateJobs: Gateway['_persistAndCloseDelegateJobs']
  _promptQueueCoordinator: Gateway['_promptQueueCoordinator']
  _reapCrashedSessionPendingPermissions: Gateway['_reapCrashedSessionPendingPermissions']
  _recoverTurnDispatchInbox: Gateway['_recoverTurnDispatchInbox']
  _remoteSwarmRuntime: Gateway['_remoteSwarmRuntime']
  _retryDelegateNotifies: Gateway['_retryDelegateNotifies']
  _runLog: Gateway['_runLog']
  _runDelegateTask: Gateway['_runDelegateTask']
  _runTaskboardDelegate: Gateway['_runTaskboardDelegate']
  _runTurnDispatchRecoverySweep: Gateway['_runTurnDispatchRecoverySweep']
  _shutdownPromise: Gateway['_shutdownPromise']
  _shuttingDown: Gateway['_shuttingDown']
  _runtimeConfigClient: Gateway['_runtimeConfigClient']
  _runtimeRecycleDrainCoordinator: Gateway['_runtimeRecycleDrainCoordinator']
  _skillShadowReporter: Gateway['_skillShadowReporter']
  _startTurnDispatchRecoveryLoop: Gateway['_startTurnDispatchRecoveryLoop']
  _stopEviction: Gateway['_stopEviction']
  _stopV3RetryDrainer: Gateway['_stopV3RetryDrainer']
  _sweepStalePendingPermissions: Gateway['_sweepStalePendingPermissions']
  _taskSchedulerTimer: Gateway['_taskSchedulerTimer']
  _taskStore: Gateway['_taskStore']
  _taskboardPatrol: Gateway['_taskboardPatrol']
  _taskboardTickTimer: Gateway['_taskboardTickTimer']
  _tickScheduledTasks: Gateway['_tickScheduledTasks']
  _toolFailureReporter: Gateway['_toolFailureReporter']
  _triggerTask: Gateway['_triggerTask']
  _turnDispatchQueue: Gateway['_turnDispatchQueue']
  _turnDispatchRecoveryInFlight: Gateway['_turnDispatchRecoveryInFlight']
  _turnDispatchRecoveryTimer: Gateway['_turnDispatchRecoveryTimer']
  _wsKeepaliveTimer: Gateway['_wsKeepaliveTimer']
  bootAutoResume: Gateway['bootAutoResume']
  channels: Gateway['channels']
  checkHttpAuth: Gateway['checkHttpAuth']
  clientsByPeer: Gateway['clientsByPeer']
  cron: Gateway['cron']
  cronProjectPorts: Gateway['cronProjectPorts']
  deliver: Gateway['deliver']
  deps: Gateway['deps']
  dispatchInbound: Gateway['dispatchInbound']
  handleHttp: Gateway['handleHttp']
  handleWsConnection: Gateway['handleWsConnection']
  httpServer: Gateway['httpServer']
  injectCronOriginFromTerminal: Gateway['injectCronOriginFromTerminal']
  injectCronOriginSession: Gateway['injectCronOriginSession']
  injectSendToAgentCallback: Gateway['injectSendToAgentCallback']
  lastActiveChannel: Gateway['lastActiveChannel']
  liveBrowser: Gateway['liveBrowser']
  log: Gateway['log']
  rateLimiter: Gateway['rateLimiter']
  refreshClaudeOAuthIfNeeded: Gateway['refreshClaudeOAuthIfNeeded']
  router: Gateway['router']
  sessions: Gateway['sessions']
  shutdown: Gateway['shutdown']
  webhookRouter: Gateway['webhookRouter']
  wss: Gateway['wss']
}

const logTimingStops = new WeakMap<object, () => void>()
const catalogHealStops = new WeakMap<object, () => void>()

export type GatewayConfigHealTarget = Pick<
  GatewayLifecycleHost,
  '_agentsConfigCache' | '_agentsConfigMtime' | 'deps' | 'log' | 'router' | 'sessions'
>

/**
 * Run `healConfigModelPointers` and immediately publish any healed `openclaude.json`
 * and `agents.yaml` into the live Gateway, Router, SessionManager, and Cron config ref
 * so subsequent turns route using the healed default model without requiring a restart.
 */
export async function applyConfigPointerSelfHealToGateway(
  host: GatewayConfigHealTarget,
  catalog: LocalCatalogView,
  opts?: {
    isStopped?: () => boolean
    configPath?: string
    agentsYamlPath?: string
    collaborationConfigPath?: string
    readFreshConfig?: () => Promise<Gateway['deps']['config'] | null>
    readFreshAgents?: () => Promise<Gateway['deps']['agentsConfig'] | null>
  },
) {
  const report = await healConfigModelPointers({
    catalog,
    ...(opts?.configPath ? { configPath: opts.configPath } : {}),
    ...(opts?.agentsYamlPath ? { agentsYamlPath: opts.agentsYamlPath } : {}),
    ...(opts?.collaborationConfigPath
      ? { collaborationConfigPath: opts.collaborationConfigPath }
      : {}),
    log: (event, fields) => host.log.info(event, fields),
  }).catch((err) => {
    host.log.warn('config pointer self-heal failed', { error: String(err) })
    return null
  })
  if (!report || opts?.isStopped?.()) return report
  if (report.changedFiles.includes('openclaude.json')) {
    const freshConfig = await (opts?.readFreshConfig ? opts.readFreshConfig() : readConfig()).catch(
      () => null,
    )
    if (freshConfig && !opts?.isStopped?.()) {
      if (freshConfig.provider === undefined) delete host.deps.config.provider
      Object.assign(host.deps.config, freshConfig)
      host.sessions.updateConfig(host.deps.config)
    }
  }
  if (report.changedFiles.includes('agents.yaml')) {
    const freshAgents = await (
      opts?.readFreshAgents ? opts.readFreshAgents() : readAgentsConfig()
    ).catch(() => null)
    if (freshAgents && !opts?.isStopped?.()) {
      host.deps.agentsConfig = freshAgents
      host._agentsConfigCache = null
      host._agentsConfigMtime = 0
      host.router.reload(freshAgents)
    }
  }
  return report
}

export async function start(this: GatewayLifecycleHost): Promise<void> {
  const { config } = this.deps

  // Phase 0.2: replay any server-authored messages queued to the outbox
  // while the previous gateway instance was unable to reach SQLite (disk
  // full, crash mid-write, etc.). Runs before the WS endpoint opens so
  // catch-up writes precede live traffic. Failures here must not block
  // startup — we'd rather serve with a retryable queue than refuse boot.
  try {
    const { replayMsgOutbox } = await import('@openclaude/storage')
    const summary = await replayMsgOutbox()
    if (summary.processed > 0) {
      this.log.info('msg-outbox replay', summary)
    }
  } catch (err) {
    this.log.error('msg-outbox replay failed (continuing startup)', undefined, err as Error)
  }

  try {
    const summary = await this.delegatedWork.recoverAtBoot()
    if (summary.recovered > 0 || summary.retained > 0 || summary.malformed > 0) {
      this.log.info('send_to_agent intent recovery', summary)
    }
  } catch (err) {
    this.log.error(
      'send_to_agent intent recovery failed (continuing startup)',
      undefined,
      err as Error,
    )
  }

  // Start the initial conditional GET before the asynchronous recovery
  // barrier. Starting it right before the first synchronous SQLite retention
  // pass can starve its timeout even on a healthy master. Still non-blocking.
  // OCV5-1155 Wave 3: Non-blocking L2 runtime config client startup (container/standalone mode).
  if (!this.deps.commercial) {
    try {
      this._runtimeConfigClient.start()
    } catch (err) {
      this.log.warn('runtime config client start failed', undefined, err)
    }
  }
  // Gate new ingress on the initial durable-inbox recovery, not observer startup.
  await this.turnLifecycle.connect()

  // OCV5-825: Non-blocking background `.tmp-*` orphan cleanup using fs/promises
  // so directory walks never block `httpServer.listen()` or event-loop readiness.
  this.uploadMaintenance.start({
    uploadsDir: paths.uploadsDir,
    includePerUserVolumes: Boolean(this.deps.commercial?.isUserVolumeMediaPath),
    shouldAbort: () => this._shuttingDown,
    logger: () => this.log,
  })

  this.httpServer = createGatewayListener((req, res) => this.handleHttp(req, res))
  // V3 2H: 改用 noServer + 手动 upgrade dispatch,以便商业化模块的 /ws/user-chat-bridge
  // 与 /ws/agent 路径在 gateway 自身的 /ws 之前优先匹配。原 `path: '/ws'` 模式下
  // ws lib 会对所有非 /ws 请求 socket.destroy(),把商业化路径吃掉。
  // OCV5-825: 现代客户端均走 HTTP `/api/uploads` + `/api/media/*` 引用,收紧 WS 单帧上限
  // 从 448 MiB 至安全默认 16 MiB (支持 OC_WS_MAX_PAYLOAD_BYTES 紧急回退),拆除单帧堆 OOM 炸弹。
  const wsMaxPayload = wsPayloadBytes(wsPayloadSettings())
  this.wss = new WebSocketServer({ noServer: true, maxPayload: wsMaxPayload })
  this.wss.on('error', (err) => {
    this.log.error('wss.server_error', undefined, err)
  })
  this.liveBrowser.setUpgradeAuthCheck((req) => this.checkHttpAuth(req))
  this.liveBrowser.setCommercialMasterMode(Boolean(this.deps.commercial))
  this.httpServer.on('upgrade', (req, socket, head) => {
    // 1) 商业化模块优先(/ws/user-chat-bridge / /ws/agent / 未来私有路径)
    try {
      if (this.deps.commercial?.handleWsUpgrade(req, socket, head)) return
    } catch (err) {
      this.log.error('commercial.handleWsUpgrade threw', undefined, err)
      try {
        socket.destroy()
      } catch {}
      return
    }
    // 2) V5 container-only Chromium preview. The handler itself requires a
    // signed master assertion + exact trusted bridge IP before accepting.
    try {
      if (this._containerPreview.handleUpgrade(req, socket, head)) return
    } catch (err) {
      this.log.error('containerPreview.handleUpgrade threw', undefined, err)
      try {
        socket.destroy()
      } catch {}
      return
    }
    // 2.5) Live cloud browser CDP stream (/ws/live-browser) — container/standalone only.
    // Commercial master always claims /ws/live-browser in step 1 above.
    if (!this.deps.commercial) {
      try {
        if (this.liveBrowser.handleUpgrade(req, socket, head)) return
      } catch (err) {
        this.log.error('liveBrowser.handleUpgrade threw', undefined, err)
        try {
          socket.destroy()
        } catch {}
        return
      }
    }
    // 3) gateway 自身 /ws(浏览器 ↔ gateway 的 ChannelAdapter 协议)
    const url = req.url ?? '/'
    // 只接受 exact `/ws` 或 `/ws?…` 路径,剩余的 4xx + close
    const path = (() => {
      try {
        return new URL(url, 'http://x').pathname
      } catch {
        return url
      }
    })()
    if (path === '/ws') {
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req))
      return
    }
    // 4) 不认识的 ws path:401 + close(对齐 ws lib 默认对未匹配路径的处理)
    try {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
    } catch {}
  })

  // WS keepalive: ping every 25s, terminate if no pong in 35s
  this._wsKeepaliveTimer = setInterval(() => {
    for (const ws of this.wss.clients) {
      if ((ws as any)._isAlive === false) {
        ws.terminate()
        continue
      }
      ;(ws as any)._isAlive = false
      ws.ping()
    }
  }, 25_000)

  this.wss.on('connection', (ws, req) => this.handleWsConnection(ws, req))

  // 启动渠道
  for (const factory of this.deps.channelFactories ?? []) {
    const adapter = factory({ config })
    const ctx: ChannelContext = {
      dispatch: (frame) => this.dispatchInbound(frame, adapter),
      log: {
        // Channel name last so adapter-supplied meta.channel can't spoof it.
        info: (m, meta) => this.log.info(m, { ...(meta ?? {}), channel: adapter.name }),
        error: (m, meta) => this.log.error(m, { ...(meta ?? {}), channel: adapter.name }),
      },
      config: (config.channels as any)[adapter.name] ?? {},
      // Reset session keyed by (channel, peer). Used by channel /new handlers.
      // Destroys every session the router could route this (channel, peer) to.
      resetSession: async (channel, peerId, peerKind) => {
        const safePeer = peerId.replace(/[^a-zA-Z0-9_-]/g, '_')
        // biome-ignore lint/style/noUnusedTemplateLiteral: moved verbatim from server.ts (OCV5-493); behaviour-neutral split keeps the original literal
        const prefix = `agent:`
        const suffix = `:${channel}:${peerKind}:${safePeer}`
        const keys: string[] = []
        for (const s of this.sessions.list()) {
          if (s.sessionKey.startsWith(prefix) && s.sessionKey.endsWith(suffix)) {
            keys.push(s.sessionKey)
          }
        }
        for (const k of keys) {
          try {
            await this.sessions.destroySession(k)
          } catch {}
          this._outboundRing.clear(k)
        }
        // Refresh size_bytes gauge — without this, a Prometheus scrape
        // after a wipe still reports the pre-clear bytes until the next
        // store/peek path runs.
        outboundRingSizeBytes.value = this._outboundRing.totalBytes()
      },
    }
    try {
      await adapter.init(ctx)
      this.channels.set(adapter.name, adapter)
      this.log.info('channel ready', { channel: adapter.name })
    } catch (err) {
      this.log.error('channel failed to init', { channel: adapter.name }, err)
    }
  }

  this._stopEviction = this.sessions.startEvictionLoop()
  process.once('SIGINT', () => {
    this.shutdown().catch((err) => this.log.error('shutdown error (SIGINT)', undefined, err))
  })
  process.once('SIGTERM', () => {
    this.shutdown().catch((err) => this.log.error('shutdown error (SIGTERM)', undefined, err))
  })

  // Start cron scheduler for reflection jobs (L3)
  const scheduling = this.startScheduling(config)
  const { office: officeBinding, rankReady } = scheduling
  this.turnLifecycle.observe()

  // Start rate limiter cleanup
  this.rateLimiter.startCleanup()

  scheduling.bindTaskBridge()

  // Start webhook router
  this.webhookRouter = new WebhookRouter()
  await this.webhookRouter.load()
  this.log.info('webhooks loaded', { count: this.webhookRouter.list().length })

  // EventBus: route webhook.received → agent execution + delivery
  eventBus.on('webhook.received', (ev) => {
    const { webhookId, agentId, payload } = ev
    if (isHiddenSystemAgentId(agentId)) {
      this.log.warn('webhook hidden system agent rejected', { agentId, webhookId })
      return
    }
    const { resolvedPrompt, deliver: payloadDeliver } = (payload as any) ?? {}
    ;(async () => {
      try {
        const cfg = await this._getAgentsConfig()
        const agent = cfg.agents.find((a) => a.id === agentId)
        if (!agent) {
          this.log.warn('webhook agent not found', { agentId, webhookId })
          await this.webhookRouter?.recordExecutionResult(
            webhookId,
            'error',
            `agent not found: ${agentId}`,
          )
          return
        }
        const sessionKey = `agent:${agentId}:webhook:${webhookId}:${Date.now()}`
        // 合成首帧路由字段补齐(同 cron):webhook 触发的会话首帧绕过 master bridge
        // 计费编排,落 codex 会被 CODEX_BILLING_GUARD 拒 → 解析为非 codex 执行模型。
        const _whRoute = this._localExecution.resolveSyntheticTurnModel(agent, this.deps.config.defaults.model)
        // 模型权威 §3(无 envelope 的本地路径):flag 开 → 判定源换成 master catalog 投影
        // (归一 / 可用性 / engine 全取投影;拉不到 → 抛 → 本次 webhook 执行失败并记日志,
        // 不回落 baked)。flag 未开 → undefined,沿用上面的 baked 合成降级,零变化。
        const _whExec = await this._localExecution.resolveLocalExecutionIfEnforced({
          agent,
          kind: 'synthetic',
          model: _whRoute?.model,
          defaultModel: this.deps.config.defaults.model,
        })
        const _whModel = _whExec?.canonicalModel ?? _whRoute?.model
        const session = await this.sessions.getOrCreate({
          sessionKey,
          agent,
          ...(_whModel ? { model: _whModel } : {}),
          ...this._localExecution.localExecutionOverride(_whExec),
          channel: 'webhook',
          peerId: webhookId,
          title: `[webhook] ${webhookId}`,
        })
        // MAJOR-2 透明化:降级不静默 —— effective_model 落 runLog(doctor 面可见)。
        const _whRun = this._runLog.start({
          agentId,
          sessionKey,
          taskType: 'webhook',
          ...(_whRoute ? { effectiveModel: _whRoute.model } : {}),
        })
        let output = ''
        let _whError = ''
        try {
          await this.sessions.submit(
            session,
            resolvedPrompt,
            (e) => {
              if (e.kind === 'block' && e.block.kind === 'text') output += (e.block as any).text
              if (e.kind === 'error') _whError = e.error
            },
            undefined,
            _whModel,
          )
          this._runLog.complete(_whRun, {
            status: _whError ? 'failed' : 'completed',
            error: _whError || undefined,
          })
        } catch (err: any) {
          _whError = _whError || String(err)
          this._runLog.complete(_whRun, { status: 'failed', error: _whError })
        }
        await this.webhookRouter?.recordExecutionResult(
          webhookId,
          _whError ? 'error' : 'ok',
          _whError || undefined,
        )
        // Deliver to last active webchat unless webhook.deliver === 'local'
        const deliverTarget =
          payloadDeliver ?? this.webhookRouter?.get(webhookId)?.deliver ?? 'webchat'
        if (deliverTarget !== 'local' && output.trim()) {
          const lastActive = this.lastActiveChannel.get(agentId) || this.lastActiveChannel.get('main')
          if (lastActive) {
            // Route through deliver() so the server-assigned ts gets stamped —
            // otherwise the web client's stale-final guard has nothing to compare
            // against and every webhook-delivered isFinal bypasses the guard.
            this.deliver({
              type: 'outbound.message' as const,
              sessionKey: lastActive.sessionKey,
              channel: 'webchat' as const,
              peer: { id: lastActive.peerId, kind: 'dm' as const },
              blocks: [
                { kind: 'text' as const, text: `🔔 **Webhook ${webhookId}**\n\n${output.trim()}` },
              ],
              isFinal: true,
              _userId: lastActive.userId,
            } as OutboundMessage)
          }
        }
      } catch (err) {
        this.log.error('webhook execution failed', { webhookId, agentId }, err)
        await this.webhookRouter?.recordExecutionResult(
          webhookId,
          'error',
          (err as Error)?.message ?? String(err),
        )
      }
    })()
  })

  // TaskStore: schedule-triggered tasks run alongside cron (check every 60s)
  this._taskSchedulerTimer = setInterval(() => {
    if (isEngineLocalTurnExempt() && !this._shuttingDown) {
      void this.autoDream.wakeDueProjects(
        async () => (await this._getAgentsConfig()).agents.map(a => a.id).filter(id => !isHiddenSystemAgentId(id)),
        () => !this._shuttingDown,
      ).catch(() => this.log.warn('auto_dream_wake_deferred'))
    }
    this._tickScheduledTasks().catch((err) =>
      this.log.error('task-scheduler tick failed', undefined, err),
    )
  }, 60_000)

  // 商业版容器由 master 注入 OC_TASKBOARD_ENABLED=0(taskboardEnv.ts):不起巡检、不发简报。
  // 只关后台自动化,/api/board/* 仍在(project-context / MCP 复用)。
  if (isTaskboardEnabled()) {
    const { PatrolEngine, TaskboardNotifier, setPatrolExecutionHandler } = this.boardAutomation
    // Taskboard 统一巡检 tick:一个 60s 定时器扫全部 stage,不按 stage 建 cron job。
    // 通知复用 onDeliver 瀑布(微信接管则不再推站内信);熔断 warning 走 createInboxMessage。
    const taskboardNotify = new TaskboardNotifier(scheduling.patrolDelivery())
    this._taskboardPatrol = new PatrolEngine({
      rankReady,
      ...scheduling.patrolExecution(),
      notify: taskboardNotify,
      onAlert: (alert) => {
        this.log.warn('taskboard guardrail', {
          kind: alert.kind,
          outboundId: alert.outboundId,
          message: alert.message,
          stageId: alert.stageId,
          ticketId: alert.ticketId,
        })
        void taskboardNotify.onGuardrailAlert(alert)
      },
    })
    setPatrolExecutionHandler((job) => {
      void this._taskboardPatrol
        ?.executeJob(job)
        .catch((err) => this.log.error('taskboard patrol job failed', undefined, err))
    })
    this._taskboardTickTimer = setInterval(() => {
      officeBinding?.react()
      this._taskboardPatrol
        ?.tick()
        .catch((err) => this.log.error('taskboard tick failed', undefined, err))
    }, 60_000)
    this._taskboardTickTimer.unref()
  } else {
    this.log.info('taskboard automation disabled (OC_TASKBOARD_ENABLED=0)')
  }

  // Invalidate task cache when tasks are created or deleted
  eventBus.on('task.created', () => this._invalidateTaskCache())
  eventBus.on('task.deleted', () => this._invalidateTaskCache())

  // EventBus: webhook.received can also trigger webhook-type tasks
  eventBus.on('webhook.received', (ev) => {
    this._getCachedTasks()
      .then((tasks) => {
        for (const t of tasks) {
          if (t.trigger === 'webhook' && t.webhookId === ev.webhookId && t.status !== 'disabled') {
            this._triggerTask(t.id).catch(() => {})
          }
        }
      })
      .catch(() => {})
  })

  // EventBus: catch-all listener for event-triggered tasks (uses cached task list)
  eventBus.on('*', (ev) => {
    this._getCachedTasks()
      .then((tasks) => {
        for (const t of tasks) {
          if (t.trigger === 'event' && t.eventType === ev.type && t.status !== 'disabled') {
            this._triggerTask(t.id).catch(() => {})
          }
        }
      })
      .catch(() => {})
  })

  // Handle subprocess crashes: push a system message to the client so they know
  // the session will auto-recover on the next message they send
  eventBus.on('session.crashed', (ev) => {
    // Route through deliver() so the ts-stamp path is the single source of truth
    // for stale-final ordering. Preserves original semantics (no-op if no
    // clients are connected — deliver() bails early on empty peer set).
    this.deliver(buildSessionCrashNotice(ev))
    this.log.info('pushed crash notification', { peerId: ev.peerId })

    // Ordinary pending permissions die with the subprocess. Detached
    // ask_user cards do not — see `_reapCrashedSessionPendingPermissions`.
    this._reapCrashedSessionPendingPermissions(ev.sessionKey)
  })

  // Periodic OAuth token refresh (every 10 min). Running subprocesses keep
  // the old token until restarted; 401 detection in sessionManager handles
  // the restart + retry when the old token expires mid-conversation.
  this._oauthRefreshTimer = setInterval(
    () => this.refreshClaudeOAuthIfNeeded().catch(() => {}),
    10 * 60_000,
  )
  // Periodic pending-permission janitor: TTL-based auto-deny + orphan cleanup.
  this._pendingPermissionSweepTimer = setInterval(() => {
    try {
      this._sweepStalePendingPermissions()
    } catch (err) {
      this.log.warn('pending permission sweep failed', undefined, err)
    }
  }, PENDING_PERMISSION_SWEEP_MS)
  // Check immediately on boot
  this.refreshClaudeOAuthIfNeeded().catch(() => {})

  // Converge orphan live streams BEFORE listen: clients that connect the
  // instant the port opens would otherwise page the stale live snapshot and
  // replay frames whose authoritative tape already finalized. One idempotent
  // UPDATE; failure is logged and must not block startup.
  try {
    const { convergeFinalizedTapeLiveStreams } = await import('@openclaude/storage')
    const { converged } = await convergeFinalizedTapeLiveStreams()
    if (converged > 0) {
      this.log.info('converged finalized live streams to tape', { converged })
    }
  } catch (err) {
    this.log.warn('live stream convergence failed', undefined, err)
  }

  const listenOpts = resolveGatewayListen(config.gateway.bind, config.gateway.port)
  await new Promise<void>((res) => {
    if (listenOpts.exclusive) {
      this.httpServer.listen(
        { port: listenOpts.port, host: listenOpts.host, exclusive: true },
        () => res(),
      )
    } else {
      this.httpServer.listen(listenOpts.port, listenOpts.host, () => res())
    }
  })
  if (!logTimingStops.has(this)) logTimingStops.set(this, startLogTimingReporter(this.log))
  this.log.info('server started', { bind: listenOpts.host, port: listenOpts.port })
  if (gatewayBridgeIp()) {
    this.log.info('container_boot_timing', { stage: 'gateway_listening', processUptimeMs: process.uptime() * 1000 })
  }

  // Auto-resume: proactively continue interrupted webchat sessions after gateway restart
  this.bootAutoResume().catch((err) => this.log.error('auto-resume boot failed', undefined, err))

  // OCV5-883: Idempotent startup & catalog-refresh model pointer self-heal (fail-open, single-flight).
  const catalogClient = this.catalogUpdates
  if (catalogClient.configured) {
    let healRunning = false
    let pendingView: LocalCatalogView | null = null
    let stopped = false
    const schedulePointerHeal = (view: LocalCatalogView): void => {
      if (stopped) return
      pendingView = view
      if (healRunning) return
      healRunning = true
      void (async () => {
        try {
          while (!stopped && pendingView) {
            const nextView = pendingView
            pendingView = null
            const report = await applyConfigPointerSelfHealToGateway(this, nextView, {
              isStopped: () => stopped,
            })
            void report
          }
        } finally {
          healRunning = false
        }
      })()
    }
    const unsub = catalogClient.onCatalogUpdated((view) => schedulePointerHeal(view))
    catalogHealStops.set(this, () => {
      stopped = true
      pendingView = null
      unsub()
    })
    void catalogClient.getView().then((view) => schedulePointerHeal(view)).catch(() => {})
  }
}

export async function _doShutdown(this: GatewayLifecycleHost, exit: boolean): Promise<void> {
  catalogHealStops.get(this)?.()
  catalogHealStops.delete(this)
  logTimingStops.get(this)?.()
  logTimingStops.delete(this)
  this.log.info('shutting down')

  // ── Stage 0: start settling remote engine runs while the container's stop
  // grace still has room (sessions are only drained at Stage 4). ──
  this.sessions.beginPlannedShutdown()
  if (this._remoteSwarmRuntime) {
    await this._remoteSwarmRuntime.shutdownAll().catch(() => {})
    this._remoteSwarmRuntime = null
  }

  // ── Stage 1: stop accepting new traffic ──
  // `httpServer.close()` stops accepting new HTTP connections but lets
  // in-flight requests finish. WS upgrade happens via the HTTP server so
  // new WS connections are also refused. Existing handlers additionally
  // check `_shuttingDown` to short-circuit.
  // We capture the close-completion Promise here and await it in Stage 5
  // so the full close lifecycle is awaited before exit.
  let httpCloseDone: Promise<void> = Promise.resolve()
  if (this.httpServer) {
    httpCloseDone = new Promise<void>((resolveClose) => {
      try {
        this.httpServer.close((err) => {
          if (err) this.log.warn('httpServer.close error', undefined, err)
          resolveClose()
        })
      } catch (err) {
        this.log.warn('httpServer.close threw', undefined, err)
        resolveClose()
      }
    })
  }

  // ── Stage 2: stop all background timers ──
  try {
    this._stopEviction?.()
  } catch {}
  this._stopEviction = null
  try {
    await this._persistAndCloseDelegateJobs()
  } catch (err) {
    this.log.error(
      'delegate job snapshot persist failed; keeping in-memory jobs',
      undefined,
      err as Error,
    )
  }
  this._skillShadowReporter?.stop()
  this._skillShadowReporter = null
  if (this._wsKeepaliveTimer !== null) {
    clearInterval(this._wsKeepaliveTimer)
    this._wsKeepaliveTimer = null
  }
  if (this._taskSchedulerTimer !== null) {
    clearInterval(this._taskSchedulerTimer)
    this._taskSchedulerTimer = null
  }
  try {
    this._runtimeConfigClient.stop()
  } catch {
    /* best-effort shutdown: runtimeConfigClient stops timers idempotently */
  }
  this.uploadMaintenance.stop()
  if (this._taskboardTickTimer !== null) {
    clearInterval(this._taskboardTickTimer)
    this._taskboardTickTimer = null
  }
  this.boardAutomation.stop()
  this._taskboardPatrol = null
  if (this._oauthRefreshTimer !== null) {
    clearInterval(this._oauthRefreshTimer)
    this._oauthRefreshTimer = null
  }
  if (this._pendingPermissionSweepTimer !== null) {
    clearInterval(this._pendingPermissionSweepTimer)
    this._pendingPermissionSweepTimer = null
  }
  try {
    this.cron?.stop()
  } catch (err) {
    this.log.warn('cron stop error', undefined, err)
  }
  // v3 master sink retry queue periodic timer ONLY here. The sink
  // singleton itself MUST stay set until after sessions.shutdownAll()
  // drains turn-end / handleExit-flush callbacks (stage 4) — clearing
  // it now would send late partial-flush writes through the legacy
  // local SQLite path that's permanently empty in v3 commercial,
  // recreating the original data-loss bug. Stopping the periodic timer
  // is fine: it's purely additive (drains entries already on disk
  // from prior boot), and `kick()` is idempotent.
  // Codex R2 BLOCK-2.
  try {
    this._stopV3RetryDrainer?.()
  } catch (err) {
    this.log.warn('v3 retry drainer stop error', undefined, err)
  }
  this._stopV3RetryDrainer = null
  // RFC-v5-durable-turn-dispatch §B4 — 停周期 recovery 定时器(纯附加,清干净不留句柄)。
  if (this._turnDispatchRecoveryTimer) {
    clearInterval(this._turnDispatchRecoveryTimer)
    this._turnDispatchRecoveryTimer = null
  }

  // ── Stage 3: drain channel adapters (Telegram etc.) ──
  for (const ch of this.channels.values()) {
    try {
      await ch.shutdown()
    } catch (err) {
      this.log.warn('channel shutdown error', { channel: ch.name }, err)
    }
  }

  // ── Stage 3.5: V3 2H — drain 商业化模块(close redis/pricing/anthropic proxy/ws bridge) ──
  if (this.deps.commercial) {
    try {
      await this.deps.commercial.shutdown()
    } catch (err) {
      this.log.warn('commercial shutdown error', undefined, err)
    }
  }

  // ── Stage 3.75: close isolated preview & live browser CDP sessions ──
  try {
    await this._containerPreview.shutdown()
  } catch (err) {
    this.log.warn('container preview shutdown error', undefined, err)
  }
  try {
    await this.liveBrowser.shutdown()
  } catch (err) {
    this.log.warn('live browser shutdown error', undefined, err)
  }

  // ── Stage 4: drain sessions (kill CCB subprocesses, flush resume map) ──
  const shutdownHandoff =
    isEngineLocalTurnExempt() && this._runtimeRecycleDrainCoordinator?.retiredWithLocalVolumes()
      ? 'verified-local-image'
      : undefined
  try {
    await this.sessions.shutdownAll(shutdownHandoff)
  } catch (err) {
    this.log.warn('sessions shutdownAll error — retrying remaining sessions once', undefined, err)
    await new Promise<void>((resolve) => setTimeout(resolve, 250))
    try {
      await this.sessions.shutdownAll(shutdownHandoff)
    } catch (retryErr) {
      this.log.warn('sessions shutdownAll retry error', undefined, retryErr)
    }
  }
  const resumeFlushStarted = Date.now()
  try {
    await this.sessions.awaitResumeMapFlush()
    this.log.info('shutdown resume flush complete', { elapsedMs: Date.now() - resumeFlushStarted })
  } catch (err) {
    this.log.warn('resume map flush error', undefined, err)
  }
  this._promptQueueCoordinator?.shutdown()
  this._promptQueueCoordinator = null

  // ── Stage 4.25: persist the final tool-call rollup ──
  // Keep the reporter subscribed until every runner has stopped so late
  // tool_result events are included. shutdown() atomically queues+fsyncs the
  // final batch; HTTP delivery may resume from disk on the next boot.
  try {
    await this._toolFailureReporter?.shutdown()
  } catch (err) {
    this.log.warn('tool failure reporter shutdown error', undefined, err)
  }
  this._toolFailureReporter = null

  // ── Stage 4.5: clear v3 master sink singleton ──
  // shutdownAll above internally awaits awaitPendingPersistence(), so
  // every turn-end / handleExit-flush has either landed on master via
  // the sink HTTP POST or has been durably enqueued on disk for
  // retry-on-next-boot. Now safe to disable the write path.
  // Codex R2 BLOCK-2 — kept the kill-switch out of stage 2 and put it
  // here after sessions are fully drained.
  await this.turnLifecycle.release()

  // ── Stage 5: force-close remaining sockets ──
  // WS: terminate remaining clients so `wss.close()` callback fires promptly.
  // HTTP: `closeAllConnections()` destroys active sockets (e.g. SSE streams)
  //       that would otherwise block the Stage 1 `close()` callback.
  if (this.httpServer) {
    try {
      const closeAll = this.httpServer.closeAllConnections
      if (typeof closeAll === 'function') closeAll.call(this.httpServer)
    } catch (err) {
      this.log.warn('closeAllConnections error', undefined, err)
    }
  }
  const wssCloseDone = new Promise<void>((resolveClose) => {
    if (!this.wss) return resolveClose()
    try {
      for (const ws of this.wss.clients) {
        try {
          ws.terminate()
        } catch {}
      }
      this.wss.close((err) => {
        if (err) this.log.warn('wss.close error', undefined, err)
        resolveClose()
      })
    } catch (err) {
      this.log.warn('wss.close threw', undefined, err)
      resolveClose()
    }
  })
  await Promise.allSettled([httpCloseDone, wssCloseDone])
  this.log.info('shutdown complete')
  if (exit) process.exit(0)
}

/**
 * Public, idempotent shutdown. Safe to call from signal handlers, fatal
 * error handlers, or external orchestration. Concurrent calls share the
 * same in-flight shutdown promise.
 *
 * Pass `exit=false` to skip the terminal `process.exit(0)` — the caller
 * is then responsible for exiting (used by emergency exit handlers that
 * want to exit with code 1 after graceful flush).
 */
export function shutdown(this: GatewayLifecycleHost, exit = true): Promise<void> {
  if (this._shutdownPromise) return this._shutdownPromise
  // Set ingress guard FIRST so handlers reject new requests immediately
  this._shuttingDown = true
  this._shutdownPromise = this._doShutdown(exit).catch((err) => {
    try {
      this.log.error('shutdown failed', undefined, err)
    } catch {}
    if (exit) process.exit(1)
  })
  return this._shutdownPromise
}

/** Pre-warm webchat sessions on boot so they respond instantly to the first user message */
export async function bootAutoResume(this: GatewayLifecycleHost): Promise<void> {
  const resumableKeys = this.sessions.getResumableKeys((k) => k.includes(':webchat:'))
  if (resumableKeys.length === 0) return

  for (const sessionKey of resumableKeys) {
    // OCV5-428: yield a macrotask per session. The loop runs right after listen();
    // without this the readiness probe (/healthz + WS upgrade) waited ~29s on a
    // 145-session cold start, holding every queued user message.
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (this.sessions.getByKey(sessionKey)) continue
    if (this.sessions.hasRemoteBoundResume?.(sessionKey)) {
      this.log.info('engine_preheat_skipped', { sessionKey, outcome: 'skipped_remote_lane' })
      continue
    }

    const parts = sessionKey.split(':')
    const agentId = parts[1]
    if (isHiddenSystemAgentId(agentId)) {
      this.log.warn('auto-resume skipped hidden system agent session', { sessionKey })
      continue
    }
    const peerId = parts.slice(4).join(':')

    this.log.info('auto-resume pre-warming', { sessionKey })
    const cfg = await this._getAgentsConfig()
    const agent = cfg.agents.find((a) => a.id === agentId) ?? ({ id: agentId } as AgentDef)
    // 模型权威 §3:预热也不许查 baked 表(engine/model 取投影)。但预热**不是 turn**——
    // 不执行、不计费 → 不套 codex 真值表(见 decideLocalExecution 的 'prewarm' 语义)。
    // 投影拉不到 → **跳过本次预热**(best-effort:预热失败不该炸 boot 循环;真正的 turn
    // 到来时会重新判定)。绝不回落 baked spawn。
    try {
      const preExec = await this._localExecution.resolveLocalExecutionIfEnforced({
        agent,
        kind: 'prewarm',
        defaultModel: this.deps.config.defaults.model,
      })
      // As sessionPreheat: a Codex pre-warm without its route would check the chat's
      // thread against the local rollout store and drop a remote lane's thread id.
      if (preheatRequiresRoute(preExec?.engine)) {
        this.log.info('engine_preheat_skipped', { sessionKey, outcome: 'skipped_route_unknown' })
        continue
      }
      await this.sessions.getOrCreate({
        sessionKey,
        agent,
        ...this._localExecution.localExecutionOverride(preExec),
        channel: 'webchat',
        peerId,
      })
    } catch (err) {
      this.log.warn(
        'auto-resume pre-warm skipped',
        { sessionKey, code: localExecutionRejectCode(err) ?? 'unknown' },
        err as Error,
      )
      continue
    }
    this.lastActiveChannel.set(agentId, {
      channel: 'webchat',
      peerId,
      sessionKey,
      userId: 'default',
      at: Date.now(),
    })
    this.log.info('auto-resume pre-warmed', { sessionKey })
  }
}


/**
 * RFC-v5-durable-turn-dispatch §B4 — 周期 single-flight recovery 重试。
 *
 * boot 首跑只处理"启动瞬间"的 open 行;不可达(recovery_pending)/瞬时写失败留下的
 * 未终局行需要周期重试才能最终收敛(I1 永不静默)。每 60s 一轮:先看是否存在 open 行
 * (无 → 跳过,不空扫),再走单飞 sweep。timer unref 不挡进程退出;shutdown 里清。
 */
export function _startTurnDispatchRecoveryLoop(
  this: GatewayLifecycleHost,
  queue: import('./v3MasterRetryQueue.js').V3MasterRetryQueue,
): void {
  if (this._turnDispatchRecoveryTimer) return
  // e2e 用 OC_TURN_DISPATCH_SWEEP_MS 压缩 tick 周期复现"sweep 撞在飞 turn"场景;
  // 生产不设 → 60s。clamp 防误配(过小空转,过大失去收敛时效)。
  const RETRY_MS = dispatchSweepPeriod()
  this._turnDispatchRecoveryTimer = setInterval(() => {
    void (async () => {
      try {
        if (this._turnDispatchRecoveryInFlight) return
        const stats = await turnDispatchInboxStats()
        if (stats.openJobs === 0) return
        await this._runTurnDispatchRecoverySweep(queue)
      } catch (err) {
        this.log.error('turn dispatch periodic recovery sweep failed', undefined, err as Error)
      }
    })()
  }, RETRY_MS)
  this._turnDispatchRecoveryTimer.unref?.()
}

/**
 * RFC-v5-durable-turn-dispatch §B4/§B5 — recovery 单飞一轮(boot 首跑 + 周期共用)。
 *
 * single-flight 门闩 `_turnDispatchRecoveryInFlight` 防重入(boot 与周期、周期各轮之间)。
 * 成功跑完一轮 → 置 `_durableTurnDispatchReady`(B5:即便 boot 首跑曾失败,某轮周期成功即自愈)。
 * 检查+置位同步发生(await 前),JS 单线程下并发调用第二个必早退,无竞态。
 */
export async function _runTurnDispatchRecoverySweep(
  this: GatewayLifecycleHost,
  queue: import('./v3MasterRetryQueue.js').V3MasterRetryQueue,
): Promise<void> {
  if (this._turnDispatchRecoveryInFlight) return
  this._turnDispatchRecoveryInFlight = true
  try {
    await this._recoverTurnDispatchInbox(queue)
    this._durableTurnDispatchReady = true
  } finally {
    this._turnDispatchRecoveryInFlight = false
  }
}

/** Check schedule-triggered tasks and fire if cron matches */
export async function _tickScheduledTasks(this: GatewayLifecycleHost): Promise<void> {
  const tasks = await this._taskStore.list()
  const now = new Date()
  for (const t of tasks) {
    if (t.trigger !== 'schedule' || !t.schedule || t.status === 'disabled') continue
    // Simple minute-level dedup: skip if ran in this minute
    const minuteKey = Math.floor(now.getTime() / 60_000)
    if (t.lastRunAt && Math.floor(t.lastRunAt / 60_000) === minuteKey) continue
    // Task triggers already supply a wall clock, so no scheduler or timezone fallback is needed.
    try {
      const { matchesCronWallClock } = await import('./contracts/cronSchedule.js')
      if (matchesCronWallClock(t.schedule, now)) {
        this._triggerTask(t.id).catch(() => {})
      }
    } catch {}
  }
}
