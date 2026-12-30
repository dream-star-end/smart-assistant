import { spawnPinnedHostBootstrap } from '../../configRegistry/hostToolLaunch.js'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  defaultRemotePythonPath,
  HOST_KEY_FP_RE,
  isValidRemotePythonPath,
  normalizeRemoteNodeOs,
  type RemoteNodeOs,
  resolveRemoteHomeDir,
} from '../remoteBrainPoolModels.js'

const execFileAsync = promisify(execFile)

/** The controller this deployment ships; its digest is what a pool guard was installed for. */
export const CC5_CONTROLLER_PATH = fileURLToPath(
  new URL('../../../../../scripts/agent-remote/cc5-host-controller.py', import.meta.url),
)

export const CODEX_CONTROLLER_PATH = fileURLToPath(
  new URL('../../../../../scripts/agent-remote/codex-host-controller.py', import.meta.url),
)

export function getRemoteHostdScriptPath(): string {
  return fileURLToPath(
    new URL('../../../../../scripts/agent-remote/oc-remote-hostd.py', import.meta.url),
  )
}

let cachedControllerSha256: string | null = null
export function getRemoteHostdSha256(): string {
  if (cachedControllerSha256) return cachedControllerSha256
  try {
    const scriptPath = getRemoteHostdScriptPath()
    cachedControllerSha256 = createHash('sha256').update(readFileSync(scriptPath)).digest('hex')
    return cachedControllerSha256
  } catch {
    return '0'.repeat(64)
  }
}

export function normalizeSha256Fp(fp: string): string {
  return fp.trim().replace(/=+$/, '')
}

export function computeSshPubkeySha256Fp(base64Key: string): string | null {
  try {
    const raw = Buffer.from(base64Key.trim(), 'base64')
    if (raw.length === 0) return null
    return `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`
  } catch {
    return null
  }
}

export async function autoScanHostKeyFingerprint(
  sshHost: string,
  sshPort: number,
): Promise<string> {
  const { stdout } = await execFileAsync(
    'ssh-keyscan',
    ['-T', '5', '-p', String(sshPort), sshHost],
    { timeout: 7000 },
  )
  const candidates: Array<{ keyType: string; fp: string }> = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    const [, keyType, base64Key] = parts
    if (!keyType || !base64Key) continue
    const fp = computeSshPubkeySha256Fp(base64Key)
    if (fp && HOST_KEY_FP_RE.test(fp)) {
      candidates.push({ keyType, fp })
    }
  }
  const preferred =
    candidates.find((c) => c.keyType === 'ssh-ed25519') ??
    candidates.find((c) => c.keyType.startsWith('ecdsa-')) ??
    candidates[0]
  if (!preferred) {
    throw new Error(
      'REMOTE_NODE_HOST_KEYSCAN_FAILED: 无法通过 ssh-keyscan 获取远端主机指纹，请检查主机/端口连通性或手动填写 SHA256 指纹',
    )
  }
  return preferred.fp
}

/**
 * Verify the remote host's SSH public key against the administrator-registered `host_key_fp`
 * (`SHA256:<base64>`) and materialize a single-entry pinned `known_hosts` file for `-o StrictHostKeyChecking=yes`.
 * Never uses `accept-new` or trusts unverified known_hosts entries.
 */
