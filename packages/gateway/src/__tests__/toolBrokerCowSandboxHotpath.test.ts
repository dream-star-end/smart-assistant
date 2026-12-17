import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import {
  computeSchemaFilteredArgsSha256,
  computeToolIdempotencyKey,
  type ToolCallEnvelope,
} from '@openclaude/protocol'
import { assertBoundedTruncationReceipt } from '@openclaude/protocol/ocp'
import { createCowSandboxToolRunner, type runInCowSandbox } from '../execEnv/index.js'
import { GatewayToolBrokerRuntime } from '../toolBrokerRuntime.js'

function makeCallEnvelope(
  leaseId: string,
  turnId: string,
  callId: string,
  canonicalName: string,
  args: Record<string, unknown> = {},
): ToolCallEnvelope {
  const argsSha256 = computeSchemaFilteredArgsSha256(args, null)
  return {
    schemaVersion: 1,
    leaseId,
    turnId,
    callId,
    idempotencyKey: computeToolIdempotencyKey(leaseId, turnId, callId),
    canonicalName,
    arguments: args,
    argsSha256,
    attestation: {
      kind: 'gateway_signed_grant',
      argsSha256,
      observedAt: new Date(1_700_000_000_000).toISOString(),
    },
  }
}

async function createRuntime(
  t: TestContext,
  opts: ConstructorParameters<typeof GatewayToolBrokerRuntime>[0] = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'ocp05-hotpath-'))
  const workspaceDir = join(dir, 'workspace')
  await mkdir(workspaceDir, { recursive: true })
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: dir,
    walDir: join(dir, 'wal'),
    credDir: join(dir, 'creds'),
    clock: () => 1_700_000_000_000,
    ...opts,
  })
  t.after(async () => {
    runtime.dispose()
    await new Promise((r) => setTimeout(r, 20))
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, workspaceDir, runtime }
}

async function invokeOcBash(
  runtime: GatewayToolBrokerRuntime,
  sessionKey: string,
  turnId: string,
  callId: string,
  args: Record<string, unknown>,
) {
  const lease = runtime.ensureSessionLease(sessionKey)
  const cap = runtime.issueSingleUseCapabilityToken({ sessionKey, callId, toolName: 'oc_bash' })
  return await runtime.handleInvokeRequest({
    capabilityToken: cap.token,
    leaseId: lease.leaseId,
    fencingToken: lease.fencingToken,
    brainGen: lease.brainGen,
    sessionKey,
    call: makeCallEnvelope(lease.leaseId, turnId, callId, 'oc_bash', args),
  })
}

function isRealBwrapAvailable(): boolean {
  try {
    execFileSync('/usr/bin/bwrap', ['--unshare-user', '--ro-bind', '/', '/', '/bin/true'], {
      stdio: 'ignore',
      timeout: 3000,
    })
    return true
  } catch {
    return false
  }
}

