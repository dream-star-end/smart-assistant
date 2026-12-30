/**
 * Hot code, single state owner. A generation contains only turn functions;
 * storage, dispatch, leases, runner objects and the WS remain in the boot host.
 */
import nodeModule from 'node:module'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { CodexTurnProgram } from '../engine/codexTurnProgram.js'
import { codexPortVerifier, type AttemptModule } from './turnCodexPort.js'
import { executionLinkVerifier } from './turnExecutionLink.js'
import { driverVerifier, type VerifiedDriver } from './turnDriverReceipt.js'
import { reclaimableTurnFactory } from './turnFactory.js'
import { withTurnPlanner, type PlanTarget } from '../transport/turnPlanClient.js'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PeekProjection } from '../assistant/peekProjection.js'

// Defined only by the selfhost daemon bundler. A shared gateway import must
// never give a host daemon the container's hot-code loader.
declare const __OC_SELFHOST_DAEMON__: boolean

export interface TurnCore {
  peekProjection: PeekProjection
  submit: typeof import('../sessionSubmit.js').submit
  runOneTurnWithRetry: typeof import('../sessionTurnRunner.js').runOneTurnWithRetry
  _runOneTurn: typeof import('../sessionTurnRunner.js')._runOneTurn
}

type Generation = { release: string; core?: TurnCore; program?: CodexTurnProgram; factory?: string; scheduler?: VerifiedDriver }
type Pin = { generation: Generation; refs: number; planner?: PlanTarget }
type Status = 'boot' | 'ready' | 'bridged' | 'portable' | 'program' | 'disabled' | 'incompatible' | 'rejected' | 'capacity'
type Candidate = TurnHost & { sha256: string; imageReady?: boolean; bundle?: string; planner?: unknown }
const RELEASE = /^rel-[a-f0-9]{12}$/
const SHA = /^[a-f0-9]{64}$/
const MAX_GENERATIONS = 12 // Node cannot unload an ESM namespace. Bound imports, even failed imports.
const DIR = '/run/oc/platform/turn-generations'
const BASE_ABI = '/opt/openclaude/packages/gateway/dist/turn-core.abi'

export interface TurnHost {
  release: string
  image: string
  boot: string
  abi: string
}

export function isTurnCore(value: unknown): value is TurnCore {
  const mod = value as Partial<TurnCore> | null
  return typeof mod?.submit === 'function' && typeof mod.runOneTurnWithRetry === 'function'
    && typeof mod._runOneTurn === 'function'
    && typeof mod.peekProjection?.select === 'function' && typeof mod.peekProjection.project === 'function'
}

async function readSealed(path: string, max: number): Promise<Buffer> {
  const file = await lstat(path)
  if (!file.isFile() || file.uid !== 0 || (file.mode & 0o022) !== 0 || file.size > max) {
    throw new Error('unsealed turn artifact')
  }
  const bytes = await readFile(path)
  if (bytes.length !== file.size) throw new Error('changed turn artifact')
  return bytes
}

export interface TurnSource {
  pointer(): Promise<string>
  load(digest: string): Promise<unknown>
  prepareCore?(digest: string): Promise<{ identity: string; load(): Promise<unknown>; factory?: ReturnType<typeof reclaimableTurnFactory> }>
  attemptModule?(base: string, target: string, digest: string): Promise<AttemptModule | undefined>
  scheduler?: ReturnType<typeof driverVerifier>
  canBridge?(base: string, target: string, digest: string): Promise<boolean>
}

// Node 22 container only. Use the already verified buffer for the single
// static ESM slot: never reopen a mutable path between validation and linking.
// Preserve the content-addressed URL for native module identity on rollback.
// Only turnGeneration may resolve this slot. Other imports, including all
// absolute boot references in the artifact, go through the normal loader.
let linking = false
async function linkSealedCore(path: string, bytes: Buffer, loadSlot: () => Promise<unknown>) {
  // refresh() is single-flight. A second source must not intercept an in-flight slot.
  if (linking || typeof nodeModule.registerHooks !== 'function') throw new Error('turn linker unavailable')
  const url = pathToFileURL(path).href
  let selected = false
  const hooks = nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (selected || context.parentURL !== import.meta.url || specifier !== './sealedTurnSlot.js') {
        return next(specifier, context)
      }
      selected = true
      return { url, format: 'module', shortCircuit: true }
    },
    load(target, context, next) {
      if (!selected || target !== url) return next(target, context)
      return { format: 'module', source: bytes, shortCircuit: true }
    },
  })
  linking = true
  try {
    const core = await loadSlot()
    if (!selected) throw new Error('unresolved turn slot')
    return core
  } finally {
    hooks.deregister()
    linking = false
  }
}

