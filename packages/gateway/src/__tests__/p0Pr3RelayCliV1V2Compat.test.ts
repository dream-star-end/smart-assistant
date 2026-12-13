import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  SYSTEM_HELP_CAPABILITY,
  SYSTEM_HELP_CAPABILITY_V2,
  SYSTEM_HELP_V2_FEATURES,
} from '@openclaude/protocol'
import { z } from 'zod'
import { handleSystemHelpLocal } from '../systemHelpHttp.js'
import {
  makeSystemHelpMasterClient,
  SYSTEM_HELP_LOCAL_PATH,
  SystemHelpRelay,
} from '../systemHelpRelay.js'

const CLI_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../commercial/agent-sandbox/platform-runtime/bin/oc-system.py',
)
const WS_HANDSHAKE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../wsHandshake.ts')

type VersionMode = 'old' | 'new'

interface MasterCall {
  kind: string
  body: Record<string, unknown>
}

interface ProposalRecord {
  id: string
  operationId: string
  state: 'prepared' | 'succeeded' | 'failed' | 'unknown'
  safeCode: string
  updatedAt: number
  result: { summary: string; completion: 'done' | 'accepted'; code?: string } | null
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

const OLD_MASTER_SCHEMAS = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('refresh'), bootstrap: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal('catalog'),
      grant: z.string().min(1),
      after: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('read'),
      grant: z.string().min(1),
      operationId: z.string().min(1),
      args: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('prepare'),
      grant: z.string().min(1),
      operationId: z.string().min(1),
      args: z.unknown().optional(),
      idempotencyKey: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('apply'),
      grant: z.string().min(1),
      operationId: z.string().min(1),
      args: z.unknown().optional(),
      idempotencyKey: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('result'),
      grant: z.string().min(1),
      proposalId: z.string().uuid(),
    })
    .strict(),
])

const OLD_RELAY_COMMAND_SCHEMAS = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('catalog'),
      after: z.string().max(100).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('read'), operationId: z.string().min(1), args: z.unknown().optional() }).strict(),
  z
    .object({
      kind: z.literal('prepare'),
      operationId: z.string().min(1),
      args: z.unknown().optional(),
      idempotencyKey: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('apply'),
      operationId: z.string().min(1),
      args: z.unknown().optional(),
      idempotencyKey: z.string().min(1),
    })
    .strict(),
  z.object({ kind: z.literal('result'), proposalId: z.string().uuid() }).strict(),
])

