import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { Pool } from 'pg'
import type { ExecuteDeps } from '../media-studio/orchestrator/executeHelpers.js'
import type { StudioTask } from '../media-studio/queue.js'
import { planCut, prepareCut } from '../media-studio/workflow/composeCutPlan.js'
import { enqueueWorkflowRun, executeWorkflowNodeTask } from '../media-studio/workflow/runner.js'
import { StudioWorkflowStore } from '../media-studio/workflow/store.js'
import type { WorkflowNode } from '../media-studio/workflow/types.js'

const projectId = randomUUID()
const videoId = randomUUID()
const audioId = randomUUID()
const cutId = randomUUID()
const videoSha = 'a'.repeat(64)
const audioSha = 'b'.repeat(64)

function source(id: string, label: string, config: Record<string, unknown>): WorkflowNode {
  return {
    id,
    projectId,
    label,
    config,
    kind: 'source_asset',
    status: 'idle',
    stale: false,
    position: { x: 0, y: 0 },
    activeTakeId: null,
    outputData: null,
    lastError: null,
    progress: 0,
    progressLabel: '',
    groupId: null,
    createdAt: '',
    updatedAt: '',
  }
}

function scene(timeline: Record<string, unknown>) {
  return {
    node: { id: cutId, config: {} },
    nodes: [
      source(videoId, '街景', { mediaKind: 'video', blobSha: videoSha }),
      source(audioId, '现场声', { mediaKind: 'audio', blobSha: audioSha }),
    ],
    edges: [],
    inputs: { videos: [], audios: [], cues: [] },
    projectSettings: {
      workflowTimeline: { composeNodeId: cutId, clipMode: 'manual', ...timeline },
    },
    projectAspect: '16:9' as const,
  }
}

describe('OCV5-1764 node-only edit references', () => {
  it('keeps the saved trim, order and sound of idle uploads without requiring edges', () => {
    const input = scene({
      clips: [
        { nodeId: videoId, inSec: 2, outSec: 4 },
        { nodeId: videoId, inSec: 0, outSec: 1 },
      ],
      audioTracks: [{ nodeId: audioId, kind: 'sfx', startSec: 0.5 }],
    })
    const plan = planCut(input, prepareCut(input), new Map())
    assert.deepEqual(plan.files, { 'v0.mp4': videoSha, 'v1.mp4': videoSha, 'a0.mp3': audioSha })
    assert.deepEqual(
      plan.spec.clips.map((c) => [c.inSec, c.outSec]),
      [
        [2, 4],
        [0, 1],
      ],
    )
    assert.equal(plan.spec.voice?.[0]?.startSec, 0.5)
    assert.equal(input.nodes[0]?.outputData, null)
  })

  it('identifies a missing manual segment or audible track instead of dropping it', () => {
    const clips = [{ blobSha: videoSha, inSec: 0, outSec: 1 }]
    const video = scene({ clips: [...clips, { nodeId: randomUUID(), label: '天台' }] })
    assert.throws(() => planCut(video, prepareCut(video), new Map()), /第 2 段.*天台/)
    const track = { nodeId: randomUUID(), label: '环境声', kind: 'sfx' }
    const sound = scene({ clips, audioMode: 'manual', audioTracks: [track] })
    assert.throws(() => planCut(sound, prepareCut(sound), new Map()), /音轨.*环境声/)
    const muted = scene({ clips, audioMode: 'manual', audioTracks: [{ ...track, muted: true }] })
    assert.deepEqual(planCut(muted, prepareCut(muted), new Map()).files, { 'v0.mp4': videoSha })
  })

  it('never rebinds a missing locked take to an available upload', () => {
    const video = scene({ clips: [{ nodeId: videoId, takeId: randomUUID() }] })
    assert.throws(() => planCut(video, prepareCut(video), new Map()), /锁定的画面版本不可用/)
    const audio = scene({
      clips: [{ blobSha: videoSha }],
      audioTracks: [{ nodeId: audioId, takeId: randomUUID() }],
    })
    assert.throws(() => planCut(audio, prepareCut(audio), new Map()), /锁定的音频版本不可用/)
  })
})

