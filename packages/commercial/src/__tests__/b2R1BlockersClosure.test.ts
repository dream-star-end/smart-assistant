/**
 * Positive & negative controls closing Batch 2 R1 audit blockers B2-R1-01..04 (OCV5-928).
 */
import assert from 'node:assert/strict'
import './helpers/selfhostRemoteModels.js'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_POOL_V4_ENABLED_ENV,
  REMOTE_POOL_V4_UID_ENV,
  canUseCc5TestModel,
  canUseRemotePoolV4,
  isRetiredLegacyRemoteBackend,
  parseRemoteExecutionBackend,
  remoteCanonicalSha256,
  resolveRemotePoolV4AuthorizedUid,
} from '@openclaude/protocol'
import type { RemoteLaneRuntimePort } from '@openclaude/gateway/cc5-container-runtime'
import { defaultAgentRemoteRoot, loadRemoteDriverRegistry } from '../account-pool/remotePool/registry.js'
import { verifySandboxRedProofForDriver } from '../account-pool/remotePool/sandboxRedProof.js'
import {
  PINNED_V4_RUNTIME_FILES,
  proveVerificationRuntime,
} from '../account-pool/remotePool/verificationRuntimeProof.js'
import { createMasterCc5Runtime, selectMasterCc5Backend } from '../agent-sandbox/cc5Runtime.js'
import { appendModelAuthorityContainerEnv } from '../agent-sandbox/v3supervisor/containerEnv.js'

const HEX64_A = 'a'.repeat(64)
const HEX64_B = 'b'.repeat(64)
const HEX64_C = 'c'.repeat(64)

function makeFakeV4Runtime(): RemoteLaneRuntimePort {
  return {
    async prepare() {
      return null
    },
    async bindCreated() {},
    async activate() {},
    async ensureLane(req) {
      return {
        kind: REMOTE_DRIVER_BACKEND,
        version: 4,
        driverId: req.engine === 'codex' ? 'codex' : req.engine === 'antigravity' ? 'antigravity' : 'cc',
        driverVersion: '4.0.0',
        engineId: req.engine === 'codex' ? 'codex' : req.engine === 'antigravity' ? 'antigravity' : 'cc',
        authorityEngine: req.engine === 'codex' ? 'codex' : req.engine === 'antigravity' ? 'antigravity' : 'ccb',
        operationId: '11111111-1111-4111-8111-111111111111',
        sessionKey: req.sessionKey,
        generation: '1',
        profileId: 'pro-v4',
        authEpoch: 'epoch-1',
      } as never
    },
    async releaseChat() {},
    async release() {},
  }
}