async function startFakeMaster(
  t: import('node:test').TestContext,
  mode: VersionMode,
  opts: {
    legacyNoCapGrant?: boolean
    overrideNext?: (
      body: Record<string, unknown>,
      res: ServerResponse,
    ) => boolean | Promise<boolean>
  } = {},
) {
  const calls: MasterCall[] = []
  const byId = new Map<string, ProposalRecord>()
  const byKey = new Map<string, ProposalRecord>()
  let writeCount = 0

  const server = createServer(async (req, res) => {
    const body = await readJsonBody(req)
    const kind = String(body.kind ?? '')
    calls.push({ kind, body })

    if (opts.overrideNext && (await opts.overrideNext(body, res))) {
      return
    }

    if (mode === 'old') {
      const parsed = OLD_MASTER_SCHEMAS.safeParse(body)
      if (!parsed.success) {
        sendJson(res, 400, { error: { code: 'INVALID_INPUT', message: 'old master rejected v2 shape' } })
        return
      }
      const input = parsed.data
      if (input.kind === 'refresh') {
        sendJson(res, 200, { token: 'master-v1-grant', expiresAt: Date.now() + 60_000 })
        return
      }
      if (input.kind === 'catalog') {
        sendJson(res, 200, {
          items: [{ id: 'fixture.read', effect: 'read' }, { id: 'fixture.write', effect: 'write' }],
          next: null,
        })
        return
      }
      if (input.kind === 'read') {
        sendJson(res, 200, { mode: 'old-master', ok: true })
        return
      }
      if (input.kind === 'prepare' || input.kind === 'apply') {
        writeCount += 1
        const existing = byKey.get(input.idempotencyKey)
        if (existing) {
          sendJson(res, 200, {
            id: existing.id,
            operationId: existing.operationId,
            state: existing.state,
            executor: 'master',
            result: existing.result,
          })
          return
        }
        const id = randomUUID()
        const state = input.kind === 'prepare' ? 'prepared' : 'succeeded'
        const record: ProposalRecord = {
          id,
          operationId: input.operationId,
          state,
          safeCode: state === 'prepared' ? 'PREPARED' : 'SUCCEEDED',
          updatedAt: Date.now(),
          result: state === 'succeeded' ? { summary: 'v1 ok', completion: 'done' } : null,
        }
        byId.set(id, record)
        byKey.set(input.idempotencyKey, record)
        sendJson(res, 200, {
          id,
          operationId: input.operationId,
          state,
          executor: 'master',
          ...(record.result ? { result: record.result } : {}),
        })
        return
      }
      const found = byId.get(input.proposalId)
      if (!found) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } })
        return
      }
      sendJson(res, 200, {
        id: found.id,
        operationId: found.operationId,
        state: found.state,
        executor: 'master',
        result: found.result,
      })
      return
    }

    // New Master (V2)
    if (kind === 'refresh') {
      // Strictly `{ token, expiresAt }` to stay compatible with Old Relay `.strict()`
      sendJson(res, 200, {
        token: opts.legacyNoCapGrant ? 'legacy-v1-no-cap-grant' : 'master-v2-grant',
        expiresAt: Date.now() + 60_000,
      })
      return
    }
    if (kind === 'capabilities') {
      sendJson(res, 200, {
        protocolVersion: 2,
        capabilities: [SYSTEM_HELP_CAPABILITY, SYSTEM_HELP_CAPABILITY_V2, ...SYSTEM_HELP_V2_FEATURES],
      })
      return
    }
    if (kind === 'catalog') {
      if (body.cursor === 'tampered-cursor') {
        sendJson(res, 400, { error: { code: 'INVALID_INPUT', message: 'invalid cursor' } })
        return
      }
      const wantsV2 = body.clientProtocolVersion === 2 || body.cursor !== undefined
      if (body.cursor === 'cursor-page-2') {
        sendJson(res, 200, {
          items: [{ id: 'v2.only.write', effect: 'write', minProtocolVersion: 2 }],
          next: null,
          nextCursor: null,
        })
        return
      }
      sendJson(res, 200, {
        items: [{ id: 'fixture.read', effect: 'read' }, { id: 'fixture.write', effect: 'write' }],
        next: 'fixture.write',
        ...(wantsV2 ? { nextCursor: 'cursor-page-2' } : {}),
      })
      return
    }
    if (kind === 'read') {
      sendJson(res, 200, { mode: 'new-master', ok: true })
      return
    }
    if (kind === 'prepare' || kind === 'apply') {
      if (body.grant === 'legacy-v1-no-cap-grant') {
        sendJson(res, 403, { error: { code: 'INVALID_CONTEXT', message: 'legacy ticket missing caps' } })
        return
      }
      if (body.operationId === 'v2.only.write' && body.clientProtocolVersion !== 2) {
        sendJson(res, 403, { error: { code: 'CLIENT_UPGRADE_REQUIRED', message: 'upgrade required' } })
        return
      }
      const idempotencyKey = String(body.idempotencyKey ?? '')
      const operationId = String(body.operationId ?? '')
      writeCount += 1
      const existing = byKey.get(idempotencyKey)
      if (existing) {
        sendJson(res, 200, {
          id: existing.id,
          operationId: existing.operationId,
          state: existing.state,
          executor: 'master',
          result: existing.result,
        })
        return
      }
      const id = randomUUID()
      const state = kind === 'prepare' ? 'prepared' : 'succeeded'
      const record: ProposalRecord = {
        id,
        operationId,
        state,
        safeCode: state === 'prepared' ? 'PREPARED' : 'SUCCEEDED',
        updatedAt: Date.now(),
        result: state === 'succeeded' ? { summary: 'v2 ok', completion: 'done' } : null,
      }
      byId.set(id, record)
      byKey.set(idempotencyKey, record)
      sendJson(res, 200, {
        id,
        operationId,
        state,
        executor: 'master',
        ...(record.result ? { result: record.result } : {}),
      })
      return
    }
    if (kind === 'result') {
      const found = byId.get(String(body.proposalId ?? ''))
      if (!found) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } })
        return
      }
      sendJson(res, 200, {
        id: found.id,
        operationId: found.operationId,
        state: found.state,
        executor: 'master',
        result: found.result,
      })
      return
    }
    if (kind === 'lookup-by-key') {
      const found = byKey.get(String(body.idempotencyKey ?? ''))
      if (!found) {
        sendJson(res, 200, { found: false, safeCode: 'NOT_FOUND' })
        return
      }
      sendJson(res, 200, {
        found: true,
        proposalId: found.id,
        state: found.state,
        safeCode: found.safeCode,
        updatedAt: found.updatedAt,
      })
      return
    }
    sendJson(res, 400, { error: { code: 'INVALID_INPUT', message: 'unknown kind' } })
  })

  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
  })
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    writeCount: () => writeCount,
    seedProposal: (key: string, record: ProposalRecord) => {
      byId.set(record.id, record)
      byKey.set(key, record)
    },
  }
}

