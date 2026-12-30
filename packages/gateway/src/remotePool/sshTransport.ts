/**
 * Shared SSH & sandbox host transport (`remote-driver-v4`) invoking `scripts/agent-remote/core/controller.py`.
 *
 * Security invariants:
 * - SSH transport enforces `ControlMaster=no`, `ControlPath=none`, `BatchMode=yes`, `StrictHostKeyChecking=yes`,
 *   `IdentitiesOnly=yes`, `ForwardAgent=no`, `ClearAllForwardings=yes`.
 * - Stop requires BOTH `fence-stop` and `prove-stopped` with matching `bootId`, empty cgroup (`populated === 0`),
 *   and verified `dev`/`inode` identity before returning `{ remoteStopped: true }`.
 */
import { readJsonLines } from '../transport/remoteControllerFrames.js'
export { readJsonLines }
import { processHome } from '../settings/toolProcesses.js'
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { validateRemoteProbeSnapshot } from '@openclaude/protocol'
import type { RemoteCcTarget } from '../cc5SshHost.js'
import { type RemoteResourceCode, isRemoteResourceCode } from '../execEnv/remoteNodeMemory.js'
import {
  type RemoteNodeOs,
  isValidRemotePythonPath,
  isValidRemoteSshUser,
  normalizeRemoteNodeOs,
  resolveRemoteHomeDir,
  resolveRemoteTaskRootPrefix,
} from './nodePlatform.js'
import type { RemotePoolSshMuxPort, SshMuxLease } from './sshMuxPool.js'
import {
  type RemotePoolHostPort,
  type RemotePoolLaneSpec,
  type RemotePoolPreflight,
  type RemotePoolProbeOutput,
  remotePoolNeed,
} from './types.js'

const RETRYABLE_CONTROL_ROLES = new Set(['recycle-app', 'fence-stop', 'prove-stopped'])
const DEFAULT_CONTROL_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000]

type RemoteHostControlError = Error & {
  exitCode?: number | null
  rowCount?: number
}

export function buildPinnedSshArgs(
  target: RemoteCcTarget,
  controllerPath: string,
  role: string,
  root: string,
  muxSocketPath?: string,
): string[] {
  let nodeOs: RemoteNodeOs
  try {
    nodeOs = normalizeRemoteNodeOs(target.nodeOs)
  } catch {
    throw new Error('REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID')
  }
  const pythonPath = target.pythonPath ?? '/usr/bin/python3'
  remotePoolNeed(
    isValidRemotePythonPath(pythonPath, nodeOs),
    'REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID',
  )
  const quote = (val: string) => `'${val.replaceAll("'", "'\\''")}'`
  const remoteCmd = [pythonPath, '-I', '-B', controllerPath, role, root]
    .map(quote)
    .join(' ')
  return [
    '-F',
    'none',
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${target.knownHostsPath}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'ControlMaster=no',
    '-o',
    muxSocketPath ? `ControlPath=${muxSocketPath}` : 'ControlPath=none',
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
    target.keyPath,
    '-p',
    String(target.port),
    `${target.user}@${target.host}`,
    remoteCmd,
  ]
}

function attachMuxLeaseRelease(
  child: ChildProcessWithoutNullStreams,
  lease: SshMuxLease | null | undefined,
): ChildProcessWithoutNullStreams {
  if (!lease) return child
  let released = false
  const release = () => {
    if (released) return
    released = true
    lease.release()
  }
  child.once('close', release)
  child.once('error', release)
  return child
}

export class RemotePoolSshHost implements RemotePoolHostPort {
  private readonly opened = new Set<string>()
  private revoked = false
  private stopping?: Promise<{ remoteStopped: true; noHostEffect?: boolean }>
  private stopEvidence?: { fence: unknown; proof: unknown }

  constructor(
    private readonly spec: RemotePoolLaneSpec,
    private readonly spawnChannel: (
      role: string,
      taskRoot?: string,
      muxSocketPath?: string,
    ) => ChildProcessWithoutNullStreams,
    private readonly restoreExisting = false,
    private readonly muxAcquire?: {
      readonly acquire: () => Promise<SshMuxLease | null>
      readonly tryAcquireReady: () => SshMuxLease | null
    },
    private readonly controlRetryDelaysMs: readonly number[] = DEFAULT_CONTROL_RETRY_DELAYS_MS,
  ) {}