describe('OCP-05 CoW Sandbox Hot-Path Cutover', () => {
  it('off mode executes directly on host bashJobs with zero sandbox overhead', async (t) => {
    const { workspaceDir, runtime } = await createRuntime(t, { cowSandboxMode: 'off' })
    const sessionKey = 'agent:main:webchat:u3:off'
    runtime.setSessionWorkspaceCwd(sessionKey, workspaceDir)

    const res = await invokeOcBash(runtime, sessionKey, 'turn-1', 'call-off', {
      command: 'printf "OFF_OK"',
    })
    assert.equal(res.status, 200)
    const out = (res.body.result as { output: { text: string; sandboxed?: boolean } }).output
    assert.ok(out.text.includes('OFF_OK'))
    assert.equal(out.sandboxed, undefined)
    assert.deepEqual(runtime.getCowSandboxHotpathStats(), {
      mode: 'off',
      attempted: 0,
      sandboxExecuted: 0,
      shadowVerified: 0,
      fallbackToHost: 0,
      errors: 0,
    })
  })

  it('shadow mode resolves OC_OCP_COW_SANDBOX_MODE from baseToolEnv, verifies OCP-04 token, scrubs env, and runs host bashJobs', async (t) => {
    const { workspaceDir, runtime } = await createRuntime(t, {
      baseToolEnv: {
        HOME: tmpdir(),
        PATH: '/usr/local/bin:/usr/bin:/bin',
        OC_OCP_COW_SANDBOX_MODE: 'shadow',
      },
    })
    const sessionKey = 'agent:main:webchat:u3:shadow'
    runtime.setSessionWorkspaceCwd(sessionKey, workspaceDir)

    const res = await invokeOcBash(runtime, sessionKey, 'turn-1', 'call-shadow', {
      command: 'printf "SHADOW=%s|MODE=%s" "OK" "${OC_OCP_COW_SANDBOX_MODE:-STRIPPED}"',
    })
    assert.equal(res.status, 200)
    const out = (res.body.result as { output: { text: string; sandboxed?: boolean } }).output
    assert.ok(out.text.includes('SHADOW=OK|MODE=STRIPPED'))
    assert.equal(out.sandboxed, undefined)
    assert.deepEqual(runtime.getCowSandboxHotpathStats(), {
      mode: 'shadow',
      attempted: 1,
      sandboxExecuted: 0,
      shadowVerified: 1,
      fallbackToHost: 0,
      errors: 0,
    })
  })

  it('auto mode falls back cleanly to host when bwrap is unavailable, workspace is unset, host bridge is invoked, or job is managed_job', async (t) => {
    const fakeHostBinDir = await mkdtemp(join(tmpdir(), 'ocp05-hostbin-'))
    t.after(() => rm(fakeHostBinDir, { recursive: true, force: true }))
    const fakeHostBin = join(fakeHostBinDir, 'host')
    await writeFile(fakeHostBin, '#!/bin/sh\necho "HOST_BRIDGE_OK"\n', 'utf8')
    await chmod(fakeHostBin, 0o755)

    const { workspaceDir, runtime } = await createRuntime(t, {
      cowSandboxMode: 'auto',
      hostBin: fakeHostBin,
      cowSandboxRunner: {
        runSandbox: (async () => {
          throw new Error('Missing bwrap binary')
        }) as typeof runInCowSandbox,
      },
    })

    // 1. Unresolved workspace -> fallbackToHost
    const noWsSession = 'agent:main:webchat:u3:auto-nows'
    const noWsRes = await invokeOcBash(runtime, noWsSession, 't1', 'c1', { command: 'printf "NO_WS_OK"' })
    assert.equal(noWsRes.status, 200)
    assert.ok((noWsRes.body.result as { output: { text: string } }).output.text.includes('NO_WS_OK'))

    // 2. Host bridge command -> fallbackToHost
    const wsSession = 'agent:main:webchat:u3:auto-ws'
    runtime.setSessionWorkspaceCwd(wsSession, workspaceDir)
    const hostRes = await invokeOcBash(runtime, wsSession, 't2', 'c2', { command: 'host "echo hi"' })
    assert.equal(hostRes.status, 200)
    assert.ok((hostRes.body.result as { output: { text: string } }).output.text.includes('HOST_BRIDGE_OK'))

    // 3. Detached managed_job -> fallbackToHost
    const bgRes = await invokeOcBash(runtime, wsSession, 't3', 'c3', {
      command: 'printf "BG_OK"',
      lifecycle_class: 'managed_job',
    })
    assert.equal(bgRes.status, 200)
    assert.ok((bgRes.body.result as { output: { text: string } }).output.text.includes('BG_OK'))

    // 4. Sandbox unavailable (Missing bwrap binary) -> fallbackToHost
    const fbRes = await invokeOcBash(runtime, wsSession, 't4', 'c4', { command: 'printf "FALLBACK_OK"' })
    assert.equal(fbRes.status, 200)
    assert.ok((fbRes.body.result as { output: { text: string } }).output.text.includes('FALLBACK_OK'))

    assert.deepEqual(runtime.getCowSandboxHotpathStats(), {
      mode: 'auto',
      attempted: 4,
      sandboxExecuted: 0,
      shadowVerified: 0,
      fallbackToHost: 4,
      errors: 0,
    })
  })

  it('enforce mode fails loudly on sandbox init failure or missing workspace and increments errors', async (t) => {
    const { workspaceDir, runtime } = await createRuntime(t, {
      cowSandboxMode: 'enforce',
      cowSandboxRunner: {
        runSandbox: (async () => {
          throw new Error('Missing bwrap binary')
        }) as typeof runInCowSandbox,
      },
    })

    const noWsSession = 'agent:main:webchat:u3:enf-nows'
    const noWsRes = await invokeOcBash(runtime, noWsSession, 't1', 'c1', { command: 'echo fail' })
    assert.equal(noWsRes.status, 403)
    assert.equal(noWsRes.body.errorCode, 'COW_SANDBOX_WORKSPACE_REQUIRED')

    const wsSession = 'agent:main:webchat:u3:enf-ws'
    runtime.setSessionWorkspaceCwd(wsSession, workspaceDir)
    const errRes = await invokeOcBash(runtime, wsSession, 't2', 'c2', { command: 'echo fail' })
    assert.notEqual(errRes.status, 200)
    assert.equal(errRes.body.ok, false)

    assert.deepEqual(runtime.getCowSandboxHotpathStats(), {
      mode: 'enforce',
      attempted: 2,
      sandboxExecuted: 0,
      shadowVerified: 0,
      fallbackToHost: 0,
      errors: 2,
    })
  })

  it('auto/enforce mode fails closed without host fallback if OCP-04 capability token verification rejects', async (t) => {
    let sandboxCalled = false
    const { runtime: auxRuntime } = await createRuntime(t)
    const { workspaceDir, runtime } = await createRuntime(t, {
      cowSandboxMode: 'auto',
      cowSandboxRunner: {
        executeSandboxedToolCall: async () => {
          sandboxCalled = true
          return {
            ok: false,
            executed: false,
            code: 'TOOL_SCOPE_MISMATCH',
            errorCode: 'CAPABILITY_TOKEN_TOOL_MISMATCH',
            reason: 'Simulated capability rejection',
          }
        },
        maxInlineBytes: 64 * 1024,
        limits: createCowSandboxToolRunner({
          tokenAuthority: auxRuntime.ocpCapabilityAuthority,
        }).limits,
      },
    })
    const sessionKey = 'agent:main:webchat:u3:auth-fail'
    runtime.setSessionWorkspaceCwd(sessionKey, workspaceDir)
    const res = await invokeOcBash(runtime, sessionKey, 't1', 'c1', { command: 'echo should_not_run' })
    assert.equal(sandboxCalled, true)
    assert.equal(res.status, 403)
    assert.equal(res.body.errorCode, 'CAPABILITY_TOKEN_TOOL_MISMATCH')
    assert.deepEqual(runtime.getCowSandboxHotpathStats(), {
      mode: 'auto',
      attempted: 1,
      sandboxExecuted: 0,
      shadowVerified: 0,
      fallbackToHost: 0,
      errors: 1,
    })
  })

  it('enforce mode executes sandbox runner, spills oversized output to ArtifactStore, and records sandboxExecuted', async (t) => {
    const { workspaceDir, runtime } = await createRuntime(t, {
      cowSandboxMode: 'enforce',
      cowSandboxRunner: {
        maxInlineBytes: 32,
        runSandbox: (async (opts) => {
          assert.equal(opts.networkMode, 'none')
          assert.equal(opts.command, '/bin/bash')
          return {
            stdout: `SANDBOX_OUT_${'数据'.repeat(16)}`,
            stderr: '',
            exitCode: 0,
            manifest: { created: [{ path: 'cow-only.txt', digest: `sha256:${'a'.repeat(64)}`, bytes: 4, executable: false }], modified: [], deleted: [] },
          }
        }) as typeof runInCowSandbox,
      },
    })
    const sessionKey = 'agent:main:webchat:u3:enforce-mock'
    runtime.setSessionWorkspaceCwd(sessionKey, workspaceDir)
    const res = await invokeOcBash(runtime, sessionKey, 't1', 'c1', { command: 'echo hi' })
    assert.equal(res.status, 200)
    const output = (res.body.result as {
      output: {
        sandboxed: boolean
        truncated: boolean
        text: string
        stdoutReceipt: { truncated: boolean; artifactRef?: string }
      }
    }).output
    assert.equal(output.sandboxed, true)
    assert.equal(output.truncated, true)
    assertBoundedTruncationReceipt(output.stdoutReceipt as Parameters<typeof assertBoundedTruncationReceipt>[0])
    assert.ok(output.text.includes('[ocp05:artifact_ref] stdout=sha256:'))
    const spilled = (await runtime.artifactStore.get(output.stdoutReceipt.artifactRef!)).toString('utf8')
    assert.equal(spilled, `SANDBOX_OUT_${'数据'.repeat(16)}`)
    assert.deepEqual(runtime.getCowSandboxHotpathStats(), {
      mode: 'enforce',
      attempted: 1,
      sandboxExecuted: 1,
      shadowVerified: 0,
      fallbackToHost: 0,
      errors: 0,
    })
  })

  it('real bwrap CoW execution in enforce mode isolates workspace mutations and records manifest', async (t) => {
    if (!isRealBwrapAvailable()) {
      t.skip('host bwrap with unprivileged userns required')
      return
    }
    await access('/usr/bin/bwrap')
    const { workspaceDir, runtime } = await createRuntime(t, {
      cowSandboxMode: 'enforce',
    })
    await writeFile(join(workspaceDir, 'host.txt'), 'immutable-host', 'utf8')
    const sessionKey = 'agent:main:webchat:u3:real-bwrap'
    runtime.setSessionWorkspaceCwd(sessionKey, workspaceDir)

    const res = await invokeOcBash(runtime, sessionKey, 't1', 'c1', {
      command: 'printf "sandbox-created" > created.txt && printf "REAL_BWRAP_OK"',
    })
    assert.equal(res.status, 200)
    const output = (res.body.result as {
      output: { sandboxed: boolean; text: string; manifest: { created: Array<{ path: string; digest: string }> } }
    }).output
    assert.equal(output.sandboxed, true)
    assert.ok(output.text.includes('REAL_BWRAP_OK'))
    assert.deepEqual(output.manifest.created.map((c) => c.path), ['created.txt'])
    assert.equal(await readFile(join(workspaceDir, 'host.txt'), 'utf8'), 'immutable-host')
    await assert.rejects(readFile(join(workspaceDir, 'created.txt'), 'utf8'), { code: 'ENOENT' })
    assert.equal(runtime.getCowSandboxHotpathStats().sandboxExecuted, 1)
  })
})