// Receipts bind a particular release, not the lifetime of its executable.
// Match ASCII lines at byte zero only (latin1 preserves byte offsets). An
// unrecognized envelope costs an extra slot rather than aliasing programs.
const RECEIPT = /^\/\/ oc-turn-execution-v1 [a-f0-9]{64} [a-f0-9]{64}\n(?:\/\/ oc-codex-attempt-v1 [a-f0-9]{64} [a-f0-9]{64} [A-Za-z0-9+/]{1,21846}={0,2}\n)?(?:\/\/ oc-turn-port-v1 [a-f0-9]{64} [a-f0-9]{64}\n)?/
function executableIdentity(bytes: Buffer, digest: string) {
  const prefix = bytes.subarray(0, 24 * 1024).toString('latin1')
  const offset = RECEIPT.exec(prefix)?.[0].length
  if (!offset || prefix.startsWith('// oc-', offset) || prefix.startsWith('#!', offset)) return digest
  return createHash('sha256').update(bytes.subarray(offset)).digest('hex')
}

// Both ancestors are root-owned and mounted read-only by the local supervisor.
// Nothing here accepts a URL, path or source string from a client or a turn.
export function sealedTurnSource(): TurnSource {
  let boot: Promise<unknown> | undefined
  function bootBindings() {
    // A single immutable namespace for the lifetime of this state owner.
    // Never import a candidate's bindings, even on the matching ABI path.
    const path = '/opt/openclaude/packages/gateway/dist/turn-core.mjs'
    return boot ??= readSealed(path, 2 * 1024 * 1024).then(bytes => link(path, bytes))
  }
  async function link(path: string, bytes: Buffer) {
    // Keep the single native ESM slot out of the master/egress builds.
    const loaded = (typeof __OC_SELFHOST_DAEMON__ === 'undefined' || !__OC_SELFHOST_DAEMON__)
      && await linkSealedCore(path, bytes, () => import('./sealedTurnSlot.js'))
    if (!loaded) throw new Error('turn generations require the container gateway')
    return loaded
  }
  async function prepareCore(digest: string) {
    if (!SHA.test(digest)) throw new Error('invalid digest')
    const bytes = await readSealed(join(DIR, digest + '.mjs'), 2 * 1024 * 1024)
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('invalid turn core')
    // Never trust a supplied body hash. Keep the original authenticated
    // buffer for native linking, even when reusing a previous ESM identity.
    const identity = executableIdentity(bytes, digest)
    const factory = typeof __OC_SELFHOST_DAEMON__ !== 'undefined' && __OC_SELFHOST_DAEMON__
      ? undefined : reclaimableTurnFactory(bytes, digest, bootBindings)
    return { identity, factory, load: () => link(join(DIR, identity + '.core.mjs'), bytes) }
  }
  return {
    attemptModule: codexPortVerifier(readSealed, link),
    canBridge: executionLinkVerifier(readSealed),
    scheduler: typeof __OC_SELFHOST_DAEMON__ !== 'undefined' && __OC_SELFHOST_DAEMON__
      ? undefined : driverVerifier(readSealed),
    async pointer() {
      const dir = await lstat(DIR)
      if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o022) !== 0) throw new Error('bad turn root')
      return (await readSealed(join(DIR, 'current.json'), 1024)).toString('utf8')
    },
    prepareCore,
    async load(digest) { return (await prepareCore(digest)).load() },
  }
}

export class TurnGenerations {
  private readonly scope = new AsyncLocalStorage<{ generation?: Generation }>()
  private readonly pins = new Map<string, Pin>()
  private readonly loaded = new Set<string>()
  private current: Generation
  private state: Status = 'boot'
  private applied?: string
  private fullTarget?: string
  private pending?: Promise<void>
  private calls = 0
  private planner?: PlanTarget
  private readonly planStats = { remote: 0, localFallbacks: 0, open: 0 }

  constructor(
    private readonly host: TurnHost,
    private readonly source: TurnSource,
    private readonly bootProjection: PeekProjection,
  ) {
    this.current = { release: host.release }
  }

  private reset(state: Status): void {
    this.current = { release: this.host.release }
    this.planner = undefined
    this.state = state
    this.applied = undefined
    this.fullTarget = undefined
  }

  refresh(): Promise<void> {
    if (!this.pending) {
      this.pending = this.prepare().catch(() => this.reset('rejected')).finally(() => {
        this.pending = undefined
      })
    }
    return this.pending
  }

