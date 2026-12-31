import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { defaultRemoteCcTarget, type RemoteCcTarget } from '../../cc5SshHost.js'
import {
  defaultRemotePythonPath,
  isValidRemotePythonPath,
  isValidRemoteSshUser,
  normalizeRemoteNodeOs,
  resolveRemoteHomeDir,
  resolveRemoteTaskRootPrefix,
} from '../nodePlatform.js'
import {
  buildPinnedSshArgs,
  RemotePoolProbeHost,
  RemotePoolSshHost,
  validateProbeSpecForSshTarget,
  type RemotePoolProbeSpec,
} from '../sshTransport.js'

const CONTROLLER_SHA = 'a'.repeat(64)
const CONTROLLER_PATH = `/opt/openclaude/remote-driver/${CONTROLLER_SHA}/core/controller.py`

test('normalizeRemoteNodeOs defaults to linux and rejects unsupported OS values', () => {
  assert.equal(normalizeRemoteNodeOs(undefined), 'linux')
  assert.equal(normalizeRemoteNodeOs(null), 'linux')
  assert.equal(normalizeRemoteNodeOs(''), 'linux')
  assert.equal(normalizeRemoteNodeOs('   '), 'linux')
  assert.equal(normalizeRemoteNodeOs('linux'), 'linux')
  assert.equal(normalizeRemoteNodeOs('Linux'), 'linux')
  assert.equal(normalizeRemoteNodeOs('darwin'), 'darwin')
  assert.equal(normalizeRemoteNodeOs(' Darwin '), 'darwin')

  for (const bad of ['windows', 'macos', 'freebsd', 'win32', 123, {}, []]) {
    assert.throws(() => normalizeRemoteNodeOs(bad), /REMOTE_NODE_OS_INVALID/)
  }
})

test('isValidRemoteSshUser enforces OS-specific rules and rejects root by default', () => {
  // Linux
  assert.equal(isValidRemoteSshUser('box', 'linux'), true)
  assert.equal(isValidRemoteSshUser('agent_1-a', 'linux'), true)
  assert.equal(isValidRemoteSshUser('_svc', 'linux'), true)
  assert.equal(isValidRemoteSshUser('root', 'linux'), false)
  assert.equal(isValidRemoteSshUser('root', 'linux', { allowRoot: true }), true)
  assert.equal(isValidRemoteSshUser('Alice', 'linux'), false)
  assert.equal(isValidRemoteSshUser('alice.chen', 'linux'), false)
  assert.equal(isValidRemoteSshUser('../box', 'linux'), false)

  // Darwin
  assert.equal(isValidRemoteSshUser('alice', 'darwin'), true)
  assert.equal(isValidRemoteSshUser('Alice.Chen', 'darwin'), true)
  assert.equal(isValidRemoteSshUser('Mac_User-01', 'darwin'), true)
  assert.equal(isValidRemoteSshUser('_builder', 'darwin'), true)
  assert.equal(isValidRemoteSshUser('root', 'darwin'), false)
  assert.equal(isValidRemoteSshUser('Root', 'darwin'), false)
  assert.equal(isValidRemoteSshUser('alice..bob', 'darwin'), false)
  assert.equal(isValidRemoteSshUser('..', 'darwin'), false)
  assert.equal(isValidRemoteSshUser('alice/bob', 'darwin'), false)
  assert.equal(isValidRemoteSshUser('alice bob', 'darwin'), false)
  assert.equal(isValidRemoteSshUser('1user', 'darwin'), false)
  assert.equal(isValidRemoteSshUser('', 'darwin'), false)
})