  static forSshTarget(
    target: RemoteCcTarget,
    spec: RemotePoolLaneSpec,
    spawnSsh: (args: string[]) => ChildProcessWithoutNullStreams = defaultSpawnSsh,
    restoreExisting = false,
    muxPool?: RemotePoolSshMuxPort,
  ): RemotePoolSshHost {
    assertValidSshHostAndController(target, spec.controllerPath, spec.controllerSha256)
    const nodeOs = normalizeRemoteNodeOs(target.nodeOs)
    const expectedPrefix = resolveRemoteTaskRootPrefix(target.user, nodeOs, target.homeDir)
    const suffix = spec.manifest.root.startsWith(expectedPrefix)
      ? spec.manifest.root.slice(expectedPrefix.length)
      : ''
    remotePoolNeed(
      spec.manifest.root.startsWith(expectedPrefix) && /^[a-z0-9-]{16,72}$/.test(suffix),
      'REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID',
    )
    assertPinnedSshFiles(target)
    return new RemotePoolSshHost(
      spec,
      (role, taskRoot = spec.manifest.root, muxSocketPath) =>
        spawnSsh(buildPinnedSshArgs(target, spec.controllerPath, role, taskRoot, muxSocketPath)),
      restoreExisting,
      muxPool
        ? {
            acquire: () => muxPool.acquire(target),
            tryAcquireReady: () => muxPool.tryAcquireReady(target),
          }
        : undefined,
    )
  }

  /**
   * Direct local controller process transport strictly restricted to `/tmp/oc-drvtest-*` roots
   * for deterministic hermetic integration and conformance tests (no mock execution).
   */
  static forLocalSandbox(
    spec: RemotePoolLaneSpec,
    extraEnv: Record<string, string> = {},
    restoreExisting = false,
  ): RemotePoolSshHost {
    remotePoolNeed(
      spec.manifest.root.startsWith('/tmp/oc-drvtest-'),
      'REMOTE_LOCAL_SANDBOX_ROOT_FORBIDDEN',
    )
    return new RemotePoolSshHost(
      spec,
      (role, taskRoot = spec.manifest.root) =>
        spawnLocalSandboxController(spec.controllerPath, role, taskRoot, extraEnv),
      restoreExisting,
    )
  }

  get verifiedStopEvidence(): unknown {
    return this.stopEvidence ? structuredClone(this.stopEvidence) : undefined
  }

  private async controlOnce(
    role: string,
    packet: unknown,
    taskRoot: string | undefined,
    allowMux: boolean,
  ): Promise<any> {
    let lease: SshMuxLease | null = null
    if (allowMux && this.muxAcquire) {
      try {
        lease = await this.muxAcquire.acquire()
      } catch (err) {
        void err
        lease = null
      }
    }
    let child: ChildProcessWithoutNullStreams
    try {
      child = this.spawnChannel(role, taskRoot, lease?.socketPath)
    } catch (err) {
      lease?.release()
      throw err
    }
    attachMuxLeaseRelease(child, lease)
    try {
      return await invokeControllerControlFrame(child, packet)
    } catch (err) {
      const controlErr = err as RemoteHostControlError
      if (
        lease !== null &&
        controlErr instanceof Error &&
        controlErr.message === 'REMOTE_HOST_CONTROL_FAILED' &&
        controlErr.exitCode === 255 &&
        controlErr.rowCount === 0
      ) {
        return this.controlOnce(role, packet, taskRoot, false)
      }
      throw err
    }
  }

  private async control(role: string, packet?: unknown, taskRoot?: string): Promise<any> {
    const retryDelays = RETRYABLE_CONTROL_ROLES.has(role) ? this.controlRetryDelaysMs : []
    let attempt = 0
    while (true) {
      try {
        return await this.controlOnce(role, packet, taskRoot, true)
      } catch (err) {
        const isRetryableFailure =
          err instanceof Error &&
          err.message === 'REMOTE_HOST_CONTROL_FAILED' &&
          attempt < retryDelays.length &&
          !(role === 'recycle-app' && this.revoked)
        if (!isRetryableFailure) throw err
        const delayMs = Math.max(0, Math.floor(retryDelays[attempt]!))
        attempt += 1
        if (delayMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
        }
        if (role === 'recycle-app' && this.revoked) throw err
      }
    }
  }