export async function verifyAndMaterializePinnedKnownHosts(input: {
  sshHost: string
  sshPort: number
  expectedHostKeyFp: string
  candidateKnownHostsFiles?: string[]
}): Promise<{ tempDir: string; knownHostsPath: string; cleanup: () => void }> {
  const expected = normalizeSha256Fp(input.expectedHostKeyFp)
  if (!HOST_KEY_FP_RE.test(input.expectedHostKeyFp.trim())) {
    throw new Error('REMOTE_NODE_HOST_KEY_FP_INVALID')
  }
  const candidateLines: string[] = []
  for (const khPath of input.candidateKnownHostsFiles ?? []) {
    if (khPath && existsSync(khPath)) {
      try {
        candidateLines.push(...readFileSync(khPath, 'utf8').split(/\r?\n/))
      } catch {
        /* Ignore unreadable candidate files; the fingerprint must still match. */
      }
    }
  }
  const hostPattern = input.sshPort === 22 ? input.sshHost : `[${input.sshHost}]:${input.sshPort}`
  const findMatchingLine = (lines: string[]): { matched: string | null; sawHost: boolean } => {
    let sawHost = false
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const parts = line.split(/\s+/)
      if (parts.length < 3) continue
      const [hostsField, keyType, base64Key] = parts
      if (!hostsField || !keyType || !base64Key) continue
      const hostTokens = hostsField.split(',')
      if (!hostTokens.includes(input.sshHost) && !hostTokens.includes(hostPattern)) continue
      sawHost = true
      const computedFp = computeSshPubkeySha256Fp(base64Key)
      if (computedFp && normalizeSha256Fp(computedFp) === expected) {
        return { matched: `${hostPattern} ${keyType} ${base64Key}\n`, sawHost: true }
      }
    }
    return { matched: null, sawHost }
  }

  let { matched: matchedLine, sawHost } = findMatchingLine(candidateLines)
  if (!matchedLine && !sawHost) {
    try {
      const { stdout } = await execFileAsync(
        'ssh-keyscan',
        ['-T', '5', '-p', String(input.sshPort), input.sshHost],
        { timeout: 7000 },
      )
      matchedLine = findMatchingLine(stdout.split(/\r?\n/)).matched
    } catch {
      // If ssh-keyscan fails and no local candidate known_hosts matches, fail-closed below.
    }
  }

  if (!matchedLine) {
    throw new Error('REMOTE_NODE_HOST_KEY_FP_MISMATCH')
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'oc-rpool-kh-'))
  const knownHostsPath = join(tempDir, 'known_hosts')
  writeFileSync(knownHostsPath, matchedLine, { mode: 0o600 })
  return {
    tempDir,
    knownHostsPath,
    cleanup: () => {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {
        /* Best-effort cleanup of the temporary known-hosts directory. */
      }
    },
  }
}

export async function bootstrapRemoteNodeWithPassword(input: {
  sshHost: string
  sshPort: number
  sshUser: string
  sshPassword: string
  hostKeyFp: string
  publicKey: string
  nodeOs?: RemoteNodeOs
  homeDir?: string | null
  pythonPath?: string | null
}): Promise<void> {
  const nodeOs = normalizeRemoteNodeOs(input.nodeOs)
  const homeDir = resolveRemoteHomeDir(input.sshUser, nodeOs, input.homeDir)
  const pythonPath =
    typeof input.pythonPath === 'string' && input.pythonPath.trim().length > 0
      ? input.pythonPath.trim()
      : defaultRemotePythonPath(nodeOs)
  if (!isValidRemotePythonPath(pythonPath, nodeOs)) {
    throw new Error('REMOTE_NODE_PYTHON_PATH_INVALID')
  }
  const pinned = await verifyAndMaterializePinnedKnownHosts({
    sshHost: input.sshHost,
    sshPort: input.sshPort,
    expectedHostKeyFp: input.hostKeyFp,
  })
  try {
    const scriptB64 = readFileSync(getRemoteHostdScriptPath()).toString('base64')
    const binPath = `${homeDir}/.openclaude/bin/oc-remote-hostd.py`
    const entry = `command="${pythonPath} ${binPath} --serve-mux",no-pty,no-agent-forwarding,no-X11-forwarding,no-user-rc ${input.publicKey.trim()}`
    const remoteScript = [
      'set -eu',
      'mkdir -p ~/.openclaude/bin ~/.ssh',
      'chmod 700 ~/.openclaude ~/.openclaude/bin ~/.ssh',
      `printf '%s' '${scriptB64}' | (if base64 -d </dev/null >/dev/null 2>&1; then base64 -d; else base64 -D; fi) > ~/.openclaude/bin/oc-remote-hostd.py`,
      'chmod 700 ~/.openclaude/bin/oc-remote-hostd.py',
      'touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys',
      `grep -qxF '${entry}' ~/.ssh/authorized_keys 2>/dev/null || printf '%s\\n' '${entry}' >> ~/.ssh/authorized_keys`,
    ].join('\n')

    await new Promise<void>((resolveOk, rejectErr) => {
      const child = spawnPinnedHostBootstrap(input, pinned.knownHostsPath)
      let stderr = ''
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* The timed-out SSH child may have already exited. */
        }
        rejectErr(new Error('REMOTE_SSH_PASSWORD_BOOTSTRAP_TIMEOUT'))
      }, 15_000)
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        rejectErr(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0) {
          resolveOk()
        } else {
          rejectErr(
            new Error(
              `REMOTE_SSH_PASSWORD_BOOTSTRAP_FAILED(exit=${code}): ${stderr.trim().slice(0, 200)}`,
            ),
          )
        }
      })
      child.stdin.write(`${remoteScript}\n`)
      child.stdin.end()
    })
  } finally {
    pinned.cleanup()
  }
}

