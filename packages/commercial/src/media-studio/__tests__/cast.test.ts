import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Pool } from 'pg'
import { castSummary, parseCast } from '../cast.js'
import { StudioStore } from '../store.js'

const assetId = randomUUID()
const cast = [
  {
    id: 'dad',
    name: '父亲',
    identity: '高鼻梁',
    voice: { channel: 'gemini', id: 'Achird', style: '温和' },
    stages: [
      { id: 'then', age: 38, hair: '黑发' },
      { id: 'now', age: 58, hair: '花白', costume: '米白围裙', assetId },
    ],
  },
  { id: 'daughter', name: '女儿', voice: { channel: 'gemini', id: 'Callirrhoe' } },
]

test('cast: stage-specific continuity notes do not expose asset or voice identifiers', () => {
  assert.equal(castSummary(cast, ['dad:now']), '父亲，58岁，高鼻梁，花白，米白围裙')
  assert.equal(castSummary(cast, ['dad:then', 'daughter']), '父亲，38岁，高鼻梁，黑发；女儿')
  assert.equal(castSummary(cast, ['dad:unknown']), '')
  assert.equal(castSummary({}, ['dad:now']), '')
  assert.throws(() => parseCast([cast[0], cast[0]]), /角色 id/)
  assert.throws(() => parseCast([{ ...cast[0], stages: [{ id: 'a' }, { id: 'a' }] }]), /阶段 id/)
  assert.throws(
    () => parseCast([{ ...cast[0], voice: { channel: 'gemini', id: 'oops' } }]),
    /voice/,
  )
  assert.throws(() => parseCast([{ ...cast[0], blobSha: 'f'.repeat(64) }]), /blobSha/)
  assert.throws(
    () => parseCast([{ ...cast[0], voice: { channel: 'minimax', id: 'a', speed: 3 } }]),
    /speed/,
  )
})

test('cast: only owned project images can be saved with the current project revision', async () => {
  let owned = false
  const saved: unknown[] = []
  const db = {
    async query(sql: string, args: unknown[]) {
      if (sql.includes('SELECT status, rev')) return { rows: [{ status: 'running', rev: 2 }] }
      if (sql.includes('FROM studio_assets')) {
        assert.deepEqual(args, ['p', 'u', [assetId]])
        assert.match(sql, /project_id=\$1 AND user_id=\$2/)
        assert.match(sql, /'image\/png'/)
        return { rows: owned ? [{ id: assetId }] : [] }
      }
      if (sql.includes('UPDATE studio_projects')) saved.push(JSON.parse(String(args[9])))
      return { rows: [{}] }
    },
    release() {},
  }
  const store = new StudioStore({ connect: async () => db } as unknown as Pool)
  await assert.rejects(store.updateProject('u', 'p', 1, { cast }), /project changed/)
  await assert.rejects(store.updateProject('u', 'p', 2, { cast }), /cast.assetId/)
  assert.equal(saved.length, 0)
  owned = true
  await store.updateProject('u', 'p', 2, { cast })
  await store.updateProject('u', 'p', 2, { cast: [] })
  assert.deepEqual(saved, [{ cast }, { cast: [] }])
})