  private checkIdentity(row: any): void {
    remotePoolNeed(row?.version === 4, 'REMOTE_HOST_PROTOCOL_MISMATCH')
    for (const k of [
      'driverId',
      'engineId',
      'operationId',
      'runId',
      'generation',
      'profileId',
      'authEpoch',
    ] as const) {
      remotePoolNeed(row[k] === this.spec.manifest[k], 'REMOTE_HOST_IDENTITY_MISMATCH')
    }
  }

  private checkScopeProofList(row: any, maxScopes: number): void {
    const seenUnits = new Set<string>()
    for (const s of row.scopes) {
      for (const k of [
        'driverId',
        'engineId',
        'operationId',
        'runId',
        'generation',
        'profileId',
        'authEpoch',
      ] as const) {
        remotePoolNeed(s[k] === this.spec.manifest[k], 'REMOTE_STOP_SCOPE_IDENTITY_MISMATCH')
      }
      remotePoolNeed(
        s.bootId === row.bootId &&
          typeof s.unit === 'string' &&
          s.unit.endsWith('.scope') &&
          !seenUnits.has(s.unit) &&
          typeof s.cgroup === 'string' &&
          s.cgroup.endsWith(`/${s.unit}`) &&
          s.populated === 0 &&
          typeof s.domainRemoved === 'boolean' &&
          Number.isSafeInteger(s.dev) &&
          s.dev > 0 &&
          Number.isSafeInteger(s.inode) &&
          s.inode > 0,
        'REMOTE_STOP_SCOPE_PROOF_INVALID',
      )
      seenUnits.add(s.unit)
    }
    remotePoolNeed(seenUnits.size <= maxScopes, 'REMOTE_STOP_PROOF_INVALID')
  }

  private checkStopProof(row: any): void {
    this.checkIdentity(row)
    remotePoolNeed(
      row.remoteStopped === true &&
        typeof row.bootId === 'string' &&
        /^[a-f0-9-]{36}$/i.test(row.bootId) &&
        Array.isArray(row.scopes) &&
        row.scopes.length <= 2,
      'REMOTE_STOP_PROOF_INVALID',
    )
    this.checkScopeProofList(row, 2)
  }

  private checkAppRecycleProof(row: any): void {
    this.checkIdentity(row)
    remotePoolNeed(
      row.kind === 'app-recycled' &&
        row.appStopped === true &&
        typeof row.bootId === 'string' &&
        /^[a-f0-9-]{36}$/i.test(row.bootId) &&
        Array.isArray(row.scopes) &&
        row.scopes.length <= 1,
      'REMOTE_APP_RECYCLE_PROOF_INVALID',
    )
    this.checkScopeProofList(row, 1)
  }

  async preflight(): Promise<RemotePoolPreflight> {
    remotePoolNeed(!this.opened.size && !this.revoked, 'REMOTE_PREFLIGHT_AFTER_OPEN')
    const sandboxBypassAdmit =
      this.spec.manifest.root.startsWith('/tmp/oc-drvtest-') &&
      this.spec.driverContext?.testFaultBypassAdmit === true
    const row = await this.control('preflight', {
      engineId: this.spec.manifest.engineId,
      ...(this.spec.registryPath ? { registryPath: this.spec.registryPath } : {}),
      ...(sandboxBypassAdmit ? { testFaultBypassAdmit: true } : {}),
    })
    remotePoolNeed(
      row?.version === 4 &&
        row.engineId === this.spec.manifest.engineId &&
        row.kind === 'preflight' &&
        typeof row.memoryOk === 'boolean' &&
        Number.isSafeInteger(row.activeSessions) &&
        row.activeSessions >= 0 &&
        (row.memoryOk === true || isRemoteResourceCode(row.code)),
      'REMOTE_PREFLIGHT_INVALID',
    )
    return {
      memoryOk: row.memoryOk,
      activeSessions: row.activeSessions,
      ...(row.memoryOk ? {} : { code: row.code as RemoteResourceCode }),
    }
  }

