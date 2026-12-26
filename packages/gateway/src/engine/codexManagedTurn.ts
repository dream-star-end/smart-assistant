import { isAllowedDelegateModel, isCodexManagedProbeModel } from '@openclaude/protocol'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../contracts/engineCollaboration.js'
import type { DelegateRuntimeHost } from '../delegateRuntime.js'
import { observeNativeDelegation } from './nativeDelegation.js'
import type { CodexAppServerRunner } from './codexAppServerRunner.js'
import { asRecord } from './codexAppServerProtocol.js'
import type { CodexManagedScope } from './codexManagedAdmission.js'
import { managedCommand } from './codexManagedWire.js'
import type { CodexRpcTransportHost } from './codexRpcTransport.js'

/** This cannot be enabled by serializing runner options or passing an env flag. */
type Binding = Readonly<{
  beforeSpawn(): string
  attach(proc: NonNullable<CodexRpcTransportHost['proc']>): void
  request(method: string, params: unknown, send: (p: unknown) => Promise<unknown>): Promise<unknown>
}>
const managedProcesses = new WeakMap<object, Binding>()
const used = new WeakSet<AbortSignal>()
export const managedProcessFor = (runner: object) => managedProcesses.get(runner)

type Permit = Readonly<{
  parent: string; owner: string; turnKey: string; message: string; model: string
  signal: AbortSignal
  /** Must come from the isolated launcher, not effort, a public frame or an env flag. */
  authorized: () => boolean
}>

function deny(): never { throw new Error('CODEX_MANAGED_TURN_DENIED') }

/**
 * Single-use boundary for a dedicated local runner. No public launcher yet:
 * requires an independently isolated process and a live gateway grant. Never
 * promote an existing app-server, change a sandbox or infer an Ultra grant.
 */
export async function submitIsolatedCodexTurn(host: DelegateRuntimeHost, runner: CodexAppServerRunner,
                                             permit: Permit, text: string): Promise<void> {
  return submitManaged(host, runner, permit, text)
}

/** One decision in a fresh, physically offline worker. No public frame,
 * preference, model default, or reused session can select this entry. */
export async function selectIsolatedUltra(host: DelegateRuntimeHost, runner: CodexAppServerRunner, permit: Permit) {
  const r = runner as unknown as CodexRpcTransportHost
  const { isolatedUltraRoute, isolatedOffer, ultraInCatalogue, ultraThreadParams, ultraTurnParams } =
    await import('./codexManagedUltra.js')
  const { waitForUltraConsent } = await import('./codexUltraConsent.js')
  const route = isolatedUltraRoute(r)
  const snapshot = Object.freeze({ ...permit })
  const { parent, message, owner, turnKey, model, signal, authorized } = snapshot
  const session = host.sessions.getByKey(parent)
  const adapter = session?.runner
  const mode = session?._collabModeTurn
  const valid = () => !!route && r.codexRouteSignature() === route && runner.serviceTier == null &&
    isCodexManagedProbeModel(model) && r.opts.model === model && r.effortLevel === 'max' &&
    !signal.aborted && !used.has(signal) && !!session && session === host.sessions.getByKey(parent) &&
    session.runner === adapter && mode === session._collabModeTurn && (mode === 'team' || mode === 'swarm') &&
    session._currentTurnKey === turnKey && session._runningClientMessageId === message &&
    session.userId === owner && !session.parentSessionKey && !session._turnReadOnly && !session._advisorTurn &&
    adapter?.engineId === 'codex' && adapter.model === model && !adapter.executionBackend && authorized() === true
  if (!isTopLevelInteractiveSessionKey(parent) || !isTopLevelCollabAgent(session?.agentId) ||
      !valid() || !observeNativeDelegation() || managedProcesses.has(r) ||
      (mode !== 'team' && mode !== 'swarm')) deny()
  const { offer, take } = isolatedOffer(parent, model, mode)
  let started = false
  async function submit(selection: unknown, text: string) {
    if (!take(selection) || !text.trim() || !valid() || isolatedUltraRoute(r) !== route) deny()
    await submitManaged(host, runner, snapshot, text, { route: route!, ultraInCatalogue, ultraThreadParams, ultraTurnParams })
  }
  return Object.freeze({
    offer,
    async submit(selection: unknown, text: string) {
      if (started) deny()
      started = true
      return submit(selection, text)
    },
    async submitWithConsent(text: string) {
      if (started || !session) deny()
      started = true
      if (!await waitForUltraConsent(session, offer, signal, text, valid)) deny()
      return submit({ kind: 'once', id: offer.id }, text)
    },
  })
}

