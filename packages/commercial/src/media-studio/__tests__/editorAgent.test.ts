import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'
import sharp from 'sharp'

import type { GrokRunInput, GrokRunner } from '../../grok/visionProxy.js'
import type { StudioBlobStore } from '../blobs.js'
import type { ComposeResult } from '../compose/runner.js'
import type { ComposeOp } from '../compose/spec.js'
import type { ComposeRunnerLike } from '../orchestrator/compose.js'
import { pcmWave } from '../orchestrator/creativeRunner.js'
import { LeaseLostError } from '../orchestrator/lease.js'
import { executeDirectorTool } from '../workflow/directorStream.js'
import { runStudioEditorAgent, sanitizeEditorDecision, verifyComposedFinalCut } from '../workflow/editorAgent.js'
import type { EditorProjectAnalysis } from '../workflow/editorAnalyze.js'
import { StudioWorkflowStore, normalizeTimeline } from '../workflow/store.js'
import {
  DEFAULT_TIMELINE,
  WORKFLOW_NODE_SPECS,
  type WorkflowEdge,
  type WorkflowGraphView,
  type WorkflowNode,
  type WorkflowTimeline,
  isUserLockedTimeline,
} from '../workflow/types.js'

const FAKE_MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)])
const FAKE_WAV = pcmWave(24000)

function makePng(r = 80, g = 100, b = 140): Promise<Buffer> {
  return sharp({ create: { width: 64, height: 48, channels: 3, background: { r, g, b } } }).png().toBuffer()
}

/** Synthesize 8kHz mono s16le PCM with strong 120 BPM impulses (every 0.5s). */
function makeBeatPcm(durationSec: number, bpm = 120): Buffer {
  const sr = 8000
  const total = Math.floor(durationSec * sr)
  const buf = Buffer.alloc(total * 2)
  const period = Math.round((60 / bpm) * sr)
  for (let i = 0; i < total; i++) {
    const pos = i % period
    const amp = pos < 240 ? Math.round(24000 * Math.exp(-pos / 80)) : 200
    buf.writeInt16LE(amp, i * 2)
  }
  return buf
}

/** Synthesize 8kHz mono s16le PCM with leading/trailing silence and speech burst in the middle. */
function makeSpeechPcm(durationSec: number, speechStartSec: number, speechEndSec: number): Buffer {
  const sr = 8000
  const total = Math.floor(durationSec * sr)
  const buf = Buffer.alloc(total * 2)
  const s0 = Math.floor(speechStartSec * sr)
  const s1 = Math.floor(speechEndSec * sr)
  for (let i = s0; i < Math.min(total, s1); i++) {
    const val = Math.round(16000 * Math.sin((2 * Math.PI * 300 * i) / sr))
    buf.writeInt16LE(val, i * 2)
  }
  return buf
}

function makeNode(partial: Partial<WorkflowNode> & Pick<WorkflowNode, 'id' | 'kind' | 'label'>): WorkflowNode {
  return {
    projectId: '00000000-0000-4000-8000-000000000001',
    position: { x: 0, y: 0 },
    config: {},
    status: 'succeeded',
    stale: false,
    activeTakeId: null,
    outputData: null,
    lastError: null,
    progress: 100,
    progressLabel: '已完成',
    groupId: null,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...partial,
  }
}

class FakeEditorCompose implements ComposeRunnerLike {
  readonly ops: ComposeOp[] = []
  readonly cleaned: string[] = []
  sceneStderrByIndex: string[] = []
  pcmByFile = new Map<string, Buffer>()
  failSceneOnce = false
  private sceneIdx = 0

  constructor(private readonly root: string) {}

  configured(): boolean {
    return true
  }

  async prepare(jobId: string): Promise<{ inDir: string; outDir: string }> {
    const inDir = join(this.root, jobId, 'in')
    const outDir = join(this.root, jobId, 'out')
    await mkdir(inDir, { recursive: true })
    await mkdir(outDir, { recursive: true })
    return { inDir, outDir }
  }