  async provision(
    tools: unknown,
    defaultsContext?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    remotePoolNeed(!this.opened.size && !this.revoked, 'REMOTE_PROVISION_ALREADY_OPENED')
    this.opened.add('provision')
    const mergedContext = defaultsContext
      ? { ...defaultsContext, ...this.spec.driverContext }
      : this.spec.driverContext
    const row = await this.control('provision', {
      manifest: this.spec.manifest,
      tools,
      driverContext: mergedContext,
      verifiedProbe: this.spec.verifiedProbe,
      ...(this.spec.registryPath ? { registryPath: this.spec.registryPath } : {}),
    })
    this.checkIdentity(row)
    remotePoolNeed(row.kind === 'provisioned', 'REMOTE_PROVISION_ACK_INVALID')
  }

  async recycleApp(): Promise<{ appStopped: true; noHostEffect?: boolean }> {
    remotePoolNeed(this.opened.has('provision') && !this.revoked, 'REMOTE_RECYCLE_INVALID_STATE')
    if (!this.opened.has('launch')) {
      return { appStopped: true, noHostEffect: true }
    }
    const row = await this.control('recycle-app')
    this.checkAppRecycleProof(row)
    this.opened.delete('launch')
    return {
      appStopped: true,
      ...(row.noHostEffect === true ? { noHostEffect: true } : {}),
    }
  }

  async reprovisionApp(
    tools: unknown,
    defaultsContext?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    remotePoolNeed(
      this.opened.has('provision') && !this.opened.has('launch') && !this.revoked,
      'REMOTE_REPROVISION_INVALID_STATE',
    )
    const { systemPrompt: _staleSystemPrompt, ...baseDriverContext } = this.spec.driverContext ?? {}
    const mergedContext = defaultsContext
      ? { ...baseDriverContext, ...defaultsContext }
      : baseDriverContext
    const row = await this.control('reprovision-app', {
      manifest: this.spec.manifest,
      tools,
      driverContext: mergedContext,
      verifiedProbe: this.spec.verifiedProbe,
      ...(this.spec.registryPath ? { registryPath: this.spec.registryPath } : {}),
    })
    this.checkIdentity(row)
    remotePoolNeed(row.kind === 'reprovisioned', 'REMOTE_REPROVISION_ACK_INVALID')
  }

  open(role: 'launch' | 'tool-socket'): ChildProcessWithoutNullStreams {
    remotePoolNeed(
      this.opened.has('provision') && !this.opened.has(role) && !this.revoked,
      'REMOTE_OPEN_ORDER_INVALID',
    )
    this.opened.add(role)
    const lease = this.muxAcquire?.tryAcquireReady() ?? null
    try {
      const child = this.spawnChannel(role, undefined, lease?.socketPath)
      return attachMuxLeaseRelease(child, lease)
    } catch (err) {
      lease?.release()
      throw err
    }
  }

  async probe(
    context: Record<string, unknown>,
    probeRoot?: string,
  ): Promise<RemotePoolProbeOutput> {
    const row = await this.control(
      'probe',
      {
        driverId: this.spec.manifest.driverId,
        profileId: this.spec.manifest.profileId,
        context,
        ...(this.spec.registryPath ? { registryPath: this.spec.registryPath } : {}),
      },
      probeRoot,
    )
    remotePoolNeed(row?.version === 4 && row.kind === 'probe-result', 'REMOTE_PROBE_RESULT_INVALID')
    return {
      snapshot: validateRemoteProbeSnapshot(row.snapshot),
      driverDigest: String(row.driverDigest),
      coreDigest: String(row.coreDigest),
      probeFingerprint: String(row.probeFingerprint),
    }
  }