/** The node `provision` packet: the deployment's host/mod sources and fixed tool profile. */
export async function buildProvisionPacket(input: {
  controllerPath: string
  suffix: string
  home: string
  operationId: string
  runId: string
}): Promise<Buffer> {
  const { stdout } = await execFileAsync(
    '/usr/bin/python3',
    ['-I', '-B', input.controllerPath, 'package-provision', input.suffix, input.home, input.operationId, input.runId],
    { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' },
  )
  return stdout as Buffer
}

export function buildSshMuxProbeRemoteCommand(input: {
  sshUser: string
  nodeOs?: RemoteNodeOs
  homeDir?: string | null
  pythonPath?: string | null
}): string {
  const nodeOs = normalizeRemoteNodeOs(input.nodeOs)
  const homeDir = resolveRemoteHomeDir(input.sshUser, nodeOs, input.homeDir)
  const pythonPath =
    typeof input.pythonPath === 'string' && input.pythonPath.trim().length > 0
      ? input.pythonPath.trim()
      : defaultRemotePythonPath(nodeOs)
  if (!isValidRemotePythonPath(pythonPath, nodeOs)) {
    throw new Error('REMOTE_NODE_PYTHON_PATH_INVALID')
  }
  const quote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`
  const binPath = `${homeDir}/.openclaude/bin/oc-remote-hostd.py`
  const execCmd = `${quote(pythonPath)} ${quote(binPath)} --serve-mux`
  return nodeOs === 'darwin'
    ? `PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" ${execCmd}`
    : execCmd
}

export async function runSshMuxProbeOnce(input: {
  sshHost: string
  sshPort: number
  sshUser: string
  identityFile: string
  knownHostsPath: string
  probeTimeoutMs: number
  nodeOs?: RemoteNodeOs
  homeDir?: string | null
  pythonPath?: string | null
}): Promise<string> {
  const remoteCmd = buildSshMuxProbeRemoteCommand({
    sshUser: input.sshUser,
    nodeOs: input.nodeOs,
    homeDir: input.homeDir,
    pythonPath: input.pythonPath,
  })
  return new Promise<string>((resolveOut, rejectOut) => {
    const child = spawn(
      '/usr/bin/ssh',
      [
        '-F',
        'none',
        '-T',
        '-p',
        String(input.sshPort),
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'IdentityAgent=none',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        `UserKnownHostsFile=${input.knownHostsPath}`,
        '-o',
        'ControlMaster=no',
        '-o',
        'ControlPath=none',
        '-o',
        'ConnectionAttempts=1',
        '-o',
        'ConnectTimeout=10',
        '-o',
        'ClearAllForwardings=yes',
        '-i',
        input.identityFile,
        '-l',
        input.sshUser,
        input.sshHost,
        remoteCmd,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* The timed-out probe may have already exited. */
      }
      rejectOut(new Error('REMOTE_SSH_PROBE_TIMEOUT'))
    }, input.probeTimeoutMs)
    child.stdout.on('data', (c: Buffer) => outChunks.push(Buffer.from(c)))
    child.stderr.on('data', (c: Buffer) => errChunks.push(Buffer.from(c)))
    child.once('error', (err) => {
      clearTimeout(timer)
      rejectOut(err)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(outChunks).toString('utf8').trim()
      const stderr = Buffer.concat(errChunks).toString('utf8').trim()
      if (code !== 0 || !stdout) {
        rejectOut(new Error(`REMOTE_SSH_PROBE_FAILED:${stderr || `exit_${String(code)}`}`))
        return
      }
      resolveOut(stdout.split(/\r?\n/)[0] ?? stdout)
    })
    child.stdin.write('{"id":1,"op":"probe"}\n')
    child.stdin.end()
  })
}