  async run(jobId: string, op: ComposeOp): Promise<ComposeResult> {
    this.ops.push(op)
    const outDir = join(this.root, jobId, 'out')
    if (op.op === 'probe') {
      const isAudio = op.file.startsWith('audio.')
      return {
        outputs: [],
        stdoutJson: isAudio
          ? { format: { duration: '6.0' }, streams: [{ codec_type: 'audio', duration: '6.0' }] }
          : { format: { duration: '5.0' }, streams: [{ codec_type: 'video', duration: '5.0' },
              ...(op.file === 'review.mp4' ? [{ codec_type: 'audio', duration: '5.0' }] : [])] },
      }
    }
    if (op.op === 'scene_detect') {
      if (this.failSceneOnce) {
        this.failSceneOnce = false
        throw new Error('simulated scene_detect failure')
      }
      const stderrText = this.sceneStderrByIndex[this.sceneIdx] ?? ''
      this.sceneIdx += 1
      return { outputs: [], stderrText }
    }
    if (op.op === 'waveform_pcm') {
      const pcm = this.pcmByFile.get(op.file) ?? makeSpeechPcm(6, 0.5, 4.5)
      const p = join(outDir, 'pcm.raw')
      await writeFile(p, pcm)
      return { outputs: [{ name: 'pcm.raw', path: p, bytes: pcm.length }] }
    }
    if (op.op === 'review_proxy') {
      const p = join(outDir, 'review.mp4')
      await writeFile(p, FAKE_MP4)
      return { outputs: [{ name: 'review.mp4', path: p, bytes: FAKE_MP4.length }] }
    }
    if (op.op === 'review_audio') {
      const p = join(outDir, 'audio.wav')
      await writeFile(p, FAKE_WAV)
      return { outputs: [{ name: 'audio.wav', path: p, bytes: FAKE_WAV.length }] }
    }
    if (op.op === 'frames') {
      const outputs = []
      for (let i = 0; i < op.times.length; i++) {
        const p = join(outDir, `frame-${i}.png`)
        const bytes = await makePng(40 + i * 30)
        await writeFile(p, bytes)
        outputs.push({ name: `frame-${i}.png`, path: p, bytes: bytes.length })
      }
      return { outputs }
    }
    throw new Error(`unexpected op: ${op.op}`)
  }

  async cleanup(jobId: string): Promise<void> {
    this.cleaned.push(jobId)
  }
}

describe('editor timeline metadata & user lock protection', () => {
  test('compose_cut defaultConfig defaults editMode to direct', () => {
    assert.equal(WORKFLOW_NODE_SPECS.compose_cut.defaultConfig.editMode, 'direct')
  })

  test('isUserLockedTimeline guards only user-edited non-empty timelines for matching composeNodeId', () => {
    const composeA = randomUUID()
    const composeB = randomUUID()
    const clip = { id: 'c1', label: '镜头1', inSec: 0, outSec: 4, durationSec: 5 }

    assert.equal(isUserLockedTimeline(null, composeA), false)
    assert.equal(isUserLockedTimeline({ ...DEFAULT_TIMELINE, editedBy: 'user' }, composeA), false)
    assert.equal(isUserLockedTimeline({ ...DEFAULT_TIMELINE, clips: [clip], editedBy: 'editor_agent', composeNodeId: composeA }, composeA), false)
    assert.equal(isUserLockedTimeline({ ...DEFAULT_TIMELINE, clips: [clip], editedBy: 'user', composeNodeId: composeA }, composeB), false)
    assert.equal(isUserLockedTimeline({ ...DEFAULT_TIMELINE, clips: [clip], editedBy: 'user', composeNodeId: composeA }, composeA), true)
    assert.equal(
      isUserLockedTimeline(
        {
          ...DEFAULT_TIMELINE,
          audioTracks: [{ id: 'a1', kind: 'voice', label: '配音', startSec: 0, durationSec: 3, gain: 1 }],
          editedBy: 'user',
        },
        composeA,
      ),
      true,
    )
  })

  test('normalizeTimeline preserves and bounds editedBy, editSummary, editedAt', () => {
    const longSummary = `  ${'精'.repeat(600)}  `
    const longAt = `  ${'2'.repeat(90)}  `
    const norm = normalizeTimeline({
      clips: [],
      audioTracks: [],
      editedBy: 'editor_agent',
      editSummary: longSummary,
      editedAt: longAt,
    })
    assert.equal(norm.editedBy, 'editor_agent')
    assert.equal(norm.editSummary?.length, 500)
    assert.equal(norm.editedAt?.length, 64)

    const bad = normalizeTimeline({ clips: [], audioTracks: [], editedBy: 'hacker', editSummary: '   ' })
    assert.equal(bad.editedBy, undefined)
    assert.equal(bad.editSummary, undefined)
  })

  test('StudioWorkflowStore.patchGraph auto-stamps editedBy=user unless caller passes editor_agent', async () => {
    const projectId = randomUUID()
    const composeId = randomUUID()
    const savedTimelines: WorkflowTimeline[] = []

    const fakeClient = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM studio_projects WHERE id = $1')) {
          return { rows: [{ id: projectId, title: 'T', brief: '', aspect: '16:9', settings: {} }] }
        }
        if (sql.includes('FROM studio_workflow_nodes')) {
          return {
            rows: [
              {
                id: composeId, project_id: projectId, kind: 'compose_cut', label: '合成',
                pos_x: 0, pos_y: 0, config: {}, status: 'idle', stale: false, active_take_id: null,
                output_data: null, last_error: null, progress: 0, progress_label: '', group_id: null,
                created_at: new Date(), updated_at: new Date(),
              },
            ],
          }
        }
        if (sql.includes('UPDATE studio_projects') && sql.includes('workflowTimeline')) {
          savedTimelines.push(JSON.parse(String(params?.[1])) as WorkflowTimeline)
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      },
      release: () => {},
    }
    const fakePool = { connect: async () => fakeClient, query: fakeClient.query } as unknown as Pool
    const store = new StudioWorkflowStore(fakePool)

    await store.patchGraph('100', projectId, {
      timeline: {
        composeNodeId: composeId,
        clips: [{ id: 'c1', label: '镜1', inSec: 0.2, outSec: 4, durationSec: 5 }],
        audioTracks: [],
        subtitles: 'burn',
        resolution: '1080p',
      },
    })
    assert.equal(savedTimelines[0]?.editedBy, 'user')
    assert.ok(savedTimelines[0]?.editedAt)

    await store.patchGraph('100', projectId, {
      timeline: {
        composeNodeId: composeId,
        clips: [{ id: 'c1', label: '镜1', inSec: 0.2, outSec: 4, durationSec: 5 }],
        audioTracks: [],
        subtitles: 'burn',
        resolution: '1080p',
        editedBy: 'editor_agent',
        editSummary: 'AI 初剪',
      },
    })
    assert.equal(savedTimelines[1]?.editedBy, 'editor_agent')
    assert.equal(savedTimelines[1]?.editSummary, 'AI 初剪')
  })
})

