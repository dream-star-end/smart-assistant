import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { createLimitRegistry } from '@openclaude/kernel'
import { assertBoundedTruncationReceipt } from '@openclaude/protocol/ocp'
import { createArtifactStore } from '@openclaude/storage'
import {
  COW_SANDBOX_RUNNER_LIMIT_IDS,
  createCapabilityTokenAuthority,
  createCredentialProxy,
  executeSandboxedToolCall,
  formatOcpCapabilityRef,
  runInCowSandbox,
  type CowDiffManifest,
} from '../execEnv/index.js'
import { createGatewayToolBrokerOcpWiring } from '../toolBrokerOcpWiring.js'

const sha256Digest = (data: string | Buffer) =>
  'sha256:' + createHash('sha256').update(data).digest('hex')

async function setupDirs(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ocp05-wiring-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const workspaceDir = join(dir, 'workspace')
  const stagingParent = join(dir, 'staging')
  const socketParentDir = join(dir, 'sockets')
  const walDir = join(dir, 'wal')
  await Promise.all([
    mkdir(workspaceDir),
    mkdir(stagingParent),
    mkdir(socketParentDir),
    mkdir(walDir),
  ])
  return { dir, workspaceDir, stagingParent, socketParentDir, walDir }
}

async function probeRealBwrap(t: TestContext): Promise<boolean> {
  try {
    await access('/usr/bin/bwrap')
    execFileSync('/usr/bin/bwrap', ['--unshare-user', '--ro-bind', '/', '/', '/bin/true'], {
      stdio: 'ignore',
      timeout: 3000,
    })
    return true
  } catch {
    t.skip('host bwrap with unprivileged userns required')
    return false
  }
}

