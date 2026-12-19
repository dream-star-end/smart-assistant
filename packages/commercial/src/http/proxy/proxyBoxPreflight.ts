/** Box-specific pre-preCheck stages: context transport, switch compaction, replay/continuation, and request gate. */
import type { ServerResponse } from 'node:http'
import { incrAnthropicProxyReject } from '../../admin/metrics.js'
import { proxyRuntimeFlags } from '../../config.js'
import type { rootLogger } from '../../logging/logger.js'
import { boxContextSummary } from './boxContextMetrics.js'
import { BoxContextTransportError, restoreBoxContextRequest } from './boxContextTransport.js'
import { recordBoxContinuationRejection } from './boxContinuationMetrics.js'
import { BoxDurableJournalError } from './boxDurableJournal.js'
import {
  type PreparedContinuation,
  boxRequestTailShape,
  prepareBoxContinuation,
} from './boxPreparedContinuation.js'
import { forgetBoxRefusal, recentBoxRefusal } from './boxRefusalMemory.js'
import { waitForBoxReplay } from './boxReplayWait.js'
import { validateBoxRequest } from './boxRequestGate.js'
import { type BoxSwitchOutcome, prepareBoxSwitch } from './boxSwitchCompaction.js'
import { isBoxReplayRejection } from './boxToolUnknownObserver.js'
import { sendBoxFallbackFailure, sendBoxUpstreamRefusal } from './core.js'
import type { ModelAuthorityDecision } from './modelAuthorityGate.js'
import type { AnthropicProxyDeps } from './proxyDepsTypes.js'
import {
  HttpError,
  type PROXY_BYTE_BUDGET_LEGACY,
  type ProxyBody,
  errSummary,
  extractUsageAttribution,
  runWithVerifiedProxyByteBudget,
  sendJsonError,
} from './shared.js'
import { BOX_INTERNAL_ENDPOINT, type UpstreamRoute } from './upstream.js'

type ProxyLog = ReturnType<typeof rootLogger.child>
type ProxyByteBudget = typeof PROXY_BYTE_BUDGET_LEGACY

export async function handleBoxContextTransport(args: {
  deps: AnthropicProxyDeps
  res: ServerResponse
  requestId: string
  uid: bigint
  containerIdBig: bigint | null
  gate: ModelAuthorityDecision | null
  byteBudget: ProxyByteBudget
  isContextStage: boolean
  body: ProxyBody
  rawBodyBytes: number
  userLog: ProxyLog
}): Promise<{ handled: true } | { handled: false; body: ProxyBody }> {
  const {
    deps,
    res,
    requestId,
    uid,
    containerIdBig,
    gate,
    byteBudget,
    isContextStage,
    body,
    rawBodyBytes,
    userLog,
  } = args
  if (
    gate?.authorityKind !== 'bridge_signed' ||
    gate.verifiedSignedContextOwner !== 'box-native-v1' ||
    byteBudget.id !== 'box-native-v1' ||
    !deps.boxContextTransport ||
    (!isContextStage && !body.oc_context_transport?.reference)
  ) {
    sendJsonError(
      res,
      400,
      'BOX_CONTEXT_TRANSPORT_UNAVAILABLE',
      '完整历史传输暂不可用，文件与对话已保留。',
      requestId,
    )
    return { handled: true }
  }
  try {
    const restored = await restoreBoxContextRequest({
      store: deps.boxContextTransport,
      uid,
      containerId: containerIdBig,
      body,
      budget: byteBudget,
      stage: isContextStage,
    })
    if (restored.reference) {
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify(restored.reference))
      return { handled: true }
    }
    userLog.info('proxy_context_hydrated', {
      wireBytes: rawBodyBytes,
      bodyBytes: restored.bytes,
      messages: restored.body.messages.length,
      ...boxContextSummary(restored.body),
    })
    return { handled: false, body: restored.body }
  } catch (err) {
    const code =
      err instanceof BoxContextTransportError
        ? err.code
        : err instanceof HttpError
          ? err.code
          : 'BOX_CONTEXT_STORE_UNAVAILABLE'
    const status =
      err instanceof HttpError
        ? err.status
        : /REF_(EXPIRED|INVALID)$/.test(code)
          ? 409
          : code === 'BOX_CONTEXT_TOO_LARGE'
            ? 413
            : 503
    userLog.warn('proxy_context_transport_rejected', {
      code,
      phase: isContextStage ? 'stage' : 'hydrate',
      bodyBytes: rawBodyBytes,
    })
    sendJsonError(
      res,
      status,
      code,
      status === 413
        ? '这轮资料暂时无法完整处理，文件和对话已保留。'
        : '整理完整资料时暂未完成，文件和对话已保留。',
      requestId,
    )
    return { handled: true }
  }
}