  stop(): Promise<{ remoteStopped: true; noHostEffect?: boolean }> {
    this.revoked = true
    return (this.stopping ??= (async () => {
      if (!this.opened.size && !this.restoreExisting) {
        return { remoteStopped: true as const, noHostEffect: true }
      }
      const fenceRow = await this.control('fence-stop', this.spec.manifest)
      this.checkStopProof(fenceRow)
      const proofRow = await this.control('prove-stopped')
      this.checkStopProof(proofRow)
      remotePoolNeed(proofRow.bootId === fenceRow.bootId, 'REMOTE_STOP_BOOT_MISMATCH')
      this.stopEvidence = structuredClone({ fence: fenceRow, proof: proofRow })
      return { remoteStopped: true as const, noHostEffect: proofRow.scopes.length === 0 }
    })().catch((err) => {
      this.stopping = undefined
      throw err
    }))
  }
}

function defaultSpawnSsh(args: string[]): ChildProcessWithoutNullStreams {
  return spawn('/usr/bin/ssh', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  })
}

function spawnLocalSandboxController(
  controllerPath: string,
  role: string,
  taskRoot: string,
  extraEnv: Record<string, string> = {},
): ChildProcessWithoutNullStreams {
  return spawn('/usr/bin/python3', ['-I', '-B', controllerPath, role, taskRoot], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      HOME: processHome() ?? '/tmp',
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      ...extraEnv,
    },
  })
}

function assertValidSshHostAndController(
  target: RemoteCcTarget,
  controllerPath: string,
  controllerSha256: string,
): void {
  let nodeOs: RemoteNodeOs
  try {
    nodeOs = normalizeRemoteNodeOs(target.nodeOs)
    if (target.homeDir !== undefined) {
      resolveRemoteHomeDir(target.user, nodeOs, target.homeDir)
    }
  } catch {
    throw new Error('REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID')
  }
  const pythonPath = target.pythonPath ?? '/usr/bin/python3'
  remotePoolNeed(
    /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(target.host) &&
      isValidRemoteSshUser(target.user, nodeOs) &&
      isValidRemotePythonPath(pythonPath, nodeOs) &&
      Number.isInteger(target.port) &&
      target.port > 0 &&
      target.port <= 65535 &&
      /^\/opt\/openclaude\/remote-driver\/[a-f0-9]{64}\/core\/controller\.py$/.test(
        controllerPath,
      ) &&
      controllerPath.includes(controllerSha256),
    'REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID',
  )
}

function assertPinnedSshFiles(
  target: Pick<RemoteCcTarget, 'keyPath' | 'knownHostsPath'>,
  lstat: typeof lstatSync = lstatSync,
): void {
  for (const filePath of [target.keyPath, target.knownHostsPath]) {
    const st = lstat(filePath)
    remotePoolNeed(
      isAbsolute(filePath) &&
        st.isFile() &&
        !st.isSymbolicLink() &&
        st.uid === 0 &&
        st.nlink === 1 &&
        !(st.mode & 0o022),
      'REMOTE_SSH_KEY_OR_KNOWN_HOSTS_UNSAFE',
    )
    if (filePath === target.keyPath) {
      remotePoolNeed(!(st.mode & 0o077), 'REMOTE_SSH_KEY_PERMISSIONS_UNSAFE')
    }
  }
}

function invokeControllerControlFrame(
  child: ChildProcessWithoutNullStreams,
  packet?: unknown,
): Promise<any> {
  const rows: any[] = []
  return new Promise((resolve, reject) => {
    let failed = false
    const fail = (err: Error) => {
      if (failed) return
      failed = true
      reject(err)
      child.kill('SIGTERM')
    }
    const timer = setTimeout(() => fail(new Error('REMOTE_HOST_CONTROL_TIMEOUT')), 30_000)
    timer.unref()
    readJsonLines(
      child,
      (row) => {
        if (rows.length > 0) fail(new Error('REMOTE_HOST_CONTROL_MULTI_ROW'))
        else rows.push(row)
      },
      fail,
    )
    child.once('close', (code) => {
      clearTimeout(timer)
      if (failed) return
      if (code !== 0 || rows.length !== 1) {
        if (rows.length === 1 && rows[0]?.kind === 'error' && isRemoteResourceCode(rows[0].code)) {
          const memErr = new Error(rows[0].code) as Error & { activeSessions?: number }
          memErr.activeSessions = rows[0].activeSessions
          reject(memErr)
          return
        }
        const controlErr = new Error('REMOTE_HOST_CONTROL_FAILED') as RemoteHostControlError
        controlErr.exitCode = code
        controlErr.rowCount = rows.length
        reject(controlErr)
      } else {
        resolve(rows[0])
      }
    })
    child.stdin.end(packet === undefined ? undefined : `${JSON.stringify(packet)}\n`)
  })
}