async function startRelayServer(
  t: import('node:test').TestContext,
  mode: VersionMode,
  masterBaseUrl: string,
) {
  const dir = mkdtempSync(join(tmpdir(), `oc-pr3-compat-relay-${mode}-`))
  const nonce = randomUUID()
  const context = 'synthetic-bootstrap-compat'
  const contextFile = join(dir, 'attempt.json')
  writeFileSync(contextFile, JSON.stringify({ version: 1, context, nonce }), { mode: 0o600 })

  const env = {
    OPENCLAUDE_V3_MASTER_BASE_URL: masterBaseUrl,
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-container-token',
  }

  let relay: SystemHelpRelay | undefined
  let server: ReturnType<typeof createServer>

  if (mode === 'new') {
    const client = makeSystemHelpMasterClient(env)
    assert.ok(client)
    relay = new SystemHelpRelay(client)
    const session = {}
    const endLogical = relay.begin(session, context)
    const endAttempt = relay.openAttempt(session, 'compat-session', () => true)
    const attemptFile = relay.activeAttemptContextFile('compat-session')!
    assert.ok(attemptFile)
    const activeCtx = JSON.parse(readFileSync(attemptFile, 'utf8')) as { nonce: string; context: string }
    server = createServer((req, res) => {
      void handleSystemHelpLocal(req, res, relay)
    })
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')
    t.after(async () => {
      endAttempt()
      endLogical()
      server.closeAllConnections()
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    })
    return {
      port: addr.port,
      contextFile: attemptFile,
      nonce: activeCtx.nonce,
      context: activeCtx.context,
    }
  }

  // Old Relay simulation: strict V1 command schema, strict `{ token, expiresAt }` refresh schema,
  // and drops non-2xx Master response bodies into generic 503 UPSTREAM_REJECTED.
  let cachedGrant: string | undefined
  const masterEndpoint = new URL('/internal/v3/system-actions', masterBaseUrl).toString()
  const postToMaster = async (payload: unknown) => {
    const response = await fetch(masterEndpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.OPENCLAUDE_V3_CONTAINER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('UPSTREAM_REJECTED')
    }
    return (await response.json()) as unknown
  }

  server = createServer(async (req, res) => {
    const raw = await readJsonBody(req)
    if (raw.nonce !== nonce || raw.context !== context) {
      sendJson(res, 403, { error: { code: 'INVALID_CONTEXT', message: 'bad context' } })
      return
    }
    const parsed = OLD_RELAY_COMMAND_SCHEMAS.safeParse(raw.command)
    if (!parsed.success) {
      sendJson(res, 400, { error: { code: 'INVALID_INPUT', message: 'old relay rejected v2 command' } })
      return
    }
    try {
      if (!cachedGrant) {
        const refreshed = await postToMaster({ kind: 'refresh', bootstrap: context })
        const checked = z.object({ token: z.string().min(1), expiresAt: z.number().int() }).strict().safeParse(refreshed)
        if (!checked.success) {
          sendJson(res, 403, { error: { code: 'INVALID_CONTEXT', message: 'strict refresh mismatch' } })
          return
        }
        cachedGrant = checked.data.token
      }
      const out = await postToMaster({ ...parsed.data, grant: cachedGrant })
      sendJson(res, 200, out)
    } catch {
      sendJson(res, 503, { error: { code: 'UPSTREAM_REJECTED', message: '系统帮助未完成。' } })
    }
  })

  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
  })
  return { port: addr.port, contextFile, nonce, context }
}

