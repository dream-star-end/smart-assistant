import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import {
  assertRemoteCcInteractiveRunner,
  loadBoxBridgeMod,
} from '@openclaude/gateway'
import { defaultRemoteCcTarget, type RemoteCcTarget } from '@openclaude/gateway/cc5-container-runtime'
import {
  defaultRemotePythonPath as gwDefaultPython,
  isValidRemotePythonPath as gwIsValidPython,
  isValidRemoteSshUser as gwIsValidUser,
  normalizeRemoteNodeOs as gwNormalizeOs,
  resolveRemoteHomeDir as gwResolveHome,
  resolveRemoteTaskRootPrefix as gwResolvePrefix,
} from '@openclaude/gateway/remote-pool'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  remoteCanonicalSha256,
  type RemoteProbeSnapshot,
} from '@openclaude/protocol'
import { resolveVerificationProbeModels } from '../../../http/admin/remotePool.js'
import {
  buildRemoteNodeInstallCommand,
  buildRemoteNodeV4InstallCommand,
  configureRemoteCcGatewayPort,
  defaultRemotePythonPath,
  isValidRemoteCliPath,
  isValidRemotePythonPath,
  isValidRemoteSshUser,
  normalizeRemoteNodeOs,
  remoteNodeExecKeyDir,
  resolveRemoteHomeDir,
  resolveRemoteTaskRootPrefix,
} from '../../remoteBrainPool.js'
import {
  placeRemoteLaneWithDeps,
  remoteCcTargetFromPoolWithDeps,
} from '../../remoteBrainPool/lanePlacement.js'
import {
  applyRemoteNodeProbeResultWithDeps,
  createRemoteAgentNodeWithDeps,
  type NodeProbeDeps,
} from '../../remoteBrainPool/nodeProbe.js'
import { mapNodeRow } from '../../remoteBrainPool/rowMappers.js'
import {
  bootstrapRemoteNodeWithPassword,
  buildRemoteNodePasswordBootstrapScript,
  buildSshMuxProbeRemoteCommand,
} from '../../remoteBrainPool/sshAndKeys.js'
import { reconcileRemoteLane } from '../../remoteLaneRecovery.js'
import { computeProbeFingerprintTs } from '../driftCoordinator.js'
import { executeLiveRemoteDriverProbe } from '../liveProbe.js'
import { buildDefaultDriverContextForNode, prepareNodeContext } from '../modelResolution.js'
import {
  placeRemoteDriverLane,
  resolveRemoteV4ExecKeyAndKnownHosts,
} from '../placement.js'
import { loadRemoteDriverRegistry } from '../registry.js'
import { DEFAULT_VERIFICATION_POLICY } from '../verificationBudget.js'

configureRemoteCcGatewayPort({
  assertRemoteCcInteractiveRunner,
  loadBoxBridgeMod,
  defaultRemoteCcTarget,
})

const CTRL_SHA = 'c'.repeat(64)
const HEX64 = 'a'.repeat(64)
const VALID_FP = `SHA256:${'A'.repeat(43)}`