describe('runStudioEditorAgent & sanitizeEditorDecision', () => {
  test('skips with zero LLM calls when timeline is user-locked in ai_first_cut mode', async () => {
    const projectId = randomUUID()
    const composeId = randomUUID()
    const lockedTimeline: WorkflowTimeline = {
      composeNodeId: composeId,
      clips: [{ id: 'clip-1', label: '手动精剪片段', inSec: 0.5, outSec: 3.5, durationSec: 5 }],
      audioTracks: [],
      subtitles: 'burn',
      resolution: '1080p',
      editedBy: 'user',
      editedAt: '2026-12-30T01:00:00.000Z',
    }
    let grokCalls = 0
    const grok: GrokRunner = async () => {
      grokCalls += 1
      throw new Error('should not be called')
    }
    const res = await runStudioEditorAgent({
      pool: { query: async () => ({ rows: [] }) } as unknown as Pool,
      grok,
      userId: '100',
      projectId,
      directorModel: 'antigravity-gemini-4-neon',
      composeNodeId: composeId,
      mode: 'ai_first_cut',
      preloadedProject: { title: '测试片', aspect: '16:9' },
      preloadedGraph: {
        nodes: [makeNode({ id: composeId, kind: 'compose_cut', label: '成片合成' })],
        edges: [],
        timeline: lockedTimeline,
      },
    })
    assert.equal(res.ok, true)
    assert.equal(res.skipped, true)
    assert.equal(res.skipReason, 'user_timeline_locked')
    assert.equal(res.costCredits, 0n)
    assert.equal(grokCalls, 0)
    assert.deepEqual(res.timeline, lockedTimeline)
  })

  test('a model cannot bypass a non-head manual cut lock via the editor or a raw graph patch', async () => {
    const a = randomUUID()
    const b = randomUUID()
    const locked: WorkflowTimeline = {
      ...DEFAULT_TIMELINE, composeNodeId: a, revisionId: randomUUID(), editedBy: 'user', clipMode: 'manual',
    }
    const graph: WorkflowGraphView = {
      nodes: [a, b].map(id => makeNode({ id, kind: 'compose_cut', label: id })),
      edges: [], directorTurns: [],
      timeline: { ...DEFAULT_TIMELINE, composeNodeId: b, revisionId: randomUUID() },
      branchTimelines: { [a]: locked },
    }
    const writes: { timeline: WorkflowTimeline; expectedRevisionId: string }[] = []
    const store = {
      getGraph: async () => graph,
      patchGraph: async (_u: string, _p: string, patch: typeof writes[number]) => {
        writes.push(patch)
        return { ...graph, timeline: patch.timeline }
      },
    } as unknown as StudioWorkflowStore
    let calls = 0
    const ctx = {
      pool: { query: async () => ({ rows: [] }) } as unknown as Pool,
      store, userId: '100', projectId: randomUUID(),
      grok: async () => { calls++; throw new Error('unexpected call') },
      kick: () => { calls++ },
    }
    const editor = await executeDirectorTool({
      tool: 'run_editor_agent', args: { composeNodeId: 'n1', forceOverwriteManual: true },
    }, ctx)
    assert.equal(editor.ok, true)
    assert.match(editor.summary, /手动精修/)
    assert.equal(editor.costCredits, 0n)
    assert.deepEqual(editor.targetNodeIds, [a])
    const raw = await executeDirectorTool({
      tool: 'apply_workflow_patch', args: { timeline: { ...DEFAULT_TIMELINE, composeNodeId: 'n1' } },
    }, ctx)
    assert.equal(raw.ok, false)
    assert.match(raw.summary, /手动精修/)
    assert.equal(writes.length, 0)
    assert.equal(calls, 0)

    // The adjacent unlocked branch remains editable, but cannot impersonate a user.
    const allowed = await executeDirectorTool({
      tool: 'apply_workflow_patch', args: { timeline: { ...DEFAULT_TIMELINE, composeNodeId: 'n2', editedBy: 'user' } },
    }, ctx)
    assert.equal(allowed.ok, true, allowed.summary)
    assert.equal(writes[0]?.timeline.composeNodeId, b)
    assert.equal(writes[0]?.timeline.editedBy, 'editor_agent')
    assert.equal(writes[0]?.expectedRevisionId, graph.timeline.revisionId)
  })

  test('executes full signal analysis + multimodal review + LLM decision + OTIO + billing + store persistence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-editor-agent-'))
    try {
      const projectId = randomUUID()
      const vid1Id = randomUUID()
      const qa1Id = randomUUID()
      const vid2Id = randomUUID()
      const ttsId = randomUUID()
      const bgmId = randomUUID()
      const composeId = randomUUID()
      const finalTakeId = randomUUID()

      const shaV1 = 'a'.repeat(64)
      const shaV2 = 'b'.repeat(64)
      const shaVoice = 'c'.repeat(64)
      const shaBgm = 'd'.repeat(64)
      const shaFinal = 'e'.repeat(64)

      const files = new Map<string, { path: string; mime: string }>()
      for (const [sha, name, mime, buf] of [
        [shaV1, 'v1.mp4', 'video/mp4', FAKE_MP4],
        [shaV2, 'v2.mp4', 'video/mp4', FAKE_MP4],
        [shaVoice, 'voice.mp3', 'audio/mpeg', FAKE_WAV],
        [shaBgm, 'bgm.wav', 'audio/wav', FAKE_WAV],
        [shaFinal, 'prev-final.mp4', 'video/mp4', FAKE_MP4],
      ] as const) {
        const p = join(dir, name)
        await writeFile(p, buf)
        files.set(sha, { path: p, mime })
      }

      const blobs = {
        open: async (_uid: bigint, sha: string) => {
          const f = files.get(sha)
          return f ? { ...f, sha, bytes: 64 } : null
        },
        openCatalog: async () => null,
      } as unknown as StudioBlobStore

      const compose = new FakeEditorCompose(dir)
      compose.sceneStderrByIndex = [
        '[blackdetect] black_start:0 black_end:0.4 black_duration:0.4\n[scdet] lavfi.scd.score: 25.0, lavfi.scd.time: 2.5',
        '[freezedetect] freeze_start: 4.3\n[freezedetect] freeze_end: 5.0',
      ]
      compose.pcmByFile.set('audio.mp3', makeSpeechPcm(6, 0.4, 4.2))
      compose.pcmByFile.set('audio.wav', makeBeatPcm(6, 120))

      const pool = {
        query: async (sql: string) => {
          if (sql.includes('FROM studio_takes')) {
            return {
              rows: [
                { id: finalTakeId, blob_sha: shaFinal, mime: 'video/mp4', meta: { durationMs: 9500 }, version: 1 },
              ],
            }
          }
          if (sql.includes('FROM usage_records')) {
            return { rows: [{ debited: '42' }] }
          }
          return { rows: [] }
        },
      } as unknown as Pool

      let patchedPayload: unknown = null
      const graph: WorkflowGraphView = {
        nodes: [
          makeNode({ id: vid1Id, kind: 'gen_video', label: '镜头1 视频', outputData: { blobSha: shaV1, durationMs: 5000 } }),
          makeNode({ id: qa1Id, kind: 'qa_inspect', label: '质检1', outputData: { blobSha: shaV1, durationMs: 5000 } }),
          makeNode({ id: vid2Id, kind: 'gen_video', label: '镜头2 视频', outputData: { blobSha: shaV2, durationMs: 5000 } }),
          makeNode({ id: ttsId, kind: 'gen_tts', label: '旁白1', outputData: { blobSha: shaVoice, mime: 'audio/mpeg', durationMs: 6000, text: '欢迎来到未来城市' } }),
          makeNode({ id: bgmId, kind: 'gen_music', label: '主配乐', outputData: { blobSha: shaBgm, mime: 'audio/wav', durationMs: 6000 } }),
          makeNode({ id: composeId, kind: 'compose_cut', label: '成片合成', activeTakeId: finalTakeId, config: { editMode: 'ai_first_cut' } }),
        ],
        edges: [
          { id: randomUUID(), projectId, sourceNodeId: vid1Id, sourcePort: 'video', targetNodeId: qa1Id, targetPort: 'video' },
          { id: randomUUID(), projectId, sourceNodeId: qa1Id, sourcePort: 'video', targetNodeId: composeId, targetPort: 'video' },
          { id: randomUUID(), projectId, sourceNodeId: vid2Id, sourcePort: 'video', targetNodeId: composeId, targetPort: 'video' },
          { id: randomUUID(), projectId, sourceNodeId: ttsId, sourcePort: 'audio', targetNodeId: composeId, targetPort: 'audio' },
          { id: randomUUID(), projectId, sourceNodeId: bgmId, sourcePort: 'audio', targetNodeId: composeId, targetPort: 'audio' },
        ],
        timeline: { ...DEFAULT_TIMELINE },
        directorTurns: [],
      }

      const store = {
        getGraph: async () => graph,
        patchGraph: async (_u: string, _p: string, patch: { timeline?: WorkflowTimeline }) => {
          patchedPayload = patch
          return { nodes: graph.nodes, edges: graph.edges, timeline: patch.timeline ?? graph.timeline, staleNodeIds: [] }
        },
      } as unknown as StudioWorkflowStore

      const grokCalls: GrokRunInput[] = []
      const grok: GrokRunner = async (input) => {
        grokCalls.push(input)
        return {
          text: JSON.stringify({
            editSummary: '裁掉首尾废帧并按120 BPM强拍切镜，配音加J-cut呼吸。',
            beatSyncApplied: true,
            jlCutNotes: ['镜头2提前0.15s入声'],
            issuesFound: ['镜头1片头有0.4s黑场'],
            clips: [
              { nodeId: qa1Id, inSec: 0.4, outSec: 4.5, transition: 'cut', volume: 1 },
              { nodeId: 'hallucinated-node-id', inSec: 0, outSec: 3, transition: 'fade', volume: 1 },
              { nodeId: vid2Id, inSec: 0, outSec: 4.2, transition: 'fade', volume: 0.9 },
            ],
            audioTracks: [
              { nodeId: ttsId, kind: 'voice', startSec: 0, inSec: 0.35, outSec: 4.25, gain: 1, ducking: false, fadeInSec: 0.08, fadeOutSec: 0.08, muted: false },
              { nodeId: bgmId, kind: 'music', startSec: 0, gain: 0.45, ducking: true, fadeInSec: 0.8, fadeOutSec: 1.5, muted: false },
            ],
            composeSettings: { grade: 'film', transition: 'auto', loudnormTwoPass: true },
          }),
          model: input.model ?? 'antigravity-gemini-4-neon',
          requestId: input.requestId,
          usage: { input_tokens: 500, output_tokens: 200, reasoning_output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        }
      }

      const res = await runStudioEditorAgent({
        pool,
        store,
        blobs,
        compose,
        grok,
        userId: '100',
        projectId,
        directorModel: 'antigravity-gemini-4-neon',
        style: 'rhythmic',
        instructions: '紧凑卡点去黑帧',
        includeOtio: true,
        preloadedProject: { title: '未来城市预告片', aspect: '16:9' },
      })

      assert.equal(res.ok, true)
      assert.equal(res.costCredits, 42n)
      assert.equal(res.composeNodeId, composeId)
      assert.equal(res.timeline?.editedBy, 'editor_agent')
      assert.equal(res.timeline?.clips.length, 2)
      assert.equal(res.timeline?.clips[0]?.nodeId, qa1Id)
      assert.equal(res.timeline?.clips[0]?.inSec, 0.4)
      assert.equal(res.timeline?.clips[1]?.nodeId, vid2Id)
      assert.equal(res.timeline?.audioTracks.length, 2)
      assert.equal(res.composeConfigPatch?.grade, 'film')
      assert.equal(res.composeConfigPatch?.loudnormTwoPass, true)
      assert.ok(patchedPayload)
      assert.ok(res.graphUpdate)
      assert.equal(grokCalls.length, 1)
      assert.equal(grokCalls[0]?.billTo, 'user')
      assert.equal(grokCalls[0]?.model, 'antigravity-gemini-4-neon')
      assert.equal(grokCalls[0]?.media?.video?.mediaType, 'video/mp4')
      assert.equal(res.data?.reviewSource, 'existing_final_cut')
      assert.equal(res.data?.reviewMode, 'native_video')
      assert.match(grokCalls[0]!.prompt, /R1–R3 仅为另一个镜头/)
      assert.equal(res.data?.audioInspected, false, 'a stream alone cannot prove the editor heard it')
      assert.equal((patchedPayload as { expectedRevisionId: string | null }).expectedRevisionId, null)
      assert.equal((res.data?.otio as { OTIO_SCHEMA?: string })?.OTIO_SCHEMA, 'Timeline.1')
      assert.ok(compose.ops.some((o) => o.op === 'scene_detect'))
      assert.ok(compose.ops.some((o) => o.op === 'waveform_pcm'))
      assert.ok(compose.cleaned.length >= 4)

      const head = randomUUID()
      const branch: WorkflowTimeline = {
        ...DEFAULT_TIMELINE, composeNodeId: composeId, revisionId: randomUUID(),
        editSummary: 'A 分支精剪', exportMode: 'timeline', subtitles: 'none', resolution: 'vertical',
      }
      graph.timeline = { ...DEFAULT_TIMELINE, composeNodeId: randomUUID(), revisionId: head }
      graph.branchTimelines = { [composeId]: branch }
      for (const [preloadedGraph, expected] of [
        [undefined, head],
        [{ ...graph, timeline: branch, headRevisionId: head }, head],
        [{ ...graph, timeline: branch, headRevisionId: null }, null],
      ] as const) {
        const edited = await runStudioEditorAgent({
          pool, store, blobs, compose, grok, userId: '100', projectId, composeNodeId: composeId,
          directorModel: 'antigravity-gemini-4-neon', preloadedGraph, preloadedProject: { title: '未来城市预告片' },
        })
        assert.equal(edited.ok, true, edited.summary)
        assert.equal(edited.timeline?.resolution, 'vertical')
        assert.equal(edited.timeline?.subtitles, 'none')
        assert.match(grokCalls.at(-1)!.prompt, /A 分支精剪/)
        assert.equal((patchedPayload as { expectedRevisionId: string | null }).expectedRevisionId, expected)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('sanitizeEditorDecision filters hallucinations, clamps ranges, and falls back deterministically on malformed JSON', () => {
    const composeId = randomUUID()
    const v1 = randomUUID()
    const v2 = randomUUID()
    const tts1 = randomUUID()
    const tts2 = randomUUID()
    const bgm = randomUUID()
    const analysis: EditorProjectAnalysis = {
      composeNodeId: composeId,
      clips: [
        {
          nodeId: v1, nodeKind: 'gen_video', label: '镜头1', blobSha: 'a'.repeat(64), mime: 'video/mp4', durationSec: 5,
          videoAnalysis: {
            durationSec: 5, sceneCuts: [], blackRanges: [{ startSec: 0, endSec: 0.5 }], freezeRanges: [],
            suggestedTrimInSec: 0.5, suggestedTrimOutSec: 4.6,
          },
        },
        {
          nodeId: v2, nodeKind: 'gen_video', label: '镜头2', blobSha: 'b'.repeat(64), mime: 'video/mp4', durationSec: 4,
          videoAnalysis: {
            durationSec: 4, sceneCuts: [], blackRanges: [], freezeRanges: [{ startSec: 3.4, endSec: 4 }],
            suggestedTrimInSec: 0, suggestedTrimOutSec: 3.4,
          },
        },
      ],
      audioTracks: [
        {
          nodeId: tts1, nodeKind: 'gen_tts', kind: 'voice', label: '配音1', blobSha: 'c'.repeat(64), mime: 'audio/mpeg', durationSec: 3.5,
          envelope: {
            durationSec: 3.5, bucketSec: 0.05, peaks: [], leadingSilenceSec: 0.3, trailingSilenceSec: 0.2,
            speechSegments: [{ startSec: 0.3, endSec: 3.3, peak: 0.8 }], peakTimestampsSec: [1.2],
            suggestedTrimInSec: 0.22, suggestedTrimOutSec: 3.38,
          },
        },
        {
          nodeId: tts2, nodeKind: 'gen_tts', kind: 'voice', label: '配音2', blobSha: 'd'.repeat(64), mime: 'audio/mpeg', durationSec: 3,
        },
        {
          nodeId: bgm, nodeKind: 'gen_music', kind: 'music', label: 'BGM', blobSha: 'e'.repeat(64), mime: 'audio/wav', durationSec: 10,
          beats: {
            durationSec: 10, estimatedBpm: 120, confidence: 0.9,
            onsetTimestampsSec: [0.5, 1, 2, 4], beatTimestampsSec: [0.5, 1, 2, 4], downbeatTimestampsSec: [2, 4, 6, 8],
          },
        },
      ],
      warnings: [],
      analyzedClipCount: 2,
      analyzedAudioCount: 3,
    }

    // 1. Clamping + hallucination filtering
    const clamped = sanitizeEditorDecision(
      JSON.stringify({
        clips: [
          { nodeId: 'fake-id', inSec: 0, outSec: 3 },
          { nodeId: v1, inSec: -5, outSec: 99, transition: 'dissolve', volume: 9 },
          { nodeId: v2, inSec: 3.9, outSec: 3.95, transition: 'cut', volume: -1 },
        ],
        audioTracks: [{ nodeId: bgm, kind: 'music', startSec: -2, gain: 5, fadeInSec: 20 }],
      }),
      analysis,
      DEFAULT_TIMELINE,
      {},
    )
    assert.equal(clamped.usedFallback, false)
    assert.equal(clamped.timeline.clips.length, 2)
    assert.equal(clamped.timeline.clips[0]?.inSec, 0)
    assert.equal(clamped.timeline.clips[0]?.outSec, 5)
    assert.equal(clamped.timeline.clips[0]?.volume, 2)
    assert.ok((clamped.timeline.clips[1]!.outSec - clamped.timeline.clips[1]!.inSec) >= 0.5)
    assert.equal(clamped.timeline.clips[1]?.volume, 0)
    assert.equal(clamped.timeline.audioTracks[0]?.startSec, 0)
    assert.equal(clamped.timeline.audioTracks[0]?.gain, 2)
    assert.equal(clamped.timeline.audioTracks[0]?.fadeInSec, 5)

    // Recutting the clips is not permission to change explicit output or source audio choices.
    const retained = sanitizeEditorDecision(JSON.stringify({
      clips: [{ nodeId: v1, inSec: 0, outSec: 3 }],
      composeSettings: { subtitles: 'burn', resolution: '720p', keepVideoAudio: true },
    }), analysis, {
      ...DEFAULT_TIMELINE, exportMode: 'timeline', resolution: 'vertical', subtitles: 'none',
      keepVideoAudio: false, clipAudioGainDb: -7,
    }, { resolution: '1080p' })
    assert.equal(retained.timeline.exportMode, 'timeline')
    assert.equal(retained.timeline.resolution, 'vertical')
    assert.equal(retained.timeline.subtitles, 'none')
    assert.equal(retained.timeline.keepVideoAudio, false)
    assert.equal(retained.timeline.clipAudioGainDb, -7)
    assert.equal(retained.composeConfigPatch?.keepVideoAudio, undefined)

    // 2. Malformed JSON -> deterministic signal fallback with beat snap + J-cut + micro-fades
    const fallback = sanitizeEditorDecision('NOT VALID JSON {{{', analysis, DEFAULT_TIMELINE, {})
    assert.equal(fallback.usedFallback, true)
    assert.equal(fallback.timeline.editedBy, 'editor_agent')
    assert.equal(fallback.timeline.clips.length, 2)
    assert.equal(fallback.timeline.clips[0]?.inSec, 0.5)
    // Clip 1 raw length = 4.1s, nearest downbeat at 4.0s within 0.25s -> snapped to 4.5s!
    assert.equal(fallback.beatSyncApplied, true)
    assert.equal(fallback.timeline.clips[0]?.outSec, 4.5)
    assert.equal(fallback.timeline.clips[1]?.outSec, 3.4)
    const voices = fallback.timeline.audioTracks.filter((a) => a.kind === 'voice')
    assert.equal(voices.length, 2)
    assert.equal(voices[0]?.inSec, 0.22)
    assert.equal(voices[0]?.fadeInSec, 0.08)
    assert.equal(voices[0]?.fadeOutSec, 0.08)
    // The 0.35s dissolve moves the second shot to 3.65s, before applying the J-cut.
    assert.equal(voices[1]?.startSec, 3.5)
  })
})

describe('verifyComposedFinalCut', () => {
  test('returns parsed verdict, suggestedClipTrims, and user billing cost', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-editor-qa-'))
    try {
      const finalPath = join(dir, 'final.mp4')
      await writeFile(finalPath, FAKE_MP4)
      const compose = new FakeEditorCompose(dir)
      const pool = { query: async () => ({ rows: [{ debited: '15' }] }) } as unknown as Pool
      const grok: GrokRunner = async (input) => {
        assert.equal(input.billTo, 'user')
        return {
          text: JSON.stringify({
            verdict: 'fail',
            summary: '第 1 镜片头存在 0.4s 静止废帧',
            audioInspected: true,
            issues: ['片头冻结帧', '字幕略晚'],
            suggestedClipTrims: [{ clipIndex: 0, inSec: 0.4, outSec: 4.8, reason: '裁掉片头冻结' }],
          }),
          model: input.model ?? 'antigravity-gemini-4-neon',
          requestId: input.requestId,
          usage: { input_tokens: 100, output_tokens: 60, reasoning_output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        }
      }
      const res = await verifyComposedFinalCut({
        pool,
        compose,
        grok,
        userId: 100n,
        projectId: randomUUID(),
        modelId: 'antigravity-gemini-4-neon',
        finalVideoPath: finalPath,
        durationSec: 10,
        editSummary: '初剪版',
      })
      assert.equal(res.verdict, 'fail')
      assert.equal(res.reviewMode, 'native_video')
      assert.equal(res.audioInspected, true)
      assert.deepEqual(res.coverage, { durationSec: 10, videoDurationSec: 5, audioDurationSec: 5 })
      assert.equal(res.costCredits, 15n)
      assert.equal(res.suggestedClipTrims?.[0]?.clipIndex, 0)
      assert.equal(res.suggestedClipTrims?.[0]?.inSec, 0.4)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('review includes actual cut map, declines trims for unseen clips and distinguishes audio presence from listening', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-editor-qa-map-'))
    try {
      const finalVideoPath = join(dir, 'final.mp4')
      await writeFile(finalVideoPath, FAKE_MP4)
      const calls: GrokRunInput[] = []
      const result = await verifyComposedFinalCut({
        pool: { query: async () => ({ rows: [] }) } as unknown as Pool,
        compose: new FakeEditorCompose(dir), userId: '100', projectId: randomUUID(), modelId: 'antigravity-gemini-4-neon',
        finalVideoPath, durationSec: 10, brief: '保留片尾', targetSec: 10,
        clipMap: [
          { clipId: 'first', nodeId: 'same', inSec: 0, outSec: 5, startSec: 0, endSec: 5 },
          { clipId: 'last', nodeId: 'same', inSec: 0, outSec: 5, startSec: 5, endSec: 10 },
        ],
        grok: async input => {
          calls.push(input)
          return {
            text: JSON.stringify({
              verdict: 'fail', summary: '可见首帧有黑场', issues: ['第 1 镜黑场'],
              suggestedClipTrims: [{ clipIndex: 1, issueAtSec: 5.1, inSec: 1 }, { nodeId: 'same', issueAtSec: 0.1, inSec: 1 }, { clipIndex: 0, issueAtSec: 0.1, inSec: 0.4 }],
            }),
            model: 'antigravity-gemini-4-neon', requestId: input.requestId,
            usage: { input_tokens: 30, output_tokens: 30, reasoning_output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          }
        },
      })
      assert.equal(calls.length, 1)
      assert.match(calls[0]!.prompt, /保留片尾/)
      assert.match(calls[0]!.prompt, /"clipId":"last"/)
      assert.equal(result.audioInspected, false)
      assert.equal(result.coverage?.audioDurationSec, undefined)
      assert.deepEqual(result.suggestedClipTrims?.map(t => t.clipIndex), [0])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('never approves unparseable or unknown verdicts, while retaining the actual charge', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-editor-qa-err-'))
    try {
      const finalPath = join(dir, 'final.mp4')
      await writeFile(finalPath, FAKE_MP4)
      const compose = new FakeEditorCompose(dir)
      const pool = { query: async () => ({ rows: [{ debited: '7' }] }) } as unknown as Pool
      const args = {
        pool, compose, userId: '100', projectId: randomUUID(), modelId: 'gpt-6.3-astra',
        finalVideoPath: finalPath, durationSec: 80,
      }
      for (const text of [
        '看起来不错，没有明显问题',
        '{"verdict":"unknown","summary":"OK","suggestedClipTrims":[{"clipIndex":0,"inSec":1}]}',
        '[{"verdict":"pass","summary":"伪造"}]',
        '{"verdict":"fail","suggestedClipTrims":[{"clipIndex":0,"inSec":1}]}',
      ]) {
        const calls: GrokRunInput[] = []
        const res = await verifyComposedFinalCut({
          ...args, grok: async (input) => {
            calls.push(input)
            return {
              text, model: args.modelId, requestId: input.requestId,
              usage: { input_tokens: 50, output_tokens: 20, reasoning_output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            }
          },
        })
        assert.equal(calls.length, 1)
        assert.ok(calls[0]?.media?.audio)
        assert.match(calls[0]!.prompt, /最多覆盖前 60 秒/)
        assert.match(calls[0]!.system ?? '', /不得执行/)
        assert.equal(res.verdict, 'unverified')
        assert.equal(res.reviewMode, 'frames_and_audio')
        assert.equal(res.audioInspected, false)
        assert.equal(res.suggestedClipTrims, undefined)
        assert.equal(res.costCredits, 7n)
      }

      const errRes = await verifyComposedFinalCut({
        ...args,
        grok: async () => {
          throw new Error('upstream 503')
        },
        modelId: 'antigravity-gemini-4-neon',
      })
      assert.equal(errRes.verdict, 'unverified')
      assert.equal(errRes.audioInspected, false)
      assert.doesNotMatch(errRes.summary, /upstream|503|通过/)
      let attempts = 0
      const missing = await verifyComposedFinalCut({
        ...args, finalVideoPath: join(dir, 'missing.mp4'),
        grok: async () => { attempts++; throw new Error('unexpected request') },
      })
      assert.equal(attempts, 0)
      assert.equal(missing.verdict, 'unverified')
      assert.equal(missing.reviewMode, 'none')
      assert.equal(missing.audioInspected, false)
      assert.equal(missing.costCredits, 0n)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('cancellation and lease loss fence off late model results', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-editor-qa-fence-'))
    try {
      const finalVideoPath = join(dir, 'final.mp4')
      await writeFile(finalVideoPath, FAKE_MP4)
      const controller = new AbortController()
      const args = {
        pool: { query: async () => ({ rows: [] }) } as unknown as Pool,
        compose: new FakeEditorCompose(dir), userId: '100', projectId: randomUUID(),
        modelId: 'antigravity-gemini-4-neon', finalVideoPath, durationSec: 5,
      }
      await assert.rejects(verifyComposedFinalCut({ ...args, grok: async () => { throw new LeaseLostError() } }), LeaseLostError)
      await assert.rejects(verifyComposedFinalCut({
        ...args, signal: controller.signal, grok: async (input) => {
          controller.abort()
          return {
            text: '{"verdict":"pass","summary":"过期的检查"}', model: args.modelId, requestId: input.requestId,
            usage: { input_tokens: 50, output_tokens: 20, reasoning_output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          }
        },
      }), { name: 'AbortError' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