test('isValidRemotePythonPath & defaultRemotePythonPath enforce strict allowlists per OS', () => {
  assert.equal(defaultRemotePythonPath('linux'), '/usr/bin/python3')
  assert.equal(defaultRemotePythonPath('darwin'), '/opt/homebrew/bin/python3')

  // Linux only allows /usr/bin/python3
  assert.equal(isValidRemotePythonPath('/usr/bin/python3', 'linux'), true)
  assert.equal(isValidRemotePythonPath('/opt/homebrew/bin/python3', 'linux'), false)
  assert.equal(isValidRemotePythonPath('/usr/local/bin/python3', 'linux'), false)
  assert.equal(isValidRemotePythonPath('/tmp/python3', 'linux'), false)

  // Darwin allowlist
  const validDarwinPaths = [
    '/usr/bin/python3',
    '/opt/homebrew/bin/python3',
    '/opt/homebrew/bin/python3.12',
    '/usr/local/bin/python3',
    '/usr/local/bin/python3.11',
    '/Library/Frameworks/Python.framework/Versions/3.12/bin/python3',
    '/Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12',
    '/opt/openclaude/remote-driver/bin/python3',
  ]
  for (const p of validDarwinPaths) {
    assert.equal(isValidRemotePythonPath(p, 'darwin'), true, `expected Darwin to allow ${p}`)
  }

  const invalidDarwinPaths = [
    'python3',
    '/tmp/evil/python3',
    '/Users/alice/bin/python3',
    '/opt/homebrew/bin/python3;id',
    '/opt/homebrew/bin/../bin/python3',
    '/opt/homebrew/bin/python3.123',
    '/opt/homebrew/bin/python2',
    '/Library/Frameworks/Python.framework/Versions/2.7/bin/python3',
  ]
  for (const p of invalidDarwinPaths) {
    assert.equal(isValidRemotePythonPath(p, 'darwin'), false, `expected Darwin to reject ${p}`)
  }
})

test('resolveRemoteHomeDir & resolveRemoteTaskRootPrefix validate explicit overrides and defaults', () => {
  // Linux
  assert.equal(resolveRemoteHomeDir('box', 'linux'), '/home/box')
  assert.equal(resolveRemoteHomeDir('root', 'linux'), '/root')
  assert.equal(resolveRemoteHomeDir('box', 'linux', '/home/box_alt'), '/home/box_alt')
  assert.equal(resolveRemoteHomeDir('root', 'linux', '/root'), '/root')
  assert.equal(resolveRemoteTaskRootPrefix('box', 'linux'), '/home/box/oc-remotedrv-')

  assert.throws(() => resolveRemoteHomeDir('box', 'linux', '/Users/box'), /REMOTE_NODE_HOME_DIR_INVALID/)
  assert.throws(() => resolveRemoteHomeDir('box', 'linux', '/home/box/'), /REMOTE_NODE_HOME_DIR_INVALID/)
  assert.throws(() => resolveRemoteHomeDir('box', 'linux', '/home/../etc'), /REMOTE_NODE_HOME_DIR_INVALID/)
  assert.throws(() => resolveRemoteHomeDir('box', 'linux', '/root'), /REMOTE_NODE_HOME_DIR_INVALID/)

  // Darwin
  assert.equal(resolveRemoteHomeDir('Alice.Chen', 'darwin'), '/Users/Alice.Chen')
  assert.equal(resolveRemoteHomeDir('alice', 'darwin', '/Users/alice_custom'), '/Users/alice_custom')
  assert.equal(resolveRemoteTaskRootPrefix('Alice.Chen', 'darwin'), '/Users/Alice.Chen/oc-remotedrv-')
  assert.equal(
    resolveRemoteTaskRootPrefix('alice', 'darwin', '/Users/alice.work'),
    '/Users/alice.work/oc-remotedrv-',
  )

  assert.throws(() => resolveRemoteHomeDir('root', 'darwin'), /REMOTE_NODE_SSH_USER_INVALID/)
  assert.throws(() => resolveRemoteHomeDir('alice', 'darwin', '/home/alice'), /REMOTE_NODE_HOME_DIR_INVALID/)
  assert.throws(() => resolveRemoteHomeDir('alice', 'darwin', '/Users/alice/'), /REMOTE_NODE_HOME_DIR_INVALID/)
  assert.throws(() => resolveRemoteHomeDir('alice', 'darwin', '/Users/..'), /REMOTE_NODE_HOME_DIR_INVALID/)
  assert.throws(() => resolveRemoteHomeDir('alice', 'darwin', '/Users/.'), /REMOTE_NODE_HOME_DIR_INVALID/)
  assert.throws(() => resolveRemoteHomeDir('alice', 'darwin', '/Users/a..b'), /REMOTE_NODE_HOME_DIR_INVALID/)
  assert.throws(() => resolveRemoteHomeDir('alice', 'darwin', '/tmp/alice'), /REMOTE_NODE_HOME_DIR_INVALID/)
})