function fixture() {
  const userId = '42'
  const video = { id: randomUUID(), blob_sha: videoSha, mime: 'video/mp4' }
  const audio = { id: randomUUID(), blob_sha: audioSha, mime: 'audio/wav' }
  const assets = [video, audio]
  const unusedId = randomUUID()
  const revisionId = randomUUID()
  const workflowTimeline = {
    composeNodeId: cutId,
    revisionId,
    editedBy: 'user',
    clipMode: 'manual',
    audioMode: 'manual',
    clips: [{ id: 'shot', nodeId: videoId, inSec: 1, outSec: 3, label: '街景' }],
    audioTracks: [
      { id: 'ambient', nodeId: audioId, startSec: 0.25, kind: 'sfx', label: '现场声' },
      { id: 'muted', nodeId: unusedId, muted: true },
    ],
  }
  const project = {
    id: projectId,
    user_id: userId,
    aspect: '16:9',
    status: 'draft',
    settings: { workflowTimeline },
  }
  const node = (id: string, label: string, assetId: string) => ({
    id,
    label,
    kind: 'source_asset',
    project_id: projectId,
    status: 'idle',
    config: { assetId } as Record<string, unknown>,
    active_take_id: null,
    output_data: null,
  })
  const nodes = [
    node(videoId, '街景', video.id),
    node(audioId, '现场声', audio.id),
    node(unusedId, '已移除', randomUUID()),
    { ...node(cutId, '成片', ''), kind: 'compose_cut', config: {} },
  ]
  const edges = [
    {
      id: randomUUID(),
      source_node_id: unusedId,
      source_port: 'video',
      target_node_id: cutId,
      target_port: 'video',
      project_id: projectId,
    },
  ]
  const queued: StudioTask[] = []
  const loaded: string[][] = []
  const outputs = new Map<string, Record<string, unknown>>()
  const costs: string[] = []
  const client = {
    release() {},
    async query(sql: string, params: unknown[] = []) {
      const rows = (items: unknown[] = []) => ({ rows: items, rowCount: items.length })
      if (sql.includes('FROM studio_projects')) return rows([project])
      if (sql.includes('FROM studio_workflow_nodes')) return rows(nodes)
      if (sql.includes('FROM studio_workflow_edges')) return rows(edges)
      if (sql.includes('FROM studio_assets')) {
        const [pid, uid, ids, hashes] = params as [string, string, string[], string[]]
        loaded.push(ids)
        return rows(
          pid === projectId && uid === userId
            ? assets.filter((a) => ids.includes(a.id) || hashes?.includes(a.blob_sha))
            : [],
        )
      }
      if (sql.includes('FROM studio_tasks')) return rows(sql.includes('FOR UPDATE') ? [{}] : [])
      if (sql.includes('INSERT INTO studio_tasks')) {
        const task = {
          id: params[0],
          projectId,
          kind: params[2],
          payload: JSON.parse(String(params[3])),
          owner: 'unit',
          epoch: 1,
          reservedCredits: BigInt(String(params[8])),
        } as StudioTask
        queued.push(task)
        return rows([{ id: task.id }])
      }
      if (sql.includes('UPDATE studio_workflow_nodes')) {
        assert.equal(params[0], cutId, 'no run or write on the source nodes')
        if (sql.includes('output_data')) outputs.set(cutId, JSON.parse(String(params[4])))
        return rows([{}])
      }
      if (sql.includes('UPDATE studio_takes')) costs.push(String(params[2]))
      if (sql.includes('FROM studio_takes')) return rows([])
      if (
        sql.includes('UPDATE studio_tasks') ||
        sql.includes('INSERT INTO studio_events') ||
        sql.includes('INSERT INTO studio_takes') ||
        sql.includes('UPDATE studio_takes') ||
        sql.includes('UPDATE studio_projects') ||
        ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)
      )
        return rows([{}])
      throw new Error(`unexpected query: ${sql}`)
    },
  }
  const pool = { ...client, connect: async () => client } as unknown as Pool
  const run = (args = {}) =>
    enqueueWorkflowRun({
      pool,
      store: new StudioWorkflowStore(pool),
      userId,
      projectId,
      mode: 'single',
      nodeId: cutId,
      expectedRevisionId: revisionId,
      ...args,
    })
  const execute = (deps: Partial<ExecuteDeps> = {}) =>
    executeWorkflowNodeTask(
      { pool, ...deps } as ExecuteDeps,
      queued[0]!,
      new AbortController().signal,
    )
  return {
    video,
    audio,
    assets,
    nodes,
    loaded,
    edges,
    queued,
    run,
    execute,
    costs,
    workflowTimeline,
    outputs,
  }
}