test('cast CLI: use the right project upload, bind voices, audition before a revision-guarded one-line edit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cast-cli-'))
  const cli = fileURLToPath(
    new URL('../../../agent-sandbox/platform-runtime/bin/oc-studio.py', import.meta.url),
  )
  const file = join(dir, 'cast.json')
  await writeFile(file, JSON.stringify(cast))
  const revisionId = randomUUID()
  const node = randomUUID()
  const take = randomUUID()
  const newTakeSha = 'b'.repeat(64)
  const oldLine = {
    id: 'line',
    label: 'old',
    kind: 'voice',
    startSec: 4,
    durationSec: 2,
    gain: 0.8,
    inSec: 10,
    outSec: 12,
  }
  const second = {
    id: 'reply',
    kind: 'voice',
    startSec: 2,
    durationSec: 48.91,
    inSec: 40,
    outSec: 42,
    gain: 1,
  }
  const timeline = {
    revisionId,
    clips: [{ id: 'keep' }],
    audioTracks: [oldLine, second],
    captionTrack: { cues: [] },
  }
  const view = {
    project: { id: 'p', settings: { cast } },
    assets: [
      {
        id: assetId,
        name: 'dad.png',
        kind: 'upload',
        blobSha: 'a'.repeat(64),
        meta: { mime: 'image/png' },
      },
    ],
    takes: [{ id: take, status: 'succeeded', blobSha: newTakeSha, durationMs: 1900 }],
    workflow: {
      timeline,
      nodes: [
        {
          id: node,
          kind: 'gen_tts',
          status: 'succeeded',
          stale: false,
          activeTakeId: take,
          label: '父亲',
          outputData: { takeId: take, blobSha: newTakeSha, mediaKind: 'audio', mime: 'audio/wav' },
        },
      ],
    },
  }
  const writes: string[] = []
  let lastBody = ''
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const path = req.url!.replace('/internal/v3/studio', '')
    const input = Buffer.concat(chunks).toString()
    let reply: unknown = {}
    if (req.method !== 'GET') {
      writes.push(path)
      if (!path.endsWith('/run')) lastBody = input
    }
    if (path === '/projects/p') reply = req.method === 'GET' ? view : { project: view.project }
    if (path === '/projects/p/creative') reply = { assetId: randomUUID() }
    if (path === '/projects/p/workflow') reply = JSON.parse(input)
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply))
  })
  t.after(async () => {
    server.close()
    await rm(dir, { force: true, recursive: true })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const invoke = (expected: number, ...args: string[]) =>
    new Promise<void>((resolve, reject) => {
      execFile(
        'python3',
        ['-IB', cli, ...args, '--json'],
        {
          timeout: 12000,
          env: {
            HOME: dir,
            PATH: process.env.PATH,
            OPENCLAUDE_V3_CONTAINER_TOKEN: 'test',
            OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${addr.port}`,
          },
        },
        (err, stdout, stderr) => {
          if ((err?.code ?? 0) !== expected) return reject(new Error(stdout + stderr))
          resolve()
        },
      )
    })
  await invoke(1, 'update', 'p', '--cast-file', file)
  await invoke(1, 'video', '雨夜', '--project', 'p', '--cast', 'dad')
  await invoke(1, 'video', '雨夜', '--project', 'p', '--cast', 'dad:now', '--image', 'unused')
  await invoke(1, 'tts', '哎', '--project', 'p', '--cast', 'dad:then', '--voice', 'other')
  assert.equal(writes.length, 0)
  await invoke(0, 'update', 'p', '--cast-file', file, '--expected-rev', '2')
  assert.deepEqual(JSON.parse(lastBody), { cast, expectedRev: 2 })
  await invoke(0, 'video', '雨夜', '--project', 'p', '--cast', 'dad:now', '--cast', 'daughter')
  const patch = JSON.parse(lastBody)
  assert.equal(patch.upsertNodes[0].config.assetId, assetId)
  assert.equal(patch.upsertEdges[0].targetPort, 'image_ref')
  assert.match(patch.upsertNodes[1].config.prompt, /58岁，高鼻梁，花白，米白围裙；女儿/)
  assert.deepEqual(patch.upsertNodes[1].config.castRefs, ['dad:now', 'daughter'])
  assert.equal(
    writes.some((path) => path.endsWith('/uploads') || path.endsWith('/assets')),
    false,
  )
  await invoke(0, 'image', '回忆', '--project', 'p', '--cast', 'dad:then')
  const flash = JSON.parse(lastBody)
  assert.equal(flash.upsertNodes.length, 1)
  assert.match(flash.upsertNodes[0].config.prompt, /38岁，高鼻梁，黑发/)
  await invoke(0, 'tts', '哎', '--project', 'p', '--cast', 'dad:now', '--style', '慢一点')
  assert.deepEqual(JSON.parse(lastBody).upsertNodes[0].config, {
    text: '哎',
    channel: 'gemini',
    voiceId: 'Achird',
    voice: 'Achird',
    castRefs: ['dad:now'],
    style: '慢一点',
    emotion: '慢一点',
  })
  await invoke(
    0,
    'dialogue',
    'A:爸\nB:哎',
    '--project',
    'p',
    '--cast',
    'daughter',
    '--cast',
    'dad:now',
  )
  assert.deepEqual(JSON.parse(lastBody).job, {
    kind: 'dialogue',
    prompt: 'A:爸\nB:哎',
    voice: 'Callirrhoe',
    voice2: 'Achird',
    style: 'B: 温和',
  })
  writes.length = 0
  const dub = [
    'timeline',
    'dub',
    'p',
    '--expected-revision',
    revisionId,
    '--node',
    node,
    '--take',
    take,
  ]
  await invoke(0, ...dub, '--track', 'line', '--preview')
  await invoke(1, ...dub, '--track', 'line', '--expected-revision', randomUUID())
  await invoke(1, ...dub, '--track', 'line', '--take', randomUUID())
  await invoke(1, ...dub, '--track', 'new', '--start-sec', '5')
  view.workflow.nodes[0]!.stale = true
  await invoke(1, ...dub, '--track', 'line')
  view.workflow.nodes[0]!.stale = false
  assert.equal(writes.length, 0)
  await invoke(0, ...dub, '--track', 'line')
  assert.deepEqual(writes, ['/projects/p/workflow'])
  const { timeline: edited, expectedRevisionId } = JSON.parse(lastBody)
  assert.equal(expectedRevisionId, revisionId)
  assert.deepEqual(edited.audioTracks, [
    {
      id: 'line',
      gain: 0.8,
      kind: 'voice',
      nodeId: node,
      takeId: take,
      startSec: 4,
      durationSec: 1.9,
      label: '父亲',
    },
    second,
  ])
  assert.deepEqual(edited.clips, timeline.clips)
  assert.deepEqual(edited.captionTrack, timeline.captionTrack)
})
