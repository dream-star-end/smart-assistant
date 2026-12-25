import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const CLI_PATH = join(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/bin/oc-studio.py')

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04])
const MP4_BYTES = Buffer.from('00000018ftypmp42-demo-video')
const PNG_SHA = createHash('sha256').update(PNG_BYTES).digest('hex')
const MP4_SHA = createHash('sha256').update(MP4_BYTES).digest('hex')
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'

interface RunOut {
  code: number | null
  stdout: string
  stderr: string
}

function runCli(args: string[], env: Record<string, string | undefined>): Promise<RunOut> {
  return new Promise((resolveDone, reject) => {
    const merged: NodeJS.ProcessEnv = { ...process.env }
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete merged[k]
      else merged[k] = v
    }
    const child = spawn('python3', [CLI_PATH, ...args], { env: merged })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => {
      stdout += String(c)
    })
    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', reject)
    child.on('close', (code) => resolveDone({ code, stdout, stderr }))
  })
}

describe('oc-studio.py CLI end-to-end against mock /internal/v3/studio/*', () => {
  let tmpDir: string
  let outDir: string
  let samplePngPath: string
  let srv: Server
  let baseUrl: string
  let lastPatchedNodeId = ''
  const recorded: Array<{ method: string; url: string; body?: unknown; contentType?: string }> = []

  before(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'oc-studio-cli-'))
    outDir = join(tmpDir, 'out')
    samplePngPath = join(tmpDir, 'ref.png')
    await writeFile(samplePngPath, PNG_BYTES)

    srv = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const raw = Buffer.concat(chunks)
      const url = req.url ?? '/'
      const method = req.method ?? 'GET'
      const ct = String(req.headers['content-type'] ?? '')
      let parsed: unknown
      if (ct.includes('application/json') && raw.length > 0) {
        parsed = JSON.parse(raw.toString('utf8'))
      }
      recorded.push({ method, url, body: parsed, contentType: ct })

      const send = (status: number, body: unknown) => {
        res.statusCode = status
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body))
      }

      if (req.headers.authorization !== 'Bearer test-token') {
        send(401, { error: { code: 'UNAUTHORIZED', message: 'bad auth' } })
        return
      }
      if (method === 'GET' && url === '/internal/v3/studio/status') {
        send(200, {
          enabled: true,
          providers: { kinds: [{ kind: 'image', state: 'ready', providers: [] }] },
          templates: { builtins: [{ id: 'tpl-1', name: 'Demo' }], mine: [] },
          nodeKinds: [{ kind: 'gen_image' }],
        })
        return
      }
      if (method === 'POST' && url === '/internal/v3/studio/projects') {
        send(201, { project: { id: PROJECT_ID, title: (parsed as { title?: string })?.title ?? 'P', status: 'draft', rev: 1 } })
        return
      }
      if (method === 'POST' && url === `/internal/v3/studio/projects/${PROJECT_ID}/workflow/apply-template`) {
        send(200, { nodes: [{ id: 'n-tpl', kind: 'gen_image', status: 'idle' }], edges: [] })
        return
      }
      if (method === 'POST' && url === `/internal/v3/studio/projects/${PROJECT_ID}/uploads`) {
        send(201, {
          asset: {
            id: '44444444-4444-4444-8444-444444444444',
            name: 'ref.png',
            blobSha: PNG_SHA,
            meta: { mime: ct, bytes: raw.length },
          },
        })
        return
      }
      if (method === 'PATCH' && url === `/internal/v3/studio/projects/${PROJECT_ID}/workflow`) {
        const nodes = ((parsed as { upsertNodes?: Array<{ id: string; kind: string }> })?.upsertNodes ?? [])
        const target = nodes.find((n) => n.kind !== 'source_asset')
        if (target) lastPatchedNodeId = target.id
        send(200, { nodes, edges: (parsed as { upsertEdges?: unknown[] })?.upsertEdges ?? [] })
        return
      }
      if (method === 'POST' && url === `/internal/v3/studio/projects/${PROJECT_ID}/workflow/run`) {
        send(202, { runId: 'run-1', queuedNodeIds: [lastPatchedNodeId] })
        return
      }
      if (method === 'GET' && url.startsWith(`/internal/v3/studio/projects/${PROJECT_ID}`)) {
        send(200, {
          project: { id: PROJECT_ID, title: 'Auto', status: 'done', rev: 2 },
          workflow: {
            nodes: [
              {
                id: lastPatchedNodeId,
                kind: 'gen_image',
                status: 'succeeded',
                activeTakeId: '33333333-3333-4333-8333-333333333333',
                outputData: { blobSha: PNG_SHA, mediaKind: 'image' },
              },
            ],
            edges: [],
          },
          takes: [
            {
              id: '99999999-9999-4999-8999-999999999999',
              ownerKind: 'final',
              status: 'succeeded',
              blobSha: MP4_SHA,
            },
          ],
          assets: [
            {
              id: '88888888-8888-4888-8888-888888888888',
              blobSha: PNG_SHA,
              meta: { status: 'succeeded' },
            },
          ],
        })
        return
      }
      if (method === 'POST' && url === `/internal/v3/studio/projects/${PROJECT_ID}/creative`) {
        send(202, { assetId: '88888888-8888-4888-8888-888888888888' })
        return
      }
      if (method === 'POST' && url === `/internal/v3/studio/projects/${PROJECT_ID}/export`) {
        send(202, { queued: true })
        return
      }
      if (method === 'GET' && url === `/internal/v3/studio/blobs/${PNG_SHA}`) {
        res.statusCode = 200
        res.setHeader('Content-Type', 'image/png')
        res.setHeader('Content-Length', String(PNG_BYTES.length))
        res.setHeader('X-Content-SHA256', PNG_SHA)
        res.end(PNG_BYTES)
        return
      }
      if (method === 'GET' && url === `/internal/v3/studio/blobs/${MP4_SHA}`) {
        res.statusCode = 200
        res.setHeader('Content-Type', 'video/mp4')
        res.setHeader('Content-Length', String(MP4_BYTES.length))
        res.setHeader('X-Content-SHA256', MP4_SHA)
        res.end(MP4_BYTES)
        return
      }
      if (method === 'GET' && url === `/internal/v3/studio/blobs/${'a'.repeat(64)}`) {
        res.statusCode = 200
        res.setHeader('Content-Type', 'image/png')
        res.setHeader('X-Content-SHA256', 'a'.repeat(64))
        res.end(Buffer.from('corrupted-bytes'))
        return
      }
      send(404, { error: { code: 'NOT_FOUND', message: `unexpected ${method} ${url}` } })
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
  })

  after(async () => {
    await new Promise<void>((r) => srv.close(() => r()))
    await rm(tmpDir, { recursive: true, force: true })
  })

  test('fails with structured JSON stderr when missing container auth', async () => {
    const res = await runCli(['status'], {
      OPENCLAUDE_V3_MASTER_BASE_URL: undefined,
      OPENCLAUDE_V3_CONTAINER_TOKEN: undefined,
      HOME: tmpDir,
    })
    assert.equal(res.code, 1)
    const err = JSON.parse(res.stderr.trim()) as { ok: boolean; code: string }
    assert.equal(err.ok, false)
    assert.equal(err.code, 'STUDIO_NOT_IN_CONTAINER')
  })

  test('status, create --template, image --ref --wait --download, video, dialogue, export & checksum guard', async () => {
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'test-token',
      OC_STUDIO_OUT_DIR: outDir,
    }

    const st = await runCli(['status', '--json'], env)
    assert.equal(st.code, 0, st.stderr)
    assert.equal(JSON.parse(st.stdout).enabled, true)

    const created = await runCli(['create', '--title', 'MyFilm', '--template', 'tpl-1', '--json'], env)
    assert.equal(created.code, 0, created.stderr)
    const createdJson = JSON.parse(created.stdout)
    assert.equal(createdJson.project.id, PROJECT_ID)
    assert.equal(createdJson.workflow.nodes[0].id, 'n-tpl')

    // Image shortcut: auto-project + upload ref + DAG patch + run + wait + verified download
    const img = await runCli(
      ['image', 'cyberpunk neon alley', '--ref', samplePngPath, '--wait', '--download', '--json'],
      env,
    )
    assert.equal(img.code, 0, img.stderr)
    const imgJson = JSON.parse(img.stdout)
    assert.equal(imgJson.projectId, PROJECT_ID)
    assert.equal(imgJson.status, 'succeeded')
    assert.equal(imgJson.downloads.length, 1)
    const savedBytes = await readFile(imgJson.downloads[0].path)
    assert.deepEqual(savedBytes, PNG_BYTES)

    // Video shortcut wires image + image_end ports
    recorded.length = 0
    const vid = await runCli(
      [
        'video',
        'camera dolly',
        '--project',
        PROJECT_ID,
        '--image',
        samplePngPath,
        '--end-frame',
        samplePngPath,
        '--duration',
        '6',
        '--json',
      ],
      env,
    )
    assert.equal(vid.code, 0, vid.stderr)
    const patchReq = recorded.find((r) => r.method === 'PATCH' && r.url.endsWith('/workflow'))
    const edges = (patchReq?.body as { upsertEdges: Array<{ targetPort: string }> }).upsertEdges
    assert.deepEqual(edges.map((e) => e.targetPort), ['image', 'image_end'])

    // Dialogue shortcut submits creative request
    const dlg = await runCli(['dialogue', 'A: 你好\nB: 欢迎', '--project', PROJECT_ID, '--wait', '--json'], env)
    assert.equal(dlg.code, 0, dlg.stderr)
    assert.equal(JSON.parse(dlg.stdout).status, 'succeeded')

    // Export --wait --download saves final MP4
    const exp = await runCli(['export', PROJECT_ID, '--resolution', '1080p', '--wait', '--download', '--json'], env)
    assert.equal(exp.code, 0, exp.stderr)
    const expJson = JSON.parse(exp.stdout)
    assert.equal(expJson.downloads.length, 1)
    assert.deepEqual(await readFile(expJson.downloads[0].path), MP4_BYTES)

    // Corrupted blob fails checksum guard
    const badDl = await runCli(['download', 'a'.repeat(64)], env)
    assert.equal(badDl.code, 1)
    assert.equal(JSON.parse(badDl.stderr.trim()).code, 'STUDIO_CHECKSUM_MISMATCH')
  })

  test('OCV5-1599: image --aspect aligns with Studio DAG validator (16:9/9:16/1:1 only)', async () => {
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'test-token',
      OC_STUDIO_OUT_DIR: outDir,
    }

    for (const unsupported of ['4:3', '3:4']) {
      const rejected = await runCli(['image', 'poster', '--aspect', unsupported], env)
      assert.equal(rejected.code, 2, `expected argparse error for --aspect ${unsupported}`)
      assert.match(rejected.stderr, /invalid choice/i)
    }

    recorded.length = 0
    const sq = await runCli(
      ['image', 'square icon', '--project', PROJECT_ID, '--aspect', '1:1', '--json'],
      env,
    )
    assert.equal(sq.code, 0, sq.stderr)
    const patchReq = recorded.find((r) => r.method === 'PATCH' && r.url.endsWith('/workflow'))
    const nodes = (patchReq?.body as { upsertNodes: Array<{ kind: string; config: { aspect?: string } }> })
      .upsertNodes
    assert.equal(nodes.find((n) => n.kind === 'gen_image')?.config.aspect, '1:1')
  })
})