describe('macOS (Darwin) remote node commercial support', () => {
  it('commercial and gateway nodePlatform validators stay 100% in parity', () => {
    for (const rawOs of [undefined, null, '', 'linux', 'darwin', 'Darwin', 'Linux']) {
      assert.equal(normalizeRemoteNodeOs(rawOs), gwNormalizeOs(rawOs))
    }
    for (const badOs of ['windows', 'macos', 42]) {
      assert.throws(() => normalizeRemoteNodeOs(badOs), /REMOTE_NODE_OS_INVALID/)
      assert.throws(() => gwNormalizeOs(badOs), /REMOTE_NODE_OS_INVALID/)
    }

    for (const os of ['linux', 'darwin'] as const) {
      assert.equal(defaultRemotePythonPath(os), gwDefaultPython(os))
      for (const u of ['box', 'root', 'Alice.Chen', 'alice..bob', 'bad/user', '']) {
        assert.equal(isValidRemoteSshUser(u, os), gwIsValidUser(u, os), `user=${u} os=${os}`)
      }
      for (const py of [
        '/usr/bin/python3',
        '/opt/homebrew/bin/python3',
        '/opt/homebrew/bin/python3.12',
        '/usr/local/bin/python3.11',
        '/Library/Frameworks/Python.framework/Versions/3.12/bin/python3',
        '/opt/openclaude/remote-driver/bin/python3',
        '/tmp/evil/python3',
        'python3',
      ]) {
        assert.equal(
          isValidRemotePythonPath(py, os),
          gwIsValidPython(py, os),
          `python=${py} os=${os}`,
        )
      }
    }

    assert.equal(resolveRemoteHomeDir('box', 'linux'), gwResolveHome('box', 'linux'))
    assert.equal(resolveRemoteHomeDir('Alice.Chen', 'darwin'), gwResolveHome('Alice.Chen', 'darwin'))
    assert.equal(
      resolveRemoteTaskRootPrefix('Alice.Chen', 'darwin', '/Users/alice_work'),
      gwResolvePrefix('Alice.Chen', 'darwin', '/Users/alice_work'),
    )
  })

  it('buildRemoteNodeInstallCommand & buildSshMuxProbeRemoteCommand adapt to Darwin and preserve Linux', () => {
    const linuxCmd = buildRemoteNodeInstallCommand({
      sshUser: 'box',
      keyId: 'oc-rpool-lin1',
      publicKey: 'ssh-ed25519 AAAATEST linux@test',
    })
    assert.ok(linuxCmd.includes('command="/usr/bin/python3 /home/box/.openclaude/bin/oc-remote-hostd.py --serve-mux"'))
    assert.ok(linuxCmd.includes('no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc'))
    assert.ok(linuxCmd.includes('(command -v sha256sum >/dev/null && sha256sum -c - || shasum -a 256 -c -)'))

    const macCmd = buildRemoteNodeInstallCommand({
      sshUser: 'Alice.Chen',
      keyId: 'oc-rpool-mac1',
      publicKey: 'ssh-ed25519 AAAATEST mac@test',
      nodeOs: 'darwin',
    })
    assert.ok(
      macCmd.includes(
        'command="/opt/homebrew/bin/python3 /Users/Alice.Chen/.openclaude/bin/oc-remote-hostd.py --serve-mux",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc',
      ),
    )
    assert.ok(macCmd.includes('shasum -a 256 -c -'))

    const macCustomCmd = buildRemoteNodeInstallCommand({
      sshUser: 'alice',
      keyId: 'oc-rpool-mac2',
      publicKey: 'ssh-ed25519 AAAATEST mac2@test',
      nodeOs: 'darwin',
      homeDir: '/Users/alice_work',
      pythonPath: '/usr/local/bin/python3.11',
    })
    assert.ok(
      macCustomCmd.includes(
        'command="/usr/local/bin/python3.11 /Users/alice_work/.openclaude/bin/oc-remote-hostd.py --serve-mux"',
      ),
    )

    assert.throws(
      () =>
        buildRemoteNodeInstallCommand({
          sshUser: 'alice',
          keyId: 'oc-rpool-bad',
          nodeOs: 'darwin',
          pythonPath: '/tmp/evil/python3',
        }),
      /REMOTE_NODE_PYTHON_PATH_INVALID/,
    )

    const macProbeCmd = buildSshMuxProbeRemoteCommand({
      sshUser: 'Alice.Chen',
      nodeOs: 'darwin',
      pythonPath: '/opt/homebrew/bin/python3',
    })
    assert.ok(macProbeCmd.startsWith('PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" '))
    assert.ok(
      macProbeCmd.includes(
        "'/opt/homebrew/bin/python3' '/Users/Alice.Chen/.openclaude/bin/oc-remote-hostd.py' --serve-mux",
      ),
    )

    const linuxProbeCmd = buildSshMuxProbeRemoteCommand({ sshUser: 'box' })
    assert.equal(
      linuxProbeCmd,
      "'/usr/bin/python3' '/home/box/.openclaude/bin/oc-remote-hostd.py' --serve-mux",
    )
  })

  it('createRemoteAgentNodeWithDeps & mapNodeRow validate and persist Darwin platform metadata', async () => {
    const insertedParams: unknown[][] = []
    const fakeRunner = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes('INSERT INTO remote_agent_nodes')) {
          insertedParams.push(params)
          return {
            rows: [
              {
                id: '11111111-1111-4111-8111-111111111111',
                label: params[0],
                ssh_host: params[1],
                ssh_port: params[2],
                ssh_user: params[3],
                host_key_fp: params[4],
                key_id: params[5],
                controller_sha256: params[6],
                mux_cap_slots: params[7],
                max_hot_slots: params[8],
                max_active_slots: params[9],
                node_os: params[10],
                home_dir: params[11],
                python_path: params[12],
                status: 'pending_verify',
                disabled_by: null,
                health_score: 100,
                rtt_ms_p50: null,
                rtt_ms_p95: null,
                last_probe_at: null,
                last_error: null,
                created_at: new Date(),
                updated_at: new Date(),
              },
            ],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      },
    }
    const deps: NodeProbeDeps = {
      buildInstallCommand: buildRemoteNodeInstallCommand,
      ensureNodeKeypair: () => ({ privateKeyPath: '/tmp/k', publicKey: 'ssh-ed25519 AAAATEST' }),
      resolveIdentityFile: () => '/tmp/k',
      probeTimeoutMs: 5000,
      legacyCcCliVersionFallback: 'claude-2.1.316',
    }

    const macCreated = await createRemoteAgentNodeWithDeps(
      deps,
      {
        label: 'Mac Studio M3',
        ssh_host: 'mac-studio.tailnet.ts.net',
        ssh_user: 'Alice.Chen',
        host_key_fp: VALID_FP,
        node_os: 'darwin',
        home_dir: '/Users/alice_home',
      },
      fakeRunner as any,
    )
    assert.equal(macCreated.initial_probe_status, 'skipped')
    assert.equal(macCreated.initial_probe_error, null)
    const macNode = macCreated.node
    assert.equal(macNode.node_os, 'darwin')
    assert.equal(macNode.home_dir, '/Users/alice_home')
    assert.equal(macNode.python_path, '/opt/homebrew/bin/python3')
    assert.ok(macNode.install_command.includes('/opt/homebrew/bin/python3 /Users/alice_home/.openclaude/bin/oc-remote-hostd.py --serve-mux'))
    assert.ok(macNode.install_command.includes('no-port-forwarding'))
    assert.ok(typeof macNode.v4_install_command === 'string')
    assert.ok(macNode.v4_install_command!.includes(`--key-id ${macNode.key_id}`))
    assert.ok(macNode.v4_install_command!.includes('--host mac-studio.tailnet.ts.net'))
    assert.ok(macNode.v4_install_command!.includes('--node-os darwin'))
    assert.ok(macNode.v4_install_command!.includes('--python-path /opt/homebrew/bin/python3'))
    assert.ok(macNode.v4_install_command!.includes('--prepare-host-keys'))
    assert.ok(macNode.v4_install_command!.includes('--use-sudo'))
    assert.equal(macNode.v4_install_command!.includes('--guard-ssh-port 22'), false)

    // Negative controls on node creation
    await assert.rejects(
      () =>
        createRemoteAgentNodeWithDeps(
          deps,
          {
            label: 'Bad OS',
            ssh_host: 'mac.example',
            ssh_user: 'alice',
            host_key_fp: VALID_FP,
            node_os: 'windows',
          },
          fakeRunner as any,
        ),
      /REMOTE_NODE_OS_INVALID/,
    )
    await assert.rejects(
      () =>
        createRemoteAgentNodeWithDeps(
          deps,
          {
            label: 'Bad Root Mac',
            ssh_host: 'mac.example',
            ssh_user: 'root',
            host_key_fp: VALID_FP,
            node_os: 'darwin',
          },
          fakeRunner as any,
        ),
      /REMOTE_NODE_SSH_USER_INVALID/,
    )
    await assert.rejects(
      () =>
        createRemoteAgentNodeWithDeps(
          deps,
          {
            label: 'Bad Home Mac',
            ssh_host: 'mac.example',
            ssh_user: 'alice',
            host_key_fp: VALID_FP,
            node_os: 'darwin',
            home_dir: '/Users/alice/',
          },
          fakeRunner as any,
        ),
      /REMOTE_NODE_HOME_DIR_INVALID/,
    )
    await assert.rejects(
      () =>
        createRemoteAgentNodeWithDeps(
          deps,
          {
            label: 'Bad Python Mac',
            ssh_host: 'mac.example',
            ssh_user: 'alice',
            host_key_fp: VALID_FP,
            node_os: 'darwin',
            python_path: '/tmp/evil/python3',
          },
          fakeRunner as any,
        ),
      /REMOTE_NODE_PYTHON_PATH_INVALID/,
    )

    // mapNodeRow defaults legacy rows cleanly
    const legacyRow = mapNodeRow(
      {
        id: '22222222-2222-4222-8222-222222222222',
        label: 'Legacy Linux',
        ssh_host: '10.0.0.1',
        ssh_port: 22,
        ssh_user: 'box',
        host_key_fp: VALID_FP,
        key_id: 'oc-rpool-legacy',
        controller_sha256: CTRL_SHA,
      },
      buildRemoteNodeInstallCommand,
    )
    assert.equal(legacyRow.node_os, 'linux')
    assert.equal(legacyRow.home_dir, null)
    assert.equal(legacyRow.python_path, '/usr/bin/python3')
  })

  it('applyRemoteNodeProbeResultWithDeps persists valid probed platform/cli_path and ignores illegal paths', async () => {
    const mod = loadBoxBridgeMod()
    const nodeUpdates: unknown[][] = []
    const manifestCliUpdates: unknown[][] = []
    const nodeId = '33333333-3333-4333-8333-333333333333'
    const profId = '44444444-4444-4444-8444-444444444444'

    const makeRunner = () => ({
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes('SELECT ssh_user, node_os, home_dir, python_path, status FROM remote_agent_nodes')) {
          return {
            rows: [
              {
                ssh_user: 'Alice.Chen',
                node_os: 'darwin',
                home_dir: null,
                python_path: '/opt/homebrew/bin/python3',
                status: 'pending_verify',
              },
            ],
            rowCount: 1,
          }
        }
        if (sql.includes('UPDATE remote_agent_nodes')) {
          nodeUpdates.push(params)
          return {
            rows: [
              {
                id: nodeId,
                label: 'Mac Mini',
                ssh_host: 'mac.example',
                ssh_port: 22,
                ssh_user: 'Alice.Chen',
                node_os: params[4] ?? 'darwin',
                home_dir: params[5] ?? null,
                python_path: params[6] ?? '/opt/homebrew/bin/python3',
                host_key_fp: VALID_FP,
                key_id: 'oc-rpool-mac',
                controller_sha256: CTRL_SHA,
                status: 'active',
              },
            ],
            rowCount: 1,
          }
        }
        if (sql.includes('INSERT INTO remote_agent_profiles')) {
          return {
            rows: [
              {
                id: profId,
                node_id: nodeId,
                engine: 'cc',
                profile_name: 'default',
                account_fingerprint: 'fp-mac-1',
                runner_mode: 'interactive',
                discovered_models: [{ upstream_model_id: 'claude-sonnet-5', display_name: 'Sonnet 5' }],
                quota_windows: [],
                status: 'active',
              },
            ],
            rowCount: 1,
          }
        }
        if (sql.includes('SET execution_manifest = jsonb_set')) {
          manifestCliUpdates.push(params)
          return {
            rows: [
              {
                id: profId,
                node_id: nodeId,
                engine: 'cc',
                profile_name: 'default',
                account_fingerprint: 'fp-mac-1',
                runner_mode: 'interactive',
                discovered_models: [{ upstream_model_id: 'claude-sonnet-5', display_name: 'Sonnet 5' }],
                quota_windows: [],
                status: 'active',
              },
            ],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      },
    })

    // 1. Valid macOS probe values are written back
    const ok = await applyRemoteNodeProbeResultWithDeps(
      { buildInstallCommand: buildRemoteNodeInstallCommand },
      nodeId,
      {
        nodeOs: 'darwin',
        homeDir: '/Users/Alice.Chen',
        pythonPath: '/opt/homebrew/bin/python3.12',
        profiles: [
          {
            engine: 'cc',
            profile_name: 'default',
            account_fingerprint: 'fp-mac-1',
            runner_mode: 'interactive',
            logged_in: true,
            tmux_version: 'tmux 3.5a',
            mod_digest: mod.sha256,
            cli_path: '/opt/homebrew/bin/claude',
            discovered_models: [{ upstream_model_id: 'claude-sonnet-5', display_name: 'Sonnet 5' }],
          },
        ],
      },
      makeRunner() as any,
    )
    assert.equal(ok.node.node_os, 'darwin')
    assert.equal(ok.node.home_dir, '/Users/Alice.Chen')
    assert.equal(ok.node.python_path, '/opt/homebrew/bin/python3.12')
    assert.equal(nodeUpdates[0]?.[4], 'darwin')
    assert.equal(nodeUpdates[0]?.[5], '/Users/Alice.Chen')
    assert.equal(nodeUpdates[0]?.[6], '/opt/homebrew/bin/python3.12')
    assert.equal(manifestCliUpdates.length, 1)
    assert.equal(manifestCliUpdates[0]?.[1], '/opt/homebrew/bin/claude')

    // 2. Malicious/invalid probed values are NEVER written to DB
    nodeUpdates.length = 0
    manifestCliUpdates.length = 0
    await applyRemoteNodeProbeResultWithDeps(
      { buildInstallCommand: buildRemoteNodeInstallCommand },
      nodeId,
      {
        nodeOs: 'windows',
        homeDir: '/tmp/../etc',
        pythonPath: '/tmp/evil/python3',
        profiles: [
          {
            engine: 'cc',
            profile_name: 'default',
            account_fingerprint: 'fp-mac-1',
            runner_mode: 'interactive',
            logged_in: true,
            tmux_version: 'tmux 3.5a',
            mod_digest: mod.sha256,
            cli_path: '/tmp/evil/claude',
            discovered_models: [{ upstream_model_id: 'claude-sonnet-5', display_name: 'Sonnet 5' }],
          },
        ],
      },
      makeRunner() as any,
    )
    assert.equal(nodeUpdates[0]?.[4], null)
    assert.equal(nodeUpdates[0]?.[5], null)
    assert.equal(nodeUpdates[0]?.[6], null)
    assert.equal(manifestCliUpdates.length, 0)
  })

  it('reconcileRemoteLane supports legacy Linux recovery_spec (no nodeOs/homeDir) AND Darwin recovery_spec', async () => {
    const dockerId = 'd'.repeat(64)
    const runRecoveryCase = async (target: RemoteCcTarget, taskRoot: string) => {
      const opId = randomUUID()
      const runId = randomUUID()
      const gen = '1'
      const manifest = {
        version: 4 as const,
        root: taskRoot.replace('{op}', opId.replaceAll('-', '').slice(0, 24)),
        driverId: 'cc',
        engineId: 'cc',
        operationId: opId,
        runId,
        generation: gen,
        profileId: 'default',
        authEpoch: 'epoch-1',
        model: 'claude-sonnet-5',
        driverDigest: HEX64,
        coreDigest: HEX64,
        nativeSessionId: null,
      }
      const manifestSha256 = remoteCanonicalSha256(manifest)
      const spec = {
        controllerPath: `/opt/openclaude/remote-driver/${CTRL_SHA}/core/controller.py`,
        controllerSha256: CTRL_SHA,
        manifest,
        driverContext: {},
        verifiedProbe: { schemaVersion: 1 },
      }
      const recoverySpec = {
        version: 4,
        operationId: opId,
        runId,
        generation: gen,
        sshTarget: target,
        spec,
      }
      let released = false
      const fakePool = {
        async query(sql: string) {
          if (sql.includes('SELECT * FROM remote_agent_bindings')) {
            return {
              rows: [
                {
                  operation_id: opId,
                  run_id: runId,
                  generation: gen,
                  docker_id: dockerId,
                  state: 'running',
                  remote_protocol_version: 4,
                  backend_kind: REMOTE_DRIVER_BACKEND,
                  driver_id: 'cc',
                  engine_id: 'cc',
                  auth_epoch: 'epoch-1',
                  driver_digest: HEX64,
                  core_digest: HEX64,
                  manifest_sha256: manifestSha256,
                  recovery_spec: recoverySpec,
                },
              ],
            }
          }
          if (sql.includes("UPDATE remote_agent_bindings")) {
            released = true
            return { rowCount: 1, rows: [] }
          }
          return { rowCount: 0, rows: [] }
        },
      }
      await reconcileRemoteLane(fakePool as any, opId, gen, {
        proveLocal: async () => {},
        proveRemoteV4: async () => ({ remoteStopped: true, noHostEffect: false }),
      })
      return released
    }

    // 1. Historical Linux row WITHOUT nodeOs/homeDir/pythonPath still recovers cleanly
    const legacyLinuxTarget: RemoteCcTarget = {
      host: 'linux-node.example',
      port: 22,
      user: 'box',
      keyPath: '/etc/k',
      knownHostsPath: '/etc/kh',
      controllerSha256: CTRL_SHA,
      taskRootPrefix: '/home/box/oc-remotedrv-',
      upstreamModel: 'claude-sonnet-5',
    }
    assert.equal(
      await runRecoveryCase(legacyLinuxTarget, '/home/box/oc-remotedrv-cc-{op}-g1'),
      true,
    )

    // 2. Darwin row with default /Users/<user> home recovers cleanly
    const darwinTarget: RemoteCcTarget = {
      host: 'mac-mini.example',
      port: 22,
      user: 'Alice.Chen',
      keyPath: '/etc/k',
      knownHostsPath: '/etc/kh',
      controllerSha256: CTRL_SHA,
      taskRootPrefix: '/Users/Alice.Chen/oc-remotedrv-',
      upstreamModel: 'claude-sonnet-5',
      nodeOs: 'darwin',
      pythonPath: '/opt/homebrew/bin/python3',
    }
    assert.equal(
      await runRecoveryCase(darwinTarget, '/Users/Alice.Chen/oc-remotedrv-cc-{op}-g1'),
      true,
    )

    // 3. Darwin row with explicit homeDir recovers cleanly
    const darwinCustomTarget: RemoteCcTarget = {
      ...darwinTarget,
      homeDir: '/Users/alice_alt',
      taskRootPrefix: '/Users/alice_alt/oc-remotedrv-',
    }
    assert.equal(
      await runRecoveryCase(darwinCustomTarget, '/Users/alice_alt/oc-remotedrv-cc-{op}-g1'),
      true,
    )

    // 4. Tampered Darwin row with /home prefix or illegal pythonPath fails closed
    await assert.rejects(
      () =>
        runRecoveryCase(
          { ...darwinTarget, taskRootPrefix: '/home/Alice.Chen/oc-remotedrv-' },
          '/home/Alice.Chen/oc-remotedrv-cc-{op}-g1',
        ),
      /REMOTE_LANE_RECOVERY_UNPROVEN/,
    )
    await assert.rejects(
      () =>
        runRecoveryCase(
          { ...darwinTarget, pythonPath: '/tmp/evil/python3' },
          '/Users/Alice.Chen/oc-remotedrv-cc-{op}-g1',
        ),
      /REMOTE_LANE_RECOVERY_UNPROVEN/,
    )
  })

  it('renderNodeContext produces Darwin-native paths without Linux nativePath/qemuPath while keeping Linux unchanged', async () => {
    // Darwin CC default & explicit cliPath override
    const macCc = await buildDefaultDriverContextForNode({
      driverId: 'cc',
      sshUser: 'Alice.Chen',
      profileName: 'default',
      controllerSha256: CTRL_SHA,
      nodeOs: 'darwin',
      includeBridgeFiles: true,
    })
    assert.equal(macCc.cliPath, '/Users/Alice.Chen/.local/bin/claude')
    assert.equal(macCc.accountHome, '/Users/Alice.Chen')
    assert.ok(typeof macCc.bridgeSha256 === 'string')
    assert.ok(macCc.bridgeFiles && typeof macCc.bridgeFiles === 'object')

    const macCcExplicit = await buildDefaultDriverContextForNode({
      driverId: 'cc',
      sshUser: 'Alice.Chen',
      profileName: 'default',
      controllerSha256: CTRL_SHA,
      nodeOs: 'darwin',
      cliPath: '/opt/homebrew/bin/claude',
    })
    assert.equal(macCcExplicit.cliPath, '/opt/homebrew/bin/claude')

    // Darwin Codex: Homebrew default, NO Linux musl nativePath
    const macCodex = await buildDefaultDriverContextForNode({
      driverId: 'codex',
      sshUser: 'Alice.Chen',
      profileName: 'work',
      controllerSha256: CTRL_SHA,
      nodeOs: 'darwin',
      homeDir: '/Users/alice_work',
    })
    assert.equal(macCodex.cliPath, '/opt/homebrew/bin/codex')
    assert.equal('nativePath' in macCodex, false)
    assert.equal(macCodex.codexHome, '/Users/alice_work/.oc-remote-codex/profiles/work/codex-home')

    // Darwin Antigravity: NO Linux qemuPath
    const macAgy = await buildDefaultDriverContextForNode({
      driverId: 'antigravity',
      sshUser: 'Alice.Chen',
      profileName: 'default',
      controllerSha256: CTRL_SHA,
      nodeOs: 'darwin',
    })
    assert.equal(macAgy.cliPath, '/Users/Alice.Chen/.local/bin/agy')
    assert.equal('qemuPath' in macAgy, false)
    assert.equal(macAgy.accountHome, '/Users/Alice.Chen')

    // Invalid cliPath is rejected fail-closed
    assert.equal(isValidRemoteCliPath('/tmp/evil/claude', 'darwin', '/Users/Alice.Chen'), false)
    await assert.rejects(
      () =>
        buildDefaultDriverContextForNode({
          driverId: 'cc',
          sshUser: 'Alice.Chen',
          profileName: 'default',
          controllerSha256: CTRL_SHA,
          nodeOs: 'darwin',
          cliPath: '/tmp/evil/claude',
        }),
      /REMOTE_NODE_CLI_PATH_INVALID/,
    )

    // Linux branch remains 100% unchanged
    const linuxCc = (
      await prepareNodeContext({
        driverId: 'cc',
        sshUser: 'box',
        profileName: 'default',
        controllerSha256: CTRL_SHA,
      })
    )('2.1.316')
    assert.equal(linuxCc.cliPath, '/home/box/.oc-remote-cc/claude-2.1.316')

    const linuxCodex = await buildDefaultDriverContextForNode({
      driverId: 'codex',
      sshUser: 'box',
      profileName: 'default',
      controllerSha256: CTRL_SHA,
    })
    assert.equal(linuxCodex.cliPath, '/usr/bin/codex')
    assert.ok(String(linuxCodex.nativePath).includes('x86_64-unknown-linux-musl'))

    const linuxAgy = await buildDefaultDriverContextForNode({
      driverId: 'antigravity',
      sshUser: 'box',
      profileName: 'default',
      controllerSha256: CTRL_SHA,
    })
    assert.equal(linuxAgy.qemuPath, '/home/box/.local/lib/antigravity-compat/usr/bin/qemu-x86_64-static')
  })

  it('additive migration 20261230125500_remote_node_macos_support is safe and registered', () => {
    const repoRoot = resolve(import.meta.dirname, '../../../../../..')
    const migPath = resolve(
      repoRoot,
      'packages/commercial/src/db/migrations/20261230125500_remote_node_macos_support.sql',
    )
    const rollbackPath = resolve(
      repoRoot,
      'packages/commercial/src/db/rollbacks/20261230125500_remote_node_macos_support.sql',
    )
    assert.equal(existsSync(migPath), true)
    assert.equal(existsSync(rollbackPath), true)
    const sql = readFileSync(migPath, 'utf8')
    assert.match(sql, /ADD COLUMN IF NOT EXISTS node_os TEXT NOT NULL DEFAULT 'linux'/)
    assert.match(sql, /ADD COLUMN IF NOT EXISTS home_dir TEXT DEFAULT NULL/)
    assert.match(sql, /ADD COLUMN IF NOT EXISTS python_path TEXT NOT NULL DEFAULT '\/usr\/bin\/python3'/)
    assert.match(sql, /CHECK \(node_os IN \('linux', 'darwin'\)\) NOT VALID/)
    assert.match(sql, /VALIDATE CONSTRAINT remote_agent_nodes_node_os_check/)

    const metadata = JSON.parse(
      readFileSync(resolve(repoRoot, 'deploy/v5/release-metadata.json'), 'utf8'),
    ) as { requiredMigrations: string[] }
    assert.ok(metadata.requiredMigrations.includes('20261230125500_remote_node_macos_support'))
  })

  it('buildRemoteNodeV4InstallCommand & mapNodeRow emit real key_id and reverse-tunnel --guard-ssh-port 22', () => {
    // 1. Darwin reverse SSH tunnel (127.0.0.1 + port !== 22) adds --guard-ssh-port 22 --source-ip 127.0.0.1
    const macTunnel = buildRemoteNodeV4InstallCommand({
      sshHost: '127.0.0.1',
      sshPort: 22022,
      sshUser: 'Alice.Chen',
      keyId: 'oc-rpool-1a2b3c4d',
      nodeOs: 'darwin',
      pythonPath: '/usr/local/bin/python3',
    })
    assert.ok(macTunnel.includes('scripts/agent-remote/install-v4-node.py'))
    assert.ok(macTunnel.includes('--host 127.0.0.1'))
    assert.ok(macTunnel.includes('--port 22022'))
    assert.ok(macTunnel.includes('--ssh-user Alice.Chen'))
    assert.ok(macTunnel.includes('--key-id oc-rpool-1a2b3c4d'))
    assert.ok(macTunnel.includes('--node-os darwin'))
    assert.ok(macTunnel.includes('--python-path /usr/local/bin/python3'))
    assert.ok(macTunnel.includes('--prepare-host-keys'))
    assert.ok(macTunnel.includes('--use-sudo'))
    assert.ok(macTunnel.includes('--guard-ssh-port 22 --source-ip 127.0.0.1'))
    assert.ok(macTunnel.includes("--admin-ssh 'ssh -p 22022 Alice.Chen@127.0.0.1'"))

    // 2. Darwin port 22 or non-loopback host omits --guard-ssh-port 22
    const macDirect = buildRemoteNodeV4InstallCommand({
      sshHost: 'mac-mini.tailnet.ts.net',
      sshPort: 2222,
      sshUser: 'Alice.Chen',
      keyId: 'oc-rpool-5e6f7a8b',
      nodeOs: 'darwin',
    })
    assert.equal(macDirect.includes('--guard-ssh-port 22'), false)
    assert.ok(macDirect.includes('--python-path /opt/homebrew/bin/python3'))

    const macLoopback22 = buildRemoteNodeV4InstallCommand({
      sshHost: '127.0.0.1',
      sshPort: 22,
      sshUser: 'Alice.Chen',
      keyId: 'oc-rpool-5e6f7a8b',
      nodeOs: 'darwin',
    })
    assert.equal(macLoopback22.includes('--guard-ssh-port 22'), false)

    // 3. Linux loopback non-22 omits Darwin guard override
    const linuxLoopback = buildRemoteNodeV4InstallCommand({
      sshHost: '127.0.0.1',
      sshPort: 22022,
      sshUser: 'box',
      keyId: 'oc-rpool-lin9',
      nodeOs: 'linux',
    })
    assert.equal(linuxLoopback.includes('--guard-ssh-port 22'), false)
    assert.ok(linuxLoopback.includes('--node-os linux'))
    assert.ok(linuxLoopback.includes('--python-path /usr/bin/python3'))

    // 4. mapNodeRow populates v4_install_command automatically
    const mapped = mapNodeRow(
      {
        id: '99999999-9999-4999-8999-999999999999',
        label: 'Mac Reverse Tunnel',
        ssh_host: '127.0.0.1',
        ssh_port: 22022,
        ssh_user: 'Alice.Chen',
        node_os: 'darwin',
        home_dir: '/Users/Alice.Chen',
        python_path: '/usr/local/bin/python3',
        host_key_fp: VALID_FP,
        key_id: 'oc-rpool-deadbeef',
        controller_sha256: CTRL_SHA,
      },
      buildRemoteNodeInstallCommand,
    )
    assert.equal(mapped.v4_install_command, macTunnel.replace('oc-rpool-1a2b3c4d', 'oc-rpool-deadbeef'))
  })

  it('bootstrapRemoteNodeWithPassword deploys oc-bridge (matching mod_digest), enforces no-port-forwarding, and auto-detects Intel Mac Python', async () => {
    const mod = loadBoxBridgeMod()
    const pubKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestBootstrapKey oc-rpool-mac1'

    // 1. Inspect generated Darwin auto-detect script (no explicit pythonPath)
    const { script: darwinAutoScript, explicitPythonPath } = buildRemoteNodePasswordBootstrapScript({
      sshUser: 'Alice.Chen',
      publicKey: pubKey,
      nodeOs: 'darwin',
      pythonPath: null,
    })
    assert.equal(explicitPythonPath, null)
    assert.ok(darwinAutoScript.includes('/opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3'))
    assert.ok(darwinAutoScript.includes('sys.version_info >= (3, 9)'))
    assert.ok(darwinAutoScript.includes('no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc'))
    assert.ok(darwinAutoScript.includes('~/.openclaude/box-bridge-mod/oc-bridge/.claude-plugin/plugin.json'))
    assert.ok(darwinAutoScript.includes('~/.openclaude/box-bridge-mod/oc-bridge/hooks/hooks.json'))
    assert.ok(darwinAutoScript.includes('~/.openclaude/box-bridge-mod/oc-bridge/hooks/register.ts'))
    assert.ok(darwinAutoScript.includes('~/.openclaude/box-bridge-mod/oc-bridge/hooks/frames.ts'))

    // 2. Execute generated POSIX sh script in a hermetic temp $HOME and verify oc-remote-hostd.py computes exact mod_digest
    const fakeHome = mkdtempSync(join(tmpdir(), 'oc-bootstrap-home-'))
    try {
      const { script: execScript } = buildRemoteNodePasswordBootstrapScript({
        sshUser: 'box',
        publicKey: pubKey,
        nodeOs: 'linux',
      })
      const runOut = await new Promise<string>((resolveOut, rejectErr) => {
        const child = spawn('/bin/sh', ['-eu'], {
          env: { ...process.env, HOME: fakeHome },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (c) => {
          out += c.toString('utf8')
        })
        child.stderr.on('data', (c) => {
          err += c.toString('utf8')
        })
        child.on('error', rejectErr)
        child.on('close', (code) => {
          if (code === 0) resolveOut(out)
          else rejectErr(new Error(`sh exited ${code}: ${err}`))
        })
        child.stdin.write(`${execScript}\n`)
        child.stdin.end()
      })
      assert.ok(runOut.includes('OC_BOOTSTRAP_PYTHON=/usr/bin/python3'))
      const ak = readFileSync(join(fakeHome, '.ssh/authorized_keys'), 'utf8')
      assert.ok(
        ak.includes(
          `command="/usr/bin/python3 /home/box/.openclaude/bin/oc-remote-hostd.py --serve-mux",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc ${pubKey}`,
        ),
      )
      assert.equal(statSync(join(fakeHome, '.openclaude/box-bridge-mod/oc-bridge')).mode & 0o777, 0o700)
      assert.equal(
        statSync(join(fakeHome, '.openclaude/box-bridge-mod/oc-bridge/hooks/hooks.json')).mode & 0o777,
        0o600,
      )

      const hostdPath = join(fakeHome, '.openclaude/bin/oc-remote-hostd.py')
      const computedDigest = execFileSync(
        'python3',
        [
          '-I',
          '-B',
          '-c',
          'import importlib.util, pathlib, sys; spec = importlib.util.spec_from_file_location("h", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); print(m.compute_oc_bridge_digest(pathlib.Path(sys.argv[2])))',
          hostdPath,
          fakeHome,
        ],
        { encoding: 'utf8' },
      ).trim()
      assert.equal(computedDigest, mod.sha256)
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }

    // 3. Simulate Intel Mac bootstrap returning OC_BOOTSTRAP_PYTHON=/usr/local/bin/python3
    const makeFakeSpawn = (stdoutLine: string) => () => {
      const ee = new EventEmitter() as any
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      ee.stdin = stdin
      ee.stdout = stdout
      ee.stderr = stderr
      ee.kill = () => true
      stdin.resume()
      stdin.on('finish', () => {
        stdout.end(`${stdoutLine}\n`)
        stderr.end()
        ee.emit('close', 0)
      })
      return ee
    }
    const fakeVerifyKh = async () => ({
      tempDir: '/tmp/fake',
      knownHostsPath: '/tmp/fake/kh',
      cleanup: () => {},
    })
    const intelRes = await bootstrapRemoteNodeWithPassword(
      {
        sshHost: '127.0.0.1',
        sshPort: 22022,
        sshUser: 'Intel.User',
        sshPassword: 'secret',
        hostKeyFp: VALID_FP,
        publicKey: pubKey,
        nodeOs: 'darwin',
        pythonPath: null,
      },
      {
        verifyKnownHosts: fakeVerifyKh,
        spawnBootstrap: makeFakeSpawn('OC_BOOTSTRAP_PYTHON=/usr/local/bin/python3') as any,
      },
    )
    assert.equal(intelRes.pythonPath, '/usr/local/bin/python3')

    // 4. Reject tampered OC_BOOTSTRAP_PYTHON outside allowlist fail-closed
    await assert.rejects(
      () =>
        bootstrapRemoteNodeWithPassword(
          {
            sshHost: '127.0.0.1',
            sshPort: 22022,
            sshUser: 'Intel.User',
            sshPassword: 'secret',
            hostKeyFp: VALID_FP,
            publicKey: pubKey,
            nodeOs: 'darwin',
            pythonPath: null,
          },
          {
            verifyKnownHosts: fakeVerifyKh,
            spawnBootstrap: makeFakeSpawn('OC_BOOTSTRAP_PYTHON=/tmp/evil/python3') as any,
          },
        ),
      /REMOTE_NODE_PYTHON_PATH_INVALID/,
    )
  })

  it('createRemoteAgentNodeWithDeps persists detected Intel Python and surfaces initial_probe_status=failed with last_error', async () => {
    const insertedParams: unknown[][] = []
    const lastErrorUpdates: unknown[][] = []
    const nodeId = '77777777-7777-4777-8777-777777777777'
    let currentRow: Record<string, any> | null = null

    const fakeRunner = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes('INSERT INTO remote_agent_nodes')) {
          insertedParams.push(params)
          currentRow = {
            id: nodeId,
            label: params[0],
            ssh_host: params[1],
            ssh_port: params[2],
            ssh_user: params[3],
            host_key_fp: params[4],
            key_id: params[5],
            controller_sha256: params[6],
            mux_cap_slots: params[7],
            max_hot_slots: params[8],
            max_active_slots: params[9],
            node_os: params[10],
            home_dir: params[11],
            python_path: params[12],
            status: 'pending_verify',
            disabled_by: null,
            health_score: 100,
            rtt_ms_p50: null,
            rtt_ms_p95: null,
            last_probe_at: null,
            last_error: null,
            created_at: new Date(),
            updated_at: new Date(),
          }
          return { rows: [currentRow], rowCount: 1 }
        }
        if (sql.includes('UPDATE remote_agent_nodes') && sql.includes('SET last_error = $2')) {
          lastErrorUpdates.push(params)
          currentRow = { ...currentRow!, last_error: params[1], last_probe_at: new Date() }
          return { rows: [currentRow], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      },
    }

    // 1. Intel Mac auto-detected pythonPath persisted + initial probe failure surfaced honestly
    let sawBootstrapPythonInput: string | null | undefined = 'unset'
    const failedCreate = await createRemoteAgentNodeWithDeps(
      {
        buildInstallCommand: buildRemoteNodeInstallCommand,
        ensureNodeKeypair: () => ({ privateKeyPath: '/tmp/k', publicKey: 'ssh-ed25519 AAAATEST' }),
        resolveIdentityFile: () => '/tmp/k',
        bootstrapWithPassword: async (inp) => {
          sawBootstrapPythonInput = inp.pythonPath
          return { pythonPath: '/usr/local/bin/python3' }
        },
        probeNodeLive: async () => {
          throw new Error('REMOTE_PROBE_NO_LOGGED_IN_PROFILES')
        },
        probeTimeoutMs: 5000,
        legacyCcCliVersionFallback: 'claude-2.1.316',
      },
      {
        label: 'Intel MacBook Pro',
        ssh_host: '127.0.0.1',
        ssh_port: 22022,
        ssh_user: 'Intel.User',
        host_key_fp: VALID_FP,
        ssh_password: 'temp-password',
        node_os: 'darwin',
      },
      fakeRunner as any,
    )
    assert.equal(sawBootstrapPythonInput, null)
    assert.equal(insertedParams[0]?.[12], '/usr/local/bin/python3')
    assert.equal(failedCreate.initial_probe_status, 'failed')
    assert.equal(failedCreate.initial_probe_error, 'REMOTE_PROBE_NO_LOGGED_IN_PROFILES')
    assert.equal(failedCreate.node.python_path, '/usr/local/bin/python3')
    assert.equal(failedCreate.node.last_error, 'REMOTE_PROBE_NO_LOGGED_IN_PROFILES')
    assert.equal(lastErrorUpdates.length, 1)
    assert.equal(lastErrorUpdates[0]?.[1], 'REMOTE_PROBE_NO_LOGGED_IN_PROFILES')

    // 2. Explicit python_path is respected and not overwritten; successful probe returns initial_probe_status=ok
    insertedParams.length = 0
    const okCreate = await createRemoteAgentNodeWithDeps(
      {
        buildInstallCommand: buildRemoteNodeInstallCommand,
        ensureNodeKeypair: () => ({ privateKeyPath: '/tmp/k', publicKey: 'ssh-ed25519 AAAATEST' }),
        resolveIdentityFile: () => '/tmp/k',
        bootstrapWithPassword: async (inp) => {
          sawBootstrapPythonInput = inp.pythonPath
          return { pythonPath: '/usr/local/bin/python3' }
        },
        probeNodeLive: async () => ({
          node: mapNodeRow({ ...currentRow!, status: 'active', last_error: null }, buildRemoteNodeInstallCommand),
          profiles: [],
        }),
        probeTimeoutMs: 5000,
        legacyCcCliVersionFallback: 'claude-2.1.316',
      },
      {
        label: 'M4 Mac Mini',
        ssh_host: 'mac-m4.example',
        ssh_user: 'Alice.Chen',
        host_key_fp: VALID_FP,
        ssh_password: 'temp-password',
        node_os: 'darwin',
        python_path: '/opt/homebrew/bin/python3.12',
      },
      fakeRunner as any,
    )
    assert.equal(sawBootstrapPythonInput, '/opt/homebrew/bin/python3.12')
    assert.equal(insertedParams[0]?.[12], '/opt/homebrew/bin/python3.12')
    assert.equal(okCreate.initial_probe_status, 'ok')
    assert.equal(okCreate.initial_probe_error, null)
    assert.equal(okCreate.node.status, 'active')
  })

  it('applyRemoteNodeProbeResultWithDeps locks node_os/python_path/home_dir on active nodes while still backfilling NULL home_dir', async () => {
    const mod = loadBoxBridgeMod()
    const nodeId = '88888888-8888-4888-8888-888888888888'
    const profId = '88888888-8888-4888-8888-888888888889'
    const nodeUpdates: unknown[][] = []

    const runWithCur = async (cur: {
      ssh_user: string
      node_os: string
      home_dir: string | null
      python_path: string
      status: string
    }) => {
      nodeUpdates.length = 0
      const runner = {
        async query(sql: string, params: unknown[] = []) {
          if (sql.includes('SELECT ssh_user, node_os, home_dir, python_path, status FROM remote_agent_nodes')) {
            return { rows: [cur], rowCount: 1 }
          }
          if (sql.includes('UPDATE remote_agent_nodes')) {
            nodeUpdates.push(params)
            return {
              rows: [
                {
                  id: nodeId,
                  label: 'Active Mac',
                  ssh_host: 'mac.example',
                  ssh_port: 22,
                  ssh_user: cur.ssh_user,
                  node_os: params[4] ?? cur.node_os,
                  home_dir: params[5] ?? cur.home_dir,
                  python_path: params[6] ?? cur.python_path,
                  host_key_fp: VALID_FP,
                  key_id: 'oc-rpool-mac',
                  controller_sha256: CTRL_SHA,
                  status: 'active',
                },
              ],
              rowCount: 1,
            }
          }
          if (sql.includes('INSERT INTO remote_agent_profiles')) {
            return {
              rows: [
                {
                  id: profId,
                  node_id: nodeId,
                  engine: 'cc',
                  profile_name: 'default',
                  account_fingerprint: 'fp-active-1',
                  runner_mode: 'interactive',
                  discovered_models: [{ upstream_model_id: 'claude-sonnet-5', display_name: 'Sonnet 5' }],
                  quota_windows: [],
                  status: 'active',
                },
              ],
              rowCount: 1,
            }
          }
          return { rows: [], rowCount: 0 }
        },
      }
      return applyRemoteNodeProbeResultWithDeps(
        { buildInstallCommand: buildRemoteNodeInstallCommand },
        nodeId,
        {
          nodeOs: 'linux',
          homeDir: '/Users/Alice.Chen',
          pythonPath: '/usr/bin/python3',
          profiles: [
            {
              engine: 'cc',
              profile_name: 'default',
              account_fingerprint: 'fp-active-1',
              runner_mode: 'interactive',
              logged_in: true,
              tmux_version: 'tmux 3.5a',
              mod_digest: mod.sha256,
              discovered_models: [{ upstream_model_id: 'claude-sonnet-5', display_name: 'Sonnet 5' }],
            },
          ],
        },
        runner as any,
      )
    }

    // Active node with explicit home_dir: remote probe MUST NOT overwrite node_os, home_dir, or python_path
    const locked = await runWithCur({
      ssh_user: 'Alice.Chen',
      node_os: 'darwin',
      home_dir: '/Users/alice_locked',
      python_path: '/opt/homebrew/bin/python3.12',
      status: 'active',
    })
    assert.equal(nodeUpdates[0]?.[4], null)
    assert.equal(nodeUpdates[0]?.[5], null)
    assert.equal(nodeUpdates[0]?.[6], null)
    assert.equal(locked.node.node_os, 'darwin')
    assert.equal(locked.node.home_dir, '/Users/alice_locked')
    assert.equal(locked.node.python_path, '/opt/homebrew/bin/python3.12')

    // Active node with NULL home_dir: still backfills validated home_dir, while keeping node_os and python_path locked
    const backfilled = await runWithCur({
      ssh_user: 'Alice.Chen',
      node_os: 'darwin',
      home_dir: null,
      python_path: '/opt/homebrew/bin/python3.12',
      status: 'active',
    })
    assert.equal(nodeUpdates[0]?.[4], null)
    assert.equal(nodeUpdates[0]?.[5], '/Users/Alice.Chen')
    assert.equal(nodeUpdates[0]?.[6], null)
    assert.equal(backfilled.node.node_os, 'darwin')
    assert.equal(backfilled.node.home_dir, '/Users/Alice.Chen')
    assert.equal(backfilled.node.python_path, '/opt/homebrew/bin/python3.12')
  })

  it('legacy lanePlacement SQL and remoteCcTargetFromPoolWithDeps reject Darwin nodes (P1-1)', async () => {
    let seenCandidateSql = ''
    const fakeClient = {
      async query(sql: string) {
        const norm = sql.replace(/\s+/g, ' ').trim()
        if (
          norm === 'BEGIN' ||
          norm === 'COMMIT' ||
          norm === 'ROLLBACK' ||
          norm.startsWith('SELECT pg_advisory_xact_lock')
        ) {
          return { rows: [], rowCount: 0 }
        }
        if (norm.includes('system_settings')) {
          return { rows: [], rowCount: 0 }
        }
        if (norm.includes('FROM remote_agent_bindings')) {
          return { rows: [], rowCount: 0 }
        }
        if (norm.includes('FROM remote_model_offers o')) {
          seenCandidateSql = norm
          // Even if a mock returned a Darwin row, JS defense-in-depth must reject it
          return {
            rows: [
              {
                profile_id: 'prof-darwin-1',
                node_id: 'node-darwin-1',
                engine: 'cc',
                profile_name: 'default',
                weight: 100,
                health_score: 100,
                hot_slots: 0,
                active_slots: 0,
                max_hot_slots: 4,
                max_concurrent_lanes: 2,
                rtt_ms_p50: 10,
                node_os: 'darwin',
                ssh_host: '127.0.0.1',
                ssh_port: 22022,
                ssh_user: 'Alice.Chen',
              },
            ],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      },
      release() {},
    }
    const fakePool = { connect: async () => fakeClient } as any
    await assert.rejects(
      () =>
        placeRemoteLaneWithDeps(
          { remoteNodeExecKeyDir },
          {
            uid: 3,
            containerDbId: '1',
            dockerId: HEX64,
            sessionKey: 'sess-legacy-darwin-check',
            canonicalModel: 'claude-sonnet-5-remote',
            engine: 'ccb',
          },
          { pool: fakePool },
        ),
      /NO_ELIGIBLE_REMOTE_PROFILE/,
    )
    assert.ok(seenCandidateSql.includes("AND n.node_os = 'linux'"))

    assert.throws(
      () =>
        remoteCcTargetFromPoolWithDeps(
          { remoteNodeExecKeyDir },
          {
            id: 'node-mac',
            label: 'Mac',
            ssh_host: '127.0.0.1',
            ssh_port: 22022,
            ssh_user: 'Alice.Chen',
            node_os: 'darwin',
            home_dir: '/Users/Alice.Chen',
            python_path: '/opt/homebrew/bin/python3',
            host_key_fp: VALID_FP,
            key_id: 'oc-rpool-mac1',
            controller_sha256: CTRL_SHA,
            mux_cap_slots: 8,
            max_hot_slots: 16,
            max_active_slots: 8,
            status: 'active',
            disabled_by: null,
            health_score: 100,
            rtt_ms_p50: 10,
            rtt_ms_p95: 20,
            last_probe_at: null,
            last_error: null,
            install_command: '',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          {
            id: 'prof-mac',
            node_id: 'node-mac',
            engine: 'cc',
            profile_name: 'default',
            account_fingerprint: 'fp',
            account_hint: null,
            plan_type: null,
            cli_version: null,
            runner_mode: 'interactive',
            mod_digest: null,
            discovered_models: [],
            quota_windows: [],
            quota_updated_at: null,
            status: 'active',
            disabled_by: null,
            cooldown_reason: null,
            cooldown_until: null,
            next_probe_at: null,
            probe_failures: 0,
            health_score: 100,
            weight: 100,
            hot_slots: 0,
            active_slots: 0,
            max_hot_slots: 4,
            max_active_slots: 2,
            last_used_at: null,
            last_error: null,
          },
          {
            id: 'offer-mac',
            profile_id: 'prof-mac',
            node_id: 'node-mac',
            upstream_model_id: 'claude-sonnet-5',
            canonical_model_id: 'claude-sonnet-5-remote',
            base_display_name: 'Sonnet 5',
            remote_display_name: 'Sonnet 5 远端',
            enabled: true,
            catalog_state: 'active',
            placement: 'remote_pool',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          '/tmp/kh',
        ),
      /REMOTE_LEGACY_DARWIN_UNSUPPORTED/,
    )
  })

  it('resolveRemoteV4ExecKeyAndKnownHosts pairs private key and known_hosts from the same dir and fails closed when shared known_hosts is missing (P0-3b)', () => {
    const baseKeyDir = mkdtempSync(join(tmpdir(), 'oc-v4-keypair-'))
    try {
      const keyId = 'oc-rpool-mac42'
      const sharedDir = remoteNodeExecKeyDir('rpoolv4', baseKeyDir)
      const perNodeDir = remoteNodeExecKeyDir(keyId, baseKeyDir)

      // 1. Neither exists -> returns per-node pair
      const noneRes = resolveRemoteV4ExecKeyAndKnownHosts(keyId, 'cc', baseKeyDir)
      assert.equal(noneRes.execDir, perNodeDir)
      assert.equal(noneRes.keyPath, join(perNodeDir, 'v4_cc_id_ed25519'))
      assert.equal(noneRes.knownHostsPath, join(perNodeDir, 'known_hosts'))

      // 2. Shared key exists WITHOUT shared known_hosts -> fail-closed
      mkdirSync(sharedDir, { recursive: true })
      writeFileSync(join(sharedDir, 'v4_cc_id_ed25519'), 'shared-priv')
      assert.throws(
        () => resolveRemoteV4ExecKeyAndKnownHosts(keyId, 'cc', baseKeyDir),
        /REMOTE_NODE_KNOWN_HOSTS_MISSING/,
      )

      // 3. Shared key + shared known_hosts BOTH exist -> paired fallback to rpoolv4-exec
      writeFileSync(join(sharedDir, 'known_hosts'), '[127.0.0.1]:22022 ssh-ed25519 AAAA\n')
      const sharedRes = resolveRemoteV4ExecKeyAndKnownHosts(keyId, 'cc', baseKeyDir)
      assert.equal(sharedRes.execDir, sharedDir)
      assert.equal(sharedRes.keyPath, join(sharedDir, 'v4_cc_id_ed25519'))
      assert.equal(sharedRes.knownHostsPath, join(sharedDir, 'known_hosts'))

      // 4. Per-node key + known_hosts take strict priority over shared
      mkdirSync(perNodeDir, { recursive: true })
      writeFileSync(join(perNodeDir, 'v4_cc_id_ed25519'), 'per-node-priv')
      writeFileSync(join(perNodeDir, 'known_hosts'), '[127.0.0.1]:22022 ssh-ed25519 BBBB\n')
      const perNodeRes = resolveRemoteV4ExecKeyAndKnownHosts(keyId, 'cc', baseKeyDir)
      assert.equal(perNodeRes.execDir, perNodeDir)
      assert.equal(perNodeRes.keyPath, join(perNodeDir, 'v4_cc_id_ed25519'))
      assert.equal(perNodeRes.knownHostsPath, join(perNodeDir, 'known_hosts'))
    } finally {
      rmSync(baseKeyDir, { recursive: true, force: true })
    }
  })

  it('liveProbe & placement reject illegal merged manifestDriverCtx.cliPath fail-closed and pair shared rpoolv4 known_hosts (P1-2a + P0-3b)', async () => {
    const baseKeyDir = mkdtempSync(join(tmpdir(), 'oc-v4-merge-cli-'))
    try {
      const sharedDir = remoteNodeExecKeyDir('rpoolv4', baseKeyDir)
      mkdirSync(sharedDir, { recursive: true })
      writeFileSync(join(sharedDir, 'v4_cc_id_ed25519'), 'shared-priv')
      writeFileSync(join(sharedDir, 'known_hosts'), '[127.0.0.1]:22022 ssh-ed25519 AAAA\n')

      const reg = loadRemoteDriverRegistry().get('cc')!
      const mod = loadBoxBridgeMod()
      const policySha256 = remoteCanonicalSha256({
        driverId: reg.driverId,
        driverVersion: reg.driverVersion,
        toolsFlag: '',
        strictMcp: true,
        settingSources: '',
        disableSlashCommands: true,
      })
      const nowMs = Date.now()
      const probeSnap: RemoteProbeSnapshot = {
        schemaVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
        driverId: reg.driverId,
        engineId: reg.engineId,
        driverVersion: reg.driverVersion,
        source: 'cc:live-probe',
        freshness: 'cli-observed',
        observedAt: new Date(nowMs).toISOString(),
        authPresent: true,
        accountObserved: true,
        cliVersion: '2.1.316',
        cliSha256: 'b'.repeat(64),
        bridgeSha256: mod.sha256,
        rawResponseSha256: 'd'.repeat(64),
        models: [
          {
            upstreamModelId: 'claude-sonnet-5',
            displayName: 'Sonnet 5',
            supportedEfforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            supportsVision: true,
            supportsAdaptiveThinking: true,
          },
        ],
      }
      const fp = computeProbeFingerprintTs(probeSnap, {
        driverDigest: reg.driverDigest,
        coreDigest: reg.coreDigest,
        policySha256,
      })
      const profileId = randomUUID()
      const nodeId = randomUUID()

      const makeLivePool = (manifestCliPath: unknown) =>
        ({
          async query(sql: string) {
            if (sql.includes('FROM remote_agent_profiles p')) {
              return {
                rows: [
                  {
                    id: profileId,
                    node_id: nodeId,
                    engine: 'cc',
                    driver_id: 'cc',
                    profile_name: 'default',
                    ssh_host: '127.0.0.1',
                    ssh_port: 22022,
                    ssh_user: 'Alice.Chen',
                    host_key_fp: VALID_FP,
                    key_id: 'oc-rpool-mac99',
                    node_os: 'darwin',
                    home_dir: '/Users/Alice.Chen',
                    python_path: '/opt/homebrew/bin/python3',
                    verified_fingerprint: fp,
                    probe_snapshot: probeSnap,
                    execution_manifest: {
                      policySha256,
                      driverContext: { cliPath: manifestCliPath },
                    },
                  },
                ],
                rowCount: 1,
              }
            }
            if (sql.includes('FROM remote_model_offers')) {
              return { rows: [{ upstream_model_id: 'claude-sonnet-5' }], rowCount: 1 }
            }
            return { rows: [], rowCount: 0 }
          },
        }) as any

      // 1a. liveProbe rejects illegal manifestDriverCtx.cliPath AFTER merge (no overwrite bypass!)
      let probeInvoked = false
      await assert.rejects(
        () =>
          executeLiveRemoteDriverProbe(
            makeLivePool('/tmp/evil/claude'),
            { profileId, driverId: 'cc', keyDir: baseKeyDir },
            {
              probeHostFactory: () => ({
                async probe() {
                  probeInvoked = true
                  throw new Error('should not reach probe')
                },
              }),
            },
          ),
        /REMOTE_NODE_CLI_PATH_INVALID/,
      )
      assert.equal(probeInvoked, false)

      // 1b. liveProbe rejects illegal input.driverContext.cliPath AFTER merge
      await assert.rejects(
        () =>
          executeLiveRemoteDriverProbe(
            makeLivePool('/opt/homebrew/bin/claude'),
            {
              profileId,
              driverId: 'cc',
              keyDir: baseKeyDir,
              driverContext: { cliPath: '/home/Alice.Chen/claude' },
            },
            {
              probeHostFactory: () => ({
                async probe() {
                  probeInvoked = true
                  throw new Error('should not reach probe')
                },
              }),
            },
          ),
        /REMOTE_NODE_CLI_PATH_INVALID/,
      )
      assert.equal(probeInvoked, false)

      // 1c. liveProbe forwards paired rpoolv4-exec keyPath + knownHostsPath when valid Darwin cliPath is set
      let sawTarget: RemoteCcTarget | null = null
      let sawProbeCtx: Record<string, unknown> | null = null
      await assert.rejects(
        () =>
          executeLiveRemoteDriverProbe(
            makeLivePool('/opt/homebrew/bin/claude'),
            { profileId, driverId: 'cc', keyDir: baseKeyDir },
            {
              probeHostFactory: (target) => {
                sawTarget = target
                return {
                  async probe(ctx) {
                    sawProbeCtx = ctx
                    throw new Error('STOP_AFTER_CAPTURE')
                  },
                }
              },
            },
          ),
        /STOP_AFTER_CAPTURE/,
      )
      assert.equal(sawTarget!.keyPath, join(sharedDir, 'v4_cc_id_ed25519'))
      assert.equal(sawTarget!.knownHostsPath, join(sharedDir, 'known_hosts'))
      assert.equal(sawProbeCtx!.cliPath, '/opt/homebrew/bin/claude')

      // 2. placeRemoteDriverLane (non-sandbox) rejects illegal manifestDriverCtx.cliPath AFTER merge
      const makePlacePool = (manifestCliPath: unknown) => {
        const candidate = {
          profile_id: profileId,
          id: profileId,
          node_id: nodeId,
          engine: 'cc',
          driver_id: 'cc',
          profile_name: 'default',
          weight: 100,
          health_score: 100,
          hot_slots: 0,
          active_slots: 0,
          max_hot_slots: 8,
          max_concurrent_lanes: 4,
          auth_epoch: 'epoch-1',
          execution_ready: true,
          verified_fingerprint: fp,
          probe_snapshot: probeSnap,
          execution_manifest: {
            policySha256,
            driverContext: { cliPath: manifestCliPath },
          },
          last_probe_ok_at: new Date(nowMs - 1000).toISOString(),
          offer_id: randomUUID(),
          upstream_model_id: 'claude-sonnet-5',
          canonical_model_id: 'claude-sonnet-5-remote',
          label: 'Mac Mini',
          ssh_host: '127.0.0.1',
          ssh_port: 22022,
          ssh_user: 'Alice.Chen',
          node_os: 'darwin',
          home_dir: '/Users/Alice.Chen',
          python_path: '/opt/homebrew/bin/python3',
          host_key_fp: VALID_FP,
          key_id: 'oc-rpool-mac99',
          rtt_ms_p50: 10,
          node_status: 'active',
        }
        const client = {
          async query(sql: string) {
            const norm = sql.replace(/\s+/g, ' ').trim()
            if (
              norm === 'BEGIN' ||
              norm === 'COMMIT' ||
              norm === 'ROLLBACK' ||
              norm.startsWith('SELECT pg_advisory_xact_lock')
            ) {
              return { rows: [], rowCount: 0 }
            }
            if (norm.includes('FROM remote_model_offers o')) {
              return { rows: [candidate], rowCount: 1 }
            }
            if (norm.includes('AS profile_used')) {
              return { rows: [{ profile_used: 0, group_lanes: 0 }], rowCount: 1 }
            }
            if (norm.startsWith('INSERT INTO remote_agent_bindings')) {
              return { rows: [], rowCount: 1 }
            }
            if (norm.startsWith('UPDATE remote_agent_profiles')) {
              return { rows: [], rowCount: 1 }
            }
            return { rows: [], rowCount: 0 }
          },
          release() {},
        }
        return { connect: async () => client } as any
      }

      await assert.rejects(
        () =>
          placeRemoteDriverLane(
            {
              uid: 3,
              containerDbId: '1',
              dockerId: HEX64,
              sessionKey: 'sess-mac-bad-cli',
              canonicalModel: 'claude-sonnet-5-remote',
              driverId: 'cc',
            },
            { pool: makePlacePool('/tmp/evil/claude'), keyDir: baseKeyDir, now: () => nowMs },
          ),
        /REMOTE_NODE_CLI_PATH_INVALID/,
      )

      // Valid Darwin cliPath places cleanly and pairs rpoolv4-exec keyPath + knownHostsPath
      const placed = await placeRemoteDriverLane(
        {
          uid: 3,
          containerDbId: '1',
          dockerId: HEX64,
          sessionKey: 'sess-mac-good-cli',
          canonicalModel: 'claude-sonnet-5-remote',
          driverId: 'cc',
        },
        { pool: makePlacePool('/opt/homebrew/bin/claude'), keyDir: baseKeyDir, now: () => nowMs },
      )
      assert.equal(placed.sshTarget.keyPath, join(sharedDir, 'v4_cc_id_ed25519'))
      assert.equal(placed.sshTarget.knownHostsPath, join(sharedDir, 'known_hosts'))
      assert.equal(placed.sshTarget.nodeOs, 'darwin')
      assert.equal(placed.spec.driverContext.cliPath, '/opt/homebrew/bin/claude')
    } finally {
      rmSync(baseKeyDir, { recursive: true, force: true })
    }
  })

  it('resolveVerificationProbeModels returns non-sensitive allowedCanonicalModels with defaults fallback', async () => {
    const customRunner = {
      async query() {
        return {
          rows: [
            {
              value: {
                version: 1,
                uid: 3,
                allowedCanonicalModels: {
                  cc: 'claude-haiku-4-5-remote',
                  antigravity: 'antigravity-gemini-4-carbon-remote',
                },
                authorizedProfiles: {
                  secretProfile: {
                    profileId: 'secretProfile',
                    driverId: 'cc',
                    accountFingerprint: 'should-never-leak',
                    authEpoch: 'e1',
                    policySha256: 'a'.repeat(64),
                    authorizedByUid: 3,
                    authorizedAt: new Date().toISOString(),
                  },
                },
              },
            },
          ],
          rowCount: 1,
        }
      },
    }
    const models = await resolveVerificationProbeModels(customRunner as any)
    assert.equal(models.cc, 'claude-haiku-4-5-remote')
    assert.equal(models.codex, DEFAULT_VERIFICATION_POLICY.allowedCanonicalModels.codex)
    assert.equal(models.antigravity, 'antigravity-gemini-4-carbon-remote')
    assert.equal('authorizedProfiles' in models, false)

    const fallbackModels = await resolveVerificationProbeModels({
      async query() {
        throw new Error('DB_UNAVAILABLE')
      },
    } as any)
    assert.deepEqual(fallbackModels, { ...DEFAULT_VERIFICATION_POLICY.allowedCanonicalModels })
  })
})
