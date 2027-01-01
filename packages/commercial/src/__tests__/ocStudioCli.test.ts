import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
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
const REAL_MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypmp42', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from('mp42isom', 'ascii'),
])
const PNG_SHA = createHash('sha256').update(PNG_BYTES).digest('hex')
const MP4_SHA = createHash('sha256').update(MP4_BYTES).digest('hex')
const REAL_MP4_SHA = createHash('sha256').update(REAL_MP4_BYTES).digest('hex')
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const REVIEW_PROJECT = '12121212-1212-4212-8212-121212121212'
const REVIEW_NODE = '23232323-2323-4323-8323-232323232323'
const REVIEW_TAKE = '34343434-3434-4434-8434-343434343434'
const REVIEW_ASSET = '45454545-4545-4545-8545-454545454545'
const WAV_BYTES = Buffer.from('RIFF0000WAVEfmt ')
const WEBM_BYTES = Buffer.from('1a45dfa39f4286810142f781014282847765626d', 'hex')
const WAV_SHA = createHash('sha256').update(WAV_BYTES).digest('hex')
const WEBM_SHA = createHash('sha256').update(WEBM_BYTES).digest('hex')

interface RunOut {
  code: number | null
  stdout: string
  stderr: string
}

function runCli(args: string[], env: Record<string, string | undefined>, cwd?: string): Promise<RunOut> {
  return new Promise((resolveDone, reject) => {
    const merged: NodeJS.ProcessEnv = { ...process.env }
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete merged[k]
      else merged[k] = v
    }
    const child = spawn('python3', [CLI_PATH, ...args], { env: merged, cwd })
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
  let reviewView: Record<string, unknown>
  const reviewFiles = new Map<string, [string, Buffer]>([
    [REAL_MP4_SHA, ['video/mp4', REAL_MP4_BYTES]],
    [WEBM_SHA, ['video/webm', WEBM_BYTES]],
    [WAV_SHA, ['audio/wav', WAV_BYTES]],
    [MP4_SHA, ['video/mp4', MP4_BYTES]], // metadata matches, bytes do not
    ['b'.repeat(64), ['video/mp4', REAL_MP4_BYTES]], // wrong digest
  ])
  let currentTimeline: Record<string, unknown> = {
    clips: [{ id: 'clip-1', label: 'Intro', inSec: 0, outSec: 4, durationSec: 4 }],
    audioTracks: [{ id: 'aud-1', kind: 'music', label: 'BGM', startSec: 0, durationSec: 4, gain: 0.8 }],
    resolution: '1080p',
    subtitles: 'burn',
  }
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
      if (method === 'GET' && url === `/internal/v3/studio/projects/${REVIEW_PROJECT}`) {
        send(200, reviewView)
        return
      }
      if (method === 'GET' && url.startsWith('/internal/v3/studio/blobs/')) {
        const sha = url.split('/').at(-1)!
        const file = reviewFiles.get(sha)
        if (file) {
          res.setHeader('Content-Type', file[0])
          res.setHeader('X-Content-SHA256', sha)
          res.end(file[1])
          return
        }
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
      if (method === 'GET' && url.startsWith('/internal/v3/studio/voices')) {
        send(200, {
          mode: 'semantic',
          total: 2,
          channels: {
            minimax: { ready: true, count: 327 },
            gemini: { ready: true, count: 30 },
            openai: { ready: true, count: 13 },
            edge: { ready: false, count: 3 },
          },
          voices: [
            {
              id: 'Chinese (Mandarin)_Radio_Host',
              name: '电台男主播',
              channel: 'minimax',
              source: 'system',
              description: ['沉稳磁性男主播声线'],
              ready: true,
              score: 0.912,
            },
            {
              id: 'Charon',
              name: 'Charon · 沉稳播报男声',
              channel: 'gemini',
              source: 'builtin',
              description: ['沉稳理性男声'],
              ready: true,
              score: 0.875,
            },
          ],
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
        const uploadedSha = createHash('sha256').update(raw).digest('hex')
        const rawFname = String(req.headers['x-filename'] ?? '')
        send(201, {
          asset: {
            id: '44444444-4444-4444-8444-444444444444',
            name: rawFname ? decodeURIComponent(rawFname) : 'ref.png',
            blobSha: uploadedSha,
            meta: { mime: ct, bytes: raw.length },
          },
        })
        return
      }
      if (method === 'POST' && url === `/internal/v3/studio/projects/${PROJECT_ID}/analyze`) {
        const reqBody = (parsed ?? {}) as { nodeId?: string; blobSha?: string; buckets?: number }
        send(200, {
          projectId: PROJECT_ID,
          blobSha: reqBody.blobSha ?? REAL_MP4_SHA,
          probe: { durationSec: 6.4, width: 1920, height: 1080, fps: 30, hasVideo: true, hasAudio: true },
          audio: {
            durationSec: 6.4,
            bucketSec: 0.1,
            peaks: [0, 0.42, 0.88, 0.01],
            leadingSilenceSec: 0.3,
            trailingSilenceSec: 0.4,
            speechSegments: [{ startSec: 0.3, endSec: 6.0, peak: 0.88 }],
            peakTimestampsSec: [1.8, 3.6],
            suggestedTrimInSec: 0.22,
            suggestedTrimOutSec: 6.08,
          },
          suggestedTrim: { inSec: 0.22, outSec: 6.08 },
        })
        return
      }
      if (method === 'GET' && url === `/internal/v3/studio/projects/${PROJECT_ID}/workflow`) {
        send(200, { nodes: [], edges: [], timeline: currentTimeline,
          cutHistory: [{ revisionId: REVIEW_TAKE, composeNodeId: REVIEW_NODE, createdAt: '2026-01-01', label: '第一版' }] })
        return
      }
      if (method === 'PATCH' && url === `/internal/v3/studio/projects/${PROJECT_ID}/workflow`) {
        const incoming = parsed as { importMaster?: Record<string, string>; timeline?: object }
        if (incoming.importMaster) {
          const outputData = { masterAssetId: REVIEW_ASSET, previewAssetId: REVIEW_PROJECT,
            takeId: REVIEW_TAKE, revisionId: PROJECT_ID, blobSha: REAL_MP4_SHA, previewSha: MP4_SHA }
          send(200, { nodes: [{ id: REVIEW_NODE, kind: 'compose_cut', status: 'succeeded',
            activeTakeId: REVIEW_TAKE, outputData }], timeline: { ...incoming.timeline,
            composeNodeId: REVIEW_NODE, revisionId: PROJECT_ID },
            finalDelivery: { composeNodeId: REVIEW_NODE, ...outputData } })
          return
        }
        const patchObj = (parsed ?? {}) as {
          upsertNodes?: Array<{ id: string; kind: string }>
          upsertEdges?: unknown[]
          timeline?: Record<string, unknown>
          restoreRevisionId?: string
        }
        const nodes = patchObj.upsertNodes ?? []
        const target = nodes.find((n) => n.kind !== 'source_asset')
        if (target) lastPatchedNodeId = target.id
        if (patchObj.restoreRevisionId) {
          currentTimeline = { ...currentTimeline, revisionId: REVIEW_PROJECT }
        }
        if (patchObj.timeline && typeof patchObj.timeline === 'object') {
          currentTimeline = patchObj.timeline
        }
        send(200, { nodes, edges: patchObj.upsertEdges ?? [], timeline: currentTimeline })
        return
      }
      if (method === 'POST' && url === `/internal/v3/studio/projects/${PROJECT_ID}/workflow/receipt`) {
        send(200, { runId: 'lookup-only', queuedNodeIds: [] })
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
              final: { exportId: 'export-1' },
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
        const wantsReceipt = (parsed as { deliveryReceiptVersion?: number }).deliveryReceiptVersion === 1
        send(202, { queued: true, ...(wantsReceipt ? { exportId: 'export-1' } : {}) })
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

  const reviewNode = {
    id: REVIEW_NODE, projectId: REVIEW_PROJECT, kind: 'compose_cut', status: 'succeeded', stale: false,
    activeTakeId: REVIEW_TAKE, outputData: { mediaKind: 'video', mime: 'video/mp4', blobSha: REAL_MP4_SHA,
      takeId: REVIEW_TAKE, deliveryReceipt: { takeId: REVIEW_TAKE, blobSha: REAL_MP4_SHA } },
  }
  const reviewAsset = { id: REVIEW_ASSET, kind: 'upload', blobSha: WAV_SHA, meta: { mime: 'audio/wav' } }
  const currentReview = {
    project: { id: REVIEW_PROJECT }, workflow: { nodes: [reviewNode] },
    takes: [{ id: REVIEW_TAKE, ownerId: REVIEW_NODE, status: 'succeeded', blobSha: REAL_MP4_SHA }],
    assets: [reviewAsset],
  }
  const review = (view: Record<string, unknown>, ...args: string[]) => {
    recorded.length = 0
    reviewView = view
    return runCli(['review-input', REVIEW_PROJECT, ...args, '--json'], {
      OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl, OPENCLAUDE_V3_CONTAINER_TOKEN: 'test-token',
      OC_STUDIO_OUT_DIR: join(tmpDir, 'review-input'),
    })
  }

  test('review-input prepares only the selected version; metadata is a next step, not a review receipt', async () => {
    for (const [args, view, sha, bytes, mime] of [
      [['--node', REVIEW_NODE], currentReview, REAL_MP4_SHA, REAL_MP4_BYTES, 'video/mp4'],
      [['--asset', REVIEW_ASSET], { ...currentReview, assets: [{ ...reviewAsset,
        blobSha: WEBM_SHA, meta: { mime: 'video/webm' } }] }, WEBM_SHA, WEBM_BYTES, 'video/webm'],
      [['--asset', REVIEW_ASSET], currentReview, WAV_SHA, WAV_BYTES, 'audio/wav'],
      [['--node', REVIEW_NODE], { ...currentReview, workflow: { nodes: [{ ...reviewNode,
        kind: 'source_asset', activeTakeId: null, outputData: null, config: { assetId: REVIEW_ASSET },
      }] } }, WAV_SHA, WAV_BYTES, 'audio/wav'],
    ] as const) {
      const result = await review(view, ...args)
      assert.equal(result.code, 0, result.stderr)
      const info = JSON.parse(result.stdout)
      assert.deepEqual(await readFile(info.path), bytes)
      assert.equal(info.mime, mime)
      assert.equal(info.sha, sha)
      assert.equal(info.mediaKind, mime.split('/')[0])
      assert.equal(info.reviewed, false)
      assert.equal(info.studioFinalSha256, undefined)
      assert.equal(info.hasAudio, undefined)
      assert.equal(info.source_ref, undefined)
      assert.deepEqual(recorded.map(r => `${r.method} ${r.url}`), [
        `GET /internal/v3/studio/projects/${REVIEW_PROJECT}`, `GET /internal/v3/studio/blobs/${sha}`,
      ])
      if (mime.startsWith('video/')) {
        assert.deepEqual(info.nextTool, { name: 'video_understanding.get_metadata', arguments: { path: info.path } })
        assert.match(info.guidance, /video_understanding\.video_view.*has_audio.*next_cursor/)
      } else {
        assert.equal(info.nextTool, undefined)
        assert.match(info.guidance, /未听音.*proc_stt.*captionProof/)
      }
    }
  })

  test('review-input fails closed before fetching a blob on ambiguous, stale, unbound or non-media selections', async () => {
    for (const args of [[], ['--node', REVIEW_NODE, '--asset', REVIEW_ASSET],
      ['--node', REVIEW_NODE, '--node', REVIEW_NODE], ['--asset', 'https://invalid.example/clip.mp4']]) {
      assert.notEqual((await review(currentReview, ...args)).code, 0)
      assert.deepEqual(recorded, [])
    }
    for (const patch of [
      { project: { id: PROJECT_ID } },
      { takes: [] }, { takes: [{ ...currentReview.takes[0], blobSha: WEBM_SHA }] },
      { workflow: { nodes: [reviewNode, reviewNode] } },
      ...[
        { stale: true }, { status: 'running' }, { kind: 'proc_stt' }, { projectId: PROJECT_ID },
        { activeTakeId: REVIEW_ASSET }, { outputData: { ...reviewNode.outputData, deliveryReceipt: {} } },
        { kind: 'source_asset', activeTakeId: null, outputData: { blobSha: REAL_MP4_SHA },
          config: { blobSha: REAL_MP4_SHA } },
        { kind: 'source_asset', activeTakeId: null, outputData: null,
          config: { assetId: REVIEW_ASSET, blobSha: REAL_MP4_SHA } },
      ].map(overrides => ({ workflow: { nodes: [{ ...reviewNode, ...overrides }] } })),
    ]) {
      const result = await review({ ...currentReview, ...patch }, '--node', REVIEW_NODE)
      assert.equal(result.code, 1, result.stdout)
      assert.match(JSON.parse(result.stderr).code, /^STUDIO_(RESULT_UNCONFIRMED|UNSUPPORTED_MEDIA)$/)
      assert.deepEqual(recorded.map(r => r.url), [`/internal/v3/studio/projects/${REVIEW_PROJECT}`])
    }
    for (const assets of [[], [reviewAsset, reviewAsset], [{ ...reviewAsset, meta: { mime: 'image/png' } }],
      [{ ...reviewAsset, meta: { mime: 'audio/wav', status: 'failed' } }]]) {
      assert.equal((await review({ ...currentReview, assets }, '--asset', REVIEW_ASSET)).code, 1)
      assert.equal(recorded.length, 1)
    }
  })

  test('review-input rejects changed MIME, malformed media and checksum failures before publishing local paths', async () => {
    const dir = join(tmpDir, 'review-input')
    await mkdir(dir, { recursive: true })
    const before = await readdir(dir)
    for (const sha of [PNG_SHA, MP4_SHA, 'b'.repeat(64)]) {
      const result = await review({ ...currentReview, assets: [
        { ...reviewAsset, blobSha: sha, meta: { mime: 'video/mp4' } },
      ] }, '--asset', REVIEW_ASSET)
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.equal(JSON.parse(result.stderr).code, sha === 'b'.repeat(64)
        ? 'STUDIO_CHECKSUM_MISMATCH' : 'STUDIO_UNSUPPORTED_MEDIA')
    }
    assert.deepEqual(await readdir(dir), before)
  })

  test('review-copy enforces byte, duration and audio invariants offline and never replaces the original', async () => {
    const dir = join(tmpDir, 'local-review')
    await mkdir(dir)
    const source = join(dir, 'cut.mp4')
    const bytes = Buffer.alloc(6 * 1024 * 1024 + 1, 1)
    await writeFile(source, bytes)
    const env = { PATH: dir + ':' + process.env.PATH }
    await writeFile(join(dir, 'ffprobe'), `#!/bin/sh
for path do :; done
case "$path" in
  *studio-review-*) echo "$PROBE" ;;
  *) echo '{"streams":[{"codec_type":"video"},{"codec_type":"audio"}],"format":{"duration":"25.5"}}' ;;
esac
`, { mode: 0o755 })
    await writeFile(join(dir, 'ffmpeg'), `#!/bin/sh
for path do :; done
if [ "$TOO_LARGE" = yes ]; then cp "$SOURCE" "$path"; else printf 'preview' > "$path"; fi
`, { mode: 0o755 })
    const run = (duration: number, audio = true, large = false) => runCli(['review-copy', source, '--json'], {
      ...env, SOURCE: source, TOO_LARGE: large ? 'yes' : 'no',
      PROBE: JSON.stringify({ streams: (audio ? ['video', 'audio'] : ['video']).map(codec_type => ({ codec_type })), format: { duration } }),
    }, dir)
    const success = await run(25.5)
    assert.equal(success.code, 0, success.stderr)
    const view = JSON.parse(success.stdout)
    assert.equal(view.bytes, 7)
    assert.equal(view.hasAudio, true)
    assert.notEqual(view.reviewPath, source)
    for (const failure of [await run(12), await run(25.5, false), await run(25.5, true, true)]) {
      assert.equal(failure.code, 1)
      assert.equal(JSON.parse(failure.stderr).code, 'STUDIO_REVIEW_COPY_UNAVAILABLE')
    }
    assert.deepEqual(await readFile(source), bytes)
    assert.equal((await readdir(dir)).filter(f => f.startsWith('studio-review-')).length, 1)
  })

  test('fails with structured JSON stderr when missing container auth', async () => {
    const res = await runCli(['status'], {
      OPENCLAUDE_V3_MASTER_BASE_URL: undefined,
      OPENCLAUDE_V3_CONTAINER_TOKEN: undefined,
      OC_STUDIO_AUTH_FILE: join(tmpDir, 'missing-container-auth.json'),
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

  test('OCV5-1659: image --aspect accepts 16:9/9:16/1:1/4:3/3:4 while rejecting invalid ratios and keeping video restricted', async () => {
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'test-token',
      OC_STUDIO_OUT_DIR: outDir,
    }

    const rejected = await runCli(['image', 'poster', '--aspect', '21:9'], env)
    assert.equal(rejected.code, 2, 'expected argparse error for unsupported image --aspect 21:9')
    assert.match(rejected.stderr, /invalid choice/i)

    const videoRejected = await runCli(['video', 'clip', '--aspect', '4:3'], env)
    assert.equal(videoRejected.code, 2, 'expected argparse error for unsupported video --aspect 4:3')
    assert.match(videoRejected.stderr, /invalid choice/i)

    for (const ratio of ['1:1', '4:3', '3:4']) {
      recorded.length = 0
      const res = await runCli(
        ['image', `poster ${ratio}`, '--project', PROJECT_ID, '--aspect', ratio, '--json'],
        env,
      )
      assert.equal(res.code, 0, res.stderr)
      const patchReq = recorded.find((r) => r.method === 'PATCH' && r.url.endsWith('/workflow'))
      const nodes = (patchReq?.body as { upsertNodes: Array<{ kind: string; config: { aspect?: string } }> })
        .upsertNodes
      assert.equal(nodes.find((n) => n.kind === 'gen_image')?.config.aspect, ratio)
    }
  })

  test('uploads a large video by raw bytes then imports the master, EDL and pin in one PATCH, never rerunning', async () => {
    const env = { OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl, OPENCLAUDE_V3_CONTAINER_TOKEN: 'test-token' }
    const path = join(tmpDir, 'master.mp4')
    await writeFile(path, REAL_MP4_BYTES)
    const { truncate } = await import('node:fs/promises')
    await truncate(path, 26 * 1024 * 1024)
    const up = await runCli(['upload', PROJECT_ID, path, '--json'], env)
    assert.equal(up.code, 0, up.stderr)
    assert.equal(JSON.parse(up.stdout).asset.meta.bytes, 26 * 1024 * 1024)
    const timeline = { clips: [{ nodeId: REVIEW_NODE, durationSec: 3 }], audioTracks: [] }
    const file = join(tmpDir, 'master.json')
    await writeFile(file, JSON.stringify(timeline))
    const args = ['master', PROJECT_ID, '--timeline-file', file, '--master-asset', REVIEW_ASSET,
      '--preview-asset', REVIEW_PROJECT, '--json']
    recorded.length = 0
    assert.equal((await runCli([...args, '--previous-take', REVIEW_TAKE], env)).code, 1)
    const io = await runCli([...args, '--pin'], env)
    assert.equal(io.code, 0, io.stderr)
    assert.equal(JSON.parse(io.stdout).finalDelivery.blobSha, REAL_MP4_SHA)
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0]?.method, 'PATCH')
    assert.deepEqual(recorded[0]?.body, { timeline, expectedRevisionId: null, importMaster: {
      masterAssetId: REVIEW_ASSET, previewAssetId: REVIEW_PROJECT, pinPreviousTakeId: null } })
  })

  test('OCV5-1606: upload .mp4, analyze (--node / --blob-sha), timeline get/set & motion preflight/scaffold/render', async () => {
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'test-token',
      OC_STUDIO_OUT_DIR: outDir,
    }

    // 1. Upload .mp4 with video/mp4 magic-byte detection
    const mp4Path = join(tmpDir, 'overlay.mp4')
    await writeFile(mp4Path, REAL_MP4_BYTES)
    recorded.length = 0
    const up = await runCli(['upload', PROJECT_ID, mp4Path, '--json'], env)
    assert.equal(up.code, 0, up.stderr)
    const upJson = JSON.parse(up.stdout) as { asset: { id: string; blobSha: string; meta: { mime: string } } }
    assert.equal(upJson.asset.blobSha, REAL_MP4_SHA)
    assert.equal(upJson.asset.meta.mime, 'video/mp4')
    const upReq = recorded.find((r) => r.method === 'POST' && r.url.endsWith('/uploads'))
    assert.equal(upReq?.contentType, 'video/mp4')

    // 2. Analyze via --node and --blob-sha (JSON + human readable)
    recorded.length = 0
    const anJsonRes = await runCli(
      ['analyze', PROJECT_ID, '--blob-sha', REAL_MP4_SHA, '--buckets', '64', '--json'],
      env,
    )
    assert.equal(anJsonRes.code, 0, anJsonRes.stderr)
    const anData = JSON.parse(anJsonRes.stdout) as {
      blobSha: string
      probe: { durationSec: number; width: number; height: number }
      suggestedTrim: { inSec: number; outSec: number }
    }
    assert.equal(anData.blobSha, REAL_MP4_SHA)
    assert.equal(anData.probe.durationSec, 6.4)
    assert.deepEqual(anData.suggestedTrim, { inSec: 0.22, outSec: 6.08 })
    const anReq = recorded.find((r) => r.method === 'POST' && r.url.endsWith('/analyze'))
    assert.deepEqual(anReq?.body, { blobSha: REAL_MP4_SHA, buckets: 64 })

    const anHuman = await runCli(['analyze', PROJECT_ID, '--node', '22222222-2222-4222-8222-222222222222'], env)
    assert.equal(anHuman.code, 0, anHuman.stderr)
    assert.match(anHuman.stdout, /1920x1080/)
    assert.match(anHuman.stdout, /0\.22s \.\. 6\.08s/)
    assert.match(anHuman.stdout, /能量峰值/)

    // 3. Timeline get & set (--timeline-json and --timeline-file)
    const tlGet = await runCli(['timeline', 'get', PROJECT_ID, '--json'], env)
    assert.equal(tlGet.code, 0, tlGet.stderr)
    const tlGetData = JSON.parse(tlGet.stdout) as { timeline: { clips: Array<{ id: string }> } }
    assert.equal(tlGetData.timeline.clips[0]?.id, 'clip-1')

    const nextTimeline = {
      clips: [
        { id: 'clip-a', label: 'Trimmed Shot 1', inSec: 0.22, outSec: 3.5, durationSec: 3.28, transition: 'cut' },
        { id: 'clip-b', label: 'Motion Card', inSec: 0, outSec: 2.5, durationSec: 2.5, transition: 'fade' },
      ],
      audioTracks: [{ id: 'aud-vo', kind: 'voice', label: 'Narration', startSec: 0.2, durationSec: 4.8, gain: 1 }],
      resolution: '1080p',
      subtitles: 'burn',
    }
    const tlFile = join(tmpDir, 'timeline.json')
    await writeFile(tlFile, JSON.stringify(nextTimeline), 'utf8')
    recorded.length = 0
    const tlSet = await runCli(['timeline', 'set', PROJECT_ID, '--timeline-file', tlFile, '--json'], env)
    assert.equal(tlSet.code, 0, tlSet.stderr)
    const tlPatchReq = recorded.find((r) => r.method === 'PATCH' && r.url.endsWith('/workflow'))
    assert.deepEqual(tlPatchReq?.body, { timeline: nextTimeline })

    // Non-dict timeline JSON must fail cleanly
    const badTl = await runCli(['timeline', 'set', PROJECT_ID, '--timeline-json', '[1,2,3]'], env)
    assert.equal(badTl.code, 1)
    assert.equal(JSON.parse(badTl.stderr.trim()).code, 'STUDIO_INVALID_INPUT')

    // 4. Motion preflight & scaffold (Apache-2.0 HyperFrames + XSS escaping)
    const pf = await runCli(['motion', 'preflight', '--json'], env)
    assert.equal(pf.code, 0, pf.stderr)
    const pfJson = JSON.parse(pf.stdout) as {
      engine: { name: string; license: string }
      ready: boolean
      missing: string[]
      guidance: string
    }
    assert.equal(pfJson.engine.name, 'hyperframes')
    assert.equal(pfJson.engine.license, 'Apache-2.0')
    assert.equal(typeof pfJson.ready, 'boolean')
    assert.ok(Array.isArray(pfJson.missing))

    const motionDir = join(tmpDir, 'hf-card')
    const sc = await runCli(
      [
        'motion',
        'scaffold',
        '--template',
        'data_card',
        '--title',
        'Q4 核心指标 <script>evil()</script>',
        '--subtitle',
        '音画同步精度 & 稳定性',
        '--accent',
        'CLARVY V5',
        '--metric',
        '渲染速度=3.2x',
        '--metric',
        'OOM 故障率=0%',
        '--duration',
        '4',
        '--width',
        '1920',
        '--height',
        '1080',
        '--fps',
        '30',
        '--theme',
        'cinema',
        '--out-dir',
        motionDir,
        '--json',
      ],
      env,
    )
    assert.equal(sc.code, 0, sc.stderr)
    const scJson = JSON.parse(sc.stdout) as {
      ok: boolean
      license: string
      compositionId: string
      htmlPath: string
      manifestPath: string
    }
    assert.equal(scJson.ok, true)
    assert.equal(scJson.license, 'Apache-2.0')
    assert.equal(scJson.compositionId, 'hf-data-card')
    const htmlContent = await readFile(scJson.htmlPath, 'utf8')
    assert.match(htmlContent, /data-composition-id="hf-data-card"/)
    assert.match(htmlContent, /Noto Sans CJK SC, PingFang SC, sans-serif/)
    assert.equal(htmlContent.includes('<script>evil()</script>'), false)
    assert.match(htmlContent, /&lt;script&gt;evil\(\)&lt;\/script&gt;/)
    assert.match(htmlContent, /3\.2x/)
    const manifestContent = JSON.parse(await readFile(scJson.manifestPath, 'utf8')) as {
      engine: { license: string }
      entryFile: string
    }
    assert.equal(manifestContent.engine.license, 'Apache-2.0')
    assert.equal(manifestContent.entryFile, 'index.html')

    // 5. Motion render: clear STUDIO_MOTION_DEPS_MISSING when headless browser is missing
    const missingRender = await runCli(['motion', 'render', motionDir, '--json'], {
      ...env,
      CHROME_PATH: join(tmpDir, 'nonexistent-chrome'),
    })
    assert.equal(missingRender.code, 1)
    const missingErr = JSON.parse(missingRender.stderr.trim()) as { code: string; missing: string[] }
    assert.equal(missingErr.code, 'STUDIO_MOTION_DEPS_MISSING')
    assert.ok(missingErr.missing.includes('chrome'))

    // 6. Motion check & render with ready tool stubs (preferring local hyperframes + HYPERFRAMES_BROWSER_PATH) + --project auto-upload
    const fakeBin = join(tmpDir, 'fake-bin')
    await mkdir(fakeBin, { recursive: true })
    const hfStub = `#!/bin/sh
if [ -z "$HYPERFRAMES_BROWSER_PATH" ]; then
  echo "missing HYPERFRAMES_BROWSER_PATH" >&2
  exit 2
fi
if [ "$HYPERFRAMES_FFMPEG_PATH" != "$(dirname "$0")/ffmpeg" ] ||
   [ "$HYPERFRAMES_FFPROBE_PATH" != "$(dirname "$0")/ffprobe" ]; then
  echo "render must use both preflight binaries" >&2
  exit 3
fi
cmd="$1"
shift 1
if [ "$cmd" = "check" ]; then
  echo "Check passed (stub)"
  exit 0
fi
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then
    out="$2"
    shift 2
  else
    shift 1
  fi
done
python3 -c 'import sys; open(sys.argv[1], "wb").write(b"\\x00\\x00\\x00\\x18ftypmp42\\x00\\x00\\x00\\x00mp42isom")' "$out"
`
    for (const [name, script] of Object.entries({
      node: '#!/bin/sh\necho "v22.10.0"\n',
      'fake-chrome': '#!/bin/sh\necho "Chromium 130"\n',
      ffmpeg: '#!/bin/sh\necho "ffmpeg version 7.0"\n',
      ffprobe: '#!/bin/sh\necho "ffprobe version 7.0"\n',
      hyperframes: hfStub,
      npx: `#!/bin/sh
echo "npx should not be called when local hyperframes binary exists" >&2
exit 9
`,
    })) {
      const p = join(fakeBin, name)
      await writeFile(p, script, 'utf8')
      await chmod(p, 0o755)
    }
    const stubEnv = {
      ...env,
      PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      CHROME_PATH: join(fakeBin, 'fake-chrome'),
    }
    // Older runtime: an encoder by itself cannot render, even with a valid local browser.
    for (const probe of ['missing-ffprobe', 'ffmpeg']) {
      const noProbe = { ...stubEnv, HYPERFRAMES_FFPROBE_PATH: join(fakeBin, probe) }
      const preflight = await runCli(['motion', 'preflight', '--json'], noProbe)
      assert.equal(preflight.code, 0, preflight.stderr)
      const info = JSON.parse(preflight.stdout)
      assert.equal(info.ready, false)
      assert.deepEqual(info.missing, ['ffprobe'])
      assert.equal(info.ffprobePath, null)
      const refused = await runCli(['motion', 'render', motionDir, '--json'], noProbe)
      assert.equal(refused.code, 1)
      assert.equal(JSON.parse(refused.stderr).code, 'STUDIO_MOTION_DEPS_MISSING')
    }
    const checkOk = await runCli(['motion', 'check', motionDir, '--snapshots', '--json'], stubEnv)
    assert.equal(checkOk.code, 0, checkOk.stderr)
    const checkJson = JSON.parse(checkOk.stdout) as { ok: boolean; snapshots: boolean; summary: string }
    assert.equal(checkJson.ok, true)
    assert.equal(checkJson.snapshots, true)
    assert.match(checkJson.summary, /Check passed/)

    const renderedOut = join(tmpDir, 'rendered-card.mp4')
    const renderOk = await runCli(
      ['motion', 'render', motionDir, '--quality', 'delivery', '--fps', '30', '--out', renderedOut, '--project', PROJECT_ID, '--json'],
      stubEnv,
    )
    assert.equal(renderOk.code, 0, renderOk.stderr)
    const renderJson = JSON.parse(renderOk.stdout) as {
      ok: boolean
      outputPath: string
      projectId: string
      assetId: string
      blobSha: string
    }
    assert.equal(renderJson.ok, true)
    assert.equal(renderJson.projectId, PROJECT_ID)
    assert.equal(renderJson.blobSha, REAL_MP4_SHA)
  })

  test('OCV5-1764: detached motion queue serializes takes, deduplicates uploads and resumes only interrupted local work', async () => {
    const home = await mkdtemp(join(tmpDir, 'queue-'))
    const source = join(home, 'project')
    const dest = join(home, 'generated')
    await mkdir(source)
    await writeFile(join(source, 'index.html'), 'first')
    const env = {
      HOME: home,
      PATH: `${home}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      OC_STUDIO_OUT_DIR: dest,
      OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'test-token',
      HYPERFRAMES_BROWSER_PATH: join(home, 'node'),
      HYPERFRAMES_FFMPEG_PATH: join(home, 'ffmpeg'),
      HYPERFRAMES_FFPROBE_PATH: join(home, 'ffprobe'),
    }
    for (const name of ['ffmpeg', 'ffprobe', 'node']) {
      await writeFile(join(home, name), '#!/bin/sh\necho "$(basename "$0") version 7"\n', { mode: 0o755 })
    }
    // The first renderer cannot finish until both submitting CLI processes have exited.
    const renderer = [
      '#!/usr/bin/env python3',
      'import os, signal, sys, time',
      'from pathlib import Path',
      'home = Path.home()',
      'if "OPENCLAUDE_V3_CONTAINER_TOKEN" in os.environ: sys.exit(3)',
      'if (home / "crash").exists():',
      '    os.kill(os.getppid(), signal.SIGKILL)',
      '    sys.exit(1)',
      'for _ in range(200):',
      '    if (home / "go").exists(): break',
      '    time.sleep(0.05)',
      'else: sys.exit(2)',
      'target = Path(sys.argv[sys.argv.index("--output") + 1])',
      `target.write_bytes(bytes.fromhex("${REAL_MP4_BYTES.toString('hex')}"))`,
    ]
    await writeFile(join(home, 'hyperframes'), renderer.join('\n'), { mode: 0o755 })
    async function motion(...args: string[]) {
      const r = await runCli(['motion', ...args, '--json'], env)
      assert.equal(r.code, 0, r.stderr)
      assert.ok(!r.stdout.includes('test-token'))
      return JSON.parse(r.stdout)
    }
    async function waitFor(id: string, expected: string) {
      for (let i = 0; i < 30; ++i) {
        const job = await motion('status', id)
        if (job.status === expected) return job
        assert.ok(['queued', 'running', 'uploading'].includes(job.status), JSON.stringify(job))
        await new Promise((resolveWait) => setTimeout(resolveWait, 50))
      }
      assert.fail(`render queue did not reach ${expected}`)
    }
    const submit = ['render', source, '--queue', '--project', PROJECT_ID]
    recorded.length = 0
    const [a, b] = await Promise.all([motion(...submit), motion(...submit)])
    assert.equal(a.jobId, b.jobId)
    assert.notEqual(a.reused, b.reused)
    const running = await waitFor(a.jobId, 'running')
    assert.equal(running.canResume, false)
    const next = await motion(...submit, '--take', '2')
    assert.notEqual(a.jobId, next.jobId)
    assert.equal((await motion('status', next.jobId)).status, 'queued')
    await writeFile(join(home, 'go'), '')
    const first = await waitFor(a.jobId, 'succeeded')
    const second = await waitFor(next.jobId, 'succeeded')
    assert.notEqual(first.outputPath, second.outputPath)
    assert.deepEqual(await readFile(first.outputPath), REAL_MP4_BYTES)
    assert.equal(first.blobSha, REAL_MP4_SHA)
    assert.equal(first.outputSha256, REAL_MP4_SHA)
    await writeFile(second.outputPath, 'not the rendered video')
    const replaced = await motion('status', next.jobId)
    assert.equal(replaced.outputAvailable, false)
    assert.equal(replaced.outputPath, undefined)
    assert.equal(first.assetId, '44444444-4444-4444-8444-444444444444')
    assert.equal((await motion(...submit)).outputPath, first.outputPath)
    assert.equal(recorded.filter((r) => r.url.endsWith('/uploads')).length, 2)

    // A killed worker leaves its lease behind only until its renderer exits.
    await writeFile(join(home, 'crash'), '')
    const killed = await motion(...submit, '--take', '3')
    assert.equal((await waitFor(killed.jobId, 'interrupted')).canResume, true)
    await rm(join(home, 'crash'))
    assert.equal((await motion(...submit, '--take', '3')).status, 'interrupted')
    await writeFile(join(source, 'index.html'), 'changed')
    const changed = await runCli(['motion', 'resume', killed.jobId], env)
    assert.equal(JSON.parse(changed.stderr).code, 'STUDIO_MOTION_SOURCE_CHANGED')
    await writeFile(join(source, 'index.html'), 'first')
    assert.equal((await motion('resume', killed.jobId)).jobId, killed.jobId)
    assert.equal((await waitFor(killed.jobId, 'succeeded')).blobSha, REAL_MP4_SHA)

    // A failed POST must preserve the finished video but never be auto-replayed.
    env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'wrong'
    const denied = await motion(...submit, '--take', '4')
    const failed = await waitFor(denied.jobId, 'failed')
    assert.equal(failed.code, 'UNAUTHORIZED')
    assert.equal(failed.canResume, false)
    assert.deepEqual(await readFile(failed.outputPath), REAL_MP4_BYTES)
    assert.equal((await motion(...submit, '--take', '4')).status, 'failed')
    const refused = await runCli(['motion', 'resume', denied.jobId], env)
    assert.equal(JSON.parse(refused.stderr).code, 'STUDIO_MOTION_NOT_RESUMABLE')
    assert.equal(recorded.filter((r) => r.url.endsWith('/uploads')).length, 4)
    const link = join(dest, 'linked.mp4')
    await symlink(first.outputPath, link)
    for (const args of [
      ['status', '../bad'],
      [...submit, '--out', join(home, 'outside.mp4')],
      [...submit, '--out', link],
      [...submit, '--out', first.outputPath],
    ]) {
      const invalid = await runCli(['motion', ...args], env)
      assert.equal(JSON.parse(invalid.stderr).code, 'STUDIO_INVALID_INPUT')
    }
    await symlink(first.outputPath, join(source, 'linked.mp4'))
    assert.equal((await runCli(['motion', ...submit], env)).code, 1)
  })

  test('OCV5-1711: oc-studio voices queries /voices with query/channel/limit/includeUnavailable and formats output', async () => {
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'test-token',
      OC_STUDIO_OUT_DIR: outDir,
    }
    recorded.length = 0
    const resJson = await runCli(
      ['voices', '--query', '沉稳男主播', '--channel', 'all', '--limit', '10', '--include-unavailable', '--json'],
      env,
    )
    assert.equal(resJson.code, 0, resJson.stderr)
    const parsed = JSON.parse(resJson.stdout) as {
      mode: string
      total: number
      voices: Array<{ id: string; channel: string }>
    }
    assert.equal(parsed.mode, 'semantic')
    assert.equal(parsed.total, 2)
    assert.equal(parsed.voices[0]?.id, 'Chinese (Mandarin)_Radio_Host')
    const req = recorded.find((r) => r.method === 'GET' && r.url.startsWith('/internal/v3/studio/voices'))
    assert.ok(req)
    assert.match(req.url, /channel=all/)
    assert.match(req.url, /limit=10/)
    assert.match(req.url, /includeUnavailable=1/)
    assert.match(req.url, /q=/)

    const resHuman = await runCli(['voices', '--query', '沉稳'], env)
    assert.equal(resHuman.code, 0, resHuman.stderr)
    assert.match(resHuman.stdout, /Chinese \(Mandarin\)_Radio_Host/)
    assert.match(resHuman.stdout, /Charon/)
    assert.match(resHuman.stdout, /minimax:ready\(327\)/)
  })

  test('revision-bound timeline, restore, manual empty tracks and bounded operation IDs', async () => {
    const env = { OPENCLAUDE_V3_MASTER_BASE_URL: baseUrl, OPENCLAUDE_V3_CONTAINER_TOKEN: 'test-token' }
    const invoke = (...args: string[]) => runCli([...args, '--json'], env)
    const previous = currentTimeline
    const timeline = { clips: [], audioTracks: [], clipMode: 'manual', audioMode: 'manual',
      exportMode: 'timeline', keepVideoAudio: false, composeNodeId: REVIEW_NODE }
    try {
      currentTimeline = { ...timeline, revisionId: REVIEW_ASSET }
      const read = await invoke('timeline', 'get', PROJECT_ID)
      assert.equal(read.code, 0, read.stderr)
      const snap = JSON.parse(read.stdout)
      assert.equal(snap.cutHistory[0].revisionId, REVIEW_TAKE)
      assert.equal(snap.timeline.revisionId, REVIEW_ASSET)
      const write = await invoke('timeline', 'set', PROJECT_ID, '--timeline-json', JSON.stringify(timeline),
        '--expected-revision', REVIEW_ASSET)
      assert.equal(write.code, 0, write.stderr)
      assert.deepEqual(recorded.at(-1)?.body, { timeline, expectedRevisionId: REVIEW_ASSET })
      const inline = await invoke('timeline', 'set', PROJECT_ID, '--timeline-json', JSON.stringify(snap.timeline))
      assert.equal(inline.code, 0, inline.stderr)
      assert.deepEqual(recorded.at(-1)?.body, { timeline: snap.timeline })
      const restore = await invoke('timeline', 'restore', PROJECT_ID, '--revision', REVIEW_TAKE,
        '--expected-revision', REVIEW_ASSET)
      assert.equal(restore.code, 0, restore.stderr)
      assert.deepEqual(recorded.at(-1)?.body, { restoreRevisionId: REVIEW_TAKE, expectedRevisionId: REVIEW_ASSET })
      assert.equal(JSON.parse(restore.stdout).timeline.revisionId, REVIEW_PROJECT)
      const run = await invoke('workflow', 'run', PROJECT_ID, '--nodes', REVIEW_NODE,
        '--restrict-to-node-ids', '--operation-id', REVIEW_ASSET)
      assert.equal(run.code, 0, run.stderr)
      assert.deepEqual(recorded.at(-1)?.body, { mode: 'dirty', nodeIds: [REVIEW_NODE],
        operationId: REVIEW_ASSET, restrictToNodeIds: true })
      const lookup = await invoke('workflow', 'run', PROJECT_ID, '--mode', 'single', '--node', REVIEW_NODE,
        '--operation-id', REVIEW_ASSET, '--expected-revision', REVIEW_PROJECT, '--receipt-only')
      assert.equal(lookup.code, 0, lookup.stderr)
      assert.equal(JSON.parse(lookup.stdout).run.runId, 'lookup-only')
      assert.deepEqual(recorded.at(-1)?.body, { mode: 'single', nodeId: REVIEW_NODE,
        operationId: REVIEW_ASSET, expectedRevisionId: REVIEW_PROJECT })
      const exp = await invoke('export', PROJECT_ID, '--compose-node', REVIEW_NODE, '--revision', REVIEW_PROJECT)
      assert.equal(exp.code, 0, exp.stderr)
      assert.deepEqual(recorded.at(-1)?.body, { resolution: '1080p', subtitles: 'burn', deliveryReceiptVersion: 1,
        composeNodeId: REVIEW_NODE, revisionId: REVIEW_PROJECT })
      const calls = recorded.length
      for (const args of [
        ['workflow','run',PROJECT_ID,'--nodes',' , ','--restrict-to-node-ids'],
        ['workflow','run',PROJECT_ID,'--operation-id','not-a-uuid'],
        ['workflow','run',PROJECT_ID,'--receipt-only'],
        ['workflow','run',PROJECT_ID,'--expected-revision',REVIEW_PROJECT],
        ['workflow','run',PROJECT_ID,'--mode','downstream','--node', REVIEW_NODE,'--restrict-to-node-ids'],
        ['timeline','set',PROJECT_ID,'--timeline-json',JSON.stringify(snap.timeline),'--expected-revision', REVIEW_TAKE],
        ['timeline','set',PROJECT_ID,'--timeline-json','{"keepVideoAudio":"false"}'],
        ['timeline','restore',PROJECT_ID,'--revision','old','--expected-revision',REVIEW_ASSET],
      ]) {
        const bad = await invoke(...args)
        assert.equal(bad.code, 1)
        assert.equal(JSON.parse(bad.stderr).code, 'STUDIO_INVALID_INPUT')
      }
      assert.equal(recorded.length, calls)
    } finally {
      currentTimeline = previous
    }
  })
})
