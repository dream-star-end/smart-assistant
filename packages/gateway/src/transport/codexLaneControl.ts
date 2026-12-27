/**
 * Narrow master compatibility exports for retired `codex-app-server-v1` commissioning (OCV5-928).
 * Production commissioning runs exclusively through `remotePool/verificationWorker.ts` (`remote-driver-v4`),
 * while `CodexSshHost(..., true)` preserves stop-only `fence-stop` + `prove-stopped` recovery for
 * pre-cutover `remote_agent_bindings` rows (`engine='codex', state='unknown', remote_start_attempted=true`).
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import type { Server } from 'node:http'
import { isAbsolute } from 'node:path'
import type { RemoteCcTarget } from '../cc5SshHost.js'
import { readJsonLines } from './remoteControllerFrames.js'
export type { RemoteCcTarget } from '../cc5SshHost.js'
export { commissioningLines } from './remoteControllerFrames.js'

function codexRecoveryNeed(ok: unknown, code = 'CODEX_REMOTE_INVALID'): asserts ok {
  if (!ok) throw new Error(code)
}

export interface CodexLaneSpec {
  controllerPath: string
  manifest: {
    version: 1
    engine: 'codex'
    root: string
    operationId: string
    runId: string
    generation: string
    profileId: string
    authEpoch: string
    model: string
    nativeThreadId: string | null
    codexHome: string
    controllerSha256: string
    cliSha256: string
    nativeSha256: string
  }
  modelList: Array<Record<string, unknown>>
  modelCatalog: { models: Array<Record<string, unknown>> }
}

export interface CodexPreflight {
  memoryOk: boolean
  code?: 'REMOTE_NODE_MEMORY_EXHAUSTED' | 'REMOTE_NODE_TASKS_EXHAUSTED'
  activeSessions: number
}

export type LegacyCodexSshSpawner = (args: string[]) => ChildProcessWithoutNullStreams

const defaultSshSpawner: LegacyCodexSshSpawner = (args) =>
  spawn('/usr/bin/ssh', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  })

/**
 * @deprecated Retired legacy host transport (OCV5-928).
 * Fails closed (`CODEX_REMOTE_V1_RETIRED`) for all live launch/provision/preflight callers;
 * permits ONLY `restoreExisting === true` stop-proof recovery (`fence-stop` + `prove-stopped`).
 */
export class CodexSshHost {
  private readonly target: RemoteCcTarget
  private readonly spec: CodexLaneSpec
  private readonly spawnSsh: LegacyCodexSshSpawner
  private readonly customSpawner: boolean
  private stopEvidence?: { fence: Record<string, unknown>; proof: Record<string, unknown> }
  private stopping?: Promise<{ remoteStopped: true; noHostEffect?: boolean }>

  get verifiedStopEvidence(): unknown {
    return this.stopEvidence ? structuredClone(this.stopEvidence) : undefined
  }

  constructor(
    target?: RemoteCcTarget,
    spec?: CodexLaneSpec,
    spawnSsh?: LegacyCodexSshSpawner,
    restoreExisting = false,
  ) {
    if (restoreExisting !== true || !target || !spec) {
      throw new Error('CODEX_REMOTE_V1_RETIRED')
    }
    const tail = spec.manifest.root.split('/').at(-1) ?? ''
    codexRecoveryNeed(
      /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(target.host) &&
        /^[a-z_][a-z0-9_-]{0,31}$/.test(target.user) &&
        target.user !== 'root' &&
        Number.isInteger(target.port) &&
        target.port > 0 &&
        target.port <= 65535 &&
        spec.manifest.root.startsWith(`/home/${target.user}/oc-codexremote-`) &&
        /^[a-z0-9-]{16,60}$/.test(tail.replace('oc-codexremote-', '')) &&
        /^\/opt\/openclaude\/codex-remote\/[a-f0-9]{64}\/codex-host-controller\.py$/.test(
          spec.controllerPath,
        ) &&
        spec.controllerPath.includes(spec.manifest.controllerSha256),
    )
    this.target = target
    this.spec = spec
    this.customSpawner = spawnSsh !== undefined
    this.spawnSsh = spawnSsh ?? defaultSshSpawner
  }

  async preflight(): Promise<CodexPreflight> {
    throw new Error('CODEX_REMOTE_V1_RETIRED')
  }

  async provision(): Promise<void> {
    throw new Error('CODEX_REMOTE_V1_RETIRED')
  }

  open(): ChildProcessWithoutNullStreams {
    throw new Error('CODEX_REMOTE_V1_RETIRED')
  }

  private async verifyKeyFilesAsync(): Promise<void> {
    const currentUid = process.getuid?.()
    for (const filePath of [this.target.keyPath, this.target.knownHostsPath]) {
      codexRecoveryNeed(isAbsolute(filePath))
      const st = await lstat(filePath)
      const validUid =
        st.uid === 0 || (this.customSpawner && filePath.startsWith('/tmp/') && st.uid === currentUid)
      codexRecoveryNeed(
        st.isFile() &&
          !st.isSymbolicLink() &&
          validUid &&
          st.nlink === 1 &&
          (st.mode & 0o022) === 0,
      )
      if (filePath === this.target.keyPath) {
        codexRecoveryNeed((st.mode & 0o077) === 0)
      }
    }
  }