export async function runBoxSwitchCompaction(args: {
  deps: AnthropicProxyDeps
  res: ServerResponse
  requestId: string
  uid: bigint
  containerIdBig: bigint | null
  gate: ModelAuthorityDecision
  byteBudget: ProxyByteBudget
  body: ProxyBody
  userLog: ProxyLog
}): Promise<
  | { aborted: true }
  | { aborted: false; switchCompaction: (BoxSwitchOutcome & { kind: 'compacted' }) | null }
> {
  const { deps, res, requestId, uid, containerIdBig, gate, byteBudget, body, userLog } = args
  const switchAbort = new AbortController()
  const onSwitchClose = (): void => {
    if (!res.writableEnded) switchAbort.abort()
  }
  res.once('close', onSwitchClose)
  let switched: BoxSwitchOutcome
  try {
    switched = await runWithVerifiedProxyByteBudget(byteBudget, () =>
      prepareBoxSwitch(
        {
          ...deps.boxModel!.switchCompaction!,
          pgPool: deps.pgPool,
          preCheckRedis: deps.preCheckRedis,
          scheduler: deps.scheduler,
          endpoint: BOX_INTERNAL_ENDPOINT,
          log: userLog,
        },
        {
          uid,
          containerId: containerIdBig,
          requestId,
          body,
          snapshot: gate.snapshot,
          deniedModelIds: gate.deniedModelIds,
          sessionId: extractUsageAttribution(body.metadata).sessionId,
          authority: {
            executionRevision: gate.executionRevision,
            projectionRevision: gate.projectionRevision,
            securityEpoch: gate.securityEpoch,
            kind: gate.authorityKind,
          },
          signal: switchAbort.signal,
        },
      ),
    )
  } finally {
    res.off('close', onSwitchClose)
  }
  let switchCompaction: (BoxSwitchOutcome & { kind: 'compacted' }) | null = null
  if (switched.kind === 'compacted') {
    switchCompaction = switched
    userLog.info('proxy_box_switch_compacted', {
      billingRequestId: switched.billingRequestId,
      credits: switched.credits,
      tokensBefore: switched.tokensBefore,
      tokensAfter: switched.tokensAfter,
    })
  }
  if (switchAbort.signal.aborted) return { aborted: true }
  return { aborted: false, switchCompaction }
}

