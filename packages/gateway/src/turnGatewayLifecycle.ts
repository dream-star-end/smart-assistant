/** Container turn services: own the sink/queue handshake and attach observers to one gateway. */
import type { GatewayLifecycleHost } from './gatewayLifecycle.js'
import { startEventPersistence } from './eventPersist.js'
import { installMemoryControlsPort, startMemoryTurnObserver } from './memoryTurnObserver.js'
import { startMemoryUsageReporter } from './memoryUsageReporter.js'
import { startToolFailureReporter } from './v3ToolFailureReporter.js'
import { startSkillUsageReporter } from './skillUsageReporter.js'
import { startSkillLearningObserver, stopSkillLearningObserver } from './skillLearningObserver.js'
import { maintenanceGrant } from './turnMethodGrant.js'
import { startSkillShadowReporter } from './skillShadowReporter.js'
import {
  buildSyntheticCrashedTapePayload,
  inboxSinkStageFailedByDispatch,
  inboxSinkStagedByDispatch,
  isTurnDispatchLive,
  queryMasterTapeState,
  recoverTurnDispatchInboxOnBoot,
  resolveInboxTerminalAck,
} from './turnDispatchInbox.js'
import { startMetricsCollection } from './metrics.js'

type JournalHost = Pick<GatewayLifecycleHost,
  '_durableTurnDispatchReady'
  | '_kickV3RetryDrainer'
  | '_runTurnDispatchRecoverySweep'
  | '_startTurnDispatchRecoveryLoop'
  | '_stopV3RetryDrainer'
  | '_turnDispatchQueue'
  | 'log'
>