describe('OCP-04 + OCP-05 CoW sandbox & CredentialProxy wiring', () => {
  it('fails closed on invalid, tampered, expired, revoked, wrong-epoch, and out-of-scope occap1 tokens with zero proxy/sandbox starts', async (t) => {
    const { workspaceDir, socketParentDir, walDir } = await setupDirs(t)
    let nowMs = 1_700_000_000_000
    let proxyStarts = 0
    let sandboxRuns = 0

    const wiring = createGatewayToolBrokerOcpWiring({
      walDir,
      clock: () => nowMs,
      cowSandboxRunner: {
        socketParentDir,
        createProxy: (async (opts) => {
          proxyStarts += 1
          return createCredentialProxy(opts)
        }) as typeof createCredentialProxy,
        runSandbox: (async (opts) => {
          sandboxRuns += 1
          return runInCowSandbox(opts)
        }) as typeof runInCowSandbox,
      },
    })
    assert.ok(wiring.cowSandboxRunner)

    const runner = wiring.cowSandboxRunner
    const lease = { leaseId: 'lease-ocp05-auth', brainGen: 3 }
    const issued = wiring.issueOcpCapabilityToken({
      sessionKey: 'sess-auth',
      toolName: 'sandbox.exec',
      action: 'fetch',
      lease,
      ttlSec: 60,
    })
    const otherAuthority = createCapabilityTokenAuthority({
      secret: randomBytes(32),
      now: () => nowMs,
    })
    const forgedToken = otherAuthority.mint({
      process_id: lease.leaseId,
      lease_epoch: '3',
      capability_ref: 'sandbox.exec:fetch@1.0.0',
      sub: 'sess-auth',
      aud: wiring.ocpCapabilityAud,
      ttlSec: 60,
    }).token

    const cred = {
      name: 'api',
      realSecret: 'raw-secret-never-started',
      allowedHosts: ['api.example.invalid'],
      headerName: 'Authorization',
      headerPrefix: 'Bearer ',
    }
    const baseInput = {
      leaseEpoch: '3',
      expectedTool: 'sandbox.exec',
      expectedAction: 'fetch',
      expectedSub: 'sess-auth',
      expectedProcessId: lease.leaseId,
      workspaceDir,
      command: '/bin/true',
      credentials: [cred],
    }

    const cases: Array<{ name: string; input: Parameters<typeof runner.executeSandboxedToolCall>[0]; code: string }> = [
      { name: 'malformed token', input: { ...baseInput, token: 'octk1.wrong' }, code: 'MALFORMED_TOKEN' },
      { name: 'invalid signature', input: { ...baseInput, token: forgedToken }, code: 'INVALID_SIGNATURE' },
      { name: 'stale epoch (behind active)', input: { ...baseInput, token: issued.token, leaseEpoch: '4' }, code: 'EPOCH_FENCED' },
      { name: 'mismatched future epoch', input: { ...baseInput, token: issued.token, leaseEpoch: '2' }, code: 'EPOCH_FENCED' },
      { name: 'invalid leaseEpoch value', input: { ...baseInput, token: issued.token, leaseEpoch: 0 }, code: 'EPOCH_FENCED' },
      { name: 'wrong audience', input: { ...baseInput, token: issued.token, expectedAud: 'other/aud' }, code: 'AUDIENCE_MISMATCH' },
      { name: 'wrong tool scope', input: { ...baseInput, token: issued.token, expectedTool: 'sandbox.other' }, code: 'TOOL_SCOPE_MISMATCH' },
      { name: 'wrong action scope', input: { ...baseInput, token: issued.token, expectedAction: 'delete' }, code: 'ACTION_SCOPE_MISMATCH' },
      {
        name: 'narrow action token rejected for broad tool-only call',
        input: { ...baseInput, token: issued.token, expectedTool: 'sandbox.exec', expectedAction: undefined },
        code: 'TOOL_SCOPE_MISMATCH',
      },
    ]

    for (const c of cases) {
      const res = await runner.executeSandboxedToolCall(c.input)
      assert.equal(res.ok, false, `${c.name} must fail closed`)
      assert.equal(res.executed, false)
      if (!res.ok) assert.equal(res.code, c.code, `${c.name} failure code`)
    }

    // Expired token
    nowMs += 61_000
    const expiredRes = await runner.executeSandboxedToolCall({ ...baseInput, token: issued.token })
    assert.equal(expiredRes.ok, false)
    if (!expiredRes.ok) assert.equal(expiredRes.code, 'EXPIRED')

    // Revoked lease epoch
    nowMs -= 30_000
    wiring.revokeOcpCapabilityLease(lease.leaseId, 3)
    const revokedRes = await runner.executeSandboxedToolCall({ ...baseInput, token: issued.token })
    assert.equal(revokedRes.ok, false)
    if (!revokedRes.ok) assert.equal(revokedRes.code, 'REVOKED')

    assert.equal(proxyStarts, 0, 'CredentialProxy must never start on failed capability verification')
    assert.equal(sandboxRuns, 0, 'CoW sandbox must never start on failed capability verification')
    assert.deepEqual(await readdir(socketParentDir), [], 'No socket directories created on auth failure')
  })

  it('rejects raw secret leakage in argv, enforces LimitRegistry credential cap, and cleans up proxy + 0700 socket dir on failure', async (t) => {
    const { workspaceDir, socketParentDir, walDir } = await setupDirs(t)
    const nowMs = 1_700_000_000_000
    const rawSecret = 'topsecret_' + randomBytes(12).toString('hex')
    let observedSocketPath: string | undefined
    let revokeCalls = 0
    let closeCalls = 0
    let sandboxCalled = false

    const limits = createLimitRegistry({
      initial: [
        {
          id: COW_SANDBOX_RUNNER_LIMIT_IDS.maxCredentialsPerCall,
          domain: 'gateway.cow_sandbox_runner',
          tier: 'L2_budget',
          unit: 'entries',
          rationale: 'Test cap restricting per-call sandbox credentials to one entry',
          onHit: 'fail_loud',
          owner: 'gateway-exec-env',
          tunable: true,
          value: 1,
        },
      ],
    })

    const wiring = createGatewayToolBrokerOcpWiring({
      walDir,
      clock: () => nowMs,
      cowSandboxRunner: {
        socketParentDir,
        limits,
        maxInlineBytes: 24,
        createProxy: (async (opts) => {
          observedSocketPath = opts?.socketPath
          const realProxy = await createCredentialProxy(opts)
          return {
            ...realProxy,
            revokeCredential(handleId: string) {
              revokeCalls += 1
              return realProxy.revokeCredential(handleId)
            },
            async close() {
              closeCalls += 1
              await realProxy.close()
            },
          }
        }) as typeof createCredentialProxy,
        runSandbox: (async () => {
          sandboxCalled = true
          throw new Error('Simulated sandbox timeout')
        }) as typeof runInCowSandbox,
      },
    })
    const runner = wiring.cowSandboxRunner!
    const lease = { leaseId: 'lease-cleanup', brainGen: 2 }
    const issued = wiring.issueOcpCapabilityToken({
      sessionKey: 'sess-cleanup',
      toolName: 'sandbox.exec',
      lease,
    })

    // 1. Over-cap credentials rejected before socket dir creation
    const cred = {
      name: 'primary',
      realSecret: rawSecret,
      allowedHosts: ['api.example.invalid'],
      headerName: 'Authorization',
      headerPrefix: 'Bearer ',
    }
    await assert.rejects(
      runner.executeSandboxedToolCall({
        token: issued.token,
        leaseEpoch: 2,
        expectedTool: 'sandbox.exec',
        workspaceDir,
        command: '/bin/true',
        credentials: [cred, { ...cred, name: 'second' }],
      }),
      /LimitRegistry/,
    )
    assert.deepEqual(await readdir(socketParentDir), [])

    // 2. Credential leaseEpoch mismatch rejected before socket dir creation
    await assert.rejects(
      runner.executeSandboxedToolCall({
        token: issued.token,
        leaseEpoch: 2,
        expectedTool: 'sandbox.exec',
        workspaceDir,
        command: '/bin/true',
        credentials: [{ ...cred, leaseEpoch: '99' }],
      }),
      /lease_epoch/,
    )
    assert.deepEqual(await readdir(socketParentDir), [])

    // 3. Raw secret accidentally placed into args is rejected before sandbox starts, and proxy/socket cleaned up
    await assert.rejects(
      runner.executeSandboxedToolCall({
        token: issued.token,
        leaseEpoch: 2,
        expectedTool: 'sandbox.exec',
        workspaceDir,
        command: '/bin/echo',
        args: ['--leak', rawSecret],
        credentials: [cred],
      }),
      /raw credential secret/,
    )
    assert.equal(sandboxCalled, false)
    assert.equal(revokeCalls, 1)
    assert.equal(closeCalls, 1)
    assert.deepEqual(await readdir(socketParentDir), [])

    // 4. Sandbox timeout/failure triggers deterministic revoke + close + socketDir cleanup
    await assert.rejects(
      runner.executeSandboxedToolCall({
        token: issued.token,
        leaseEpoch: 2,
        expectedTool: 'sandbox.exec',
        workspaceDir,
        command: '/bin/echo',
        args: ['{{oc_cred:primary}}'],
        credentials: [cred],
      }),
      /Simulated sandbox timeout/,
    )
    assert.equal(sandboxCalled, true)
    assert.equal(revokeCalls, 2)
    assert.equal(closeCalls, 2)
    assert.ok(observedSocketPath)
    await assert.rejects(lstat(observedSocketPath!), { code: 'ENOENT' })
    assert.deepEqual(await readdir(socketParentDir), [])
  })

  it('supports optional wiring toggle ({ enabled: false }) and lossless UTF-8 bounded output via formatBoundedOutputWithArtifact', async (t) => {
    const { workspaceDir, walDir } = await setupDirs(t)
    const disabledWiring = createGatewayToolBrokerOcpWiring({
      walDir,
      clock: () => 1_700_000_000_000,
      cowSandboxRunner: { enabled: false },
    })
    assert.equal(disabledWiring.cowSandboxRunner, undefined)

    const longUtf8 = '沙箱日志🚀'.repeat(40)
    const emptyManifest: CowDiffManifest = { created: [], modified: [], deleted: [] }
    const activeWiring = createGatewayToolBrokerOcpWiring({
      walDir,
      clock: () => 1_700_000_000_000,
      cowSandboxRunner: {
        maxInlineBytes: 24,
        runSandbox: (async () => ({
          stdout: longUtf8,
          stderr: 'ok',
          exitCode: 0,
          manifest: emptyManifest,
        })) as typeof runInCowSandbox,
      },
    })
    const lease = { leaseId: 'lease-utf8', brainGen: 1 }
    const issued = activeWiring.issueOcpCapabilityToken({
      sessionKey: 'sess-utf8',
      toolName: 'sandbox.log',
      lease,
    })

    const res = await activeWiring.cowSandboxRunner!.executeSandboxedToolCall({
      token: issued.token,
      leaseEpoch: '1',
      expectedTool: 'sandbox.log',
      workspaceDir,
      command: '/bin/true',
    })
    assert.equal(res.ok, true)
    if (!res.ok) return
    assertBoundedTruncationReceipt(res.stdoutReceipt)
    assertBoundedTruncationReceipt(res.stderrReceipt)
    assert.equal(res.stdoutReceipt.truncated, true)
    assert.equal(res.stderrReceipt.truncated, false)
    assert.ok(!res.stdout.includes('\uFFFD'), 'UTF-8 preview must not split multi-byte characters')
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 24)
    if (res.stdoutReceipt.truncated) {
      assert.equal(await activeWiring.readArtifactText(res.stdoutReceipt.artifactRef), longUtf8)
    }
  })

  it('end-to-end with real host bwrap + CredentialProxy 0700 Unix socket + ArtifactStore: placeholder-only in sandbox, loopback denied, proxy injection works, artifacts & cleanup verified', async (t) => {
    if (!(await probeRealBwrap(t))) return
    const { workspaceDir, stagingParent, socketParentDir, walDir } = await setupDirs(t)
    await writeFile(join(workspaceDir, 'input.txt'), 'original-content')

    const realSecret = 'live_secret_' + randomBytes(16).toString('hex')
    const upstreamHits: Array<{ url: string; auth: string | undefined }> = []
    const upstream = http.createServer((req, res) => {
      const auth = req.headers.authorization
      upstreamHits.push({ url: req.url ?? '', auth })
      // Intentionally echo secret in both header and body to verify proxy redaction
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Echo-Auth': auth ?? '' })
      res.end(`upstream-ok:${auth ?? ''}`)
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      upstream.closeAllConnections()
      upstream.close()
    })
    const upstreamPort = (upstream.address() as AddressInfo).port
    const targetHost = `svc.test.invalid:${upstreamPort}`
    const targetOrigin = `http://${targetHost}`

    let createdSocketPath: string | undefined
    let observedSocketDirMode: number | undefined
    const wiring = createGatewayToolBrokerOcpWiring({
      walDir,
      clock: () => Date.now(),
      cowSandboxRunner: {
        stagingParent,
        socketParentDir,
        allowLoopbackForTest: true,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        maxInlineBytes: 48,
        createProxy: (async (opts) => {
          createdSocketPath = opts?.socketPath
          if (opts?.socketPath) {
            const parentStat = await stat(join(opts.socketPath, '..'))
            observedSocketDirMode = parentStat.mode & 0o777
          }
          return createCredentialProxy(opts)
        }) as typeof createCredentialProxy,
      },
    })

    const lease = { leaseId: 'lease-e2e-cow', brainGen: 5 }
    const issued = wiring.issueOcpCapabilityToken({
      sessionKey: 'sess-e2e',
      toolName: 'sandbox.http',
      action: 'fetch',
      lease,
      ttlSec: 120,
    })

    const sandboxScript = String.raw`
      const fs = require('node:fs')
      const http = require('node:http')
      const net = require('node:net')
      const [origin, placeholder, portStr] = process.argv.slice(1)
      if (!placeholder.startsWith('oc_cred_')) process.exit(11)
      const envBlob = JSON.stringify(process.env)
      if (envBlob.includes('live_secret_')) process.exit(12)
      // 1. Direct connection to host loopback must fail inside --unshare-net
      const direct = net.connect(Number(portStr), '127.0.0.1')
      direct.on('connect', () => process.exit(13))
      direct.on('error', () => {
        // 2. Call upstream via CredentialProxy Unix socket relay with placeholder
        http.get(process.env.OCP_PROXY_URL, {
          headers: {
            'X-OCP-Target-Url': origin + '/v1/data',
            Authorization: 'Bearer ' + placeholder,
          },
        }, (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8')
            if (res.statusCode !== 200) process.exit(14)
            if (body.includes('live_secret_')) process.exit(15)
            fs.mkdirSync('out', { recursive: true })
            fs.writeFileSync('out/result.txt', body)
            fs.writeFileSync('input.txt', 'modified-inside-cow')
            // Emit >48 bytes UTF-8 stdout so formatBoundedOutputWithArtifact spills losslessly
            process.stdout.write('结果:' + body + '::' + '日志数据'.repeat(12))
          })
        }).on('error', () => process.exit(16))
      })
    `

    const result = await wiring.cowSandboxRunner!.executeSandboxedToolCall({
      token: issued.token,
      leaseEpoch: '5',
      expectedTool: 'sandbox.http',
      expectedAction: 'fetch',
      expectedSub: 'sess-e2e',
      expectedProcessId: lease.leaseId,
      workspaceDir,
      command: process.execPath,
      args: (placeholders) => ['-e', sandboxScript, targetOrigin, placeholders.api, String(upstreamPort)],
      credentials: [
        {
          name: 'api',
          realSecret,
          allowedHosts: [targetHost],
          allowedPathPrefixes: ['/v1'],
          headerName: 'Authorization',
          headerPrefix: 'Bearer ',
        },
      ],
    })

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.exitCode, 0)
    assert.equal(result.networkMode, 'proxy-only')
    assert.equal(observedSocketDirMode, 0o700, 'Credential proxy socket directory must be mode 0700')
    assert.match(result.credentialPlaceholders.api, /^oc_cred_[0-9a-f]{64}$/)
    assert.equal(JSON.stringify(result).includes(realSecret), false, 'Real secret must never appear in runner result')

    // Verify host upstream received the injected real secret exactly once
    assert.equal(upstreamHits.length, 1)
    assert.equal(upstreamHits[0]?.url, '/v1/data')
    assert.equal(upstreamHits[0]?.auth, `Bearer ${realSecret}`)

    // Verify stdout bounded truncation + lossless ArtifactStore roundtrip
    assertBoundedTruncationReceipt(result.stdoutReceipt)
    assert.equal(result.stdoutReceipt.truncated, true)
    assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 48)
    assert.ok(!result.stdout.includes('\uFFFD'))
    if (result.stdoutReceipt.truncated) {
      const fullStdout = await wiring.readArtifactText(result.stdoutReceipt.artifactRef)
      assert.equal(fullStdout, '结果:upstream-ok:Bearer [REDACTED_CREDENTIAL]::' + '日志数据'.repeat(12))
      assert.equal(fullStdout.includes(realSecret), false)
    }

    // Verify CoW diff manifest artifacts persisted with exact SHA-256 and original workspace immutable
    assert.deepEqual(result.manifest.created.map((f) => f.path), ['out/result.txt'])
    assert.deepEqual(result.manifest.modified.map((f) => f.path), ['input.txt'])
    assert.deepEqual(result.manifest.deleted, [])

    const expectedCreated = 'upstream-ok:Bearer [REDACTED_CREDENTIAL]'
    assert.equal(result.manifest.created[0]?.digest, sha256Digest(expectedCreated))
    assert.equal(await wiring.readArtifactText(result.manifest.created[0]!.digest), expectedCreated)

    const expectedModified = 'modified-inside-cow'
    assert.equal(result.manifest.modified[0]?.digest, sha256Digest(expectedModified))
    assert.equal(await wiring.readArtifactText(result.manifest.modified[0]!.digest), expectedModified)

    assert.equal(await readFile(join(workspaceDir, 'input.txt'), 'utf8'), 'original-content')
    assert.deepEqual(await readdir(workspaceDir), ['input.txt'])

    // Verify proxy socket & staging directories are completely destroyed after execution
    assert.ok(createdSocketPath)
    await assert.rejects(lstat(createdSocketPath!), { code: 'ENOENT' })
    assert.deepEqual(await readdir(socketParentDir), [])
    assert.deepEqual(await readdir(stagingParent), [])
  })

  it('runs standalone executeSandboxedToolCall with networkMode none when no credentials are declared', async (t) => {
    if (!(await probeRealBwrap(t))) return
    const { dir, workspaceDir, stagingParent, socketParentDir } = await setupDirs(t)
    const authority = createCapabilityTokenAuthority({ secret: randomBytes(32) })
    const store = createArtifactStore({ rootDir: join(dir, 'artifacts') })
    const minted = authority.mint({
      process_id: 'proc-standalone',
      lease_epoch: '1',
      capability_ref: formatOcpCapabilityRef('sandbox.compute'),
      sub: 'sess-standalone',
      aud: 'exec-env/tool-broker',
      ttlSec: 60,
    })

    const res = await executeSandboxedToolCall({
      tokenAuthority: authority,
      token: minted.token,
      leaseEpoch: '1',
      expectedTool: 'sandbox.compute',
      workspaceDir,
      stagingParent,
      socketParentDir,
      artifactStore: store,
      command: '/bin/sh',
      args: ['-ec', 'printf "pure-cow-output" > artifact.txt; printf "done"'],
    })

    assert.equal(res.ok, true)
    if (!res.ok) return
    assert.equal(res.networkMode, 'none')
    assert.deepEqual(res.credentialPlaceholders, {})
    assert.equal(res.stdout, 'done')
    assert.equal(res.stdoutReceipt.truncated, false)
    assert.deepEqual(res.manifest.created.map((f) => f.path), ['artifact.txt'])
    assert.equal((await store.get(res.manifest.created[0]!.digest)).toString('utf8'), 'pure-cow-output')
    assert.deepEqual(await readdir(socketParentDir), [])
    assert.deepEqual(await readdir(stagingParent), [])
  })
})