  private openRecoveryChannel(role: 'fence-stop' | 'prove-stopped'): ChildProcessWithoutNullStreams {
    const t = this.target
    const quote = (x: string) => `'${x.replaceAll("'", "'\\''")}'`
    const command = [
      '/usr/bin/python3',
      '-I',
      '-B',
      this.spec.controllerPath,
      role,
      this.spec.manifest.root,
    ]
      .map(quote)
      .join(' ')
    return this.spawnSsh([
      '-F',
      'none',
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `UserKnownHostsFile=${t.knownHostsPath}`,
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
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
      '-i',
      t.keyPath,
      '-p',
      String(t.port),
      `${t.user}@${t.host}`,
      command,
    ])
  }

  private async runRecoveryControl(
    role: 'fence-stop' | 'prove-stopped',
    packet?: unknown,
  ): Promise<Record<string, unknown>> {
    const child = this.openRecoveryChannel(role)
    const rows: Array<Record<string, unknown>> = []
    return await new Promise((resolve, reject) => {
      let failed = false
      const fail = (err: Error) => {
        if (failed) return
        failed = true
        clearTimeout(timer)
        reject(err)
        child.kill('SIGTERM')
      }
      const timer = setTimeout(() => fail(new Error('CODEX_CONTROL_UNKNOWN')), 30_000)
      timer.unref()
      readJsonLines(
        child,
        (raw) => {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            fail(new Error('CODEX_FRAME_INVALID'))
          } else if (rows.length > 0) {
            fail(new Error('CODEX_CONTROL_INVALID'))
          } else {
            rows.push(raw as Record<string, unknown>)
          }
        },
        fail,
      )
      child.once('close', (code) => {
        clearTimeout(timer)
        if (failed) return
        if (code !== 0 || rows.length !== 1) reject(new Error('CODEX_CONTROL_UNKNOWN'))
        else resolve(rows[0]!)
      })
      child.stdin.end(packet === undefined ? undefined : `${JSON.stringify(packet)}\n`)
    })
  }

  private checkScopeIdentity(
    s: Record<string, unknown>,
    bootId: string,
    seen: Set<string>,
  ): string {
    for (const k of ['operationId', 'runId', 'generation', 'profileId', 'authEpoch'] as const) {
      codexRecoveryNeed(s[k] === this.spec.manifest[k])
    }
    codexRecoveryNeed(
      s.controllerSha256 === this.spec.manifest.controllerSha256 &&
        s.bootId === bootId &&
        typeof s.unit === 'string' &&
        /^oc-codex-[a-f0-9]{32}\.scope$/.test(s.unit) &&
        !seen.has(s.unit) &&
        typeof s.cgroup === 'string' &&
        s.cgroup.endsWith(`/${s.unit}`),
    )
    return s.unit as string
  }

  private checkScopeInode(s: Record<string, unknown>): void {
    codexRecoveryNeed(
      s.populated === 0 &&
        typeof s.domainRemoved === 'boolean' &&
        typeof s.dev === 'number' &&
        Number.isSafeInteger(s.dev) &&
        s.dev > 0 &&
        typeof s.inode === 'number' &&
        Number.isSafeInteger(s.inode) &&
        s.inode > 0,
    )
  }

  private checkProof(row: Record<string, unknown>): void {
    codexRecoveryNeed(row.version === 1)
    for (const k of [
      'engine',
      'operationId',
      'runId',
      'generation',
      'profileId',
      'authEpoch',
    ] as const) {
      codexRecoveryNeed(row[k] === this.spec.manifest[k])
    }
    codexRecoveryNeed(
      row.remoteStopped === true &&
        typeof row.bootId === 'string' &&
        /^[a-f0-9-]{36}$/.test(row.bootId) &&
        Array.isArray(row.scopes) &&
        row.scopes.length <= 2,
    )
    const seen = new Set<string>()
    for (const rawScope of row.scopes) {
      codexRecoveryNeed(
        Boolean(rawScope) && typeof rawScope === 'object' && !Array.isArray(rawScope),
      )
      const s = rawScope as Record<string, unknown>
      seen.add(this.checkScopeIdentity(s, row.bootId as string, seen))
      this.checkScopeInode(s)
    }
  }

  stop(): Promise<{ remoteStopped: true; noHostEffect?: boolean }> {
    return (this.stopping ??= (async () => {
      await this.verifyKeyFilesAsync()
      const fence = await this.runRecoveryControl('fence-stop', this.spec.manifest)
      this.checkProof(fence)
      const proof = await this.runRecoveryControl('prove-stopped')
      this.checkProof(proof)
      codexRecoveryNeed(proof.bootId === fence.bootId)
      const scopes = proof.scopes as unknown[]
      this.stopEvidence = structuredClone({ fence, proof })
      return { remoteStopped: true as const, noHostEffect: scopes.length === 0 }
    })().catch((err) => {
      this.stopping = undefined
      throw err
    }))
  }
}

/** @deprecated Retired legacy master relay (OCV5-928); fails closed on construction. */
export class CodexRemoteRelay {
  declare readonly controlServer: Server
  declare readonly toolServer: Server

  constructor(..._args: unknown[]) {
    throw new Error('CODEX_REMOTE_V1_RETIRED')
  }

  async stop(): Promise<{ remoteStopped: true }> {
    throw new Error('CODEX_REMOTE_V1_RETIRED')
  }
}