export async function connectTurnJournal(this: JournalHost): Promise<void> {
  // V3 commercial: container → master sink for server-authored messages.
  // Wire only if env is configured (set by v3supervisor when spawning
  // commercial containers). Personal version + dev sandbox don't set
  // these envs and the sink stays null — sessionManager falls back to
  // the legacy local-SQLite durable path. This block is no-op for
  // non-commercial deployments.
  //
  // Order matters:
  //   1. read config (env-driven; null → skip).
  //   2. create retry queue WITHOUT a sink reference (queue calls a
  //      function we'll close over).
  //   3. create sink with queue injected.
  //   4. wire the queue's attemptSend to call sink.attemptOnce.
  //   5. set the global getter so sessionManager picks it up before
  //      any turn-end callback fires.
  //   6. kick a drain pass + start periodic timer so any entries
  //      from a prior gateway crash get retried.
  try {
    const { makeV3MasterSink, readV3MasterSinkConfig, setV3MasterSinkSingleton } = await import(
      './v3MasterSink.js'
    )
    const { makeV3MasterRetryQueue } = await import('./v3MasterRetryQueue.js')
    const sinkCfg = readV3MasterSinkConfig()
    if (sinkCfg) {
      // Two-phase wire to break the cycle: queue.attemptSend wants the
      // sink's single-attempt path, sink.persistOrQueue wants the queue
      // for fallback. Box `sinkRef` so the queue can call it via late-
      // binding when sink is constructed below.
      let sinkAttemptOnce:
        | ((p: import('./v3MasterSink.js').V3MasterSinkWirePayload) => Promise<void>)
        | null = null
      const queue = makeV3MasterRetryQueue({
        attemptSend: async (p) => {
          if (!sinkAttemptOnce) {
            throw new Error('v3MasterRetryQueue: drainer fired before sink wired (impossible)')
          }
          return sinkAttemptOnce(p)
        },
        // RFC-v5-durable-turn-dispatch §3/§B6 + M-R1-1 ①(R3)— 延迟送达 ACK 驱动 inbox terminal。
        // 返回终态是否确认:resolveInboxTerminalAck 内 CAS 成功 / 已幂等终态(同 outcome)→ true,drainer
        // 删文件;CAS 落空且行非目标终态(缺失 / 仍非终态 / 异 outcome)→ false,**保留文件**退避重试,
        // 绝不"文件已删、行永停 sink_staged"。写失败(抛)→ false(同样保留)。
        onDispatchAck: async (dispatchId, attemptNo, status): Promise<boolean> => {
          try {
            const ok = await resolveInboxTerminalAck(dispatchId, attemptNo, status)
            if (!ok) {
              this.log.warn(
                'inbox terminal (deferred ack) CAS did not apply and row not target-terminal; retaining entry',
                { dispatchId, attemptNo, status },
              )
            }
            return ok
          } catch (err) {
            this.log.error(
              'inbox terminal (deferred ack) write failed; retaining entry for retry',
              { dispatchId },
              err as Error,
            )
            return false
          }
        },
      })
      const sink = makeV3MasterSink({
        config: sinkCfg,
        retryQueue: queue,
        // RFC-v5-durable-turn-dispatch §3/§B6 — sink 生命周期钩子驱动 inbox 状态机。
        // **await durable 迁移(去 best-effort)**:钩子返回 = 状态迁移已尝试落库并确认;
        // 迁移失败一律 error log + 依赖周期 recovery 兜底,绝不静默停在旧态。
        inboxHooks: {
          onStaged: async (dispatchId, attemptNo) => {
            try {
              await inboxSinkStagedByDispatch(dispatchId, attemptNo)
            } catch (err) {
              // running→sink_staged 写失败:tape 已 fsync 进 retry queue,boot ①路径
              // (retryQueueHasDispatch→sink_staged)会收敛。仅 error log。
              this.log.error('inbox sink_staged write failed', { dispatchId }, err as Error)
            }
          },
          // M-R1-1 ①(R3)— 同步 ACK 后**先**确认 terminal CAS 再删 entry。返回终态是否确认:
          // resolveInboxTerminalAck 成功 / 已幂等终态 → true(persistOrQueue 随后 ackDurable 删 entry);
          // CAS 落空且行非目标终态 / 写失败 → false(保留 entry + kick drainer 重试,幂等)。
          onAck: async (dispatchId, attemptNo, status): Promise<boolean> => {
            try {
              const ok = await resolveInboxTerminalAck(dispatchId, attemptNo, status)
              if (!ok) {
                this.log.warn(
                  'inbox terminal (sync ack) CAS did not apply and row not target-terminal; retaining entry',
                  { dispatchId, attemptNo, status },
                )
              }
              return ok
            } catch (err) {
              this.log.error(
                'inbox terminal (sync ack) write failed; retaining entry for retry',
                { dispatchId },
                err as Error,
              )
              return false
            }
          },
          onStageFailed: async (dispatchId, attemptNo) => {
            this.log.error('turn dispatch tape stage failed', { dispatchId, attemptNo })
            // B6:stageDurable 失败 → 行仍 running(从未 stage)。sink_stage_failed 写入
            // **必须同步确认**;写入也失败 → error log,行留 running 由周期 recovery
            // (running→recovery 协议)兜底重试,不许静默停在 running。
            try {
              const row = await inboxSinkStageFailedByDispatch(dispatchId, attemptNo)
              if (!row) {
                this.log.error(
                  'inbox sink_stage_failed CAS did not apply; leaving to periodic recovery',
                  { dispatchId, attemptNo },
                )
              }
            } catch (err) {
              this.log.error('inbox sink_stage_failed write failed', { dispatchId }, err as Error)
            }
          },
        },
      })
      sinkAttemptOnce = (p) => sink.attemptOnce(p)
      setV3MasterSinkSingleton(sink)
      // Boot drain — best-effort, never blocks listen().
      queue.kick()
      queue.startPeriodic()
      this._stopV3RetryDrainer = () => queue.stopPeriodic()
      this._kickV3RetryDrainer = () => queue.kick()
      // RFC-v5-durable-turn-dispatch §3/§B4/§B5 — durable inbox boot recovery。**在开放新
      // ingress 前单飞跑完**:queued→rejected;running→三态收敛。阻塞于 sink 就绪之后
      // (需 retry queue 查同 dispatch + 合成 tape 走同一 queue)。
      this._turnDispatchQueue = queue
      // _runTurnDispatchRecoverySweep 成功一轮 → 自置 _durableTurnDispatchReady(B5);
      // 首跑失败仅 log(不置 ready → capability 不申报 → legacy),周期 recovery 会自愈。
      try {
        await this._runTurnDispatchRecoverySweep(queue)
      } catch (err) {
        this.log.error('turn dispatch boot recovery failed', undefined, err as Error)
      }
      // B4:启动首跑之后挂周期 single-flight 重试(收敛 recovery_pending / 不可达行)。
      this._startTurnDispatchRecoveryLoop(queue)
      this.log.info('v3 master sink wired', {
        baseUrl: sinkCfg.baseUrl,
        durableTurnDispatchReady: this._durableTurnDispatchReady,
      })
    }
  } catch (err) {
    // Non-fatal — fall back to legacy local durable path. Ops will see
    // turn texts going to local SQLite (which is permanently empty in
    // v3 commercial) so the symptom is "client_sessions empty" — same
    // as pre-fix; loud enough to detect via dashboards.
    this.log.error(
      'v3 master sink wire failed (falling back to legacy path)',
      undefined,
      err as Error,
    )
  }
}