describe('OCV5-1764 compose-only preflight', () => {
  it('resolves project uploads in one batch and stages the user edit without touching the source nodes', async () => {
    const f = fixture()
    const receipt = await f.run()
    assert.deepEqual(receipt.orderedNodeIds, [cutId])
    assert.deepEqual(receipt.immediateNodeIds, [])
    assert.deepEqual(receipt.queuedNodeIds, [cutId])
    assert.deepEqual(f.loaded, [[f.video.id, f.audio.id]])
    const dir = await mkdtemp(join(tmpdir(), 'cut-inputs-'))
    try {
      await writeFile(join(dir, videoSha), 'video')
      await writeFile(join(dir, audioSha), 'audio')
      const finalSha = 'c'.repeat(64)
      await f.execute({
        blobs: {
          open: async (uid: bigint, sha: string) => {
            assert.equal(uid, 42n)
            return {
              path: join(dir, sha),
              sha,
              bytes: 5,
              mime: f.assets.find((a) => a.blob_sha === sha)?.mime,
            }
          },
          put: async ({ source }: { source: AsyncIterable<Buffer> }) => {
            let content = ''
            for await (const part of source) content += part.toString()
            assert.equal(content, 'final')
            return { sha: finalSha }
          },
        } as unknown as ExecuteDeps['blobs'],
        compose: {
          configured: () => true,
          prepare: async (id) => {
            const inDir = join(dir, id)
            await mkdir(inDir, { recursive: true })
            return { inDir, outDir: inDir }
          },
          run: async (id, op) => {
            if (op.op === 'compose') {
              assert.equal(await readFile(join(dir, id, 'v0.mp4'), 'utf8'), 'video')
              assert.equal(await readFile(join(dir, id, 'a0.wav'), 'utf8'), 'audio')
              assert.equal(op.spec.voice?.[0]?.startSec, 0.25)
              const path = join(dir, id, 'final.mp4')
              await writeFile(path, 'final')
              return { outputs: [{ path, name: 'final.mp4', bytes: 5 }] }
            }
            assert.equal(op.op, 'probe')
            return {
              outputs: [],
              stdoutJson: {
                format: { duration: 2 },
                streams: [{ codec_type: 'video' }, { codec_type: 'audio' }],
              },
            }
          },
          cleanup: async () => {},
        },
      })
      const output = f.outputs.get(cutId)!
      assert.equal(output.blobSha, finalSha)
      assert.equal(output.revisionId, f.workflowTimeline.revisionId)
      assert.deepEqual(output.clipMap, [
        { clipId: 'shot', nodeId: videoId, inSec: 1, outSec: 3, startSec: 0, endSec: 2 },
      ])
      assert.deepEqual(f.costs, ['0'])
      assert.equal(f.queued.length, 1)
      assert.equal(f.loaded.length, 2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects missing access, spoofed hashes and media type mismatches before queueing', async () => {
    for (const problem of ['missing', 'hash', 'type']) {
      const f = fixture()
      if (problem === 'missing') f.assets.shift()
      if (problem === 'hash') f.nodes[0]!.config.blobSha = audioSha
      if (problem === 'type') f.video.mime = 'image/png'
      await assert.rejects(f.run(), { code: 'STUDIO_SOURCE_MISSING', message: /第 1 段.*街景/ })
      assert.equal(f.queued.length, 0)
      assert.equal(f.costs.length, 0)
    }
  })

  it('does not enqueue a paid generator or expand a restricted dirty run', async () => {
    const f = fixture()
    f.nodes[0]!.kind = 'gen_video'
    await assert.rejects(f.run(), { code: 'STUDIO_SOURCE_MISSING', message: /街景/ })
    await assert.rejects(
      f.run({ mode: 'dirty', expectedRevisionId: undefined, restrictToNodeIds: true }),
      { code: 'STUDIO_GRAPH_CHANGED' },
    )
    assert.equal(f.queued.length, 0)
    assert.equal(f.loaded.length, 0)
  })

  it('names the unavailable segment when access is lost while staging the render', async () => {
    const f = fixture()
    await f.run()
    const deps = {
      blobs: { open: async () => null, openCatalog: async () => null },
      compose: {
        configured: () => true,
        prepare: async () => ({ inDir: '', outDir: '' }),
        cleanup: async () => {},
      },
    }
    await assert.rejects(f.execute(deps as unknown as Partial<ExecuteDeps>), {
      code: 'INPUT_MISSING',
      retryable: false,
      message: /第 1 段画面/,
    })
    assert.equal(f.outputs.size, 0)
    assert.equal(f.costs.length, 0)
  })

  it('passes through permission and cancellation errors without relabeling them as missing uploads', async () => {
    for (const failure of [
      Object.assign(new Error('access denied'), { code: 'EACCES' }),
      Object.assign(new Error('canceled'), { name: 'AbortError' }),
    ]) {
      const f = fixture()
      await f.run()
      const deps = {
        blobs: {
          open: async () => {
            throw failure
          },
        },
        compose: {
          configured: () => true,
          prepare: async () => ({ inDir: '', outDir: '' }),
          cleanup: async () => {},
        },
      }
      await assert.rejects(
        f.execute(deps as unknown as Partial<ExecuteDeps>),
        (error) => error === failure,
      )
      assert.equal(f.outputs.size, 0)
    }
  })

  it('checks idle SHA-only uploads against the project and never borrows a different asset', async () => {
    const f = fixture()
    f.nodes[0]!.config = { blobSha: videoSha }
    const receipt = await f.run()
    assert.deepEqual(receipt.queuedNodeIds, [cutId])
    assert.deepEqual(f.loaded, [[f.audio.id]])
    f.assets.shift()
    await assert.rejects(f.execute(), {
      code: 'STUDIO_SOURCE_MISSING',
      retryable: false,
      message: /街景/,
    })
    assert.equal(f.outputs.size, 0)
  })

  it('validates direct edges in auto mode and refuses a replacement after admission', async () => {
    const f = fixture()
    f.workflowTimeline.clips = []
    f.workflowTimeline.clipMode = 'auto'
    f.edges[0]!.source_node_id = videoId
    await f.run()
    f.video.blob_sha = 'd'.repeat(64)
    await assert.rejects(f.execute(), { code: 'STUDIO_REVISION_CHANGED', retryable: false })
    assert.equal(f.outputs.size, 0)
    assert.equal(f.costs.length, 0)
  })
})
