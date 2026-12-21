import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const leaseScript = fileURLToPath(new URL('../../../../scripts/oc-lease.sh', import.meta.url))

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as { port: number }).port
}

test('oc-lease falls back to the host bridge without touching a local DB', async () => {
  const calls: Array<{ path: string; auth: string; body: unknown }> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      calls.push({
        path: req.url ?? '',
        auth: String(req.headers.authorization ?? ''),
        body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
      })
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({ ok: true, leaseId: 'ls-remote-123', lane: 'fast', output: 'registered' }),
      )
    })
  })
  const port = await listen(server)
  const temp = await mkdtemp(join(tmpdir(), 'oc-lease-remote-'))
  const missingDb = join(temp, 'missing.db')
  const env = {
    ...process.env,
    OC_V5_LEASE_DB: missingDb,
    OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${port}`,
    OPENCLAUDE_V3_CONTAINER_TOKEN: `oc-v3.9.${'c'.repeat(64)}`,
    OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:dm:remote-test',
  }
  try {
    const result = await execFileAsync(
      'bash',
      [
        leaseScript,
        'register',
        '--resource',
        'deploy:selfhost',
        '--mode',
        'ride',
        '--pr',
        '2005',
        '--lane',
        'fast',
        '--callback',
        'auto',
        '--callback-session',
        env.OPENCLAUDE_SESSION_KEY,
      ],
      { env },
    )
    assert.match(result.stdout, /ls-remote-123/)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.path, '/v3/release/ride')
    assert.equal(calls[0]?.auth, `Bearer ${env.OPENCLAUDE_V3_CONTAINER_TOKEN}`)
    assert.deepEqual(calls[0]?.body, {
      resource: 'deploy:selfhost',
      mode: 'ride',
      pr: 2005,
      lane: 'fast',
      callback: 'auto',
      callbackSession: 'agent:main:webchat:dm:remote-test',
    })
  } finally {
    server.close()
    await rm(temp, { recursive: true, force: true })
  }
})

test('oc-lease remote status refuses an unscoped enumeration', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'oc-lease-remote-'))
  try {
    await assert.rejects(
      execFileAsync('bash', [leaseScript, 'status'], {
        env: {
          ...process.env,
          OC_V5_LEASE_DB: join(temp, 'missing.db'),
          OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:1',
          OPENCLAUDE_V3_CONTAINER_TOKEN: 'token',
        },
      }),
      (error: unknown) => (error as { code?: number }).code === 2,
    )
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