describe('B2-R1-01: formal remote-driver-v4 enablement decoupled from retired OC_SELFHOST_CC5_T1555U_ENABLED', () => {
  it('enables v4 CCB/Codex/Antigravity without OC_SELFHOST_CC5_T1555U_ENABLED while rejecting unauthorized UIDs and retired v1', async () => {
    const pureV4Env = {
      [REMOTE_POOL_V4_ENABLED_ENV]: '1',
      [REMOTE_POOL_V4_UID_ENV]: '912',
    }
    assert.equal(resolveRemotePoolV4AuthorizedUid(pureV4Env), '912')
    assert.equal(canUseRemotePoolV4(912, pureV4Env), true)
    assert.equal(canUseRemotePoolV4(913, pureV4Env), false)
    assert.equal(canUseCc5TestModel(912, pureV4Env), false, 'retired test model flag remains off')

    // Never unconditional: missing/false/invalid flags or wildcard UID fail closed.
    assert.equal(canUseRemotePoolV4(912, {}), false)
    assert.equal(canUseRemotePoolV4(912, { [REMOTE_POOL_V4_ENABLED_ENV]: '0', [REMOTE_POOL_V4_UID_ENV]: '912' }), false)
    assert.equal(canUseRemotePoolV4(912, { [REMOTE_POOL_V4_ENABLED_ENV]: 'true', [REMOTE_POOL_V4_UID_ENV]: '912' }), false)
    assert.equal(canUseRemotePoolV4(912, { [REMOTE_POOL_V4_ENABLED_ENV]: '1', [REMOTE_POOL_V4_UID_ENV]: 'all' }), false)

    // Master runtime creates cleanly without OC_SELFHOST_CC5_T1555U_ENABLED when selfhost + authorityReady + financeFactory.
    const fakeRt = makeFakeV4Runtime()
    const financeFactory = () => {
      throw new Error('must not create finance before a lane')
    }
    const created = createMasterCc5Runtime(
      { selfhost: true, authorityReady: true, env: pureV4Env, financeFactory },
      { create: () => fakeRt },
    )
    assert.equal(created, fakeRt)
    assert.equal(
      createMasterCc5Runtime({ selfhost: false, authorityReady: true, env: pureV4Env, financeFactory }, { create: () => fakeRt }),
      undefined,
    )
    assert.equal(
      createMasterCc5Runtime({ selfhost: true, authorityReady: false, env: pureV4Env, financeFactory }, { create: () => fakeRt }),
      undefined,
    )
    assert.equal(
      createMasterCc5Runtime({ selfhost: true, authorityReady: true, env: pureV4Env }, { create: () => fakeRt }),
      undefined,
    )

    // Chat backend selection succeeds for authorized UID on CCB, Codex, and Antigravity.
    for (const [engine, canonicalModel] of [
      ['ccb', 'claude-sonnet-4-6-remote'],
      ['codex', 'gpt-6-luna-remote'],
      ['antigravity', 'gemini-4-carbon-remote'],
    ] as const) {
      const backend = await selectMasterCc5Backend(
        fakeRt,
        {
          uid: 912,
          containerId: 10,
          sessionKey: `agent:main:webchat:dm:v4_chat_${engine}`,
          canonicalModel,
          engine,
          placement: 'remote_pool',
        },
        true,
        pureV4Env,
      )
      assert.equal(backend?.kind, REMOTE_DRIVER_BACKEND)
    }

    // Unauthorized UID rejected with REMOTE_LANE_UNAVAILABLE.
    await assert.rejects(
      () =>
        selectMasterCc5Backend(
          fakeRt,
          {
            uid: 913,
            containerId: 10,
            sessionKey: 'agent:main:webchat:dm:v4_unauth',
            canonicalModel: 'gpt-6-luna-remote',
            engine: 'codex',
            placement: 'remote_pool',
          },
          true,
          pureV4Env,
        ),
      /REMOTE_LANE_UNAVAILABLE/,
    )

    // Container env injection uses v4 envs and does NOT leak retired OC_SELFHOST_CC5_T1555U_ENABLED.
    const containerEnv: string[] = []
    appendModelAuthorityContainerEnv(containerEnv, {
      modelAuthority: { required: true, keyringEnvAssignment: 'OC_MODEL_AUTHORITY_KEYRING=k:v' },
      uid: 912,
      promptQueueEnabled: true,
      cc5Prepared: { mountSource: '/tmp/view', containerDbId: '10' },
      cc5KeyringAssignment: 'OC_MODEL_AUTHORITY_KEYRING=k:v',
      selfhostEngineLocalTurns: undefined,
      advisorOpenEnginesRaw: undefined,
    })
    assert.ok(containerEnv.includes('OC_SELFHOST_REMOTE_POOL_V4_ENABLED=1'))
    assert.ok(containerEnv.includes('OC_SELFHOST_REMOTE_POOL_V4_UID=912'))
    assert.equal(containerEnv.some((entry) => entry.startsWith('OC_SELFHOST_CC5_T1555U_')), false)

    // Retired v1 descriptors (both cc5-interactive-v1 & codex-app-server-v1) remain classified as retired.
    const legacyCc5V1 = parseRemoteExecutionBackend({
      kind: 'cc5-interactive-v1',
      operationId: '11111111-1111-4111-8111-111111111111',
      sessionKey: 'agent:main:webchat:dm:legacy_v1_chat',
    })
    assert.equal(isRetiredLegacyRemoteBackend(legacyCc5V1), true)
    const legacyCodexV1 = parseRemoteExecutionBackend({
      kind: 'codex-app-server-v1',
      version: 1,
      operationId: '11111111-1111-4111-8111-111111111111',
      sessionKey: 'agent:main:webchat:dm:legacy_v1_chat',
      generation: '1',
      profileId: 'pro',
      authEpoch: 'epoch-1',
    })
    assert.equal(isRetiredLegacyRemoteBackend(legacyCodexV1), true)
  })
})