export async function resolveBoxReplayAndContinuation(args: {
  deps: AnthropicProxyDeps
  res: ServerResponse
  requestId: string
  uid: bigint
  gate: ModelAuthorityDecision | null
  route: Extract<UpstreamRoute, { kind: 'box' }>
  byteBudget: ProxyByteBudget
  body: ProxyBody
  userLog: ProxyLog
}): Promise<{ handled: true } | { handled: false; boxPrepared: PreparedContinuation }> {
  const { deps, res, requestId, uid, gate, route, byteBudget, body, userLog } = args
  const boxPrepared = runWithVerifiedProxyByteBudget(byteBudget, () =>
    prepareBoxContinuation({
      uid,
      canonicalModel: body.model,
      rawBody: body,
      authorityKind: gate?.authorityKind ?? 'local_catalog',
      authorityTurnId: gate?.authorityTurnId ?? null,
    }),
  )
  if (deps.boxReplay) {
    let replay: Awaited<ReturnType<NonNullable<typeof deps.boxReplay>['lookup']>>
    try {
      // CCB 2.1.280's messages.create non-streaming fallback OMITS the
      // stream key rather than sending false. Only the original paid
      // stream:true shape may proceed to a fresh Box launch.
      const replayBody = structuredClone(body)
      if (replayBody.stream !== true) replayBody.stream = false
      const lookupReplay = () =>
        runWithVerifiedProxyByteBudget(byteBudget, () =>
          deps.boxReplay!.lookup({
            uid,
            canonicalModel: body.model,
            canonicalBody: replayBody,
            upstreamModel: route.upstreamModel,
            trustedAuthority: boxPrepared.authority,
            prepared: boxPrepared,
          }),
        )
      replay = await lookupReplay()
      const pendingWait = deps.boxReplay.pendingWait
      if (replay.kind === 'pending' && pendingWait) {
        const gone = new AbortController()
        const onClose = (): void => {
          if (!res.writableEnded) gone.abort()
        }
        res.once('close', onClose)
        try {
          replay = await waitForBoxReplay(replay, lookupReplay, {
            ...pendingWait,
            signal: gone.signal,
          })
        } finally {
          res.off('close', onClose)
        }
        if (gone.signal.aborted) return { handled: true }
      }
    } catch (error) {
      if (error instanceof BoxDurableJournalError && error.code === 'BOX_CALL_AMBIGUOUS') {
        sendJsonError(
          res,
          409,
          error.code,
          'The prior Box request cannot be identified safely',
          requestId,
        )
        return { handled: true }
      }
      if (
        error instanceof BoxDurableJournalError &&
        (error.code === 'BOX_AUTHORITY_REJECTED' || error.code === 'BOX_AUTHORITY_MALFORMED')
      ) {
        sendJsonError(res, 409, error.code, 'authority binding rejected', requestId)
        return { handled: true }
      }
      if (isBoxReplayRejection(error)) {
        userLog.warn('proxy_box_replay_rejected', { err: errSummary(error) })
        sendJsonError(
          res,
          409,
          'BOX_REPLAY_REJECTED',
          'previous Box response was rejected',
          requestId,
        )
        return { handled: true }
      }
      userLog.warn('proxy_box_replay_unavailable', { err: errSummary(error) })
      sendJsonError(
        res,
        503,
        'BOX_REPLAY_UNAVAILABLE',
        'previous Box response unavailable',
        requestId,
      )
      return { handled: true }
    }
    if (replay.kind === 'failed' && 'code' in replay) {
      userLog.warn('proxy_box_replay_failed', {
        code: replay.code,
        ...(replay.diagnosticId ? { diagnosticId: replay.diagnosticId } : {}),
      })
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'api_error',
            code: replay.code,
            message:
              replay.code === 'BOX_REPLAY_STOPPED'
                ? 'previous Box call stopped'
                : replay.code === 'BOX_REPLAY_RESULT_REJECTED'
                  ? 'previous Box result was rejected'
                  : 'previous Box call failed',
            ...(replay.diagnosticId ? { diagnosticId: replay.diagnosticId } : {}),
          },
          request_id: requestId,
        }),
      )
      return { handled: true }
    }
    if (replay.kind === 'ready') {
      const bytes = Buffer.from(await replay.response.arrayBuffer())
      const headers: Record<string, string> = {}
      replay.response.headers.forEach((value, key) => {
        headers[key] = value
      })
      res.writeHead(replay.response.status, headers)
      res.end(bytes)
      return { handled: true }
    }
    if (replay.kind === 'failed' && 'failure' in replay) {
      sendBoxFallbackFailure(res, replay.failure, requestId)
      return { handled: true }
    }
    if (replay.kind === 'pending') {
      sendJsonError(res, 409, 'BOX_REPLAY_PENDING', 'previous Box call still resolving', requestId)
      return { handled: true }
    }
  }
  if (body.stream !== true) {
    // CCB's non-streaming fallback after a refused streaming call: say
    // what happened instead of "not found" (nothing was launched or charged).
    const refused =
      boxPrepared.sessionId && boxPrepared.turnKey
        ? recentBoxRefusal({
            uid,
            sessionId: boxPrepared.sessionId,
            turnKey: boxPrepared.turnKey,
            model: body.model,
          })
        : null
    if (refused) {
      sendBoxUpstreamRefusal(res, refused, requestId)
      return { handled: true }
    }
    sendJsonError(res, 409, 'BOX_REPLAY_NOT_FOUND', 'previous Box call not found', requestId)
    return { handled: true }
  }
  // A new streaming launch of this turn supersedes an earlier refusal.
  if (boxPrepared.sessionId && boxPrepared.turnKey) {
    forgetBoxRefusal({
      uid,
      sessionId: boxPrepared.sessionId,
      turnKey: boxPrepared.turnKey,
      model: body.model,
    })
  }
  if (boxPrepared.classification === 'reject') {
    recordBoxContinuationRejection('admission', boxPrepared.rejectCode ?? 'BOX_PREPARED_REJECT')
    userLog.warn('proxy_box_continuation_rejected', {
      code: boxPrepared.rejectCode ?? 'BOX_PREPARED_REJECT',
      tail: boxRequestTailShape(body),
    })
    sendJsonError(
      res,
      409,
      boxPrepared.rejectCode ?? 'BOX_PREPARED_REJECT',
      'continuation rejected',
      requestId,
    )
    return { handled: true }
  }
  return { handled: false, boxPrepared }
}