  private async prepare(): Promise<void> {
    const raw = await this.source.pointer()
    if (raw === this.applied) return
    const next = JSON.parse(raw)
    if (next?.disabled === true) return this.reset('disabled')
    if (next?.version !== 1 || typeof next.release !== 'string' || !RELEASE.test(next.release)
      || typeof next.sha256 !== 'string' || !SHA.test(next.sha256)) return this.reset('rejected')
    if (!SHA.test(this.host.abi) || typeof next.abi !== 'string' || !SHA.test(next.abi)
      || typeof next.image !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(next.image)
      || typeof next.boot !== 'string' || !/^[0-9a-f]{12}$/.test(next.boot)) return this.reset('incompatible')
    const target = next as Candidate
    if (target.release === this.host.release && target.abi !== this.host.abi) return this.reset('incompatible')
    if (target.image !== this.host.image || target.boot !== this.host.boot) {
      return this.portable(raw, target)
    }
    const bridge = next.abi !== this.host.abi || next.boot !== this.host.boot
    if (next.release === this.host.release) {
      this.reset(bridge ? 'incompatible' : 'boot')
      if (!bridge) {
        this.planner = this.planTarget(target)
        this.applied = raw
      }
      return
    }
    if (bridge) return this.bridge(raw, next)
    return this.activate(raw, next, false)
  }

  private planTarget(next: Candidate): PlanTarget | undefined {
    if (next.imageReady === true && typeof next.bundle === 'string' && /^[a-f0-9]{12}$/.test(next.bundle)
      && typeof next.planner === 'string' && /^[a-f0-9]{24}$/.test(next.planner)) {
      return { nonce: next.planner, digest: next.sha256, release: next.release }
    }
  }

  private async portable(raw: string, next: Candidate) {
    if (next.imageReady !== true || typeof next.bundle !== 'string' || !/^[a-f0-9]{12}$/.test(next.bundle)) {
      return this.reset('incompatible')
    }
    // Only the compile-time closed function graph travels. Every dependency,
    // including builtins and native addons, is supplied by the running host.
    // A foreign image must never be linked through the native ESM fallback.
    if (next.abi === this.host.abi || await this.source.canBridge?.(this.host.abi, next.abi, next.sha256)) {
      return this.activate(raw, next, true, undefined, true)
    }
    if (next.image === this.host.image) return this.bridge(raw, next)
    return this.partial(raw, next)
  }

  // Even a truly incompatible core can carry a self-contained all-engine
  // driver. It does not satisfy core verification or the writer handoff.
  private async partial(raw: string, next: Candidate) {
    const scheduler = await this.source.scheduler?.(this.host.abi, next.abi, next.sha256)
    if (await this.source.pointer() !== raw) return this.reset('boot')
    this.reset('incompatible')
    if (scheduler) this.current = { release: next.release, scheduler }
    this.planner = this.planTarget(next)
    if (this.planner || scheduler) this.applied = raw
  }

  private async bridge(raw: string, next: Candidate) {
    if (next.imageReady !== true || typeof next.bundle !== 'string' || !/^[0-9a-f]{12}$/.test(next.bundle)) {
      return this.reset('incompatible')
    }
    const full = next.boot === this.host.boot && await this.source.canBridge?.(this.host.abi, next.abi, next.sha256)
    const program = full ? undefined : await this.source.attemptModule?.(this.host.abi, next.abi, next.sha256)
    if (!full && !program) return this.partial(raw, next)
    if (await this.source.pointer() !== raw) return this.reset('boot')
    return this.activate(raw, next, true, program)
  }

  private async activate(raw: string, next: Candidate, bridge: boolean, attempt?: AttemptModule, portable = false) {
    const prepared = attempt ? undefined : await this.source.prepareCore?.(next.sha256)
    const identity = attempt ? 'codex:' + attempt.digest : prepared?.identity ?? next.sha256
    const generation: Generation = { release: next.release }
    const factory = prepared?.factory
    if (factory) {
      if (await this.source.pointer() !== raw) return this.reset('boot')
      // The current selection and live pins are the *only* strong roots.
      // Retired factories fall out of scope without a process restart.
      const found = this.current.factory === factory.identity ? this.current
        : [...this.pins.values()].find(p => p.generation.factory === factory.identity)?.generation
      const core = found?.core ?? await factory.instantiate()
      if (core !== undefined) {
        if (!isTurnCore(core)) return this.reset('rejected')
        generation.core = core
        generation.factory = factory.identity
      }
    }
    if (portable && !generation.core) return this.partial(raw, next)
    if (!generation.core && !this.loaded.has(identity) && this.loaded.size >= MAX_GENERATIONS) {
      // A full ESM cache cannot be evicted. Keep the last verified generation
      // for new work instead of silently rolling it back to boot. The master
      // will drain this exact target through the normal single-writer path.
      if (await this.source.pointer() !== raw) return this.reset('boot')
      this.applied = undefined
      this.planner = this.planTarget(next)
      this.fullTarget = next.release
      this.state = 'capacity'
      return
    }
    if (!generation.core) this.loaded.add(identity)
    if (attempt) {
      generation.scheduler = await this.source.scheduler?.(this.host.abi, next.abi, next.sha256)
      generation.program = await attempt.load()
    } else if (!generation.core) {
      const core = await (prepared ? prepared.load() : this.source.load(next.sha256))
      if (!isTurnCore(core)) return this.reset('rejected')
      generation.core = core
    }
    // A rollback or superseding deployment may have won while import was pending.
    if (await this.source.pointer() !== raw) return this.reset('boot')
    this.current = generation
    this.planner = this.planTarget(next)
    this.fullTarget = undefined
    // Neither partial mode certifies a complete writer or unlocks verification.
    this.state = attempt ? 'program' : portable ? 'portable' : bridge ? 'bridged' : 'ready'
    this.applied = raw
  }

