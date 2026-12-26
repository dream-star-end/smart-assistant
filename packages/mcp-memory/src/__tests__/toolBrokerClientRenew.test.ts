/**
 * Unit tests for ToolBroker HTTP 401 (`broker_http_401`) single-flight token auto-renewal,
 * fail-closed OCP-03 `REAUTH` handling, security invariants, and zero plaintext token leakage.
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/toolBrokerClientRenew.test.ts
 */
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmod, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  executeViaMcpToolBroker,
  readSpilledBlobViaMcpToolBroker,
  redactBrokerSecrets,
  resolveMcpToolBrokerConfigState,
  type McpToolBrokerRenewLogEvent,
} from '../toolBrokerClient.js'

interface RecordedRequest {
  readonly path: string
  readonly token: string
  readonly body: Record<string, unknown>
}

interface MockBrokerServer {
  readonly baseUrl: string
  readonly requests: RecordedRequest[]
  readonly close: () => Promise<void>
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function startMockBrokerServer(
  handler: (req: RecordedRequest) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown },
): Promise<MockBrokerServer> {
  const requests: RecordedRequest[] = []
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const raw = await readBody(req)
    const headerVal = req.headers['x-openclaude-broker-mcp-token']
    const token = Array.isArray(headerVal) ? (headerVal[0] ?? '') : (headerVal ?? '')
    let body: Record<string, unknown> = {}
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    } catch {
      /* keep empty body for non-JSON test fixtures */
    }
    const recorded: RecordedRequest = { path: req.url ?? '', token, body }
    requests.push(recorded)
    const out = await handler(recorded)
    res.writeHead(out.status, { 'Content-Type': 'application/json' })
    res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

async function writeAtomic0600(dir: string, targetPath: string, content: string): Promise<void> {
  const tmp = join(dir, `.tok.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`)
  await writeFile(tmp, content, { mode: 0o600 })
  await chmod(tmp, 0o600)
  await rename(tmp, targetPath)
}

function assertNoPlaintextTokens(serialized: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    assert.equal(
      serialized.includes(secret),
      false,
      `Plaintext token leaked into output/logs (len=${secret.length})`,
    )
  }
}