describe('B2-R1-02: deterministic 4-file Antigravity driver digest (TS === Python) & policySha256 red-proof binding', () => {
  function pythonLoadDriverDigest(sandboxRoot: string, driverId: string): string {
    const regPath = join(sandboxRoot, 'drivers', 'registry.json')
    const out = execFileSync(
      '/usr/bin/python3',
      [
        '-I',
        '-B',
        '-c',
        [
          'import json, pathlib, sys',
          'root = pathlib.Path(sys.argv[1])',
          'sys.path.insert(0, str(root))',
          'from core.contract import load_driver',
          '_, _, digest = load_driver(sys.argv[2], sys.argv[3], base_dir=root, allow_sandbox_override=True)',
          'print(digest)',
        ].join('\n'),
        sandboxRoot,
        driverId,
        regPath,
      ],
      { encoding: 'utf8' },
    )
    return out.trim()
  }

  it('matches TS and Python 4-file bundle digests and invalidates old digest when any helper changes', () => {
    const srcRoot = defaultAgentRemoteRoot()
    const sandboxRoot = mkdtempSync('/tmp/oc-drvtest-b2r102-')
    try {
      cpSync(join(srcRoot, 'core'), join(sandboxRoot, 'core'), { recursive: true })
      cpSync(join(srcRoot, 'drivers'), join(sandboxRoot, 'drivers'), { recursive: true })
      cpSync(
        resolve(srcRoot, '..', '..', 'packages', 'gateway', 'src', 'remotePool', 'driverContract.json'),
        join(sandboxRoot, 'core', 'driver_contract.json'),
      )
      const regPath = join(sandboxRoot, 'drivers', 'registry.json')

      const baseReg = loadRemoteDriverRegistry(regPath).get('antigravity')!
      assert.equal(baseReg.helperModules.length, 3)
      const basePyDigest = pythonLoadDriverDigest(sandboxRoot, 'antigravity')
      assert.equal(baseReg.driverDigest, basePyDigest, 'TS and Python 4-file bundle digest must match identically')

      // Mutate each helper independently: both TS and Python digests must change identically.
      for (const helperRel of [
        'drivers/antigravity_host.py',
        'drivers/antigravity_deny_native.py',
        'drivers/antigravity_probe.py',
      ]) {
        const helperPath = join(sandboxRoot, helperRel)
        const original = readFileSync(helperPath, 'utf8')
        try {
          writeFileSync(helperPath, `${original}\n# r2-negative-control-mutation\n`, 'utf8')
          const mutatedTs = loadRemoteDriverRegistry(regPath).get('antigravity')!.driverDigest
          const mutatedPy = pythonLoadDriverDigest(sandboxRoot, 'antigravity')
          assert.equal(mutatedTs, mutatedPy, `TS and Python digest must match after mutating ${helperRel}`)
          assert.notEqual(mutatedTs, baseReg.driverDigest, `mutating ${helperRel} must invalidate prior driverDigest`)
        } finally {
          writeFileSync(helperPath, original, 'utf8')
        }
      }
    } finally {
      rmSync(sandboxRoot, { recursive: true, force: true })
    }
  })

  it('binds expectedPolicySha256 in verifySandboxRedProofForDriver (rejects mismatched policy, passes matching)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-b2r102-proof-'))
    try {
      const proofPath = join(dir, 'proof.json')
      const reqs = ['R1', 'R2', 'R3', 'R4a', 'R4b', 'R5', 'R6', 'R7'].map((requirementId) => ({
        requirementId,
        redEnvironment: 'local-sandbox-fault-injection' as const,
        redControlCaught: true as const,
        injectedFault: `fault_${requirementId}`,
      }))
      const body = {
        schemaVersion: 1 as const,
        suiteDigest: HEX64_A,
        drivers: {
          antigravity: {
            driverId: 'antigravity',
            engineId: 'antigravity',
            driverDigest: HEX64_B,
            coreDigest: HEX64_C,
            controllerSha256: HEX64_A,
            policySha256: 'd'.repeat(64),
            requirements: reqs,
          },
        },
      }
      writeFileSync(proofPath, JSON.stringify({ ...body, proofSha256: remoteCanonicalSha256(body) }), 'utf8')

      const ok = verifySandboxRedProofForDriver({
        driverId: 'antigravity',
        expectedDriverDigest: HEX64_B,
        expectedCoreDigest: HEX64_C,
        expectedSuiteDigest: HEX64_A,
        expectedPolicySha256: 'd'.repeat(64),
        proofPath,
      })
      assert.equal(ok.driverEntry.policySha256, 'd'.repeat(64))

      assert.throws(
        () =>
          verifySandboxRedProofForDriver({
            driverId: 'antigravity',
            expectedDriverDigest: HEX64_B,
            expectedCoreDigest: HEX64_C,
            expectedSuiteDigest: HEX64_A,
            expectedPolicySha256: 'e'.repeat(64),
            proofPath,
          }),
        /REMOTE_SANDBOX_RED_PROOF_INVALID/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('B2-R1-03: verificationRuntimeProof pins real execEnv/remoteToolHost & remotePool/toolCatalog closure', () => {
  function writeTreeFile(root: string, rel: string, content: string): string {
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
    return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex')
  }

  function buildDualFixture(root: string, mutateCodeRootRemoteToolHost: boolean) {
    const codeRoot = join(root, 'code')
    const mountRoot = join(root, 'mount')
    const manifestFiles: Array<{ path: string; sha256: string }> = []
    const inContainerHashes: Record<string, string> = {}

    for (const rel of PINNED_V4_RUNTIME_FILES) {
      const distContent = `// dist:${rel}\n`
      const distSha = writeTreeFile(mountRoot, rel, distContent)
      manifestFiles.push({ path: rel, sha256: distSha })
      inContainerHashes[rel] = distSha

      if (rel.includes('/dist/')) {
        if (rel !== 'claude-code-best/dist/cli-node.js') {
          const srcRel = rel.replace('/dist/', '/src/').replace(/\.js$/, '.ts')
          const srcContent = `// src:${srcRel}\n`
          writeTreeFile(mountRoot, srcRel, srcContent)
          const codeSrcContent =
            mutateCodeRootRemoteToolHost && srcRel === 'packages/gateway/src/execEnv/remoteToolHost.ts'
              ? `${srcContent}// drifted-execEnv-remoteToolHost\n`
              : srcContent
          writeTreeFile(codeRoot, srcRel, codeSrcContent)
        }
      } else {
        writeTreeFile(codeRoot, rel, distContent)
      }
    }
    writeTreeFile(mountRoot, 'MANIFEST.json', JSON.stringify({ files: manifestFiles }))
    const dockerId = 'f'.repeat(64)
    const runDocker = async (args: string[]) => {
      if (args[0] === 'inspect') {
        return JSON.stringify([
          {
            Id: dockerId,
            Name: '/oc-v5-u3',
            Image: 'sha256:test',
            State: { Running: true },
            Mounts: [{ Destination: '/opt/openclaude', Source: mountRoot, RW: false }],
          },
        ])
      }
      return JSON.stringify(inContainerHashes)
    }
    return { dockerId, codeRoot, runDocker }
  }

  it('passes when closure matches and rejects with REMOTE_VERIFICATION_RUNTIME_REBUILD_REQUIRED when only execEnv/remoteToolHost differs', async () => {
    assert.ok(PINNED_V4_RUNTIME_FILES.includes('packages/gateway/dist/remotePool/toolCatalog.js'))
    assert.ok(PINNED_V4_RUNTIME_FILES.includes('packages/gateway/dist/execEnv/remoteToolHost.js'))
    assert.ok(PINNED_V4_RUNTIME_FILES.includes('packages/gateway/dist/execEnv/remoteToolCatalog.js'))
    assert.ok(PINNED_V4_RUNTIME_FILES.includes('packages/gateway/dist/execEnv/remoteToolPrimitives.js'))

    const dir = mkdtempSync(join(tmpdir(), 'oc-b2r103-parity-'))
    try {
      const okFx = buildDualFixture(join(dir, 'ok'), false)
      const proof = await proveVerificationRuntime(okFx.dockerId, {
        runDocker: okFx.runDocker,
        codeRoot: okFx.codeRoot,
        requireRootMountOwner: false,
      })
      assert.ok(proof.verifiedFiles['packages/gateway/dist/execEnv/remoteToolHost.js'])
      assert.ok(proof.verifiedFiles['packages/gateway/dist/remotePool/toolCatalog.js'])

      const driftedFx = buildDualFixture(join(dir, 'drifted'), true)
      await assert.rejects(
        () =>
          proveVerificationRuntime(driftedFx.dockerId, {
            runDocker: driftedFx.runDocker,
            codeRoot: driftedFx.codeRoot,
            requireRootMountOwner: false,
          }),
        /REMOTE_VERIFICATION_RUNTIME_REBUILD_REQUIRED/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('B2-R1-04: pure-v4 install-v4-node.py packages core + 3 drivers + split helpers into empty directory', () => {
  it('installs content-addressed bundle into empty dir with matching digests and fails if any helper is missing', () => {
    const agentRemoteDir = defaultAgentRemoteRoot()
    const installer = join(agentRemoteDir, 'install-v4-node.py')
    const emptyBase = mkdtempSync('/tmp/oc-drvtest-b2r104-install-')
    const brokenSrc = mkdtempSync('/tmp/oc-drvtest-b2r104-broken-')
    try {
      const stdout = execFileSync(
        '/usr/bin/python3',
        ['-I', '-B', installer, '--local-root', emptyBase],
        { encoding: 'utf8' },
      )
      const installed = JSON.parse(stdout) as {
        ok: boolean
        bundleRoot: string
        registryPath: string
        coreDigest: string
        driverDigests: Record<string, string>
      }
      assert.equal(installed.ok, true)

      // Verify TS registry and Python load_driver agree on all 3 production drivers from installed bundle.
      const tsReg = loadRemoteDriverRegistry(installed.registryPath)
      const repoReg = loadRemoteDriverRegistry()
      for (const drvId of ['cc', 'codex', 'antigravity'] as const) {
        const installedEntry = tsReg.get(drvId)!
        const repoEntry = repoReg.get(drvId)!
        assert.equal(installedEntry.driverDigest, repoEntry.driverDigest)
        assert.equal(installed.driverDigests[drvId], repoEntry.driverDigest)
        assert.equal(installedEntry.coreDigest, repoEntry.coreDigest)
        assert.equal(installed.coreDigest, repoEntry.coreDigest)
        const pyDigest = execFileSync(
          '/usr/bin/python3',
          [
            '-I',
            '-B',
            '-c',
            [
              'import pathlib, sys',
              'root = pathlib.Path(sys.argv[1])',
              'sys.path.insert(0, str(root))',
              'from core.contract import load_driver',
              'mod, _, digest = load_driver(sys.argv[2], sys.argv[3], base_dir=root, allow_sandbox_override=True)',
              'assert callable(mod.launch_spec)',
              'print(digest)',
            ].join('\n'),
            installed.bundleRoot,
            drvId,
            installed.registryPath,
          ],
          { encoding: 'utf8' },
        ).trim()
        assert.equal(pyDigest, repoEntry.driverDigest)
      }

      // Negative control: removing any Antigravity helper must fail bundle build immediately.
      cpSync(join(agentRemoteDir, 'core'), join(brokenSrc, 'core'), { recursive: true })
      cpSync(join(agentRemoteDir, 'drivers'), join(brokenSrc, 'drivers'), { recursive: true })
      rmSync(join(brokenSrc, 'drivers', 'antigravity_probe.py'))
      assert.throws(() => {
        execFileSync(
          '/usr/bin/python3',
          [
            '-I',
            '-B',
            '-c',
            [
              'import importlib.util, pathlib, sys',
              'spec = importlib.util.spec_from_file_location("inst", sys.argv[1])',
              'mod = importlib.util.module_from_spec(spec)',
              'spec.loader.exec_module(mod)',
              'mod.build_bundle_payload("box", ["127.0.0.1"], 22, agent_remote_dir=pathlib.Path(sys.argv[2]))',
            ].join('\n'),
            installer,
            brokenSrc,
          ],
          { stdio: 'pipe' },
        )
      })
    } finally {
      rmSync(emptyBase, { recursive: true, force: true })
      rmSync(brokenSrc, { recursive: true, force: true })
    }
  })

  it('closes R2-01 & R2-02: descriptor-pinned O_NOFOLLOW rejects .ssh / authorized_keys symlinks and rotates explicit public keys cleanly', () => {
    const agentRemoteDir = defaultAgentRemoteRoot()
    const installer = join(agentRemoteDir, 'install-v4-node.py')
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'oc-b2-r2-sshpin-'))
    try {
      execFileSync(
        '/usr/bin/python3',
        [
          '-I',
          '-B',
          '-c',
          [
            'import base64, importlib.util, os, pathlib, stat, sys',
            'spec = importlib.util.spec_from_file_location("inst", sys.argv[1])',
            'mod = importlib.util.module_from_spec(spec)',
            'spec.loader.exec_module(mod)',
            'base = pathlib.Path(sys.argv[2])',
            'uid, gid = os.getuid(), os.getgid()',
            'guard_py = "/opt/openclaude/remote-driver/" + ("a" * 64) + "/core/guard.py"',
            'key_a = "ssh-ed25519 " + base64.b64encode(b"A" * 32).decode("ascii") + " alice@laptop"',
            'key_b = "ssh-ed25519 " + base64.b64encode(b"B" * 32).decode("ascii")',
            'key_human = "ssh-ed25519 " + base64.b64encode(b"H" * 32).decode("ascii") + " ops-human@corp"',
            'legacy_unmarked = \'command="/usr/bin/python3 -I -B /opt/openclaude/remote-driver/\' + ("f" * 64) + \'/core/guard.py",no-pty \' + key_a',
            '',
            '# 1. Normal home + legacy unmarked migration + explicit key rotation A -> B -> B',
            'home_ok = base / "home_ok"',
            '(home_ok / ".ssh").mkdir(parents=True, mode=0o700)',
            'ak_ok = home_ok / ".ssh" / "authorized_keys"',
            'ak_ok.write_text(key_human + "\\n" + legacy_unmarked + "\\n", encoding="utf-8")',
            'os.chmod(ak_ok, 0o600)',
            'assert mod.install_authorized_key_pinned(home_ok, uid, gid, guard_py, key_a) == 1',
            'lines_after_a = ak_ok.read_text(encoding="utf-8").splitlines()',
            'assert len(lines_after_a) == 2 and lines_after_a[0] == key_human',
            'assert lines_after_a[1].endswith(" oc-rpool-v4") and "alice@laptop" not in lines_after_a[1]',
            'assert mod.install_authorized_key_pinned(home_ok, uid, gid, guard_py, key_b) == 1',
            'assert mod.install_authorized_key_pinned(home_ok, uid, gid, guard_py, key_b) == 1',
            'lines_after_b = ak_ok.read_text(encoding="utf-8").splitlines()',
            'assert len(lines_after_b) == 2 and lines_after_b[0] == key_human',
            'assert base64.b64encode(b"A" * 32).decode("ascii") not in lines_after_b[1]',
            'assert base64.b64encode(b"B" * 32).decode("ascii") in lines_after_b[1]',
            'assert lines_after_b[1].endswith(" oc-rpool-v4")',
            '',
            '# 2. Symlinked .ssh -> external directory must fail closed without altering external dir mode/contents',
            'ext_dir = base / "ext_dir"',
            'ext_dir.mkdir(mode=0o755)',
            'os.chmod(ext_dir, 0o755)',
            'ext_sentinel = ext_dir / "authorized_keys"',
            'ext_sentinel.write_text("KEEP_EXTERNAL_DIR\\n", encoding="utf-8")',
            'os.chmod(ext_sentinel, 0o644)',
            'home_sym_dir = base / "home_sym_dir"',
            'home_sym_dir.mkdir(mode=0o700)',
            'os.symlink(str(ext_dir), str(home_sym_dir / ".ssh"))',
            'rejected_dir = False',
            'try:',
            '    mod.install_authorized_key_pinned(home_sym_dir, uid, gid, guard_py, key_b)',
            'except OSError:',
            '    rejected_dir = True',
            'assert rejected_dir, "expected symlinked .ssh to be rejected"',
            'assert stat.S_IMODE(ext_dir.lstat().st_mode) == 0o755',
            'assert ext_sentinel.read_text(encoding="utf-8") == "KEEP_EXTERNAL_DIR\\n"',
            'assert stat.S_IMODE(ext_sentinel.lstat().st_mode) == 0o644',
            '',
            '# 3. Symlinked authorized_keys -> external file must fail closed without altering external file',
            'ext_file = base / "ext_file"',
            'ext_file.write_text("KEEP_EXTERNAL_FILE\\n", encoding="utf-8")',
            'os.chmod(ext_file, 0o644)',
            'home_sym_ak = base / "home_sym_ak"',
            '(home_sym_ak / ".ssh").mkdir(parents=True, mode=0o700)',
            'os.symlink(str(ext_file), str(home_sym_ak / ".ssh" / "authorized_keys"))',
            'rejected_ak = False',
            'try:',
            '    mod.install_authorized_key_pinned(home_sym_ak, uid, gid, guard_py, key_b)',
            'except OSError:',
            '    rejected_ak = True',
            'assert rejected_ak, "expected symlinked authorized_keys to be rejected"',
            'assert ext_file.read_text(encoding="utf-8") == "KEEP_EXTERNAL_FILE\\n"',
            'assert stat.S_IMODE(ext_file.lstat().st_mode) == 0o644',
          ].join('\n'),
          installer,
          fixtureRoot,
        ],
        { encoding: 'utf8' },
      )
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })

  it('preserves legacy CodexSshHost(..., true) stop-only recovery for pre-cutover unknown bindings while keeping live v1 launch retired', async () => {
    const { PassThrough } = await import('node:stream')
    const { EventEmitter } = await import('node:events')
    const { CodexSshHost, CodexRemoteRelay } = await import('@openclaude/gateway/codex-commissioning')
    const { reconcileRemoteLane } = await import('../account-pool/remoteLaneRecovery.js')

    const keyDir = mkdtempSync(join(tmpdir(), 'oc-b2-legacy-codex-rec-'))
    const keyPath = join(keyDir, 'id_ed25519')
    const knownHostsPath = join(keyDir, 'known_hosts')
    writeFileSync(keyPath, 'PRIVATE_KEY_FIXTURE\n', { mode: 0o600 })
    writeFileSync(knownHostsPath, 'node.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA\n', { mode: 0o600 })

    const operationId = '11111111-2222-4333-8444-555555555555'
    const runId = '66666666-7777-4888-9999-aaaaaaaaaaaa'
    const generation = '2'
    const controllerSha256 = 'a'.repeat(64)
    const bootId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
    const taskRoot = `/home/box/oc-codexremote-${operationId.replaceAll('-', '')}-g${generation}`
    const target = {
      host: 'node.example',
      port: 22,
      user: 'box',
      keyPath,
      knownHostsPath,
      controllerSha256,
      upstreamModel: 'gpt-6-luna',
      taskRootPrefix: '/home/box/oc-codexremote-',
    }
    const codexSpec = {
      controllerPath: `/opt/openclaude/codex-remote/${controllerSha256}/codex-host-controller.py`,
      manifest: {
        version: 1 as const,
        engine: 'codex' as const,
        root: taskRoot,
        operationId,
        runId,
        generation,
        profileId: 'default',
        authEpoch: 'epoch-1',
        model: 'gpt-6-luna',
        nativeThreadId: null,
        codexHome: '/home/box/.codex',
        controllerSha256,
        cliSha256: 'b'.repeat(64),
        nativeSha256: 'c'.repeat(64),
      },
      modelList: [],
      modelCatalog: { models: [] },
    }
    const recoverySpec = {
      version: 1,
      operationId,
      runId,
      generation,
      taskRoot,
      target,
      controllerPath: codexSpec.controllerPath,
      codex: codexSpec,
    }

    try {
      // Live v1 construction and methods stay fail-closed.
      assert.throws(() => new CodexSshHost(target, codexSpec), /CODEX_REMOTE_V1_RETIRED/)
      assert.throws(() => new CodexRemoteRelay(), /CODEX_REMOTE_V1_RETIRED/)
      const recoveryOnly = new CodexSshHost(target, codexSpec, () => {
        throw new Error('unused')
      }, true)
      await assert.rejects(() => recoveryOnly.preflight(), /CODEX_REMOTE_V1_RETIRED/)

      const makeSshDouble = (scopes: Array<Record<string, unknown>>) => {
        const sshRoles: string[] = []
        const spawner = (args: string[]) => {
          const remoteCmd = args.at(-1) ?? ''
          const role = remoteCmd.includes("'fence-stop'") ? 'fence-stop' : 'prove-stopped'
          sshRoles.push(role)
          const child = new EventEmitter() as any
          child.stdin = new PassThrough()
          child.stdout = new PassThrough()
          child.stderr = new PassThrough()
          child.kill = () => true
          child.stdin.once('finish', () => {
            const payload = {
              version: 1,
              engine: 'codex',
              operationId,
              runId,
              generation,
              profileId: 'default',
              authEpoch: 'epoch-1',
              remoteStopped: true,
              bootId,
              scopes,
            }
            child.stdout.end(`${JSON.stringify(payload)}\n`)
            setImmediate(() => child.emit('close', 0))
          })
          return child
        }
        return { spawner, sshRoles }
      }

      const makeFakePool = () => {
        let releaseUpdates = 0
        let lastNoHostEffect: boolean | undefined
        const row = {
          operation_id: operationId,
          generation,
          run_id: runId,
          docker_id: 'd'.repeat(64),
          engine: 'codex',
          state: 'unknown',
          remote_start_attempted: true,
          recovery_spec: recoverySpec,
        }
        const pool = {
          query: async (sql: string, params?: unknown[]) => {
            if (sql.includes('SELECT * FROM remote_agent_bindings')) return { rows: [row] }
            if (sql.includes("SET state='released'")) {
              releaseUpdates += 1
              lastNoHostEffect = params?.[4] as boolean
              row.state = 'released'
              return { rowCount: 1, rows: [] }
            }
            throw new Error(`unexpected sql: ${sql}`)
          },
        } as any
        return { pool, getReleaseUpdates: () => releaseUpdates, getNoHostEffect: () => lastNoHostEffect }
      }

      // Case 1: Empty scopes -> state='released', no_host_effect_proven=true
      const p1 = makeFakePool()
      const s1 = makeSshDouble([])
      await reconcileRemoteLane(p1.pool, operationId, generation, {
        proveLocal: async () => {},
        spawnLegacyCodexSsh: s1.spawner,
      })
      assert.equal(p1.getReleaseUpdates(), 1)
      assert.equal(p1.getNoHostEffect(), true)
      assert.deepEqual(s1.sshRoles, ['fence-stop', 'prove-stopped'])

      // Case 2: Populated scope (populated=1) -> must reject fail-closed without releasing binding!
      const p2 = makeFakePool()
      const unit = `oc-codex-${'e'.repeat(32)}.scope`
      const s2 = makeSshDouble([
        {
          operationId,
          runId,
          generation,
          profileId: 'default',
          authEpoch: 'epoch-1',
          controllerSha256,
          bootId,
          unit,
          cgroup: `/user.slice/${unit}`,
          populated: 1,
          domainRemoved: false,
          dev: 12,
          inode: 34,
        },
      ])
      await assert.rejects(() =>
        reconcileRemoteLane(p2.pool, operationId, generation, {
          proveLocal: async () => {},
          spawnLegacyCodexSsh: s2.spawner,
        }),
      )
      assert.equal(p2.getReleaseUpdates(), 0)
    } finally {
      rmSync(keyDir, { recursive: true, force: true })
    }
  })
})
