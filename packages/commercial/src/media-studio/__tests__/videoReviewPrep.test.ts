import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'
import sharp from 'sharp'

import { type GrokRunInput, type GrokRunner, STUDIO_CODEX_DIRECTOR } from '../../grok/visionProxy.js'
import type { StudioBlobStore } from '../blobs.js'
import type { ComposeResult } from '../compose/runner.js'
import type { ComposeOp } from '../compose/spec.js'
import type { ComposeRunnerLike } from '../orchestrator/compose.js'
import { pcmWave } from '../orchestrator/creativeRunner.js'
import { describeAttachments, prepareDirectorReferences } from '../workflow/directorAttachments.js'
import type { StudioWorkflowStore } from '../workflow/store.js'
import type { WorkflowGraphView } from '../workflow/types.js'
import { runDirectorVideoInspect } from '../workflow/directorVideoInspect.js'
import {
  REVIEW_CLIP_POINTS,
  buildVideoReviewGuidance,
  prepareVideoReviewMedia,
  reviewProxyMaxBytes,
  videoReviewCapabilityForModel,
} from '../workflow/videoReviewPrep.js'

const makePng = (r: number, g = 90, b = 140) =>
  sharp({ create: { width: 64, height: 48, channels: 3, background: { r, g, b } } })
    .png()
    .toBuffer()

const FAKE_MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)])
const FAKE_WAV = pcmWave(24000)

class FakeComposeRunner implements ComposeRunnerLike {
  readonly ran: ComposeOp[] = []
  readonly prepared: string[] = []
  readonly cleaned: string[] = []
  proxyBytes: Buffer | null = FAKE_MP4
  proxyError: Error | null = null
  audioBytes: Buffer | null = FAKE_WAV
  audioError: Error | null = null
  probeDurationSec: number | null = 10
  proxyHasAudio = true

  constructor(private readonly root: string) {}

  configured(): boolean {
    return true
  }

  async prepare(jobId: string): Promise<{ inDir: string; outDir: string }> {
    this.prepared.push(jobId)
    const inDir = join(this.root, jobId, 'in')
    const outDir = join(this.root, jobId, 'out')
    await mkdir(inDir, { recursive: true })
    await mkdir(outDir, { recursive: true })
    return { inDir, outDir }
  }

  async run(jobId: string, op: ComposeOp): Promise<ComposeResult> {
    this.ran.push(op)
    const outDir = join(this.root, jobId, 'out')
    if (op.op === 'probe') {
      return {
        outputs: [],
        stdoutJson:
          this.probeDurationSec !== null
            ? {
                format: { duration: String(this.probeDurationSec) },
                streams: [
                  { codec_type: 'video', duration: String(this.probeDurationSec) },
                  ...(op.file === 'review.mp4' && this.proxyHasAudio ? [{ codec_type: 'audio', duration: '7.5' }] : []),
                ],
              }
            : {},
      }
    }
    if (op.op === 'review_proxy') {
      if (this.proxyError) throw this.proxyError
      if (!this.proxyBytes) return { outputs: [] }
      const p = join(outDir, 'review.mp4')
      await writeFile(p, this.proxyBytes)
      return { outputs: [{ name: 'review.mp4', path: p, bytes: this.proxyBytes.length }] }
    }
    if (op.op === 'review_audio') {
      if (this.audioError) throw this.audioError
      if (!this.audioBytes) return { outputs: [] }
      const p = join(outDir, 'audio.wav')
      await writeFile(p, this.audioBytes)
      return { outputs: [{ name: 'audio.wav', path: p, bytes: this.audioBytes.length }] }
    }
    if (op.op === 'frames') {
      const outputs = []
      for (let i = 0; i < op.times.length; i++) {
        const p = join(outDir, `frame-${i}.png`)
        const bytes = await makePng(30 + i * 35)
        await writeFile(p, bytes)
        outputs.push({ name: `frame-${i}.png`, path: p, bytes: bytes.length })
      }
      return { outputs }
    }
    throw new Error(`unexpected compose op: ${op.op}`)
  }

  async cleanup(jobId: string): Promise<void> {
    this.cleaned.push(jobId)
  }
}