test('buildPinnedSshArgs selects validated pythonPath per platform and blocks unauthorized interpreters', () => {
  const linuxTarget: RemoteCcTarget = {
    host: 'linux-node.example',
    port: 22,
    user: 'box',
    keyPath: '/etc/openclaude/id_ed25519',
    knownHostsPath: '/etc/openclaude/known_hosts',
    controllerSha256: CONTROLLER_SHA,
    taskRootPrefix: '/home/box/oc-remotedrv-',
    upstreamModel: 'claude-sonnet-5',
  }
  const linuxArgs = buildPinnedSshArgs(
    linuxTarget,
    CONTROLLER_PATH,
    'preflight',
    '/home/box/oc-remotedrv-cc-1234567890123456-g1',
  )
  assert.ok(linuxArgs.at(-1)!.startsWith("'/usr/bin/python3' '-I' '-B' "))
  assert.equal(linuxArgs.at(-2), 'box@linux-node.example')

  const darwinTarget: RemoteCcTarget = {
    ...linuxTarget,
    host: 'mac-mini.tailnet.ts.net',
    user: 'Alice.Chen',
    nodeOs: 'darwin',
    pythonPath: '/opt/homebrew/bin/python3',
    taskRootPrefix: '/Users/Alice.Chen/oc-remotedrv-',
  }
  const darwinArgs = buildPinnedSshArgs(
    darwinTarget,
    CONTROLLER_PATH,
    'launch',
    '/Users/Alice.Chen/oc-remotedrv-cc-1234567890123456-g1',
    '/run/oc/ssh-mux/mac-s0.sock',
  )
  assert.ok(darwinArgs.at(-1)!.startsWith("'/opt/homebrew/bin/python3' '-I' '-B' "))
  assert.ok(darwinArgs.includes('ControlPath=/run/oc/ssh-mux/mac-s0.sock'))
  assert.equal(darwinArgs.at(-2), 'Alice.Chen@mac-mini.tailnet.ts.net')

  // Darwin target omitting pythonPath falls back to /usr/bin/python3 (allowed on Darwin)
  const darwinFallbackArgs = buildPinnedSshArgs(
    { ...darwinTarget, pythonPath: undefined },
    CONTROLLER_PATH,
    'preflight',
    '/Users/Alice.Chen/oc-remotedrv-cc-1234567890123456-g1',
  )
  assert.ok(darwinFallbackArgs.at(-1)!.startsWith("'/usr/bin/python3' '-I' '-B' "))

  // Negative controls: Linux target with Homebrew python, or Darwin target with arbitrary python
  assert.throws(
    () =>
      buildPinnedSshArgs(
        { ...linuxTarget, pythonPath: '/opt/homebrew/bin/python3' },
        CONTROLLER_PATH,
        'preflight',
        '/home/box/oc-remotedrv-cc-1234567890123456-g1',
      ),
    /REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID/,
  )
  assert.throws(
    () =>
      buildPinnedSshArgs(
        { ...darwinTarget, pythonPath: '/tmp/evil/python3' },
        CONTROLLER_PATH,
        'preflight',
        '/Users/Alice.Chen/oc-remotedrv-cc-1234567890123456-g1',
      ),
    /REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID/,
  )
})