  // Synchronous pin before any await; the existing admission checks still own
  // ordering. Never replay an already-started call on failure.
  async run<T>(key: string, invoke: (core?: TurnCore) => Promise<T>): Promise<T> {
    const pin = this.pins.get(key) ?? { generation: this.current, refs: 0, planner: this.planner }
    this.pins.set(key, pin)
    pin.refs++
    this.calls++
    const scope: { generation?: Generation } = { generation: pin.generation }
    try {
      return await this.scope.run(scope, () => withTurnPlanner(pin.planner, this.planStats, () => invoke(pin.generation.core)))
    } finally {
      // A runner may create long-lived timers inside a turn. Those resources
      // inherit the ALS cell, but must not root the entire executable forever.
      scope.generation = undefined
      if (--pin.refs === 0) this.pins.delete(key)
    }
  }

  pinnedDriver() { return this.scope.getStore()?.generation?.scheduler?.driver }

  pinnedProgram(): CodexTurnProgram | undefined {
    return this.scope.getStore()?.generation?.program
  }

  pinned(): TurnCore | undefined {
    return this.scope.getStore()?.generation?.core
  }

  // Snapshot once per independent read, not once per await. A boot pin has
  // no core; do not accidentally advance such a pin to the current module.
  peekProjection(): PeekProjection {
    const scope = this.scope.getStore()
    return (scope ? scope.generation : this.current)?.core?.peekProjection ?? this.bootProjection
  }

  serves(target: string): boolean {
    return this.state === 'ready' && this.current.release === target
  }

  health() {
    let oldCalls = 0
    const factories = new Set<string>()
    if (this.current.factory) factories.add(this.current.factory)
    for (const pin of this.pins.values()) {
      if (pin.generation.factory) factories.add(pin.generation.factory)
      if (pin.generation.release !== this.current.release) oldCalls += pin.refs
    }
    const driver = this.current.scheduler
    return {
      base: this.host.release, active: this.current.core ? this.current.release : this.host.release, state: this.state,
      ...(driver ? { engineDriver: { target: this.current.release, digest: driver.digest, identity: driver.identity,
        starts: driver.starts, requests: driver.requests } } : {}),
      ...(this.current.program ? { codexProgram: this.current.release } : {}),
      ...(this.fullTarget ? { capacityTarget: this.fullTarget } : {}),
      ...(this.state === 'portable' && this.current.factory && this.applied
        ? { portableDigest: JSON.parse(this.applied).sha256 as string } : {}),
      ...(factories.size ? { liveFactories: factories.size } : {}),
      ...(this.planner || this.planStats.remote || this.planStats.localFallbacks
        ? { planner: { target: this.planner?.release, ...this.planStats } } : {}),
      oldCalls, pinnedSessions: this.pins.size, calls: this.calls, imports: this.loaded.size,
    }
  }
}

let runtime: TurnGenerations | undefined

export function turnRuntime(): TurnGenerations | undefined { return runtime }

export function snapshotPeekProjection(bootProjection: PeekProjection): PeekProjection {
  return runtime?.peekProjection() ?? bootProjection
}

export function startTurnRuntime(bootProjection: PeekProjection, base: string | undefined): void {
  if (typeof __OC_SELFHOST_DAEMON__ !== 'undefined' && __OC_SELFHOST_DAEMON__) return
  if (runtime || !base || import.meta.url !== 'file:///opt/openclaude/packages/gateway/dist/session/turnGeneration.js') return
  const [release, image, boot] = base.split('|')
  if (!RELEASE.test(release) || !/^sha256:[a-f0-9]{64}$/.test(image) || !/^[a-f0-9]{12}$/.test(boot)) return
  // Pin submissions even when the asynchronous bootstrap is still in flight.
  const host = { release, image, boot, abi: '' }
  const lane = new TurnGenerations(host, sealedTurnSource(), bootProjection)
  runtime = lane
  void readSealed(BASE_ABI, 128).then(bytes => {
    const abi = bytes.toString().trim()
    if (!SHA.test(abi)) return
    host.abi = abi
    void lane.refresh()
    setInterval(() => { void lane.refresh() }, 2_000).unref()
  }).catch(() => { /* legacy or non-sealed builds stay on their boot code */ })
}