export async function runCc5LegacyReadonlyProbeOnce(input: {
  sshHost: string
  sshPort: number
  sshUser: string
  identityFile: string
  knownHostsPath: string
  probeTimeoutMs: number
  nodeOs?: RemoteNodeOs
  homeDir?: string | null
  pythonPath?: string | null
}): Promise<void> {
  const nodeOs = normalizeRemoteNodeOs(input.nodeOs)
  const pythonPath =
    typeof input.pythonPath === 'string' && input.pythonPath.trim().length > 0
      ? input.pythonPath.trim()
      : defaultRemotePythonPath(nodeOs)
  if (!isValidRemotePythonPath(pythonPath, nodeOs)) {
    throw new Error('REMOTE_NODE_PYTHON_PATH_INVALID')
  }
  const b64 = readFileSync(CC5_CONTROLLER_PATH).toString('base64')
  const defaultHome =
    nodeOs === 'darwin'
      ? resolveRemoteHomeDir(input.sshUser, nodeOs, input.homeDir)
      : '/home/box'
  let taskRoot = `${defaultHome}/oc-agentremote-t1555u-20261103t0030z-uid3web`
  const deployPath = '/opt/openclaude/cc5-t1555u/deployment.json'
  if (nodeOs === 'linux' && existsSync(deployPath)) {
    try {
      const dep = JSON.parse(readFileSync(deployPath, 'utf8')) as { taskRoot?: string }
      if (typeof dep.taskRoot === 'string' && dep.taskRoot.startsWith('/home/')) {
        taskRoot = dep.taskRoot
      }
    } catch {
      /* An unreadable deployment descriptor leaves the default task root intact. */
    }
  }
  const quote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`
  const pyExec = `exec(compile(__import__('base64').b64decode('${b64}'),'cc5-task-controller','exec'))`
  const remoteCmd = [pythonPath, '-I', '-B', '-c', pyExec, 'prove-stopped', taskRoot]
    .map(quote)
    .join(' ')
  return new Promise<void>((resolveOut, rejectOut) => {
    const child = spawn(
      '/usr/bin/ssh',
      [
        '-F',
        'none',
        '-T',
        '-p',
        String(input.sshPort),
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'IdentityAgent=none',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        `UserKnownHostsFile=${input.knownHostsPath}`,
        '-o',
        'ControlMaster=no',
        '-o',
        'ControlPath=none',
        '-o',
        'ConnectionAttempts=1',
        '-o',
        'ConnectTimeout=10',
        '-o',
        'ClearAllForwardings=yes',
        '-i',
        input.identityFile,
        '-l',
        input.sshUser,
        input.sshHost,
        remoteCmd,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* The timed-out probe may have already exited. */
      }
      rejectOut(new Error('REMOTE_SSH_PROBE_TIMEOUT'))
    }, input.probeTimeoutMs)
    child.stdout.on('data', (c: Buffer) => outChunks.push(Buffer.from(c)))
    child.stderr.on('data', (c: Buffer) => errChunks.push(Buffer.from(c)))
    child.once('error', (err) => {
      clearTimeout(timer)
      rejectOut(err)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(outChunks).toString('utf8').trim()
      const stderr = Buffer.concat(errChunks).toString('utf8').trim()
      if (
        (code === 0 && stdout.includes('verified-task-runtime-absent')) ||
        stderr.includes('CC5_PREP_ERROR FileNotFoundError') ||
        stderr.includes('CC5_PREP_ERROR task-runtime-or-session-present')
      ) {
        resolveOut()
        return
      }
      rejectOut(new Error(`REMOTE_CC5_PROBE_FAILED:${stderr || stdout || `exit_${String(code)}`}`))
    })
    child.stdin.end()
  })
}