test('validateProbeSpecForSshTarget & RemotePoolProbeHost.forSshTarget enforce Darwin/Linux probe roots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-macos-probe-host-'))
  try {
    chmodSync(dir, 0o700)
    const keyPath = join(dir, 'id_ed25519')
    const knownHostsPath = join(dir, 'known_hosts')
    writeFileSync(keyPath, 'fixture-key', { mode: 0o600 })
    writeFileSync(knownHostsPath, 'mac-mini.example ssh-ed25519 AAAA\n', { mode: 0o644 })

    const rootStat: typeof lstatSync = ((
      pathArg: Parameters<typeof lstatSync>[0],
      opts?: Parameters<typeof lstatSync>[1],
    ) => {
      const st = lstatSync(pathArg, opts as never)
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: 0 })
    }) as typeof lstatSync

    const darwinTarget: RemoteCcTarget = {
      host: 'mac-mini.example',
      port: 22,
      user: 'Alice.Chen',
      keyPath,
      knownHostsPath,
      controllerSha256: CONTROLLER_SHA,
      taskRootPrefix: '/Users/Alice.Chen/oc-remotedrv-',
      upstreamModel: 'claude-sonnet-5',
      nodeOs: 'darwin',
      pythonPath: '/opt/homebrew/bin/python3.12',
    }
    const darwinSpec: RemotePoolProbeSpec = {
      controllerPath: CONTROLLER_PATH,
      controllerSha256: CONTROLLER_SHA,
      driverId: 'cc',
      profileId: 'default',
      probeRoot: '/Users/Alice.Chen/oc-remotedrv-probe-cc-1234567890',
    }

    // Valid Darwin probe host constructs cleanly
    validateProbeSpecForSshTarget(darwinTarget, darwinSpec)
    const host = RemotePoolProbeHost.forSshTarget(darwinTarget, darwinSpec, undefined, rootStat)
    assert.ok(host)

    // Explicit Darwin homeDir override
    const customTarget: RemoteCcTarget = {
      ...darwinTarget,
      homeDir: '/Users/alice_work',
      taskRootPrefix: '/Users/alice_work/oc-remotedrv-',
    }
    validateProbeSpecForSshTarget(customTarget, {
      probeRoot: '/Users/alice_work/oc-remotedrv-probe-cc-1234567890',
    })
    assert.throws(
      () => validateProbeSpecForSshTarget(customTarget, darwinSpec),
      /REMOTE_PROBE_ROOT_INVALID/,
    )

    // Cross-OS mismatches fail closed
    assert.throws(
      () =>
        RemotePoolProbeHost.forSshTarget(
          darwinTarget,
          { ...darwinSpec, probeRoot: '/home/Alice.Chen/oc-remotedrv-probe-cc-1234567890' },
          undefined,
          rootStat,
        ),
      /REMOTE_PROBE_ROOT_INVALID/,
    )
    assert.throws(
      () =>
        RemotePoolProbeHost.forSshTarget(
          { ...darwinTarget, nodeOs: 'linux', user: 'box', pythonPath: '/usr/bin/python3' },
          darwinSpec,
          undefined,
          rootStat,
        ),
      /REMOTE_PROBE_ROOT_INVALID/,
    )
    assert.throws(
      () =>
        RemotePoolProbeHost.forSshTarget(
          { ...darwinTarget, pythonPath: '/Users/Alice.Chen/python3' },
          darwinSpec,
          undefined,
          rootStat,
        ),
      /REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID/,
    )
    assert.throws(
      () =>
        RemotePoolProbeHost.forSshTarget(
          { ...darwinTarget, user: 'root' },
          darwinSpec,
          undefined,
          rootStat,
        ),
      /REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('RemotePoolSshHost.forSshTarget rejects cross-OS manifest root mismatch and invalid Darwin targets', () => {
  const opId = randomUUID()
  const baseTarget: RemoteCcTarget = {
    host: 'mac-mini.example',
    port: 22,
    user: 'Alice.Chen',
    keyPath: '/nonexistent/id_ed25519',
    knownHostsPath: '/nonexistent/known_hosts',
    controllerSha256: CONTROLLER_SHA,
    taskRootPrefix: '/Users/Alice.Chen/oc-remotedrv-',
    upstreamModel: 'claude-sonnet-5',
    nodeOs: 'darwin',
    pythonPath: '/opt/homebrew/bin/python3',
  }
  const makeSpec = (root: string) =>
    ({
      controllerPath: CONTROLLER_PATH,
      controllerSha256: CONTROLLER_SHA,
      manifest: {
        version: 4,
        root,
        driverId: 'cc',
        engineId: 'cc',
        operationId: opId,
        runId: randomUUID(),
        generation: '1',
        profileId: 'default',
        authEpoch: 'epoch-1',
        model: 'claude-sonnet-5',
        driverDigest: 'b'.repeat(64),
        coreDigest: 'c'.repeat(64),
        nativeSessionId: null,
      },
      driverContext: {},
      verifiedProbe: {
        schemaVersion: 1,
        driverId: 'cc',
        engineId: 'cc',
        profileId: 'default',
        accountFingerprint: 'fp-1',
        cliVersion: '2.1.316',
        observedAt: new Date().toISOString(),
        models: [{ upstreamModelId: 'claude-sonnet-5', displayName: 'Sonnet 5' }],
      },
    }) as any

  // Linux path on Darwin target fails before touching files
  assert.throws(
    () =>
      RemotePoolSshHost.forSshTarget(
        baseTarget,
        makeSpec(`/home/Alice.Chen/oc-remotedrv-cc-${opId.replaceAll('-', '').slice(0, 24)}-g1`),
      ),
    /REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID/,
  )
  // Valid Darwin path passes target/root validation and only fails at missing SSH key file (ENOENT)
  assert.throws(
    () =>
      RemotePoolSshHost.forSshTarget(
        baseTarget,
        makeSpec(`/Users/Alice.Chen/oc-remotedrv-cc-${opId.replaceAll('-', '').slice(0, 24)}-g1`),
      ),
    /ENOENT/,
  )
})

test('defaultRemoteCcTarget preserves Linux default and supports Darwin optional metadata', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-macos-default-target-'))
  try {
    const ctrl = join(dir, 'controller.py')
    copyFileSync(
      fileURLToPath(new URL('../../../../../scripts/agent-remote/cc5-host-controller.py', import.meta.url)),
      ctrl,
    )
    const expectedSha = createHash('sha256').update(readFileSync(ctrl)).digest('hex')

    const linux = defaultRemoteCcTarget({
      user: 'box',
      keyPath: '/etc/k',
      knownHostsPath: '/etc/kh',
      controllerPath: ctrl,
    })
    assert.equal(linux.taskRootPrefix, '/home/box/oc-agentremote-')
    assert.equal(linux.controllerSha256, expectedSha)
    assert.equal('nodeOs' in linux, false)

    const darwin = defaultRemoteCcTarget({
      user: 'Alice.Chen',
      keyPath: '/etc/k',
      knownHostsPath: '/etc/kh',
      controllerPath: ctrl,
      nodeOs: 'darwin',
      pythonPath: '/opt/homebrew/bin/python3',
    })
    assert.equal(darwin.taskRootPrefix, '/Users/Alice.Chen/oc-agentremote-')
    assert.equal(darwin.nodeOs, 'darwin')
    assert.equal(darwin.pythonPath, '/opt/homebrew/bin/python3')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Intel Mac /usr/local/bin/python3 over loopback reverse SSH tunnel (127.0.0.1:22022) builds pinned args cleanly', () => {
  const intelTunnelTarget: RemoteCcTarget = {
    host: '127.0.0.1',
    port: 22022,
    user: 'Intel.User',
    keyPath: '/etc/openclaude/remote-pool-keys/oc-rpool-mac1-exec/v4_cc_id_ed25519',
    knownHostsPath: '/etc/openclaude/remote-pool-keys/oc-rpool-mac1-exec/known_hosts',
    controllerSha256: CONTROLLER_SHA,
    taskRootPrefix: '/Users/Intel.User/oc-remotedrv-',
    upstreamModel: 'claude-sonnet-5',
    nodeOs: 'darwin',
    pythonPath: '/usr/local/bin/python3',
  }
  const args = buildPinnedSshArgs(
    intelTunnelTarget,
    CONTROLLER_PATH,
    'preflight',
    '/Users/Intel.User/oc-remotedrv-cc-1234567890123456-g1',
  )
  const portIdx = args.indexOf('-p')
  assert.ok(portIdx >= 0)
  assert.equal(args[portIdx + 1], '22022')
  assert.equal(args.at(-2), 'Intel.User@127.0.0.1')
  assert.ok(args.at(-1)!.startsWith("'/usr/local/bin/python3' '-I' '-B' "))

  validateProbeSpecForSshTarget(intelTunnelTarget, {
    probeRoot: '/Users/Intel.User/oc-remotedrv-probe-cc-1234567890',
  })
})