export function validateBoxUpstreamRequest(args: {
  deps: AnthropicProxyDeps
  res: ServerResponse
  requestId: string
  containerIdBig: bigint | null
  byteBudget: ProxyByteBudget
  body: ProxyBody
  boxPrepared: PreparedContinuation | undefined
  userLog: ProxyLog
}): boolean {
  const { deps, res, requestId, containerIdBig, byteBudget, body, boxPrepared, userLog } = args
  if (containerIdBig === null) {
    incrAnthropicProxyReject('unauthorized_model')
    sendJsonError(res, 403, 'NOT_AUTHORIZED', 'model not authorized', requestId)
    return false
  }
  const unsupported = runWithVerifiedProxyByteBudget(byteBudget, () =>
    validateBoxRequest(
      body,
      proxyRuntimeFlags().boxToolBridge && deps.boxModel?.toolBridgeReady === true,
      boxPrepared,
    ),
  )
  if (unsupported) {
    userLog.warn('proxy_box_request_unsupported', { reason: unsupported, model: body.model })
    incrAnthropicProxyReject('bad_body')
    sendJsonError(res, 400, 'BOX_REQUEST_UNSUPPORTED', 'request shape not supported', requestId)
    return false
  }
  return true
}

export async function runBoxPreflightStages(args: {
  deps: AnthropicProxyDeps
  res: ServerResponse
  requestId: string
  uid: bigint
  containerIdBig: bigint | null
  gate: ModelAuthorityDecision | null
  route: UpstreamRoute
  byteBudget: ProxyByteBudget
  contextRequest: boolean
  isContextStage: boolean
  body: ProxyBody
  rawBodyBytes: number
  userLog: ProxyLog
}): Promise<
  | { handled: true }
  | {
      handled: false
      body: ProxyBody
      switchCompaction: (BoxSwitchOutcome & { kind: 'compacted' }) | null
      boxPrepared: PreparedContinuation | undefined
    }
> {
  let body = args.body
  if (args.contextRequest) {
    const ctxRes = await handleBoxContextTransport({
      deps: args.deps,
      res: args.res,
      requestId: args.requestId,
      uid: args.uid,
      containerIdBig: args.containerIdBig,
      gate: args.gate,
      byteBudget: args.byteBudget,
      isContextStage: args.isContextStage,
      body,
      rawBodyBytes: args.rawBodyBytes,
      userLog: args.userLog,
    })
    if (ctxRes.handled) return { handled: true }
    body = ctxRes.body
  }

  let switchCompaction: (BoxSwitchOutcome & { kind: 'compacted' }) | null = null
  if (args.route.kind === 'box' && args.gate && args.deps.boxModel?.switchCompaction) {
    const switchRes = await runBoxSwitchCompaction({
      deps: args.deps,
      res: args.res,
      requestId: args.requestId,
      uid: args.uid,
      containerIdBig: args.containerIdBig,
      gate: args.gate,
      byteBudget: args.byteBudget,
      body,
      userLog: args.userLog,
    })
    if (switchRes.aborted) return { handled: true }
    switchCompaction = switchRes.switchCompaction
  }

  let boxPrepared: PreparedContinuation | undefined
  if (args.route.kind === 'box') {
    const replayRes = await resolveBoxReplayAndContinuation({
      deps: args.deps,
      res: args.res,
      requestId: args.requestId,
      uid: args.uid,
      gate: args.gate,
      route: args.route,
      byteBudget: args.byteBudget,
      body,
      userLog: args.userLog,
    })
    if (replayRes.handled) return { handled: true }
    boxPrepared = replayRes.boxPrepared
  }

  return { handled: false, body, switchCompaction, boxPrepared }
}
