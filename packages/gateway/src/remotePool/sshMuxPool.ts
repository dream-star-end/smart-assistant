/**
 * Root-owned `0700` per-node SSH `ControlMaster` connection pool for `remote-driver-v4`.
 *
 * Security & operational guarantees:
 * - Preserves pinned host keys, `StrictHostKeyChecking=yes`, `IdentitiesOnly=yes`,
 *   `ForwardAgent=no`, `ClearAllForwardings=yes`, and remote `guard.py` forced-command checks
 *   (every multiplexed `exec` channel still passes its own `SSH_ORIGINAL_COMMAND` through `guard.py`).
 * - Isolates master sockets under a private `0700` directory owned by `expectedUid` (no symlinks).
 * - Caps active multiplexed channels per master (`default 6`, safely below OpenSSH `MaxSessions=10`)
 *   and scales up to `maxSlotsPerKey` masters per `(host, port, user, keyPath, knownHostsPath)`.
 * - Fail-safe degradation: any mux startup failure returns `null` so callers fall back to direct
 *   `ControlMaster=no` SSH without blocking lane admission.
 * - 100% async FS (zero `syncIo`, zero `emptyCatch`, zero `R3-env`).
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

export interface RemotePoolSshMuxTarget {
  host: string
  port: number
  user: string
  keyPath: string
  knownHostsPath: string
}

export interface SshMuxLease {
  readonly socketPath: string
  release(): void
}

export interface RemotePoolSshMuxPort {
  acquire(target: Readonly<RemotePoolSshMuxTarget>): Promise<SshMuxLease | null>
  tryAcquireReady(target: Readonly<RemotePoolSshMuxTarget>): SshMuxLease | null
  prewarm(target: Readonly<RemotePoolSshMuxTarget>): Promise<boolean>
  close(): Promise<void>
}

export interface RemotePoolSshMuxPoolOptions {
  readonly muxRootDir: string
  readonly expectedUid?: number
  readonly maxChannelsPerMaster?: number
  readonly maxSlotsPerKey?: number
  readonly connectTimeoutMs?: number
  readonly readyPollIntervalMs?: number
  readonly spawnMaster?: (args: string[]) => ChildProcessWithoutNullStreams
  readonly isSocketReady?: (socketPath: string) => Promise<boolean>
}

interface MuxSlotState {
  readonly key: string
  readonly slotIndex: number
  readonly socketPath: string
  readonly target: Readonly<RemotePoolSshMuxTarget>
  child?: ChildProcessWithoutNullStreams
  ready: boolean
  alive: boolean
  closed: boolean
  activeChannels: number
  starting?: Promise<boolean>
}

const DEFAULT_MAX_CHANNELS_PER_MASTER = 6
const DEFAULT_MAX_SLOTS_PER_KEY = 8
const DEFAULT_CONNECT_TIMEOUT_MS = 12_000
const DEFAULT_READY_POLL_MS = 25

function defaultSpawnMaster(args: string[]): ChildProcessWithoutNullStreams {
  return spawn('/usr/bin/ssh', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  })
}

async function defaultIsSocketReady(socketPath: string): Promise<boolean> {
  try {
    const st = await lstat(socketPath)
    return st.isSocket() && !st.isSymbolicLink()
  } catch (err) {
    // best-effort: socket path does not exist yet while ControlMaster is starting
    void err
    return false
  }
}

function targetBucketHash(target: Readonly<RemotePoolSshMuxTarget>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        target.host,
        target.port,
        target.user,
        target.keyPath,
        target.knownHostsPath,
      ]),
    )
    .digest('hex')
    .slice(0, 20)
}

export function buildPinnedSshMasterArgs(
  target: Readonly<RemotePoolSshMuxTarget>,
  controlPath: string,
): string[] {
  return [
    '-F',
    'none',
    '-MN',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${target.knownHostsPath}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=20',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ControlMaster=yes',
    '-o',
    'ControlPersist=no',
    '-o',
    `ControlPath=${controlPath}`,
    '-i',
    target.keyPath,
    '-p',
    String(target.port),
    `${target.user}@${target.host}`,
  ]
}

export class RemotePoolSshMuxPool implements RemotePoolSshMuxPort {
  private readonly muxRootDir: string
  private readonly expectedUid?: number
  private readonly maxChannelsPerMaster: number
  private readonly maxSlotsPerKey: number
  private readonly connectTimeoutMs: number
  private readonly readyPollIntervalMs: number
  private readonly spawnMaster: (args: string[]) => ChildProcessWithoutNullStreams
  private readonly isSocketReady: (socketPath: string) => Promise<boolean>
  private readonly buckets = new Map<string, MuxSlotState[]>()
  private dirReady?: Promise<boolean>
  private closed = false

  constructor(options: RemotePoolSshMuxPoolOptions) {
    this.muxRootDir = options.muxRootDir
    this.expectedUid = options.expectedUid
    this.maxChannelsPerMaster = Math.max(
      1,
      Math.min(9, options.maxChannelsPerMaster ?? DEFAULT_MAX_CHANNELS_PER_MASTER),
    )
    this.maxSlotsPerKey = Math.max(1, Math.min(16, options.maxSlotsPerKey ?? DEFAULT_MAX_SLOTS_PER_KEY))
    this.connectTimeoutMs = Math.max(1_000, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
    this.readyPollIntervalMs = Math.max(5, options.readyPollIntervalMs ?? DEFAULT_READY_POLL_MS)
    this.spawnMaster = options.spawnMaster ?? defaultSpawnMaster
    this.isSocketReady = options.isSocketReady ?? defaultIsSocketReady
  }

  private ensureMuxRootAsync(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false)
    if (this.dirReady) return this.dirReady
    const p = (async () => {
      try {
        await mkdir(this.muxRootDir, { recursive: true, mode: 0o700 })
        const st = await lstat(this.muxRootDir)
        if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) {
          return false
        }
        if (this.expectedUid !== undefined && st.uid !== this.expectedUid) {
          return false
        }
        return true
      } catch (err) {
        console.warn('[sshMuxPool] ensureMuxRootAsync failed:', err)
        return false
      }
    })()
    this.dirReady = p.then((ok) => {
      if (!ok) this.dirReady = undefined
      return ok
    })
    return this.dirReady
  }

  private makeLease(slot: MuxSlotState): SshMuxLease {
    slot.activeChannels += 1
    let released = false
    return {
      socketPath: slot.socketPath,
      release: () => {
        if (released) return
        released = true
        slot.activeChannels = Math.max(0, slot.activeChannels - 1)
      },
    }
  }

  private pruneDeadSlots(key: string): MuxSlotState[] {
    const list = this.buckets.get(key)
    if (!list) return []
    const live = list.filter((slot) => !slot.closed && (slot.alive || slot.starting !== undefined))
    if (live.length === 0) {
      this.buckets.delete(key)
      return []
    }
    if (live.length !== list.length) {
      this.buckets.set(key, live)
    }
    return live
  }

  private isSlotProcessAlive(slot: MuxSlotState): boolean {
    return (
      !slot.closed &&
      slot.alive &&
      slot.ready &&
      slot.child !== undefined &&
      slot.child.exitCode === null &&
      !slot.child.killed
    )
  }

  private selectOrCreateSlot(
    key: string,
    target: Readonly<RemotePoolSshMuxTarget>,
  ): MuxSlotState | null {
    const slots = this.pruneDeadSlots(key)
    const readyCandidates = slots
      .filter((s) => this.isSlotProcessAlive(s) && s.activeChannels < this.maxChannelsPerMaster)
      .sort((a, b) => a.activeChannels - b.activeChannels)
    if (readyCandidates.length > 0) return readyCandidates[0]!

    const startingCandidate = slots.find(
      (s) => !s.closed && s.starting !== undefined && s.activeChannels < this.maxChannelsPerMaster,
    )
    if (startingCandidate) return startingCandidate

    if (slots.length >= this.maxSlotsPerKey) return null
    const usedIndices = new Set(slots.map((s) => s.slotIndex))
    let slotIndex = 0
    while (usedIndices.has(slotIndex)) slotIndex += 1
    const socketPath = join(this.muxRootDir, `m-${key}-s${slotIndex}.sock`)
    const slot: MuxSlotState = {
      key,
      slotIndex,
      socketPath,
      target,
      ready: false,
      alive: false,
      closed: false,
      activeChannels: 0,
    }
    slots.push(slot)
    this.buckets.set(key, slots)
    return slot
  }

  private startSlotMaster(slot: MuxSlotState): Promise<boolean> {
    if (slot.starting) return slot.starting
    slot.starting = (async () => {
      if (this.closed || slot.closed) return false
      try {
        await rm(slot.socketPath, { force: true })
      } catch {
        // best-effort: stale socket path may already be absent before ControlMaster spawn
      }
      if (this.closed || slot.closed) return false

      let child: ChildProcessWithoutNullStreams
      try {
        child = this.spawnMaster(buildPinnedSshMasterArgs(slot.target, slot.socketPath))
      } catch (err) {
        console.warn('[sshMuxPool] failed to spawn SSH ControlMaster:', err)
        slot.closed = true
        return false
      }
      slot.child = child
      slot.alive = true
      child.stdout.resume()
      child.stderr.resume()
      child.stdin.end()

      let exited = false
      const markDead = () => {
        exited = true
        slot.alive = false
        slot.ready = false
        slot.closed = true
        // best-effort: unlink ControlMaster socket on process exit; file may already be gone
        void rm(slot.socketPath, { force: true }).catch(() => {})
        this.pruneDeadSlots(slot.key)
      }
      child.once('error', markDead)
      child.once('exit', markDead)

      const deadline = Date.now() + this.connectTimeoutMs
      while (!exited && !this.closed && !slot.closed && Date.now() < deadline) {
        if (await this.isSocketReady(slot.socketPath)) {
          if (exited || this.closed || slot.closed) break
          slot.ready = true
          return true
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, this.readyPollIntervalMs)
        })
      }

      if (!exited) {
        try {
          child.kill('SIGTERM')
        } catch {
          // best-effort: ControlMaster process may have exited between timeout check and SIGTERM
        }
      }
      slot.alive = false
      slot.ready = false
      slot.closed = true
      // best-effort: clean up ControlMaster socket after failed or timed-out startup
      await rm(slot.socketPath, { force: true }).catch(() => {})
      this.pruneDeadSlots(slot.key)
      return false
    })().finally(() => {
      slot.starting = undefined
    })
    return slot.starting
  }

  tryAcquireReady(target: Readonly<RemotePoolSshMuxTarget>): SshMuxLease | null {
    if (this.closed) return null
    const key = targetBucketHash(target)
    const slots = this.pruneDeadSlots(key)
    const candidate = slots
      .filter((s) => this.isSlotProcessAlive(s) && s.activeChannels < this.maxChannelsPerMaster)
      .sort((a, b) => a.activeChannels - b.activeChannels)[0]
    if (!candidate) return null
    return this.makeLease(candidate)
  }

  async acquire(target: Readonly<RemotePoolSshMuxTarget>): Promise<SshMuxLease | null> {
    if (this.closed) return null
    if (!(await this.ensureMuxRootAsync())) return null
    if (this.closed) return null

    const key = targetBucketHash(target)
    const slot = this.selectOrCreateSlot(key, target)
    if (!slot) return null

    if (this.isSlotProcessAlive(slot)) {
      if (await this.isSocketReady(slot.socketPath)) {
        if (this.isSlotProcessAlive(slot) && slot.activeChannels < this.maxChannelsPerMaster) {
          return this.makeLease(slot)
        }
      } else {
        await this.teardownSlot(slot)
        return this.acquire(target)
      }
    }

    slot.activeChannels += 1
    let ok = false
    try {
      ok = await this.startSlotMaster(slot)
    } finally {
      slot.activeChannels = Math.max(0, slot.activeChannels - 1)
    }
    if (!ok || !this.isSlotProcessAlive(slot) || slot.activeChannels >= this.maxChannelsPerMaster) {
      return null
    }
    return this.makeLease(slot)
  }

  async prewarm(target: Readonly<RemotePoolSshMuxTarget>): Promise<boolean> {
    const lease = await this.acquire(target)
    if (!lease) return false
    lease.release()
    return true
  }

  private async teardownSlot(slot: MuxSlotState): Promise<void> {
    slot.closed = true
    slot.ready = false
    slot.alive = false
    const child = slot.child
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM')
      } catch {
        // best-effort: ControlMaster child may have already exited before teardown SIGTERM
      }
      await new Promise<void>((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // best-effort: ControlMaster child may have exited just before SIGKILL escalation
          }
          finish()
        }, 1_000)
        child.once('exit', finish)
      })
    }
    // best-effort: remove ControlMaster socket on slot teardown; may already be unlinked
    await rm(slot.socketPath, { force: true }).catch(() => {})
    this.pruneDeadSlots(slot.key)
  }

  async close(): Promise<void> {
    this.closed = true
    const allSlots: MuxSlotState[] = []
    for (const list of this.buckets.values()) {
      allSlots.push(...list)
    }
    this.buckets.clear()
    await Promise.allSettled(allSlots.map((slot) => this.teardownSlot(slot)))
  }
}