export function validateProbeSpecForSshTarget(
  target: Pick<RemoteCcTarget, 'user' | 'nodeOs' | 'homeDir'>,
  spec: Pick<RemotePoolProbeSpec, 'probeRoot'>,
): void {
  let nodeOs: RemoteNodeOs
  let expectedHome: string
  try {
    nodeOs = normalizeRemoteNodeOs(target.nodeOs)
    expectedHome = resolveRemoteHomeDir(target.user, nodeOs, target.homeDir)
  } catch {
    throw new Error('REMOTE_PROBE_ROOT_INVALID')
  }
  const probePrefix = `${expectedHome}/oc-remotedrv-probe-`
  const suffix = spec.probeRoot.startsWith(probePrefix)
    ? spec.probeRoot.slice(probePrefix.length)
    : ''
  remotePoolNeed(
    spec.probeRoot.startsWith(probePrefix) && /^[a-z0-9-]{10,66}$/.test(suffix),
    'REMOTE_PROBE_ROOT_INVALID',
  )
}

export interface RemotePoolProbeSpec {
  readonly controllerPath: string
  readonly controllerSha256: string
  readonly driverId: string
  readonly profileId: string
  readonly probeRoot: string
  readonly registryPath?: string
}

/**
 * Probe-only transport (`probe` controller role only). Does not accept `verifiedProbe` or
 * `manifest`, and exposes no lane launch, tool-socket, or stop methods.
 */
export class RemotePoolProbeHost {
  private constructor(
    private readonly spec: RemotePoolProbeSpec,
    private readonly spawnProbe: () => ChildProcessWithoutNullStreams,
  ) {}

  static forSshTarget(
    target: RemoteCcTarget,
    spec: RemotePoolProbeSpec,
    spawnSsh: (args: string[]) => ChildProcessWithoutNullStreams = defaultSpawnSsh,
    lstat: typeof lstatSync = lstatSync,
  ): RemotePoolProbeHost {
    assertValidSshHostAndController(target, spec.controllerPath, spec.controllerSha256)
    remotePoolNeed(
      /^[a-z0-9][a-z0-9_-]{0,31}$/.test(spec.driverId) &&
        typeof spec.profileId === 'string' &&
        spec.profileId.length > 0,
      'REMOTE_PROBE_SPEC_INVALID',
    )
    validateProbeSpecForSshTarget(target, spec)
    assertPinnedSshFiles(target, lstat)
    return new RemotePoolProbeHost(spec, () =>
      spawnSsh(buildPinnedSshArgs(target, spec.controllerPath, 'probe', spec.probeRoot)),
    )
  }

  static forLocalSandbox(
    spec: RemotePoolProbeSpec,
    extraEnv: Record<string, string> = {},
  ): RemotePoolProbeHost {
    remotePoolNeed(
      spec.probeRoot.startsWith('/tmp/oc-drvtest-'),
      'REMOTE_LOCAL_SANDBOX_ROOT_FORBIDDEN',
    )
    return new RemotePoolProbeHost(spec, () =>
      spawnLocalSandboxController(spec.controllerPath, 'probe', spec.probeRoot, extraEnv),
    )
  }

  async probe(context: Record<string, unknown>): Promise<RemotePoolProbeOutput> {
    const row = await invokeControllerControlFrame(this.spawnProbe(), {
      driverId: this.spec.driverId,
      profileId: this.spec.profileId,
      context,
      ...(this.spec.registryPath ? { registryPath: this.spec.registryPath } : {}),
    })
    remotePoolNeed(row?.version === 4 && row.kind === 'probe-result', 'REMOTE_PROBE_RESULT_INVALID')
    return {
      snapshot: validateRemoteProbeSnapshot(row.snapshot),
      driverDigest: String(row.driverDigest),
      coreDigest: String(row.coreDigest),
      probeFingerprint: String(row.probeFingerprint),
    }
  }
}
