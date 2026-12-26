/**
 * WebSocket reconnect auto-resume (`autoResumeFromHello`): session pre-warm,
 * outbound ring replay, turn-status rebroadcast, pending permission catch-up,
 * and id-bound/legacy in-flight turn reconciliation.
 *
 * Extracted from `wsConnection.ts` with strict protocol types.
 */
import { preheatRequiresRoute } from './contracts/enginePreheat.js'
import { isClientMessageId, isHiddenSystemAgentId, normalizeTurnErrorCode } from '@openclaude/protocol'
import type { AgentDef } from '@openclaude/storage'
import { WebSocket } from 'ws'
import type { LocalExecutionPort } from './contracts/gatewayPorts.js'
import { resolveGatewayPort } from './gatewayTypes.js'
import { outboundRingReplayHitTotal, outboundRingReplayMissTotal } from './metrics.js'
import { lookupRecentTerminalEntry } from './contracts/routeTurnControl.js'
import {
  _helloTurnStatusResendPhase,
  _matchActiveTurnReplayCandidate,
  _noteActiveTurnReplayServed,
  _pendingPermissionCatchupFrames,
  _shouldInterruptUnknownInFlight,
  _shouldPushTurnInterruptedFinal,
  _turnStatusWireFields,
  _unservedActiveTurnReplay,
  preparedModelSwitchCatchupFrame,
} from './contracts/routeHelloReplay.js'
import { readV3MasterSinkConfig } from './v3MasterSink.js'
import { type WsConnectionHost, makeWsPeerKey } from './wsFrameDelivery.js'

export type AutoResumeFromHelloPeers = Array<{
  peerId: string
  agentId: string
  inFlight?: boolean
  lastFrameSeq?: number
  resumeActiveTurnCandidateMessageIds?: unknown
  inFlightClientMessageId?: string
  recoveryOnly?: boolean
}>

type ReconcileMeta =
  | { reconcile: 'turn_completed'; clientMessageId?: string }
  | {
      reconcile: 'interrupted'
      interrupted?: 'service_restart'
      errorCode?: string
      clientMessageId?: string
    }
  | { reconcile: 'turn_state_unknown'; clientMessageId: string }
  | { interrupted: 'service_restart' }

interface ReconcileOutboundFrame {
  type: 'outbound.message'
  sessionKey: string
  channel: 'webchat'
  peer: { id: string; kind: 'dm' }
  agentId: string
  blocks: []
  clientMessageId?: string
  meta: ReconcileMeta
  isFinal: boolean
  ts: number
}

function sendReconcileFrame(ws: WebSocket, frame: ReconcileOutboundFrame): void {
  ws.send(JSON.stringify(frame))
}