describe('ToolBroker 401 single-flight auto-renewal and REAUTH fail-closed', () => {
  test('reloads updated 0600 credential file on HTTP 401 and automatically retries once to success', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-tb-renew-file-'))
    const tokenFile = join(dir, 'mcp.token')
    const oldToken = 'octm1.mock_expired_token_alpha_001'
    const newToken = 'octm1.mock_renewed_token_beta_002'
    await writeAtomic0600(dir, tokenFile, `${oldToken}\n`)

    const logs: McpToolBrokerRenewLogEvent[] = []
    const srv = await startMockBrokerServer(async (req) => {
      if (req.token === oldToken) {
        // Simulate gateway/refresher rotating the 0600 token file before/during 401 response
        await writeAtomic0600(dir, tokenFile, `${newToken}\n`)
        return {
          status: 401,
          body: {
            ok: false,
            errorCode: 'TOOL_BROKER_TURN_TOKEN_EXPIRED',
            errorMessage: 'Turn token expired',
          },
        }
      }
      if (req.token === newToken) {
        return {
          status: 200,
          body: {
            ok: true,
            result: {
              status: 'ok',
              output: { text: `replayed-ok:${String(req.body.callId ?? '')}` },
            },
          },
        }
      }
      return { status: 401, body: { ok: false, errorCode: 'TOOL_BROKER_TURN_TOKEN_INVALID' } }
    })

    try {
      const result = await executeViaMcpToolBroker({
        toolName: 'oc_bash',
        args: { command: 'echo hello' },
        callId: 'call-idempotent-1',
        turnId: 'turn-renew-1',
        env: {
          OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
          OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: tokenFile,
        },
        onLog: (ev) => logs.push(ev),
      })

      assert.ok(result)
      assert.equal(result.isError, undefined)
      assert.equal(result.content[0]?.text, 'replayed-ok:call-idempotent-1')
      assert.equal(srv.requests.length, 2)
      assert.equal(srv.requests[0]?.token, oldToken)
      assert.equal(srv.requests[1]?.token, newToken)
      assert.equal(srv.requests[0]?.body.callId, 'call-idempotent-1')
      assert.equal(srv.requests[1]?.body.callId, 'call-idempotent-1')
      assert.deepEqual(
        logs.map((l) => l.event),
        ['broker_401_renew_start', 'broker_401_renew_succeeded'],
      )
      assertNoPlaintextTokens(JSON.stringify({ result, logs }), [oldToken, newToken])
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('coalesces concurrent 401 bursts into a single-flight refresh and retries every caller once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-tb-renew-sf-'))
    const tokenFile = join(dir, 'mcp.token')
    const oldToken = 'octm1.mock_burst_old_token_001'
    const newToken = 'octm1.mock_burst_new_token_002'
    await writeAtomic0600(dir, tokenFile, `${oldToken}\n`)

    const concurrency = 5
    let releaseRefresh!: () => void
    const allRenewing = new Promise<void>((resolve) => { releaseRefresh = resolve })
    let renewStarts = 0
    let seenOldCount = 0
    let releaseOldBarrier!: () => void
    const allOldArrived = new Promise<void>((resolve) => {
      releaseOldBarrier = resolve
    })

    const srv = await startMockBrokerServer(async (req) => {
      if (req.token === oldToken) {
        seenOldCount += 1
        if (seenOldCount >= concurrency) releaseOldBarrier?.()
        await allOldArrived
        return {
          status: 401,
          body: {
            ok: false,
            errorCode: 'TOOL_BROKER_TURN_TOKEN_REVOKED',
            errorMessage: 'broker_http_401 after gateway restart',
          },
        }
      }
      if (req.token === newToken) {
        return {
          status: 200,
          body: {
            ok: true,
            result: { status: 'ok', output: { text: `ok:${String(req.body.callId)}` } },
          },
        }
      }
      return { status: 401, body: { ok: false, errorCode: 'TOOL_BROKER_TURN_TOKEN_INVALID' } }
    })

    let refreshCalls = 0
    const logs: McpToolBrokerRenewLogEvent[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const env = {
        OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
        OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: tokenFile,
      }
      const requests = Promise.all(
        Array.from({ length: concurrency }, (_, i) =>
          executeViaMcpToolBroker({
            toolName: 'oc_bash',
            args: { command: `echo ${i}` },
            callId: `call-sf-${i}`,
            env,
            onRefreshToken: async (ctx) => {
              refreshCalls += 1
              assert.equal(ctx.statusCode, 401)
              assert.equal(ctx.tokenFile, tokenFile)
              await allRenewing
              await writeAtomic0600(dir, tokenFile, `${newToken}\n`)
            },
            onLog: (ev) => {
              logs.push(ev)
              if (ev.event === 'broker_401_renew_start' && ++renewStarts === concurrency) releaseRefresh()
            },
          }),
        ),
      )

      const results = await Promise.race([
        requests,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`401 barrier: ${seenOldCount} arrivals, ${renewStarts} renewals`)), 5_000)
        }),
      ])
      assert.equal(renewStarts, concurrency)
      assert.equal(refreshCalls, 1, 'concurrent 401s MUST coalesce into exactly 1 refresh flight')
      assert.equal(srv.requests.length, concurrency * 2)
      for (let i = 0; i < concurrency; i++) {
        assert.equal(results[i]?.isError, undefined)
        assert.equal(results[i]?.content[0]?.text, `ok:call-sf-${i}`)
      }
      const succeededLogs = logs.filter((l) => l.event === 'broker_401_renew_succeeded')
      assert.equal(succeededLogs.length, concurrency)
      assert.equal(succeededLogs.filter((l) => l.joinedInFlight === false).length, 1)
      assert.equal(succeededLogs.filter((l) => l.joinedInFlight === true).length, concurrency - 1)
      assertNoPlaintextTokens(JSON.stringify({ results, logs }), [oldToken, newToken])
    } finally {
      clearTimeout(timer)
      releaseOldBarrier()
      releaseRefresh()
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('fails closed with OCP-03 REAUTH without retrying when token file is unchanged', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-tb-renew-same-'))
    const tokenFile = join(dir, 'mcp.token')
    const staleToken = 'octm1.mock_unchanged_token_001'
    await writeAtomic0600(dir, tokenFile, `${staleToken}\n`)

    const logs: McpToolBrokerRenewLogEvent[] = []
    const srv = await startMockBrokerServer(() => ({
      status: 401,
      body: {
        ok: false,
        errorCode: 'TOOL_BROKER_TURN_TOKEN_EXPIRED',
        // Deliberately echo token in mock error body to verify redaction
        errorMessage: `expired token ${staleToken}`,
      },
    }))

    try {
      const res = await executeViaMcpToolBroker({
        toolName: 'oc_grep',
        args: { pattern: 'foo' },
        env: {
          OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
          OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: tokenFile,
        },
        onLog: (ev) => logs.push(ev),
      })

      assert.ok(res)
      assert.equal(res.isError, true)
      assert.equal(res.ocpErrorClass, 'REAUTH')
      assert.equal(res.ocpReasonCode, 'REAUTH_BROKER_TOKEN_UNCHANGED')
      assert.equal(srv.requests.length, 1, 'must NOT retry when reloaded token is identical')
      assert.match(res.content[0]!.text, /\[REAUTH:REAUTH_BROKER_TOKEN_UNCHANGED\]/)
      assertNoPlaintextTokens(JSON.stringify({ res, logs }), [staleToken])
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('fails closed with OCP-03 REAUTH after at most 1 retry when renewed token still returns 401 and leaks zero secrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-tb-renew-double401-'))
    const tokenFile = join(dir, 'mcp.token')
    const oldToken = 'octm1.mock_first_bad_token_001'
    const badNewToken = 'octm1.mock_second_bad_token_002'
    await writeAtomic0600(dir, tokenFile, `${oldToken}\n`)

    const logs: McpToolBrokerRenewLogEvent[] = []
    const srv = await startMockBrokerServer(async (req) => {
      if (req.token === oldToken) {
        await writeAtomic0600(dir, tokenFile, `${badNewToken}\n`)
      }
      return {
        status: 401,
        body: {
          ok: false,
          errorCode: 'TOOL_BROKER_TURN_TOKEN_REVOKED',
          errorMessage: `rejected x-openclaude-broker-mcp-token: ${req.token}`,
        },
      }
    })

    try {
      const res = await executeViaMcpToolBroker({
        toolName: 'oc_bash',
        args: { command: 'echo fail' },
        env: {
          OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
          OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: tokenFile,
        },
        onLog: (ev) => logs.push(ev),
      })

      assert.ok(res)
      assert.equal(res.isError, true)
      assert.equal(res.ocpErrorClass, 'REAUTH')
      assert.equal(res.ocpReasonCode, 'REAUTH_BROKER_HTTP_401')
      assert.equal(srv.requests.length, 2, 'must retry strictly once and then fail closed')
      assert.equal(srv.requests[0]?.token, oldToken)
      assert.equal(srv.requests[1]?.token, badNewToken)
      assert.match(res.content[0]!.text, /\[REAUTH:REAUTH_BROKER_HTTP_401\]/)
      assert.match(res.content[0]!.text, /broker_http_401/)
      assert.equal(logs.at(-1)?.event, 'broker_401_reauth_failed')
      assert.equal(logs.at(-1)?.errorClass, 'REAUTH')
      assertNoPlaintextTokens(JSON.stringify({ res, logs }), [oldToken, badNewToken])
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('refuses insecure permissions (0644), symlinks, invalid token format, and never bypasses 403 policy denials', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-tb-renew-sec-'))
    const initialToken = 'octm1.mock_sec_initial_001'
    const rotatedToken = 'octm1.mock_sec_rotated_002'

    // 1. Insecure 0644 file on reload
    const permFile = join(dir, 'perm.token')
    await writeAtomic0600(dir, permFile, `${initialToken}\n`)
    const srvPerm = await startMockBrokerServer(async () => {
      await writeFile(permFile, `${rotatedToken}\n`, { mode: 0o644 })
      await chmod(permFile, 0o644)
      return { status: 401, body: { ok: false, errorCode: 'TOOL_BROKER_TURN_TOKEN_EXPIRED' } }
    })

    // 2. Symlink replacement on reload
    const linkTarget = join(dir, 'target.token')
    const linkFile = join(dir, 'link.token')
    await writeAtomic0600(dir, linkTarget, `${rotatedToken}\n`)
    await writeAtomic0600(dir, linkFile, `${initialToken}\n`)
    const srvLink = await startMockBrokerServer(async () => {
      await rm(linkFile)
      await symlink(linkTarget, linkFile)
      return { status: 401, body: { ok: false, errorCode: 'TOOL_BROKER_TURN_TOKEN_EXPIRED' } }
    })

    // 3. HTTP 403 policy denial must NOT trigger token renewal
    const policyFile = join(dir, 'policy.token')
    await writeAtomic0600(dir, policyFile, `${initialToken}\n`)
    let policyRefreshCalls = 0
    const srvPolicy = await startMockBrokerServer(() => ({
      status: 403,
      body: {
        ok: false,
        errorCode: 'ACTION_POLICY_DENIED',
        errorMessage: 'Blocked by action policy',
      },
    }))

    try {
      if (process.platform !== 'win32') {
        const permRes = await executeViaMcpToolBroker({
          toolName: 'oc_bash',
          args: { command: 'echo perm' },
          env: {
            OPENCLAUDE_TOOL_BROKER_URL: srvPerm.baseUrl,
            OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: permFile,
          },
        })
        assert.equal(permRes?.isError, true)
        assert.equal(permRes?.ocpErrorClass, 'REAUTH')
        assert.equal(permRes?.ocpReasonCode, 'REAUTH_BROKER_TOKEN_FILE_INSECURE')
        assert.equal(srvPerm.requests.length, 1)

        // P1 #10: Subsequent call pointing at the same now-0644 file must fail closed before sending any request
        const permNextRes = await executeViaMcpToolBroker({
          toolName: 'oc_bash',
          args: { command: 'echo perm-next' },
          env: {
            OPENCLAUDE_TOOL_BROKER_URL: srvPerm.baseUrl,
            OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: permFile,
          },
        })
        assert.equal(permNextRes?.isError, true)
        assert.equal(permNextRes?.ocpErrorClass, 'REAUTH')
        assert.equal(permNextRes?.ocpReasonCode, 'REAUTH_BROKER_TOKEN_FILE_INSECURE')
        assert.equal(srvPerm.requests.length, 1, '0644 file rejected on 401 must never be sent on next call')
      }

      const linkRes = await executeViaMcpToolBroker({
        toolName: 'oc_bash',
        args: { command: 'echo link' },
        env: {
          OPENCLAUDE_TOOL_BROKER_URL: srvLink.baseUrl,
          OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: linkFile,
        },
      })
      assert.equal(linkRes?.isError, true)
      assert.equal(linkRes?.ocpErrorClass, 'REAUTH')
      assert.equal(linkRes?.ocpReasonCode, 'REAUTH_BROKER_TOKEN_FILE_UNSAFE')
      assert.equal(srvLink.requests.length, 1)

      // P1 #10: Subsequent call pointing at the same symlink must fail closed with zero broker requests
      const linkNextRes = await executeViaMcpToolBroker({
        toolName: 'oc_bash',
        args: { command: 'echo link-next' },
        env: {
          OPENCLAUDE_TOOL_BROKER_URL: srvLink.baseUrl,
          OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: linkFile,
        },
      })
      assert.equal(linkNextRes?.isError, true)
      assert.equal(linkNextRes?.ocpErrorClass, 'REAUTH')
      assert.equal(linkNextRes?.ocpReasonCode, 'REAUTH_BROKER_TOKEN_FILE_UNSAFE')
      assert.equal(srvLink.requests.length, 1, 'symlink rejected on 401 must never be sent on next call')

      const policyRes = await executeViaMcpToolBroker({
        toolName: 'oc_bash',
        args: { command: 'rm -rf /' },
        env: {
          OPENCLAUDE_TOOL_BROKER_URL: srvPolicy.baseUrl,
          OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: policyFile,
        },
        onRefreshToken: () => {
          policyRefreshCalls += 1
          return rotatedToken
        },
      })
      assert.equal(policyRes?.isError, true)
      assert.equal(policyRefreshCalls, 0, '403 policy denial must never trigger 401 renewal')
      assert.equal(srvPolicy.requests.length, 1)
      assert.match(policyRes?.content[0]?.text ?? '', /ACTION_POLICY_DENIED/)
    } finally {
      await Promise.all([srvPerm.close(), srvLink.close(), srvPolicy.close()])
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('readSpilledBlobViaMcpToolBroker auto-renews on 401 and returns REAUTH when retry still 401', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-tb-spill-renew-'))
    const tokenFile = join(dir, 'spill.token')
    const oldToken = 'octm1.mock_spill_old_001'
    const goodToken = 'octm1.mock_spill_good_002'
    const badToken = 'octm1.mock_spill_bad_003'
    await writeAtomic0600(dir, tokenFile, `${oldToken}\n`)

    let acceptGood = true
    const srv = await startMockBrokerServer(async (req) => {
      assert.equal(req.path, '/internal/v3/tool-broker/spill-read')
      if (req.token === oldToken) {
        await writeAtomic0600(dir, tokenFile, `${acceptGood ? goodToken : badToken}\n`)
        return {
          status: 401,
          body: { ok: false, errorCode: 'TOOL_BROKER_TURN_TOKEN_EXPIRED', errorMessage: 'expired' },
        }
      }
      if (acceptGood && req.token === goodToken) {
        return {
          status: 200,
          body: { ok: true, blobId: 'blob-1', content: 'hello-spill', bytesRead: 11 },
        }
      }
      return {
        status: 401,
        body: { ok: false, errorCode: 'TOOL_BROKER_TURN_TOKEN_REVOKED', errorMessage: `revoked ${req.token}` },
      }
    })

    try {
      const env = {
        OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
        OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: tokenFile,
      }
      const okRes = await readSpilledBlobViaMcpToolBroker({ blobId: 'blob-1', env })
      assert.equal(okRes.ok, true)
      assert.equal(okRes.data?.content, 'hello-spill')
      assert.equal(srv.requests.length, 2)

      // Reset token file to oldToken and make retry still fail 401
      acceptGood = false
      await writeAtomic0600(dir, tokenFile, `${oldToken}\n`)
      const failRes = await readSpilledBlobViaMcpToolBroker({ blobId: 'blob-1', env })
      assert.equal(failRes.ok, false)
      assert.equal(failRes.errorClass, 'REAUTH')
      assert.equal(failRes.reasonCode, 'REAUTH_BROKER_HTTP_401')
      assert.equal(srv.requests.length, 4)
      assertNoPlaintextTokens(JSON.stringify(failRes), [oldToken, goodToken, badToken])
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('P1 #10: initial read immediately rejects symlinks and 0644 token files with zero HTTP traffic', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-tb-init-sec-'))
    const tok = 'octm1.mock_initial_secret_001'
    const targetFile = join(dir, 'target.token')
    const symlinkFile = join(dir, 'symlink.token')
    const widePermFile = join(dir, 'wide.token')
    await writeAtomic0600(dir, targetFile, `${tok}\n`)
    await symlink(targetFile, symlinkFile)
    await writeFile(widePermFile, `${tok}\n`, { mode: 0o644 })
    await chmod(widePermFile, 0o644)

    const srv = await startMockBrokerServer(() => ({
      status: 200,
      body: { ok: true, result: { status: 'ok', output: { text: 'should-never-run' } } },
    }))
    try {
      const linkState = await resolveMcpToolBrokerConfigState({
        OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
        OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: symlinkFile,
      })
      assert.equal(linkState.state, 'misconfigured')
      if (linkState.state === 'misconfigured') {
        assert.equal(linkState.code, 'REAUTH_BROKER_TOKEN_FILE_UNSAFE')
      }

      const linkExec = await executeViaMcpToolBroker({
        toolName: 'oc_bash',
        args: { command: 'echo hi' },
        env: {
          OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
          OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: symlinkFile,
        },
      })
      assert.equal(linkExec?.isError, true)
      assert.equal(linkExec?.ocpErrorClass, 'REAUTH')
      assert.equal(linkExec?.ocpReasonCode, 'REAUTH_BROKER_TOKEN_FILE_UNSAFE')

      const linkSpill = await readSpilledBlobViaMcpToolBroker({
        blobId: 'blob-init-1',
        env: {
          OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
          OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: symlinkFile,
        },
      })
      assert.equal(linkSpill.ok, false)
      assert.equal(linkSpill.errorClass, 'REAUTH')
      assert.equal(linkSpill.reasonCode, 'REAUTH_BROKER_TOKEN_FILE_UNSAFE')

      if (process.platform !== 'win32') {
        const permState = await resolveMcpToolBrokerConfigState({
          OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
          OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: widePermFile,
        })
        assert.equal(permState.state, 'misconfigured')
        if (permState.state === 'misconfigured') {
          assert.equal(permState.code, 'REAUTH_BROKER_TOKEN_FILE_INSECURE')
        }

        const permExec = await executeViaMcpToolBroker({
          toolName: 'oc_bash',
          args: { command: 'echo hi' },
          env: {
            OPENCLAUDE_TOOL_BROKER_URL: srv.baseUrl,
            OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: widePermFile,
          },
        })
        assert.equal(permExec?.isError, true)
        assert.equal(permExec?.ocpErrorClass, 'REAUTH')
        assert.equal(permExec?.ocpReasonCode, 'REAUTH_BROKER_TOKEN_FILE_INSECURE')
      }

      assert.equal(srv.requests.length, 0, 'zero HTTP requests may be sent for symlink or 0644 token files')
    } finally {
      await srv.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('redactBrokerSecrets scrubs octm1/octh1/octk1, Bearer, and broker headers', () => {
    const out = redactBrokerSecrets(
      'header x-openclaude-broker-mcp-token: octm1.secret_a Bearer secret_b octh1.secret_c octk1.secret_d',
      ['octm1.secret_a'],
    )
    assertNoPlaintextTokens(out, ['secret_a', 'secret_b', 'secret_c', 'secret_d'])
    assert.equal(out, 'header x-openclaude-broker-mcp-token: [REDACTED_TOKEN] Bearer [REDACTED_TOKEN] [REDACTED_TOKEN] [REDACTED_TOKEN]')
  })
})
