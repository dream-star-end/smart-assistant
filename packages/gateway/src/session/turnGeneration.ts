/**
 * Hot code, single state owner. A generation contains only turn functions;
 * storage, dispatch, leases, runner objects and the WS remain in the boot host.
 */
import nodeModule from 'node:module'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { executionLinkVerifier } from './turnExecutionLink.js'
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

type Generation = { release: string; core?: TurnCore }
type Pin = { generation: Generation; refs: number }
type Status = 'boot' | 'ready' | 'bridged' | 'disabled' | 'incompatible' | 'rejected' | 'capacity'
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

// Both ancestors are root-owned and mounted read-only by the local supervisor.
// Nothing here accepts a URL, path or source string from a client or a turn.
export function sealedTurnSource(): TurnSource {
  return {
    canBridge: executionLinkVerifier(readSealed),
    async pointer() {
      const dir = await lstat(DIR)
      if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o022) !== 0) throw new Error('bad turn root')
      return (await readSealed(join(DIR, 'current.json'), 1024)).toString('utf8')
    },
    async load(digest) {
      if (!SHA.test(digest)) throw new Error('invalid digest')
      const path = join(DIR, digest + '.mjs')
      const bytes = await readSealed(path, 2 * 1024 * 1024)
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('invalid turn core')
      // esbuild folds the short-circuit expression, but preserves an if (false)
      // block (including the dynamic import) in non-minified daemon bundles.
      const core = (typeof __OC_SELFHOST_DAEMON__ === 'undefined' || !__OC_SELFHOST_DAEMON__)
        && linkSealedCore(path, bytes, () => import('./sealedTurnSlot.js'))
      if (!core) throw new Error('turn generations require the container gateway')
      return core
    },
  }
}

export class TurnGenerations {
  private readonly scope = new AsyncLocalStorage<Generation>()
  private readonly pins = new Map<string, Pin>()
  private readonly loaded = new Set<string>()
  private current: Generation
  private state: Status = 'boot'
  private applied?: string
  private fullTarget?: string
  private pending?: Promise<void>
  private calls = 0

  constructor(
    private readonly host: TurnHost,
    private readonly source: TurnSource,
    private readonly bootProjection: PeekProjection,
  ) {
    this.current = { release: host.release }
  }

  private reset(state: Status): void {
    this.current = { release: this.host.release }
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
      || next.image !== this.host.image || next.boot !== this.host.boot) return this.reset('incompatible')
    const bridge = next.abi !== this.host.abi
    if (next.release === this.host.release) return this.reset(bridge ? 'incompatible' : 'boot')
    if (bridge) {
      if (next.imageReady !== true || typeof next.bundle !== 'string' || !/^[0-9a-f]{12}$/.test(next.bundle)
        || !await this.source.canBridge?.(this.host.abi, next.abi, next.sha256)) return this.reset('incompatible')
      if (await this.source.pointer() !== raw) return this.reset('boot')
    }
    if (!this.loaded.has(next.sha256) && this.loaded.size >= MAX_GENERATIONS) {
      // A full ESM cache cannot be evicted. Keep the last verified generation
      // for new work instead of silently rolling it back to boot. The master
      // will drain this exact target through the normal single-writer path.
      if (await this.source.pointer() !== raw) return this.reset('boot')
      this.applied = undefined
      this.fullTarget = next.release
      this.state = 'capacity'
      return
    }
    this.loaded.add(next.sha256)
    const core = await this.source.load(next.sha256)
    if (!isTurnCore(core)) return this.reset('rejected')
    // A rollback or superseding deployment may have won while import was pending.
    if (await this.source.pointer() !== raw) return this.reset('boot')
    this.current = { release: next.release, core }
    this.fullTarget = undefined
    // Only the execution cohort moved. Do not satisfy serves(), stop the
    // writer handoff, or release verification callbacks on an old host.
    this.state = bridge ? 'bridged' : 'ready'
    this.applied = raw
  }

  // Synchronous pin before any await; the existing admission checks still own
  // ordering. Never replay an already-started call on failure.
  async run<T>(key: string, invoke: (core?: TurnCore) => Promise<T>): Promise<T> {
    const pin = this.pins.get(key) ?? { generation: this.current, refs: 0 }
    this.pins.set(key, pin)
    pin.refs++
    this.calls++
    try {
      return await this.scope.run(pin.generation, () => invoke(pin.generation.core))
    } finally {
      if (--pin.refs === 0) this.pins.delete(key)
    }
  }

  pinned(): TurnCore | undefined {
    return this.scope.getStore()?.core
  }

  // Snapshot once per independent read, not once per await. A boot pin has
  // no core; do not accidentally advance such a pin to the current module.
  peekProjection(): PeekProjection {
    return (this.scope.getStore() ?? this.current).core?.peekProjection ?? this.bootProjection
  }

  serves(target: string): boolean {
    return this.state === 'ready' && this.current.release === target
  }

  health() {
    let oldCalls = 0
    for (const pin of this.pins.values()) {
      if (pin.generation.release !== this.current.release) oldCalls += pin.refs
    }
    return {
      base: this.host.release, active: this.current.release, state: this.state,
      ...(this.fullTarget ? { capacityTarget: this.fullTarget } : {}),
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