type Ultra = Pick<typeof import('./codexManagedUltra.js'), 'ultraInCatalogue' | 'ultraThreadParams' | 'ultraTurnParams'> & { route: string }

async function submitManaged(host: DelegateRuntimeHost, runner: CodexAppServerRunner, permit: Permit,
                             text: string, ultra?: Ultra): Promise<void> {
  const r = runner as unknown as CodexRpcTransportHost
  const { parent, owner, turnKey, message, model, signal, authorized } = permit
  if (!observeNativeDelegation() || used.has(signal) || signal.aborted) deny()
  const session = host.sessions.getByKey(parent)
  const adapter = session?.runner
  const mode = session?._collabModeTurn
  const agent = session?.agentId
  const cwd = r.opts.cwd
  // Do not pull delegateRuntime or open a journal on the ordinary spawn path.
  const [{ nativeRuns }, { bindCodexManagedAdmission, managedSpawnVerified }, { openManagedBroker }] =
    await Promise.all([import('../nativeRuns.js'), import('./codexManagedAdmission.js'), import('./codexManagedBroker.js')])
  let closed = false
  let child: CodexRpcTransportHost['proc'] = null
  let root: Omit<CodexManagedScope, 'turn' | 'authorized'> | undefined
  let admit: ReturnType<typeof bindCodexManagedAdmission>
  let threadSent = false, turnSent = false
  const live = () => !closed && !signal.aborted && !host._shuttingDown && !r.shuttingDown &&
    (!ultra || (r.codexRouteSignature() === ultra.route && runner.serviceTier == null)) &&
    !r.opts.remote && !r.opts.hermeticNoTools && !r.advisorReadOnly && !r.opts.resumeSessionId &&
    (r.opts.delegationDepth ?? 0) === 0 && r.opts.sessionKey === parent && r.opts.agentId === agent &&
    r.opts.model === model && r.opts.cwd === cwd && r.effortLevel === 'max' && observeNativeDelegation() &&
    isAllowedDelegateModel(model) && !!session && host.sessions.getByKey(parent) === session &&
    session.sessionKey === parent && session.userId === owner && session.agentId === agent &&
    session._currentTurnKey === turnKey && session._runningClientMessageId === message &&
    session._collabModeTurn === mode && !session.parentSessionKey && !session._turnReadOnly &&
    !session._advisorTurn && session.runner === adapter && adapter?.engineId === 'codex' &&
    adapter.model === model && !adapter.executionBackend && !nativeRuns.stopSignal(parent)?.aborted &&
    authorized() === true

  const fresh = () => !managedProcesses.has(r) && !r.proc && !r.processing && !r.threadId && !r.attached &&
    !r._spawnPromise && !r._preheatPromise && !r.queue.length && !used.has(signal) && live()
  if (!owner || !message || !turnKey || !cwd ||
      !isTopLevelInteractiveSessionKey(parent) || !isTopLevelCollabAgent(agent) ||
      (mode !== 'team' && mode !== 'swarm') || !isCodexManagedProbeModel(model) ||
      !host._memberDelegateGuard || !fresh() || nativeRuns.recover(parent, message)) deny()

  const broker = await openManagedBroker(call => admit?.(call) === true)
  const close = () => { closed = true; admit = undefined; broker.close() }
  const stop = () => {
    close()
    if (child && r.proc === child) {
      if (session === host.sessions.getByKey(parent) && session?._currentTurnKey === turnKey &&
          session._runningClientMessageId === message) nativeRuns.requestStop(parent)
      const children = r.nativeDelegation?.children
      const turn = r.activeTurnId
      const completion = r.currentTurnCompleter
      const spent = nativeRuns.capacity(parent).spent
      if (!children || !turn || !completion || !spent) return void runner.interrupt()
      const interruptParent = () => {
        if (r.proc === child && r.activeTurnId === turn && r.currentTurnCompleter === completion) runner.interrupt()
      }
      void children.stopAndDrain(p => r.sendRequest('turn/interrupt', p), spent)
        .then(interruptParent, interruptParent)
    }
  }
  // Ownership can change across every await, including listen(). Do not stop
  // another invocation that got this runner in the meantime.
  let owned = false
  try {
    if (!fresh() || !nativeRuns.claimManaged(parent, turnKey, message)) deny()
    used.add(signal)
    managedProcesses.set(r, {
      beforeSpawn() {
        if (child || !live()) deny()
        return broker.key
      },
      attach(proc) {
        child = proc
        proc.once('close', close)
      },
      async request(method, params, send) {
        if (!child || r.proc !== child || !live()) deny()
        const p = asRecord(params)
        if (method === 'thread/start') {
          if (threadSent || p.cwd !== cwd || p.model !== model) deny()
          threadSent = true
          const response = await send(ultra ? ultra.ultraThreadParams(p) : { ...p, ephemeral: true })
          const started = response as CodexManagedScope['started']
          const thread = started?.thread
          const version = String(asRecord(r.initializedPayload).userAgent).split(' ')[0].split('/')[1]
          if (!thread?.id || thread.parentThreadId !== null || thread.cliVersion !== version ||
              thread.model !== model || started.model !== model || thread.cwd !== cwd || started.cwd !== cwd ||
              asRecord(thread).ephemeral !== true || !live()) deny()
          const [listing, req] = await Promise.all([
            r.sendRequest('hooks/list', { cwds: [cwd] }),
            r.sendRequest('configRequirements/read', {}),
          ])
          const requirements = asRecord(req).requirements
          if (!live() || !managedSpawnVerified(version, managedCommand, cwd, requirements, listing)) deny()
          if (ultra) {
            const catalogue = await r.sendRequest('model/list', { limit: 100, includeHidden: true })
            if (!live() || !ultra.ultraInCatalogue(catalogue, model)) deny()
          }
          root = { started, version, thread: thread.id, cwd, command: managedCommand, listing, requirements }
          return response
        }
        const collab = asRecord(p.collaborationMode)
        const completion = r.currentTurnCompleter
        if (method !== 'turn/start' || turnSent || !root || !completion || r.threadId !== root.thread ||
            p.threadId !== root.thread || p.model !== model || collab.mode !== 'default' ||
            asRecord(collab.settings).model !== model || asRecord(collab.settings).reasoning_effort !== 'max') deny()
        turnSent = true
        const response = await send(ultra ? ultra.ultraTurnParams(p) : params)
        const turn = asRecord(asRecord(response).turn).id
        if (typeof turn !== 'string' || !turn || !live()) deny()
        const thread = root.thread
        admit = bindCodexManagedAdmission(host, parent, { ...root, turn,
          authorized: () => live() && r.proc === child && r.threadId === thread &&
            r.currentTurnCompleter === completion && r.activeTurnId === turn })
        if (!admit) deny()
        return response
      },
    })
    owned = true
    signal.addEventListener('abort', stop, { once: true })
    await runner.submit(text, message)
  } finally {
    signal.removeEventListener('abort', stop)
    close()
    if (owned) {
      // Fence reuse without retaining the entire session or the signing key.
      managedProcesses.set(r, { beforeSpawn: deny, attach: deny, request: async () => deny() })
      try { await runner.shutdown() } finally {
        if (!turnSent) nativeRuns.finish(parent, turnKey)
      }
    }
  }
}
