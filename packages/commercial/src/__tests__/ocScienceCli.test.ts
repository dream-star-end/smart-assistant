import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../../agent-sandbox/platform-runtime/bin/oc-science.py', import.meta.url))
const token = randomUUID()
const id = randomUUID()
const sessionKey = 'agent:main:webchat:dm:test-science'
const csv = '时间,幅值\n0,3.25\n1,5.5\n'
const script = 'error("must not execute in CLI")'
const received: { op: string; auth: string | undefined; body: unknown }[] = []
let cwd: string
let endpoint: string
let scenario = 'completed'
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString())
  const op = req.url?.replace(/^\/v3\/research\/compute\//, '') ?? ''
  received.push({ op, auth: req.headers.authorization, body })
  const job = {
    id, status: op === 'submit' ? 'queued' : op === 'cancel' ? 'cancelled' : scenario,
    position: 2, resultCsv: csv, spec: { title: '实验', engine: 'python', script, inputCsv: csv },
  }
  if (op.startsWith('/redirect/')) res.writeHead(302, { location: '/forbidden' }).end()
  else if (op.startsWith('/denied/')) res.writeHead(403).end(JSON.stringify({ error: 'DENIED', message: token }))
  else if (req.method !== 'POST') res.writeHead(405).end()
  else res.writeHead(200).end(JSON.stringify(op === 'list' ? { jobs: [job] } : { job }))
})

function run(args: string[], extra: Record<string, string> = {}) {
  return new Promise<{code: number | null; out: string; err: string}>((resolve, reject) => {
    const child = spawn('python3', ['-I', '-B', cli, ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        OPENCLAUDE_HOME: cwd,
        OPENCLAUDE_V3_MASTER_BASE_URL: endpoint,
        OPENCLAUDE_V3_CONTAINER_TOKEN: token,
        OC_SESSION_KEY: sessionKey,
        ...extra,
      },
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (data) => { out += String(data) })
    child.stderr.on('data', (data) => { err += String(data) })
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, out, err }))
  })
}

describe('oc-science container client', () => {
  before(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'oc-science-'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    await writeFile(join(cwd, 'example.m'), script)
    await writeFile(join(cwd, 'values.csv'), csv)
    await writeFile(join(cwd, 'params.json'), '{"scale":2}')
    await writeFile(join(cwd, 'container-auth.json'), JSON.stringify({ masterBaseUrl: endpoint, containerToken: token }))
  })
  after(async () => {
    server.close()
    await rm(cwd, { recursive: true, force: true })
  })

  const command = ['submit', '--engine', 'octave', '--script', 'example.m']

  test('submits source and inputs once, pins origin and idempotency, suppresses raw data in summary', async () => {
    const requestId = randomUUID()
    const n = received.length
    const reply = await run([...command, '--request-id', requestId, '--input', 'values.csv',
      '--params', 'params.json', '--parent-id', id])
    assert.equal(reply.code, 0, reply.err)
    assert.equal(received.length, n + 1)
    assert.deepEqual(received[n], {
      op: 'submit', auth: 'Bearer ' + token,
      body: { requestId, sessionKey, parentId: id, spec: { title: 'example', engine: 'octave', script,
        inputCsv: csv, params: { scale: 2 } } },
    })
    assert.equal(JSON.parse(reply.out).requestId, requestId)
    assert.equal(JSON.parse(reply.out).job.position, 2)
    assert.doesNotMatch(reply.out, /inputCsv|resultCsv|script|3\.25/)
  })

  test('uses paired identity file in scrubbed shells; supports explicit silent admission', async () => {
    const reply = await run(['submit', '--engine', 'python', '--script', 'example.m', '--no-notify'], {
      OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:1',
      OPENCLAUDE_V3_CONTAINER_TOKEN: '',
    })
    assert.equal(reply.code, 0, reply.err)
    const requestId = JSON.parse(reply.out).requestId
    assert.match(requestId, /^[0-9a-f-]{36}$/)
    assert.deepEqual(received.at(-1), {
      op: 'submit', auth: 'Bearer ' + token,
      body: { requestId, spec: { title: 'example', engine: 'python', script, params: {} } },
    })
  })

  test('list, status, cancel each send one RPC and never dump scripts or tables', async () => {
    for (const op of ['list', 'status', 'cancel']) {
      const reply = await run(op === 'list' ? [op] : [op, id])
      assert.equal(reply.code, 0, reply.err)
      assert.doesNotMatch(reply.out, /inputCsv|resultCsv|script|3\.25/)
      assert.deepEqual(received.at(-1), { op, auth: 'Bearer ' + token, body: op === 'list' ? {} : { id } })
    }
  })

  test('result writes a private exact CSV only on completion and never overwrites an existing path', async () => {
    const args = ['result', id, '--out', 'result.csv']
    scenario = 'running'
    try {
      assert.equal((await run(args)).code, 1)
      await assert.rejects(stat(join(cwd, 'result.csv')), { code: 'ENOENT' })
    } finally { scenario = 'completed' }
    const reply = await run(args)
    assert.equal(reply.code, 0, reply.err)
    const { path } = JSON.parse(reply.out)
    assert.equal(await readFile(path, 'utf8'), csv)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await run(args)).code, 1)
  })

  test('invalid params, MATLAB, excessive scripts and invalid ids never reach the server', async () => {
    await writeFile(join(cwd, 'bad.json'), '{"test":false}')
    await writeFile(join(cwd, 'huge.py'), 'a'.repeat(65537))
    const n = received.length
    for (const args of [[...command, '--params', 'bad.json'], ['submit', '--engine', 'matlab', '--script', 'example.m'],
      ['submit', '--engine', 'python', '--script', 'huge.py'], ['status', 'invalid']]) {
      assert.notEqual((await run(args)).code, 0)
    }
    assert.equal(received.length, n)
  })

  test('never follows master redirects and redacts the bearer in structured errors', async () => {
    const n = received.length
    for (const op of ['redirect', 'denied']) {
      const reply = await run(['status', id], { OPENCLAUDE_V3_MASTER_BASE_URL: endpoint + '/' + op })
      assert.equal(reply.code, 1)
      assert.ok(!reply.err.includes(token))
      assert.match(reply.err, op === 'redirect' ? /HTTP 302/ : /DENIED/)
    }
    assert.equal(received.length, n + 2)
  })
})