async function runNewCli(
  port: number,
  contextFile: string,
  args: string[],
  homeDir = mkdtempSync(join(tmpdir(), 'oc-pr3-cli-home-')),
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolveRun, reject) => {
    const child = spawn('python3', [CLI_PATH, ...args], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: homeDir,
        OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE: contextFile,
        OPENCLAUDE_GATEWAY_PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', status => resolveRun({ status, stdout, stderr }))
  })
}

async function runOldCli(
  port: number,
  nonce: string,
  context: string,
  command: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return await new Promise((resolveReq, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: SYSTEM_HELP_LOCAL_PATH,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 500,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          })
        })
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify({ nonce, context, command }))
  })
}

test('wsHandshake advertises both v1 and v2 system-help capabilities', () => {
  assert.equal(SYSTEM_HELP_CAPABILITY, 'system-help-relay-v1')
  assert.equal(SYSTEM_HELP_CAPABILITY_V2, 'system-help-relay-v2')
  assert.deepEqual([...SYSTEM_HELP_V2_FEATURES], ['lookup-by-key', 'cursor-hmac-v2', 'structured-errors-v2'])
  const src = readFileSync(WS_HANDSHAKE_PATH, 'utf8')
  assert.match(src, /attestFrame\.capabilities\.push\(SYSTEM_HELP_CAPABILITY,\s*SYSTEM_HELP_CAPABILITY_V2\)/)
})