describe('videoReviewPrep', () => {
  test('videoReviewCapabilityForModel maps Gemini, Codex/GPT, and fallback vision models', () => {
    assert.equal(videoReviewCapabilityForModel('antigravity-gemini-4-neon'), 'native_video')
    assert.equal(videoReviewCapabilityForModel('ANTIGRAVITY-gemini-3-pro'), 'native_video')
    assert.equal(videoReviewCapabilityForModel(STUDIO_CODEX_DIRECTOR), 'frames_and_audio')
    assert.equal(videoReviewCapabilityForModel('gpt-6.3-astra'), 'frames_and_audio')
    assert.equal(videoReviewCapabilityForModel('gpt-5.4'), 'frames_and_audio')
    assert.equal(videoReviewCapabilityForModel('grok-build'), 'frames_only')
    assert.equal(videoReviewCapabilityForModel('k3.1-pro'), 'frames_only')
  })

  test('Gemini native_video builds review_proxy MP4 and optional reference anchor sheet', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-vrev-gem-'))
    try {
      const videoPath = join(tmp, 'clip.mp4')
      await writeFile(videoPath, FAKE_MP4)
      const compose = new FakeComposeRunner(join(tmp, 'work'))
      const ref1 = await makePng(200, 50, 50)

      const prepared = await prepareVideoReviewMedia({
        compose,
        videoPath,
        durationSec: 12.2,
        modelId: 'antigravity-gemini-4-neon',
        refBuffers: [ref1],
        jobIdPrefix: 'qa-gem-1',
      })

      assert.equal(prepared.mode, 'native_video')
      assert.equal(prepared.hasAudio, true)
      assert.equal(prepared.sampledPoints, 0)
      assert.equal(prepared.media?.video?.mediaType, 'video/mp4')
      assert.equal(Buffer.from(prepared.media!.video!.data, 'base64').equals(FAKE_MP4), true)
      assert.equal(prepared.image?.mediaType, 'image/jpeg')
      assert.deepEqual(prepared.referenceLabels, ['R1'])
      assert.equal(prepared.videoDurationSec, 10)
      assert.equal(prepared.audioDurationSec, 7.5)
      assert.equal(compose.ran.length, 2)
      assert.deepEqual(compose.ran[1], { op: 'probe', file: 'review.mp4' })
      assert.deepEqual(compose.ran[0], {
        op: 'review_proxy',
        file: 'clip.mp4',
        maxDurationSec: 13,
        fps: 2,
        height: 360,
      })
      assert.deepEqual(compose.cleaned, compose.prepared)
      compose.proxyHasAudio = false
      const silent = await prepareVideoReviewMedia({
        compose, videoPath, durationSec: 120, modelId: 'antigravity-gemini-4-neon', jobIdPrefix: 'qa-gem-2',
      })
      assert.equal(silent.mode, 'native_video')
      assert.equal(silent.hasAudio, false)
      assert.equal(silent.audioDurationSec, undefined)
      const guidance = buildVideoReviewGuidance(silent.mode, silent.hasAudio, 0, silent)
      assert.match(guidance, /未确认附带音轨/)
      assert.match(guidance, /约 10 秒/)
      assert.doesNotMatch(guidance, /BGM 闪避|含连续画面与原生音轨/)
      assert.deepEqual(compose.cleaned, compose.prepared)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('Gemini native_video falls back smoothly to 6-frame contact sheet on >4MiB proxy or failure', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-vrev-fb-'))
    try {
      const videoPath = join(tmp, 'clip.mp4')
      await writeFile(videoPath, FAKE_MP4)

      // Case 1: oversized proxy (> 4 MiB)
      const composeOversized = new FakeComposeRunner(join(tmp, 'work-over'))
      composeOversized.proxyBytes = Buffer.alloc(reviewProxyMaxBytes + 1024, 1)
      const overRes = await prepareVideoReviewMedia({
        compose: composeOversized,
        videoPath,
        durationSec: 10,
        modelId: 'antigravity-gemini-4-neon',
        jobIdPrefix: 'qa-over',
      })
      assert.equal(overRes.mode, 'frames_only')
      assert.equal(overRes.hasAudio, false)
      assert.equal(overRes.sampledPoints, REVIEW_CLIP_POINTS.length)
      assert.equal(overRes.media, undefined)
      assert.equal(overRes.image?.mediaType, 'image/jpeg')
      assert.deepEqual(
        composeOversized.ran.map((o) => o.op),
        ['review_proxy', 'frames'],
      )
      const framesOp = composeOversized.ran[1] as Extract<ComposeOp, { op: 'frames' }>
      assert.deepEqual(framesOp.times, [0.2, 2, 4, 6, 8, 9.8])
      assert.deepEqual(composeOversized.cleaned, composeOversized.prepared)

      // Case 2: review_proxy throws
      const composeErr = new FakeComposeRunner(join(tmp, 'work-err'))
      composeErr.proxyError = new Error('sandbox unsupported op')
      const errRes = await prepareVideoReviewMedia({
        compose: composeErr,
        videoPath,
        durationSec: 5,
        modelId: 'antigravity-gemini-4-neon',
        jobIdPrefix: 'qa-err',
      })
      assert.equal(errRes.mode, 'frames_only')
      assert.equal(errRes.hasAudio, false)
      assert.equal(errRes.sampledPoints, 6)
      assert.ok(errRes.image?.data)
      assert.deepEqual(composeErr.cleaned, composeErr.prepared)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('Codex frames_and_audio extracts 6 frames + WAV audio, and silently degrades on silent clips', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-vrev-codex-'))
    try {
      const videoPath = join(tmp, 'clip.mp4')
      await writeFile(videoPath, FAKE_MP4)
      const ref1 = await makePng(100, 180, 90)

      // With audio
      const compose = new FakeComposeRunner(join(tmp, 'work-ok'))
      const res = await prepareVideoReviewMedia({
        compose,
        videoPath,
        durationSec: 10,
        modelId: STUDIO_CODEX_DIRECTOR,
        refBuffers: [ref1],
        jobIdPrefix: 'qa-codex-ok',
      })
      assert.equal(res.mode, 'frames_and_audio')
      assert.equal(res.hasAudio, true)
      assert.equal(res.audioDurationSec, 1)
      assert.equal(res.sampledPoints, 6)
      assert.equal(res.image?.mediaType, 'image/jpeg')
      assert.equal(res.media?.audio?.mediaType, 'audio/wav')
      assert.equal(Buffer.from(res.media!.audio!.data, 'base64').equals(FAKE_WAV), true)
      assert.deepEqual(res.candidateLabels, ['F1', 'F2', 'F3', 'F4', 'F5', 'F6'])
      assert.deepEqual(res.referenceLabels, ['R1'])
      const meta = await sharp(Buffer.from(res.image!.data, 'base64')).metadata()
      assert.equal(meta.format, 'jpeg')
      assert.ok((meta.width ?? 0) <= 2048)
      assert.deepEqual(
        compose.ran.map((o) => o.op),
        ['frames', 'review_audio'],
      )
      assert.deepEqual(compose.cleaned, compose.prepared)

      // Silent video (review_audio throws) -> fail-soft to frames_only
      const composeSilent = new FakeComposeRunner(join(tmp, 'work-silent'))
      composeSilent.audioError = new Error('Output file does not contain any stream')
      const silentRes = await prepareVideoReviewMedia({
        compose: composeSilent,
        videoPath,
        durationSec: 10,
        modelId: STUDIO_CODEX_DIRECTOR,
        jobIdPrefix: 'qa-codex-silent',
      })
      assert.equal(silentRes.mode, 'frames_only')
      assert.equal(silentRes.hasAudio, false)
      assert.equal(silentRes.media, undefined)
      assert.equal(silentRes.sampledPoints, 6)
      assert.ok(silentRes.image?.data)
      assert.deepEqual(composeSilent.cleaned, composeSilent.prepared)

      // A WAV header without PCM samples is not evidence of audio.
      composeSilent.audioError = null
      composeSilent.audioBytes = pcmWave(0)
      const emptyWav = await prepareVideoReviewMedia({
        compose: composeSilent, videoPath, durationSec: 10, modelId: STUDIO_CODEX_DIRECTOR, jobIdPrefix: 'qa-no-pcm',
      })
      assert.equal(emptyWav.mode, 'frames_only')
      assert.equal(emptyWav.media, undefined)
      assert.equal(emptyWav.hasAudio, false)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('buildVideoReviewGuidance covers audio checks for native_video and frames_and_audio', () => {
    const gNative = buildVideoReviewGuidance('native_video', true, 1)
    assert.match(gNative, /原生视频流/)
    assert.match(gNative, /片头起幅冻结/)
    assert.match(gNative, /音频清晰度/)
    assert.match(gNative, /BGM 闪避/)
    assert.match(gNative, /R1/)

    const gCodex = buildVideoReviewGuidance('frames_and_audio', true, 2)
    assert.match(gCodex, /6 帧拼图/)
    assert.match(gCodex, /原生 WAV 音轨/)
    assert.match(gCodex, /R1–R2/)
    assert.match(gCodex, /最多覆盖前 60 秒/)
    assert.match(gCodex, /抽样不能证明/)

    const gFrames = buildVideoReviewGuidance('frames_only', false, 0)
    assert.match(gFrames, /未附带音轨/)
    assert.doesNotMatch(gFrames, /BGM 闪避/)
  })

  test('runDirectorVideoInspect resolves nodeId/takeId/assetId, enforces project+user isolation, and bills user', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-vrev-dir-'))
    try {
      const videoPath = join(tmp, 'shot.mp4')
      const imgPath = join(tmp, 'still.png')
      await writeFile(videoPath, FAKE_MP4)
      await writeFile(imgPath, await makePng(120))

      const projectId = randomUUID()
      const userId = '42'
      const nodeId = randomUUID()
      const takeId = randomUUID()
      const foreignTakeId = randomUUID()
      const assetId = randomUUID()
      const imgAssetId = randomUUID()
      const videoSha = 'a'.repeat(64)
      const imgSha = 'b'.repeat(64)

      const pool = {
        query: async (sql: string, params: unknown[]) => {
          if (sql.includes('FROM studio_takes t')) {
            const [tid, pid, uid] = params as [string, string, string]
            if (tid === takeId && pid === projectId && uid === userId) {
              return { rows: [{ id: takeId, blob_sha: videoSha, duration_ms: 8000, version: 2, owner_kind: 'bible' }] }
            }
            return { rows: [] }
          }
          if (sql.includes('FROM studio_assets a')) {
            const [aid, pid, uid] = params as [string, string, string]
            if (pid === projectId && uid === userId) {
              if (aid === assetId) return { rows: [{ id: assetId, name: '粗剪.mp4', blob_sha: videoSha }] }
              if (aid === imgAssetId) return { rows: [{ id: imgAssetId, name: '静图.png', blob_sha: imgSha }] }
            }
            return { rows: [] }
          }
          if (sql.includes('FROM usage_records') || sql.includes('FROM credit_ledger')) {
            return { rows: [{ debited: '15' }] }
          }
          return { rows: [] }
        },
      } as unknown as Pool

      const graph: WorkflowGraphView = {
        nodes: [
          {
            id: nodeId,
            projectId,
            kind: 'gen_video',
            label: '镜头1视频',
            position: { x: 0, y: 0 },
            config: { durationSec: 8 },
            status: 'succeeded',
            stale: false,
            activeTakeId: takeId,
            outputData: { blobSha: videoSha, durationMs: 8000 },
            lastError: null,
            progress: 100,
            progressLabel: '已完成',
            groupId: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        edges: [],
        timeline: { fps: 30, resolution: '1080p', clips: [], audioTracks: [], subtitleTracks: [] } as unknown as WorkflowGraphView['timeline'],
        directorTurns: [],
      }
      const store = {
        getGraph: async (uid: string, pid: string) => {
          assert.equal(uid, userId)
          assert.equal(pid, projectId)
          return graph
        },
      } as unknown as StudioWorkflowStore

      let blobOpenCalls = 0
      const blobs = {
        open: async (uid: bigint, sha: string) => {
          blobOpenCalls++
          assert.equal(uid, 42n)
          if (sha === videoSha) return { path: videoPath, mime: 'video/mp4', bytes: FAKE_MP4.length, sha }
          if (sha === imgSha) return { path: imgPath, mime: 'image/png', bytes: 100, sha }
          return null
        },
      } as unknown as StudioBlobStore

      const compose = new FakeComposeRunner(join(tmp, 'work'))
      const grokCalls: GrokRunInput[] = []
      const grok: GrokRunner = async (inp) => {
        grokCalls.push(inp)
        return {
          text: JSON.stringify({
            verdict: 'needs_trim',
            score: 0.78,
            summary: '主体动作连贯，片尾 0.3s 有冻结建议裁剪',
            visualIssues: [],
            headTailIssues: ['片尾 7.7s-8.0s 轻微冻结'],
            audioIssues: ['口播清晰，BGM 音量平衡'],
            suggestedTrim: { inSec: 0, outSec: 7.7 },
            fixPlan: ['将镜头1 outSec 设为 7.7s'],
          }),
          model: inp.model ?? 'antigravity-gemini-4-neon',
          requestId: inp.requestId,
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            reasoning_output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }
      }

      // 1. Missing compose / blobs / grok returns readable ok:false
      const noCompose = await runDirectorVideoInspect({
        pool,
        store,
        blobs,
        grok,
        userId,
        projectId,
        directorModel: 'antigravity-gemini-4-neon',
        nodeId: 'n1',
      })
      assert.equal(noCompose.ok, false)
      assert.equal(noCompose.costCredits, 0n)

      // 2. Cross-project / unauthorized takeId is rejected before blob access or grok call
      const denied = await runDirectorVideoInspect({
        pool,
        store,
        blobs,
        compose,
        grok,
        userId,
        projectId,
        directorModel: 'antigravity-gemini-4-neon',
        takeId: foreignTakeId,
      })
      assert.equal(denied.ok, false)
      assert.equal(blobOpenCalls, 0)
      assert.equal(grokCalls.length, 0)

      // 3. Non-video asset rejected cleanly
      const notVideo = await runDirectorVideoInspect({
        pool,
        store,
        blobs,
        compose,
        grok,
        userId,
        projectId,
        directorModel: 'antigravity-gemini-4-neon',
        assetId: imgAssetId,
      })
      assert.equal(notVideo.ok, false)
      assert.match(notVideo.summary, /并非视频/)
      assert.equal(grokCalls.length, 0)

      // 4. By node alias "n1" on Gemini -> native_video
      const byNode = await runDirectorVideoInspect({
        pool,
        store,
        blobs,
        compose,
        grok,
        userId,
        projectId,
        directorModel: 'antigravity-gemini-4-neon',
        nodeId: 'n1',
        focus: '重点检查片尾冻结帧与口播同步',
      })
      assert.equal(byNode.ok, true)
      assert.deepEqual(byNode.targetNodeIds, [nodeId])
      assert.equal(byNode.data?.reviewMode, 'native_video')
      assert.equal(byNode.data?.audioInspected, true)
      assert.equal(byNode.costCredits, 15n)
      assert.equal(byNode.data?.verdict, 'needs_trim')
      assert.equal(grokCalls.length, 1)
      assert.equal(grokCalls[0]?.billTo, 'user')
      assert.equal(grokCalls[0]?.media?.video?.mediaType, 'video/mp4')
      assert.match(grokCalls[0]!.prompt, /重点检查片尾冻结帧与口播同步/)

      // 5. By assetId on Codex -> frames_and_audio
      const byAsset = await runDirectorVideoInspect({
        pool,
        store,
        blobs,
        compose,
        grok,
        userId,
        projectId,
        directorModel: STUDIO_CODEX_DIRECTOR,
        assetId,
      })
      assert.equal(byAsset.ok, true)
      assert.equal(byAsset.data?.reviewMode, 'frames_and_audio')
      assert.equal(byAsset.data?.audioInspected, true)
      assert.equal(grokCalls.length, 2)
      assert.equal(grokCalls[1]?.image?.mediaType, 'image/jpeg')
      assert.equal(grokCalls[1]?.media?.audio?.mediaType, 'audio/wav')
      assert.equal(byAsset.data?.audioDurationSec, 1)

      // Re-inspect an existing final, not the latest graph: compare two
      // occurrences of one source and reject a lip claim past the audio stream.
      const rechecked = await runDirectorVideoInspect({
        pool: {
          query: async (sql: string) => sql.includes('FROM studio_takes t') ? { rows: [{
            id: takeId, blob_sha: videoSha, duration_ms: 8000, version: 2, owner_kind: 'final',
            clip_map: [
              { clipId: 'before', nodeId, startSec: 0, endSec: 4, inSec: 1, outSec: 5 },
              { clipId: 'after', nodeId, startSec: 4, endSec: 8, inSec: 0, outSec: 4 },
            ], cues: [{ startSec: 6, endSec: 7, text: '要过桥吗' }],
          }] } : { rows: [] },
        } as unknown as Pool,
        store, blobs, compose, userId, projectId, directorModel: 'antigravity-gemini-4-neon', takeId,
        grok: async req => ({
          ...await grok(req),
          text: JSON.stringify({
            verdict: 'pass', summary: '正常', score: 1, audioInspected: true,
            continuity: [
              { category: 'gaze', atSec: 6, compareSec: 2, evidence: '视线都向右', suggestion: '复核反打' },
              { category: 'lip_sync', atSec: 7.8, evidence: '音画有错位', suggestion: '调整对白' },
            ],
          }),
        }),
      })
      assert.match(grokCalls.at(-1)!.prompt, /要过桥吗/)
      assert.equal(rechecked.data?.verdict, 'needs_review')
      const notes = rechecked.data?.continuity as { clipId: string; compare: { clipId: string } }[]
      assert.equal(notes.length, 1)
      assert.equal(notes[0]?.clipId, 'after')
      assert.equal(notes[0]?.compare.clipId, 'before')

      // A silent proxy may be reviewed visually, but a model's invented audio issues are not evidence.
      compose.proxyHasAudio = false
      const inspect = {
        pool, store, blobs, compose, userId, projectId, directorModel: 'antigravity-gemini-4-neon', nodeId: 'n1',
      }
      const silent = await runDirectorVideoInspect({ ...inspect, grok })
      assert.equal(silent.ok, true)
      assert.equal(silent.data?.audioInspected, false)
      assert.deepEqual(silent.data?.audioIssues, [])
      assert.doesNotMatch(silent.summary, /原生视频\+音频/)

      // Neither prose nor a high score with a missing verdict can certify review.
      compose.proxyHasAudio = true
      for (const text of ['通过审片', '{"summary":"OK","score":1}', '{"verdict":"pass","summary":"OK"}']) {
        const invalid = await runDirectorVideoInspect({
          ...inspect, grok: async input => ({ ...await grok(input), text }),
        })
        assert.equal(invalid.ok, false)
        assert.equal(invalid.data?.verdict, 'unverified')
        assert.equal(invalid.data?.score, undefined)
        assert.equal(invalid.data?.suggestedTrim, undefined)
        assert.equal(invalid.data?.audioInspected, false)
        assert.equal(invalid.costCredits, 15n)
      }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('prepareDirectorReferences prepares video review media for attached video and annotates describeAttachments', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-vrev-att-'))
    try {
      const videoPath = join(tmp, 'upload.mp4')
      await writeFile(videoPath, FAKE_MP4)
      const projectId = randomUUID()
      const userId = '7'
      const assetId = randomUUID()
      const sha = 'c'.repeat(64)
      const pool = {
        query: async () => ({
          rows: [{ id: assetId, name: '成片初版.mp4', blob_sha: sha, mime: 'video/mp4' }],
        }),
      } as unknown as Pool
      const blobs = {
        open: async () => ({ path: videoPath, mime: 'video/mp4', bytes: FAKE_MP4.length, sha }),
      } as unknown as StudioBlobStore
      const compose = new FakeComposeRunner(join(tmp, 'work'))

      const prepared = await prepareDirectorReferences(
        {
          references: [{ key: `asset:${assetId}`, kind: 'video', label: '成片初版.mp4', assetId }],
          projectId,
          userId,
          pool,
          blobs,
          compose,
          directorModel: STUDIO_CODEX_DIRECTOR,
        },
        [],
      )
      assert.equal(prepared.image?.mediaType, 'image/jpeg')
      assert.equal(prepared.media?.audio?.mediaType, 'audio/wav')
      assert.equal(prepared.videoReviewedAssetIds.has(assetId), true)
      assert.equal(prepared.videoReview?.mode, 'frames_and_audio')

      const described = describeAttachments(
        prepared.references,
        true,
        prepared.videoReview ? new Map([[prepared.videoReview.assetId, prepared.videoReview]]) : undefined,
      )
      assert.match(described, /"videoReviewed":true/)
      assert.match(described, /6 帧全片拼图/)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