export async function releaseTurnJournal(this: Pick<JournalHost, '_kickV3RetryDrainer' | 'log'>): Promise<void> {
  // Detach in the turn process after sessions have drained.
  stopSkillLearningObserver()
  try {
    const { setV3MasterSinkSingleton } = await import('./v3MasterSink.js')
    setV3MasterSinkSingleton(null)
    this._kickV3RetryDrainer = null
  } catch (err) {
    this.log.warn('v3 master sink singleton clear error', undefined, err)
  }
}

type ObserverHost = Pick<GatewayLifecycleHost,
  '_skillShadowReporter'
  | '_toolFailureReporter'
  | 'sessions'
>

export function startTurnObservers(this: ObserverHost): void {
  // Start event persistence (writes all events to SQLite event_log)
  startEventPersistence()

  // Exact memory usage + current-fact freshness shadow. Fail-open observers
  // never alter turn execution or user-visible memory results.
  installMemoryControlsPort()
  startMemoryTurnObserver()
  startSkillLearningObserver(key => this.sessions.getByKey(key), maintenanceGrant)
  startMemoryUsageReporter()

  // Start metrics collection (eventBus → prometheus counters)
  startMetricsCollection()

  // Commercial container telemetry: privacy-safe call rollups + failure rows.
  this._toolFailureReporter = startToolFailureReporter()

  // Commercial container product signal: hub skill_view → master marketplace usage.
  // 默认开(OC_MARKET_SKILL_USAGE!='0');resolveTraceId 从活跃 session 读本 turn 的
  // canonical traceId 作评分归因键(engine 中立、只透传不铸造)。
  startSkillUsageReporter({
    resolveTraceId: (sessionKey) => this.sessions.getByKey(sessionKey)?._currentTurnTraceId ?? null,
  })

  // Retrieval quality shadow: strict opt-in via OC_SKILL_SHADOW_SAMPLE_RATE.
  // The observer never mutates prompt/tool state and never blocks dispatchInbound;
  // it only reads the same agent-visible metadata used by the SKILLS slot.
  this._skillShadowReporter = startSkillShadowReporter({
    resolveTraceId: (sessionKey) => this.sessions.getByKey(sessionKey)?._currentTurnTraceId ?? null,
  })
}

/**
 * RFC-v5-durable-turn-dispatch §3 — durable inbox boot recovery 编排。
 *
 * 注入三个 dep 到协议实现(recoverTurnDispatchInboxOnBoot):本地 retry queue 查同
 * dispatch、master 三态查询、synthetic crashed tape staging(走同一 retry queue,
 * 确定性 payload 来自 inbox 持久化字段)。
 */
export async function _recoverTurnDispatchInbox(
  this: Pick<GatewayLifecycleHost, 'log'>,
  queue: import('./v3MasterRetryQueue.js').V3MasterRetryQueue,
): Promise<void> {
  await recoverTurnDispatchInboxOnBoot({
    retryQueueHasDispatch: (dispatchId, attemptNo) =>
      queue.hasEntryForDispatch(dispatchId, attemptNo),
    queryMasterTapeState: (dispatchId, attemptNo) => queryMasterTapeState(dispatchId, attemptNo),
    // 活执行行一律跳过(§B4 周期 sweep 防误杀在飞 turn);boot 首跑注册表恒空,语义不变。
    isDispatchLive: (dispatchId, attemptNo) => isTurnDispatchLive(dispatchId, attemptNo),
    stageSyntheticCrashedTape: async (row) => {
      const payload = buildSyntheticCrashedTapePayload(row)
      // stageDurable 只需 wire payload;tape 分片在 drain 时由 attemptSend 现算。
      // createdAt 用 inbox 持久化值 → 确定性(多次恢复同 tapeId/hash)。
      await queue.stageDurable({
        schemaVersion: 1,
        payload: { ...payload },
        firstSeenAt: row.createdAt,
        attempts: 0,
      })
      // stage 成功后立即 kick,让 crashed tape 尽快送达 master。
      queue.kick()
    },
    onManualReconcile: (row, reason) => {
      this.log.error('turn dispatch boot recovery: manual reconcile required', {
        dispatchId: row.dispatchId,
        reason,
      })
    },
  })
}