test('full 8-combination (Old/New CLI) x (Old/New Relay) x (Old/New Master) matrix + zero write-then-downgrade-retry', async t => {
  const combinations: ReadonlyArray<{ cli: VersionMode; relay: VersionMode; master: VersionMode }> = [
    { cli: 'old', relay: 'old', master: 'old' },
    { cli: 'old', relay: 'old', master: 'new' },
    { cli: 'old', relay: 'new', master: 'old' },
    { cli: 'old', relay: 'new', master: 'new' },
    { cli: 'new', relay: 'old', master: 'old' },
    { cli: 'new', relay: 'old', master: 'new' },
    { cli: 'new', relay: 'new', master: 'old' },
    { cli: 'new', relay: 'new', master: 'new' },
  ]

  for (const combo of combinations) {
    const label = `${combo.cli}-cli + ${combo.relay}-relay + ${combo.master}-master`
    const master = await startFakeMaster(t, combo.master)
    const relay = await startRelayServer(t, combo.relay, master.baseUrl)
    const reqKey = `matrix-${combo.cli}-${combo.relay}-${combo.master}-${randomUUID()}`

    if (combo.cli === 'old') {
      const cat = await runOldCli(relay.port, relay.nonce, relay.context, { kind: 'catalog' })
      assert.equal(cat.status, 200, `${label}: catalog`)
      const rd = await runOldCli(relay.port, relay.nonce, relay.context, {
        kind: 'read',
        operationId: 'fixture.read',
        args: {},
      })
      assert.equal(rd.status, 200, `${label}: read`)
      const prep = await runOldCli(relay.port, relay.nonce, relay.context, {
        kind: 'prepare',
        operationId: 'fixture.write',
        args: {},
        idempotencyKey: reqKey,
      })
      assert.equal(prep.status, 200, `${label}: prepare`)
      assert.equal(prep.body.state, 'prepared')
      assert.equal(master.writeCount(), 1, `${label}: exactly one write call`)
      const resLookup = await runOldCli(relay.port, relay.nonce, relay.context, {
        kind: 'result',
        proposalId: String(prep.body.id),
      })
      assert.equal(resLookup.status, 200, `${label}: result`)
      assert.equal(resLookup.body.state, 'prepared')

      if (combo.master === 'new' && combo.relay === 'new') {
        const blockedV2 = await runOldCli(relay.port, relay.nonce, relay.context, {
          kind: 'prepare',
          operationId: 'v2.only.write',
          args: {},
          idempotencyKey: `v2-${randomUUID()}`,
        })
        assert.equal(blockedV2.status, 403)
        assert.equal((blockedV2.body.error as { code: string }).code, 'CLIENT_UPGRADE_REQUIRED')
      }
      continue
    }

    // New CLI
    const cat = await runNewCli(relay.port, relay.contextFile, ['catalog'])
    assert.equal(cat.status, 0, `${label}: catalog stderr=${cat.stderr}`)
    assert.ok(Array.isArray((JSON.parse(cat.stdout) as { items: unknown[] }).items))

    const rd = await runNewCli(relay.port, relay.contextFile, ['read', 'fixture.read', '--args', '{}'])
    assert.equal(rd.status, 0, `${label}: read stderr=${rd.stderr}`)

    const prep = await runNewCli(relay.port, relay.contextFile, [
      'prepare',
      'fixture.write',
      '--args',
      '{}',
      '--request-id',
      reqKey,
    ])
    assert.equal(prep.status, 0, `${label}: prepare stderr=${prep.stderr}`)
    const prepJson = JSON.parse(prep.stdout) as {
      proposal: { id: string; state: string }
      reference: { proposalId: string }
    }
    assert.equal(prepJson.proposal.state, 'prepared')
    assert.equal(master.writeCount(), 1, `${label}: zero write-then-downgrade-retry`)

    // Verify read-only capabilities handshake always ran BEFORE the write when Relay+Master support it,
    // and that Old Master never received a write with `clientProtocolVersion`.
    const prepareCalls = master.calls.filter(c => c.kind === 'prepare')
    assert.equal(prepareCalls.length, 1, `${label}: single prepare sent to master`)
    if (combo.master === 'old') {
      assert.equal('clientProtocolVersion' in prepareCalls[0]!.body, false, `${label}: pure V1 JSON sent to old master`)
    }
    if (combo.relay === 'new') {
      const capIndex = master.calls.findIndex(c => c.kind === 'capabilities')
      const prepIndex = master.calls.findIndex(c => c.kind === 'prepare')
      assert.ok(capIndex >= 0 && capIndex < prepIndex, `${label}: read-only capabilities probe preceded prepare`)
    }

    const resById = await runNewCli(relay.port, relay.contextFile, ['result', prepJson.proposal.id])
    assert.equal(resById.status, 0, `${label}: result <uuid>`)

    if (combo.relay === 'new' && combo.master === 'new') {
      const v2Write = await runNewCli(relay.port, relay.contextFile, [
        'apply',
        'v2.only.write',
        '--args',
        '{}',
        '--request-id',
        `v2-apply-${randomUUID()}`,
      ])
      assert.equal(v2Write.status, 0, `${label}: v2.only.write succeeds`)
      assert.equal((JSON.parse(v2Write.stdout) as { action: { state: string } }).action.state, 'succeeded')

      // Cached capabilities inside same logical turn -> no repeated capabilities RPC
      const capCalls = master.calls.filter(c => c.kind === 'capabilities')
      assert.equal(capCalls.length, 1, `${label}: capabilities cached per logical turn`)

      const lookup = await runNewCli(relay.port, relay.contextFile, ['result', '--request-id', reqKey])
      assert.equal(lookup.status, 0, `${label}: result --request-id`)
      const lookupJson = JSON.parse(lookup.stdout) as { found: boolean; proposalId: string; state: string }
      assert.equal(lookupJson.found, true)
      assert.equal(lookupJson.proposalId, prepJson.proposal.id)
      assert.equal(lookupJson.state, 'prepared')

      const cursorPage = await runNewCli(relay.port, relay.contextFile, ['catalog', '--cursor', 'cursor-page-2'])
      assert.equal(cursorPage.status, 0, `${label}: catalog --cursor`)
      const pageJson = JSON.parse(cursorPage.stdout) as { items: Array<{ id: string }>; nextCursor: string | null }
      assert.equal(pageJson.items[0]?.id, 'v2.only.write')
      assert.equal(pageJson.nextCursor, null)
    } else {
      // Old Relay or Old Master cannot serve lookup-by-key -> CLI classifies as submission_uncertain (never claims not executed)
      const lookup = await runNewCli(relay.port, relay.contextFile, ['result', '--request-id', reqKey])
      assert.equal(lookup.status, 1)
      const err = JSON.parse(lookup.stderr) as { error: { code: string; category: string; message: string } }
      assert.equal(err.error.category, 'submission_uncertain')
      assert.ok(err.error.message.includes('不等于未执行') && err.error.message.includes('严禁盲目重试'))
      if (combo.relay === 'new' && combo.master === 'old') {
        assert.equal(err.error.code, 'UPSTREAM_V2_UNSUPPORTED')
        const cursorErr = await runNewCli(relay.port, relay.contextFile, ['catalog', '--cursor', 'cursor-page-2'])
        assert.equal(cursorErr.status, 1)
        assert.equal((JSON.parse(cursorErr.stderr) as { error: { code: string } }).error.code, 'UPSTREAM_V2_UNSUPPORTED')
      }
    }
  }
})