export async function autoResumeFromHello(
  this: WsConnectionHost,
  peers: AutoResumeFromHelloPeers,
  ws: WebSocket,
): Promise<void> {
  // Register the reconnected WS client for each peer that has an active/resumable session.
  // Security note: the same trust model applies as inbound.message — the gateway
  // access token is the auth boundary; we validate that a session actually exists
  // (active or in resume-map) before registering.
  const registeredPeerKeys: string[] = []
  const helloUserId = this.getWsUserId(ws)

  for (const peer of peers) {
    const { peerId, agentId } = peer
    // Destructure all hello-peer fields from the loop iter directly so a single
    // hello carrying the same peerId across multiple agentIds never cross-matches.
    const peerLastFrameSeq = peer.lastFrameSeq
    const peerInFlight = peer.inFlight
    const aid = agentId || 'main'
    if (isHiddenSystemAgentId(aid)) {
      this.log.warn('auto-resume hello skipped hidden system agent session', { agentId: aid })
      continue
    }
    const safeId = peerId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const sessionKey = `agent:${aid}:webchat:dm:${safeId}`

    // Check active session first
    let session = this.sessions.getByKey(sessionKey)

    // If not active yet, check resume-map and trigger pre-warm (handles boot race)
    if (!session) {
      const resumableKeys = this.sessions.getResumableKeys((k) => k === sessionKey)
      if (resumableKeys.length > 0) {
        if (this.sessions.hasRemoteBoundResume?.(sessionKey)) {
          // Remote-bound lanes (cc5 / remote-driver-v4) cannot be pre-warmed locally without a
          // signed executionBackend; spawning a local default runner wastes a process and would
          // occupy the session slot before the signed remote turn arrives. Still register the WS.
          this.log.info('engine_preheat_skipped', { sessionKey, outcome: 'skipped_remote_lane' })
          this.lastActiveChannel.set(aid, {
            channel: 'webchat',
            peerId,
            sessionKey,
            userId: helloUserId,
            at: Date.now(),
          })
        } else {
          try {
            const cfg = await this._getAgentsConfig()
            const agent: AgentDef = cfg.agents.find((a) => a.id === aid) ?? { id: aid }
            // 模型权威 §3:预热的 engine/model 取 catalog 投影(不查 baked);预热非 turn
            // → 不套 codex 真值表。投影拉不到 → 抛 → 下方既有 catch:跳过预热(不回落 baked),
            // 真正的 turn 到来时带 envelope 走 §2 判定。
            const localExec =
              this._localExecution ?? resolveGatewayPort<LocalExecutionPort>('localExecution')
            const preExec = await localExec.resolveLocalExecutionIfEnforced({
              agent,
              kind: 'prewarm',
              defaultModel: this.deps.config.defaults.model,
            })
            // As sessionPreheat: a Codex pre-warm without its route would check the chat's
            // thread against the local rollout store and drop a remote lane's thread id. The
            // socket is still registered and its replay cursor still served below.
            if (!preheatRequiresRoute(preExec?.engine))
              session = await this.sessions.getOrCreate({
                sessionKey,
                agent,
                ...localExec.localExecutionOverride(preExec),
                channel: 'webchat',
                peerId,
                // Pre-warm path still knows the authenticated userId from the
                // reconnected WS (hello). Pass it through so any turn that
                // fires before a fresh inbound.message can still persist via
                // the direct-userId path instead of short-circuiting on
                // getClientSession(peerId).
                userId: helloUserId,
              })
            this.lastActiveChannel.set(aid, {
              channel: 'webchat',
              peerId,
              sessionKey,
              userId: helloUserId,
              at: Date.now(),
            })
            this.log.info('auto-resume on-demand pre-warmed', { sessionKey })
          } catch (err) {
            this.log.error('auto-resume failed to pre-warm', { sessionKey }, err)
            continue
          }
        }
      } else {
        continue // Not in resume-map either — skip
      }
    }

    const peerKey = makeWsPeerKey(helloUserId, 'webchat', peerId)
    let set = this.clientsByPeer.get(peerKey)
    if (!set) this.clientsByPeer.set(peerKey, (set = new Set()))
    if (!set.has(ws)) {
      set.add(ws)
      registeredPeerKeys.push(peerKey)
    }
    this._handlePeerBrowserPresence?.(ws, peerKey, peer.recoveryOnly !== true)
    this.log.info('auto-resume re-registered WS', { peerKey, sessionKey })
    // lastFrameSeq=0 must not dump the ring (duplicate assistant bubbles).
    // A prepared model-switch is a single idempotent control frame, so catch
    // it up onto this socket even when ring replay is no_buffer.
    const preparedSwitch = session ? preparedModelSwitchCatchupFrame(session) : null
    if (preparedSwitch && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(preparedSwitch))
      } catch {
        /* new socket already gone */
      }
    }

    // ── Phase 0.3: ring-buffer replay on hello.lastFrameSeq ──
    const clientLastSeq = typeof peerLastFrameSeq === 'number' ? peerLastFrameSeq : 0
    const matchedActiveReplay = _matchActiveTurnReplayCandidate(
      session?._runningClientMessageId,
      peer.resumeActiveTurnCandidateMessageIds,
    )
    // OCV5-427: one exact-turn replay per socket and turn.
    const activeReplayClientMessageId = _unservedActiveTurnReplay(
      this._activeTurnReplaysServed,
      ws,
      sessionKey,
      matchedActiveReplay,
    )
    if (clientLastSeq >= 0) {
      const replay = activeReplayClientMessageId
        ? this._outboundRing.peekActiveTurnReplay(sessionKey, activeReplayClientMessageId)
        : this._outboundRing.peekReplay(sessionKey, clientLastSeq)
      this._recordRingEvictions(replay.evicted)
      if (replay.ok) {
        if (activeReplayClientMessageId) {
          _noteActiveTurnReplayServed(
            this._activeTurnReplaysServed,
            ws,
            sessionKey,
            activeReplayClientMessageId,
          )
        }
        if (activeReplayClientMessageId) {
          try {
            ws.send(
              JSON.stringify({
                type: 'outbound.active_turn_replay_start',
                sessionKey,
                channel: 'webchat',
                peer: { id: peerId, kind: 'dm' },
                clientMessageId: activeReplayClientMessageId,
              }),
            )
          } catch {
            continue
          }
        }
        if (replay.sent.length > 0) {
          outboundRingReplayHitTotal.inc()
          for (const f of replay.sent) {
            try {
              const parsed = JSON.parse(f.data) as {
                type?: unknown
                clientMessageId?: unknown
                cronJob?: unknown
              }
              const allowUnboundCronReplay =
                !activeReplayClientMessageId &&
                parsed.type === 'outbound.message' &&
                Boolean(parsed.cronJob)
              if (
                !isClientMessageId(parsed.clientMessageId) &&
                !allowUnboundCronReplay &&
                (parsed.type === 'outbound.message' || parsed.type === 'outbound.error')
              ) {
                continue
              }
            } catch {
              /* non-JSON ring payload still delivered */
            }
            try {
              ws.send(f.data)
            } catch {
              break
            }
          }
          this.log.info('resume replay served', {
            sessionKey,
            from: activeReplayClientMessageId ? 'active-turn-start' : clientLastSeq,
            to: replay.to,
            sent: replay.sent.length,
          })
        }
      } else {
        outboundRingReplayMissTotal.inc({ reason: replay.reason })
        try {
          ws.send(
            JSON.stringify({
              type: 'outbound.resume_failed',
              sessionKey,
              channel: 'webchat',
              peer: { id: peerId, kind: 'dm' },
              from: clientLastSeq,
              to: replay.to,
              reason: replay.reason,
              ts: Date.now(),
            }),
          )
          this.log.warn('resume replay miss — signalled resume_failed', {
            sessionKey,
            from: activeReplayClientMessageId ? 'active-turn-start' : clientLastSeq,
            to: replay.to,
            reason: replay.reason,
          })
        } catch {
          /* socket closed before resume_failed could be delivered */
        }
      }
    }

    // Plan 2 (compact-progress-frame) — rebroadcast currentTurnStatus after ring replay.
    const resendPhase = session
      ? _helloTurnStatusResendPhase(
          session.runner.isRunning || Boolean(session._idleWaiters?.size),
          session._idleWaiters?.size ? 'compacting' : session.currentTurnStatus,
        )
      : undefined
    if (resendPhase !== undefined) {
      try {
        const phase = resendPhase
        const turnStatusFrame = JSON.stringify({
          type: 'outbound.turn_status',
          sessionKey,
          channel: 'webchat',
          peer: { id: peerId, kind: 'dm' },
          ..._turnStatusWireFields(phase),
          ts: Date.now(),
        })
        ws.send(turnStatusFrame)
        this.log.info('auto-resume rebroadcast turn_status', {
          sessionKey,
          status: phase && typeof phase === 'object' ? phase.status : phase,
        })
      } catch {
        /* socket closed before turn_status rebroadcast could be delivered */
      }
    }

    // INC-20260903-PENDING-PERMISSION-LOST — replay still-answerable pending prompts.
    if (ws.readyState === WebSocket.OPEN) {
      const catchup = _pendingPermissionCatchupFrames(this._pendingPermissions, sessionKey, peerKey)
      let sentCount = 0
      for (const frame of catchup) {
        try {
          ws.send(JSON.stringify(frame))
          sentCount += 1
        } catch {
          break
        }
      }
      if (sentCount > 0) {
        this.log.info('auto-resume replayed pending permission prompts', {
          sessionKey,
          count: sentCount,
        })
      }
    }

    // RFC-v5-durable-turn-dispatch §4 — reconcile 身份对称决策表。
    const inFlightCmid = peer.inFlightClientMessageId
    if (session && typeof inFlightCmid === 'string' && inFlightCmid !== '') {
      if (session._runningClientMessageId === inFlightCmid) {
        // no-op:该 turn 仍在飞,前端会收到重播的流式帧。
      } else {
        const terminalEntry = lookupRecentTerminalEntry(session, inFlightCmid, {
          masterAuthoritative: readV3MasterSinkConfig() !== null,
        })
        const outcome = terminalEntry?.outcome
        const basePeer = { id: peerId, kind: 'dm' as const }
        try {
          if (outcome === 'completed') {
            sendReconcileFrame(ws, {
              type: 'outbound.message',
              sessionKey,
              channel: 'webchat',
              peer: basePeer,
              agentId: aid,
              blocks: [],
              clientMessageId: inFlightCmid,
              meta: { reconcile: 'turn_completed', clientMessageId: inFlightCmid },
              isFinal: true,
              ts: Date.now(),
            })
            this.log.info('auto-resume reconcile turn_completed (id-bound)', {
              sessionKey,
              clientMessageId: inFlightCmid,
            })
          } else if (outcome === 'interrupted' || outcome === 'crashed') {
            const rawCode = terminalEntry?.errorCode?.trim()
            const normalized = rawCode ? normalizeTurnErrorCode(rawCode) : undefined
            const resolvedErrorCode =
              normalized && normalized !== 'unknown' ? normalized : undefined
            const isServiceRestart =
              resolvedErrorCode === 'service_restart' ||
              (outcome === 'interrupted' && resolvedErrorCode === undefined)
            sendReconcileFrame(ws, {
              type: 'outbound.message',
              sessionKey,
              channel: 'webchat',
              peer: basePeer,
              agentId: aid,
              blocks: [],
              clientMessageId: inFlightCmid,
              meta: {
                reconcile: 'interrupted',
                ...(isServiceRestart ? { interrupted: 'service_restart' as const } : {}),
                ...(resolvedErrorCode && !isServiceRestart ? { errorCode: resolvedErrorCode } : {}),
                clientMessageId: inFlightCmid,
              },
              isFinal: true,
              ts: Date.now(),
            })
            this.log.info('auto-resume reconcile interrupted (id-bound)', {
              sessionKey,
              clientMessageId: inFlightCmid,
              outcome,
              ...(resolvedErrorCode ? { errorCode: resolvedErrorCode } : {}),
            })
          } else if (
            _shouldInterruptUnknownInFlight({
              runningClientMessageId: session._runningClientMessageId,
              admittingClientMessageId: session._admittingClientMessageId,
              inFlightClientMessageId: inFlightCmid,
              engineTurnCount: session._activeTurnCount,
              clientTurnCount: session._activeClientTurnCount,
            })
          ) {
            sendReconcileFrame(ws, {
              type: 'outbound.message',
              sessionKey,
              channel: 'webchat',
              peer: basePeer,
              agentId: aid,
              blocks: [],
              clientMessageId: inFlightCmid,
              meta: {
                reconcile: 'interrupted',
                clientMessageId: inFlightCmid,
              },
              isFinal: true,
              ts: Date.now(),
            })
            this.log.info('auto-resume reconcile unknown-in-flight as interrupted (id-bound)', {
              sessionKey,
              clientMessageId: inFlightCmid,
            })
          } else {
            sendReconcileFrame(ws, {
              type: 'outbound.message',
              sessionKey,
              channel: 'webchat',
              peer: basePeer,
              agentId: aid,
              blocks: [],
              clientMessageId: inFlightCmid,
              meta: { reconcile: 'turn_state_unknown', clientMessageId: inFlightCmid },
              isFinal: false,
              ts: Date.now(),
            })
            this.log.info('auto-resume reconcile turn_state_unknown (id-bound)', {
              sessionKey,
              clientMessageId: inFlightCmid,
            })
          }
        } catch {
          /* socket closed before id-bound reconcile frame could be delivered */
        }
      }
    } else if (
      session &&
      _shouldPushTurnInterruptedFinal(
        peerInFlight,
        session._activeTurnCount,
        session._activeClientTurnCount,
      )
    ) {
      try {
        const completedNormally = session._lastClientTurnOutcome === 'completed'
        sendReconcileFrame(ws, {
          type: 'outbound.message',
          sessionKey,
          channel: 'webchat',
          peer: { id: peerId, kind: 'dm' },
          agentId: aid,
          blocks: [],
          meta: completedNormally
            ? { reconcile: 'turn_completed' }
            : session._lastClientTurnOutcome === 'errored'
              ? { reconcile: 'interrupted' }
              : { reconcile: 'interrupted', interrupted: 'service_restart' },
          isFinal: true,
          ts: Date.now(),
        })
        this.log.info(
          completedNormally
            ? 'auto-resume pushed turn-completed reconcile isFinal'
            : 'auto-resume pushed turn-interrupted isFinal',
          { sessionKey },
        )
      } catch {
        /* socket closed before legacy reconcile frame could be delivered */
      }
    }
  }

  // Single close handler for all peers registered via this hello (avoids listener accumulation)
  if (registeredPeerKeys.length > 0) {
    ws.once('close', () => {
      for (const peerKey of registeredPeerKeys) {
        const set = this.clientsByPeer.get(peerKey)
        if (set) {
          set.delete(ws)
          if (set.size === 0) this.clientsByPeer.delete(peerKey)
        }
        this._handlePeerBrowserPresence?.(ws, peerKey, false)
      }
    })
  }
}
