import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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
import { REMOTE_DRIVER_BACKEND, remoteCanonicalSha256 } from '@openclaude/protocol'
import {
  buildRemoteNodeInstallCommand,
  configureRemoteCcGatewayPort,
  defaultRemotePythonPath,
  isValidRemoteCliPath,
  isValidRemotePythonPath,
  isValidRemoteSshUser,
  normalizeRemoteNodeOs,
  resolveRemoteHomeDir,
  resolveRemoteTaskRootPrefix,
} from '../../remoteBrainPool.js'
import {
  applyRemoteNodeProbeResultWithDeps,
  createRemoteAgentNodeWithDeps,
  type NodeProbeDeps,
} from '../../remoteBrainPool/nodeProbe.js'
import { mapNodeRow } from '../../remoteBrainPool/rowMappers.js'
import { buildSshMuxProbeRemoteCommand } from '../../remoteBrainPool/sshAndKeys.js'
import { reconcileRemoteLane } from '../../remoteLaneRecovery.js'
import { buildDefaultDriverContextForNode, prepareNodeContext } from '../modelResolution.js'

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
    assert.ok(linuxCmd.includes('(command -v sha256sum >/dev/null && sha256sum -c - || shasum -a 256 -c -)'))

    const macCmd = buildRemoteNodeInstallCommand({
      sshUser: 'Alice.Chen',
      keyId: 'oc-rpool-mac1',
      publicKey: 'ssh-ed25519 AAAATEST mac@test',
      nodeOs: 'darwin',
    })
    assert.ok(
      macCmd.includes(
        'command="/opt/homebrew/bin/python3 /Users/Alice.Chen/.openclaude/bin/oc-remote-hostd.py --serve-mux"',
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

    const macNode = await createRemoteAgentNodeWithDeps(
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
    assert.equal(macNode.node_os, 'darwin')
    assert.equal(macNode.home_dir, '/Users/alice_home')
    assert.equal(macNode.python_path, '/opt/homebrew/bin/python3')
    assert.ok(macNode.install_command.includes('/opt/homebrew/bin/python3 /Users/alice_home/.openclaude/bin/oc-remote-hostd.py --serve-mux'))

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
        if (sql.includes('SELECT ssh_user, node_os, home_dir, python_path FROM remote_agent_nodes')) {
          return {
            rows: [
              {
                ssh_user: 'Alice.Chen',
                node_os: 'darwin',
                home_dir: null,
                python_path: '/opt/homebrew/bin/python3',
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
})