test('legacy v1 grant without admission snapshot allows read/catalog/capabilities and fails closed 403 INVALID_CONTEXT on writes', async t => {
  const master = await startFakeMaster(t, 'new', { legacyNoCapGrant: true })
  const relay = await startRelayServer(t, 'new', master.baseUrl)

  const cat = await runNewCli(relay.port, relay.contextFile, ['catalog'])
  assert.equal(cat.status, 0)
  const rd = await runNewCli(relay.port, relay.contextFile, ['read', 'fixture.read', '--args', '{}'])
  assert.equal(rd.status, 0)

  const prep = await runNewCli(relay.port, relay.contextFile, [
    'prepare',
    'fixture.write',
    '--args',
    '{}',
    '--request-id',
    `legacy-ticket-${randomUUID()}`,
  ])
  assert.equal(prep.status, 1)
  const err = JSON.parse(prep.stderr) as { error: { code: string; category: string } }
  assert.equal(err.error.code, 'INVALID_CONTEXT')
  assert.equal(err.error.category, 'known_refusal')
  assert.equal(master.writeCount(), 0)
})

test('dual-layer error passthrough preserves safe HTTP statuses/codes and never leaks SQL, stacks, or internal URLs', async t => {
  let scenario:
    | 'NONE'
    | 'CONFIRMATION_REQUIRED'
    | 'CONFLICT'
    | 'CLIENT_UPGRADE_REQUIRED'
    | 'OVERSIZED_BODY'
    | 'UNKNOWN_HTTP_200'
    | 'FAILED_HTTP_200'
    | 'READ_503'
    | 'WRITE_503' = 'CONFIRMATION_REQUIRED'

  const master = await startFakeMaster(t, 'new', {
    overrideNext: (body, res) => {
      if (scenario === 'NONE' || body.kind === 'refresh' || body.kind === 'capabilities') return false
      if (scenario === 'CONFIRMATION_REQUIRED') {
        sendJson(res, 403, {
          error: {
            code: 'CONFIRMATION_REQUIRED',
            message: 'SELECT * FROM users WHERE id=1; at /app/secret.ts:42 http://10.8.0.9:8080/internal rm -rf /tmp/x',
          },
        })
        return true
      }
      if (scenario === 'CONFLICT') {
        sendJson(res, 409, {
          error: { code: 'CONFLICT', message: 'PG stack: duplicate key at http://internal.invalid/db' },
        })
        return true
      }
      if (scenario === 'CLIENT_UPGRADE_REQUIRED') {
        sendJson(res, 403, {
          error: { code: 'CLIENT_UPGRADE_REQUIRED', message: 'SQL leak SELECT password_hash' },
        })
        return true
      }
      if (scenario === 'OVERSIZED_BODY') {
        res.statusCode = 409
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: { code: 'CONFLICT', message: 'x'.repeat(20 * 1024) } }))
        return true
      }
      if (scenario === 'UNKNOWN_HTTP_200') {
        sendJson(res, 200, {
          id: randomUUID(),
          operationId: 'fixture.low',
          state: 'unknown',
          executor: 'master',
          result: { summary: '执行结果待核对', completion: 'accepted', code: 'RECONCILIATION_REQUIRED' },
        })
        return true
      }
      if (scenario === 'FAILED_HTTP_200') {
        sendJson(res, 200, {
          id: randomUUID(),
          operationId: 'fixture.low',
          state: 'failed',
          executor: 'master',
          result: { summary: '状态冲突', completion: 'done', code: 'CONFLICT' },
        })
        return true
      }
      if (scenario === 'READ_503' || scenario === 'WRITE_503') {
        sendJson(res, 503, { error: { code: 'UNAVAILABLE', message: 'http://127.0.0.1:5432 down' } })
        return true
      }
      return false
    },
  })
  const relay = await startRelayServer(t, 'new', master.baseUrl)

  const checkDirectLocalHttp = async (command: Record<string, unknown>) =>
    await runOldCli(relay.port, relay.nonce, relay.context, command)

  // 1) 403 CONFIRMATION_REQUIRED -> preserved via Relay + Local HTTP + oc-system.py (zero SQL/URL/stack leak)
  scenario = 'CONFIRMATION_REQUIRED'
  const httpConf = await checkDirectLocalHttp({
    kind: 'apply',
    operationId: 'fixture.write',
    args: {},
    idempotencyKey: 'err-conf-1',
  })
  assert.equal(httpConf.status, 403)
  assert.equal((httpConf.body.error as { code: string }).code, 'CONFIRMATION_REQUIRED')
  const confText = JSON.stringify(httpConf.body)
  for (const leak of ['SELECT * FROM', '/app/secret.ts', '10.8.0.9', 'rm -rf']) {
    assert.equal(confText.includes(leak), false, `must not leak ${leak}`)
  }

  const cliConf = await runNewCli(relay.port, relay.contextFile, [
    'apply',
    'fixture.write',
    '--args',
    '{}',
    '--request-id',
    'err-conf-2',
  ])
  assert.equal(cliConf.status, 1)
  const cliConfErr = JSON.parse(cliConf.stderr) as { error: { code: string; category: string; message: string } }
  assert.equal(cliConfErr.error.code, 'CONFIRMATION_REQUIRED')
  assert.equal(cliConfErr.error.category, 'known_refusal')
  assert.equal(cliConf.stderr.includes('SELECT * FROM'), false)

  // 2) 409 CONFLICT -> preserved (not flattened to 503)
  scenario = 'CONFLICT'
  const httpConflict = await checkDirectLocalHttp({
    kind: 'prepare',
    operationId: 'fixture.write',
    args: {},
    idempotencyKey: 'err-conflict-1',
  })
  assert.equal(httpConflict.status, 409)
  assert.equal((httpConflict.body.error as { code: string }).code, 'CONFLICT')
  assert.equal(JSON.stringify(httpConflict.body).includes('internal.invalid'), false)

  const cliConflict = await runNewCli(relay.port, relay.contextFile, [
    'prepare',
    'fixture.write',
    '--args',
    '{}',
    '--request-id',
    'err-conflict-2',
  ])
  assert.equal(cliConflict.status, 1)
  const cliConflictErr = JSON.parse(cliConflict.stderr) as { error: { code: string; category: string } }
  assert.equal(cliConflictErr.error.code, 'CONFLICT')
  assert.equal(cliConflictErr.error.category, 'known_refusal')

  // 3) 403 CLIENT_UPGRADE_REQUIRED -> preserved
  scenario = 'CLIENT_UPGRADE_REQUIRED'
  const httpUpgrade = await checkDirectLocalHttp({
    kind: 'prepare',
    operationId: 'v2.only.write',
    args: {},
    idempotencyKey: 'err-upgrade-1',
  })
  assert.equal(httpUpgrade.status, 403)
  assert.equal((httpUpgrade.body.error as { code: string }).code, 'CLIENT_UPGRADE_REQUIRED')
  assert.equal(JSON.stringify(httpUpgrade.body).includes('password_hash'), false)

  // 4) Oversized (>16 KiB) upstream error body is safely bounded and falls back cleanly
  scenario = 'OVERSIZED_BODY'
  const httpOversized = await checkDirectLocalHttp({
    kind: 'read',
    operationId: 'fixture.read',
    args: {},
  })
  assert.equal(httpOversized.status, 503)
  assert.equal((httpOversized.body.error as { code: string }).code, 'UPSTREAM_REJECTED')

  // 5) HTTP 200 state: 'unknown' -> stdout outcome='submission_uncertain', reconciliationRequired=true, never claims "未执行"
  scenario = 'UNKNOWN_HTTP_200'
  const cliUnknown = await runNewCli(relay.port, relay.contextFile, [
    'apply',
    'fixture.low',
    '--args',
    '{}',
    '--request-id',
    'req-unknown-200',
  ])
  assert.equal(cliUnknown.status, 0)
  const unknownOut = JSON.parse(cliUnknown.stdout) as {
    outcome: string
    reconciliationRequired: boolean
    message: string
    action: { state: string }
    reference: { proposalId: string }
  }
  assert.equal(unknownOut.outcome, 'submission_uncertain')
  assert.equal(unknownOut.reconciliationRequired, true)
  assert.equal(unknownOut.action.state, 'unknown')
  assert.ok(unknownOut.reference.proposalId)
  assert.ok(unknownOut.message.includes('严禁盲目重试或宣称未执行'))

  // 6) HTTP 200 state: 'failed' -> stdout outcome='known_failed', safeCode='CONFLICT'
  scenario = 'FAILED_HTTP_200'
  const cliFailed = await runNewCli(relay.port, relay.contextFile, [
    'apply',
    'fixture.low',
    '--args',
    '{}',
    '--request-id',
    'req-failed-200',
  ])
  assert.equal(cliFailed.status, 0)
  const failedOut = JSON.parse(cliFailed.stdout) as { outcome: string; safeCode: string }
  assert.equal(failedOut.outcome, 'known_failed')
  assert.equal(failedOut.safeCode, 'CONFLICT')

  // 6b) HTTP 200 result <uuid> with state: 'unknown' / 'failed' & lookup-by-key { found: false }
  scenario = 'NONE'
  const resUnknownUuid = randomUUID()
  master.seedProposal('req-res-200-unknown', {
    id: resUnknownUuid,
    operationId: 'fixture.low',
    state: 'unknown',
    safeCode: 'RECONCILIATION_REQUIRED',
    updatedAt: Date.now(),
    result: { summary: '执行结果待核对', completion: 'accepted', code: 'RECONCILIATION_REQUIRED' },
  })
  const cliResUnknown = await runNewCli(relay.port, relay.contextFile, ['result', resUnknownUuid])
  assert.equal(cliResUnknown.status, 0)
  const cliResUnknownOut = JSON.parse(cliResUnknown.stdout) as {
    outcome: string
    reconciliationRequired: boolean
    message: string
  }
  assert.equal(cliResUnknownOut.outcome, 'submission_uncertain')
  assert.equal(cliResUnknownOut.reconciliationRequired, true)
  assert.ok(cliResUnknownOut.message.includes('严禁盲目重试或宣称未执行'))

  const resFailedUuid = randomUUID()
  master.seedProposal('req-res-200-failed', {
    id: resFailedUuid,
    operationId: 'fixture.low',
    state: 'failed',
    safeCode: 'CONFLICT',
    updatedAt: Date.now(),
    result: { summary: '状态变化', completion: 'done', code: 'CONFLICT' },
  })
  const cliResFailed = await runNewCli(relay.port, relay.contextFile, ['result', resFailedUuid])
  assert.equal(cliResFailed.status, 0)
  const cliResFailedOut = JSON.parse(cliResFailed.stdout) as { outcome: string; safeCode: string }
  assert.equal(cliResFailedOut.outcome, 'known_failed')
  assert.equal(cliResFailedOut.safeCode, 'CONFLICT')

  const cliMissingKey = await runNewCli(relay.port, relay.contextFile, [
    'result',
    '--request-id',
    'missing-key-never-created',
  ])
  assert.equal(cliMissingKey.status, 0)
  const missingKeyOut = JSON.parse(cliMissingKey.stdout) as { found: boolean; safeCode: string }
  assert.equal(missingKeyOut.found, false)
  assert.equal(missingKeyOut.safeCode, 'NOT_FOUND')

  // 7) Three-state distinction: pure read 503 -> read_timeout; write 503 -> submission_uncertain (never claims not executed!)
  scenario = 'READ_503'
  const cliReadErr = await runNewCli(relay.port, relay.contextFile, ['read', 'fixture.read', '--args', '{}'])
  assert.equal(cliReadErr.status, 1)
  const readErr = JSON.parse(cliReadErr.stderr) as { error: { category: string; message: string } }
  assert.equal(readErr.error.category, 'read_timeout')
  assert.equal(cliReadErr.stderr.includes('5432'), false)

  scenario = 'WRITE_503'
  const cliWriteErr = await runNewCli(relay.port, relay.contextFile, [
    'prepare',
    'fixture.write',
    '--args',
    '{}',
    '--request-id',
    'req-write-503',
  ])
  assert.equal(cliWriteErr.status, 1)
  const writeErr = JSON.parse(cliWriteErr.stderr) as { error: { category: string; message: string } }
  assert.equal(writeErr.error.category, 'submission_uncertain')
  assert.match(writeErr.error.message, /result --request-id req-write-503/)
  assert.ok(writeErr.error.message.includes('不等于未执行') && writeErr.error.message.includes('严禁盲目重试'))
})
