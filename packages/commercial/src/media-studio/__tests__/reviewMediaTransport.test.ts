import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable, type Writable } from 'node:stream'
import { after, describe, it } from 'node:test'
import {
  DIRECTOR_AUDIO_MEDIA_TYPES as PORTS_AUDIO_TYPES,
  DIRECTOR_VIDEO_MEDIA_TYPES as PORTS_VIDEO_TYPES,
} from '../../grok/visionPorts.js'
import {
  DIRECTOR_AUDIO_MEDIA_TYPES,
  DIRECTOR_VIDEO_MEDIA_TYPES,
  GrokRunError,
  STUDIO_CODEX_DIRECTOR,
} from '../../grok/visionProxy.js'
import { createAntigravityDirectorAdapter } from '../../http/proxy/antigravityDirectorAdapter.js'
import {
  type CanonicalRequest,
  type CanonicalStreamEvent,
  encodeToGeminiRequest,
  encodeToOpenAiResponsesRequest,
} from '../../http/proxy/canonicalIr/index.js'
import { createStudioDirector } from '../../http/proxy/studioDirectorAdapter.js'
import { PILOT_HELIUM_MODEL } from '../../platformDefaults.js'
import {
  ComposeRunner,
  ComposeRunnerError,
  type DockerLike,
  inProcessHostLock,
} from '../compose/runner.js'
import { ComposeSpecError, OUTPUT_CAP, buildCommand } from '../compose/spec.js'

const SAMPLE_VIDEO_B64 = 'AAAAIGZ0eXBpc29tAAACAGlzb21pc28y'
const SAMPLE_AUDIO_B64 = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA'
const SAMPLE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk'
const VALID_WAV_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x24, 0x00, 0x00, 0x00, // chunk size
  0x57, 0x41, 0x56, 0x45, // WAVE
  0x66, 0x6d, 0x74, 0x20, // fmt
])

function makeFakeDocker(opts: {
  outDir: string
  write: (outDir: string) => Promise<void>
}): DockerLike {
  const docker = {
    modem: {
      demuxStream(stream: NodeJS.ReadableStream, out: Writable, _err: Writable) {
        stream.on('data', (chunk: Buffer) => out.write(chunk))
      },
    },
    async createContainer() {
      const stream = new PassThrough()
      return {
        async attach() {
          return stream
        },
        async start() {
          await opts.write(opts.outDir)
          stream.end()
        },
        async wait() {
          return { StatusCode: 0 }
        },
        async kill() {},
        async remove() {},
      }
    },
    async listContainers() {
      return []
    },
    getContainer() {
      return { async remove() {} }
    },
  }
  return docker as unknown as DockerLike
}

describe('reviewMediaTransport: native video & audio transport', () => {
  it('exports DirectorInlineMedia MIME constants from both visionPorts and visionProxy', () => {
    assert.deepEqual(DIRECTOR_VIDEO_MEDIA_TYPES, ['video/mp4', 'video/webm'])
    assert.deepEqual(DIRECTOR_AUDIO_MEDIA_TYPES, ['audio/wav', 'audio/mpeg'])
    assert.strictEqual(DIRECTOR_VIDEO_MEDIA_TYPES, PORTS_VIDEO_TYPES)
    assert.strictEqual(DIRECTOR_AUDIO_MEDIA_TYPES, PORTS_AUDIO_TYPES)
  })

  it('encodes Gemini inlineData for video/mp4 and OpenAI Responses input_audio audio_url for audio/wav', () => {
    const req: CanonicalRequest = {
      model: 'antigravity-gemini-4-neon',
      system: ['Review clip'],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'media', mediaType: 'video/mp4', data: SAMPLE_VIDEO_B64 },
            { type: 'media', mediaType: 'audio/wav', data: SAMPLE_AUDIO_B64 },
            { type: 'text', text: 'Check continuity and sync' },
          ],
        },
      ],
      tools: [],
      stream: true,
    }

    const gem = encodeToGeminiRequest(req)
    const gemContents = gem.contents as Array<{ parts: Array<Record<string, unknown>> }>
    assert.deepEqual(gemContents[0]?.parts, [
      { inlineData: { mimeType: 'video/mp4', data: SAMPLE_VIDEO_B64 } },
      { inlineData: { mimeType: 'audio/wav', data: SAMPLE_AUDIO_B64 } },
      { text: 'Check continuity and sync' },
    ])

    const oa = encodeToOpenAiResponsesRequest(req, STUDIO_CODEX_DIRECTOR, { codexBackend: true })
    const oaInput = oa.input as Array<{ content: Array<Record<string, unknown>> }>
    assert.deepEqual(oaInput[0]?.content, [
      { type: 'input_audio', audio_url: `data:audio/wav;base64,${SAMPLE_AUDIO_B64}` },
      { type: 'input_text', text: 'Check continuity and sync' },
    ])
  })

  it('antigravityDirectorAdapter forwards video, audio, image, text in order and blocks pilot media', async () => {
    const captured: CanonicalRequest[] = []
    const adapter = createAntigravityDirectorAdapter({
      clientSecret: () => 'secret',
      driver: async (ctx) => {
        captured.push(ctx.canonicalRequest)
        async function* events(): AsyncGenerator<CanonicalStreamEvent> {
          yield { type: 'text_delta', text: '{"ok":true}' }
          yield {
            type: 'message_end',
            stopReason: 'stop',
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              thoughtsTokens: 5,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          }
        }
        return {
          ok: true,
          mode: 'canonical_stream',
          events: events(),
          accountId: 1n,
          upstreamProtocol: 'gemini',
        }
      },
    })

    const res = await adapter.runAntigravityDirector({
      userId: 9n,
      requestId: 'review-ag-1',
      canonicalModel: 'antigravity-gemini-4-neon',
      upstreamModel: 'gemini-4-neon-high',
      prompt: '检查首尾废帧与音画同步',
      image: { mediaType: 'image/png', data: SAMPLE_PNG_B64 },
      media: {
        video: { mediaType: 'video/mp4', data: SAMPLE_VIDEO_B64 },
        audio: { mediaType: 'audio/wav', data: SAMPLE_AUDIO_B64 },
      },
    })
    assert.equal(res.text, '{"ok":true}')
    assert.deepEqual(captured[0]?.messages[0]?.content, [
      { type: 'media', mediaType: 'video/mp4', data: SAMPLE_VIDEO_B64 },
      { type: 'media', mediaType: 'audio/wav', data: SAMPLE_AUDIO_B64 },
      { type: 'image', mediaType: 'image/png', data: SAMPLE_PNG_B64 },
      { type: 'text', text: '检查首尾废帧与音画同步' },
    ])

    const pilotAdapter = createAntigravityDirectorAdapter({
      clientSecret: () => '',
      desktopPilot: { userId: 9n, maxTokens: 3072 },
      driver: async () => assert.fail('pilot must reject media before calling driver'),
    })
    await assert.rejects(
      () =>
        pilotAdapter.runAntigravityDirector({
          userId: 9n,
          requestId: 'pilot-media-reject',
          canonicalModel: PILOT_HELIUM_MODEL,
          upstreamModel: 'gemini-helium-low',
          prompt: 'JSON',
          media: { video: { mediaType: 'video/mp4', data: SAMPLE_VIDEO_B64 } },
        }),
      (err: unknown) => err instanceof GrokRunError && err.status === 403 && err.code === 'PILOT_FORBIDDEN',
    )
  })

  it('studioDirectorAdapter forwards image + input_audio (audio_url) + text and drops video', async () => {
    let wireBody: Record<string, unknown> = {}
    const director = createStudioDirector({
      pickAccount: async () => 11n,
      getTokenSnapshot: async () =>
        ({ token: Buffer.from('tok'), refresh: null, expires_at: null }) as never,
      resolveEgress: async () => ({ dispatcher: undefined }) as never,
      selectOpenAiApiKey: async () => null,
      requestFn: (async (_url: unknown, init: { body: string }) => {
        wireBody = JSON.parse(init.body)
        const events = [
          { type: 'response.created', response: { id: 'resp_audio', model: STUDIO_CODEX_DIRECTOR } },
          { type: 'response.output_text.delta', delta: '音画同步正常' },
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              usage: {
                input_tokens: 90,
                output_tokens: 15,
                output_tokens_details: { reasoning_tokens: 3 },
              },
            },
          },
        ]
        return {
          statusCode: 200,
          body: Readable.from(events.map((ev) => Buffer.from(`data: ${JSON.stringify(ev)}\n\n`))),
        }
      }) as never,
    })

    const res = await director.runCodexDirector({
      userId: 4n,
      requestId: 'codex-audio-1',
      canonicalModel: STUDIO_CODEX_DIRECTOR,
      upstreamModel: STUDIO_CODEX_DIRECTOR,
      prompt: '检查6帧拼图与音轨',
      image: { mediaType: 'image/png', data: SAMPLE_PNG_B64 },
      media: {
        video: { mediaType: 'video/mp4', data: SAMPLE_VIDEO_B64 },
        audio: { mediaType: 'audio/wav', data: SAMPLE_AUDIO_B64 },
      },
    })

    assert.equal(res.text, '音画同步正常')
    const input = wireBody.input as Array<{ role: string; content: Array<Record<string, unknown>> }>
    assert.deepEqual(input[0]?.content, [
      { type: 'input_image', image_url: `data:image/png;base64,${SAMPLE_PNG_B64}` },
      { type: 'input_audio', audio_url: `data:audio/wav;base64,${SAMPLE_AUDIO_B64}` },
      { type: 'input_text', text: '检查6帧拼图与音轨' },
    ])
  })

  it('compose/spec builds bounded review_proxy and review_audio commands and validates ranges', () => {
    assert.equal(OUTPUT_CAP.reviewProxy, 4 * 1024 * 1024)
    assert.equal(OUTPUT_CAP.reviewAudio, 4 * 1024 * 1024)

    const proxy = buildCommand({
      op: 'review_proxy',
      file: 'cut.mp4',
      maxDurationSec: 45,
      fps: 2,
      height: 361,
    })
    assert.deepEqual(proxy.outputs, ['review.mp4'])
    assert.equal(proxy.timeoutMs, 60_000)
    assert.equal(proxy.maxOutputBytes, OUTPUT_CAP.reviewProxy)
    assert.equal(proxy.perFileCapBytes, OUTPUT_CAP.reviewProxy)
    assert.deepEqual(proxy.argv, [
      'ffmpeg',
      '-filter_threads',
      '2',
      '-filter_complex_threads',
      '2',
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-t',
      '45',
      '-threads',
      '1',
      '-i',
      '/work/in/cut.mp4',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-vf',
      'scale=w=-2:h=361:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2',
      '-r',
      '2',
      '-threads',
      '4',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '30',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '1',
      '-ar',
      '24000',
      '-b:a',
      '48k',
      '-movflags',
      '+faststart',
      '-fs',
      String(OUTPUT_CAP.reviewProxy),
      '/work/out/review.mp4',
    ])

    const audio = buildCommand({
      op: 'review_audio',
      file: 'cut.mp4',
      maxDurationSec: 30,
    })
    assert.deepEqual(audio.outputs, ['audio.wav'])
    assert.equal(audio.timeoutMs, 45_000)
    assert.equal(audio.maxOutputBytes, OUTPUT_CAP.reviewAudio)
    assert.equal(audio.perFileCapBytes, OUTPUT_CAP.reviewAudio)
    assert.deepEqual(audio.argv, [
      'ffmpeg',
      '-filter_threads',
      '2',
      '-filter_complex_threads',
      '2',
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-t',
      '30',
      '-threads',
      '1',
      '-i',
      '/work/in/cut.mp4',
      '-vn',
      '-map',
      '0:a:0',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      'wav',
      '-fs',
      String(OUTPUT_CAP.reviewAudio),
      '/work/out/audio.wav',
    ])

    // Defaults work cleanly
    assert.equal(buildCommand({ op: 'review_proxy', file: 'cut.mp4' }).outputs[0], 'review.mp4')
    assert.equal(buildCommand({ op: 'review_audio', file: 'cut.mp4' }).outputs[0], 'audio.wav')

    // Invalid parameters fail loudly
    for (const bad of [
      { op: 'review_proxy', file: '../etc/passwd' },
      { op: 'review_proxy', file: 'cut.mp4', maxDurationSec: 0 },
      { op: 'review_proxy', file: 'cut.mp4', maxDurationSec: 91 },
      { op: 'review_proxy', file: 'cut.mp4', fps: 0.4 },
      { op: 'review_proxy', file: 'cut.mp4', fps: 5 },
      { op: 'review_proxy', file: 'cut.mp4', height: 179 },
      { op: 'review_proxy', file: 'cut.mp4', height: 481 },
      { op: 'review_audio', file: '../bad.mp4' },
      { op: 'review_audio', file: 'cut.mp4', maxDurationSec: 0 },
      { op: 'review_audio', file: 'cut.mp4', maxDurationSec: 61 },
    ] as const) {
      assert.throws(() => buildCommand(bad), ComposeSpecError)
    }
  })

  describe('ComposeRunner .wav magic check for review_audio', () => {
    const roots: string[] = []
    after(async () => {
      for (const r of roots) await rm(r, { recursive: true, force: true })
    })
    const IMAGE = `sha256:${'b'.repeat(64)}`

    it('accepts valid RIFF/WAVE header and rejects non-WAV bytes', async () => {
      const root = await mkdtemp(join(tmpdir(), 'oc-review-wav-'))
      roots.push(root)
      const lock = inProcessHostLock()
      const base = new ComposeRunner({
        hostLock: lock,
        docker: makeFakeDocker({ outDir: root, write: async () => {} }),
        imageId: IMAGE,
        root,
        chownOutput: false,
      })

      const jobOk = 'review-wav-ok01'
      const prepOk = await base.prepare(jobOk)
      await writeFile(join(prepOk.inDir, 'cut.mp4'), 'video')
      const okRunner = new ComposeRunner({
        hostLock: lock,
        docker: makeFakeDocker({
          outDir: prepOk.outDir,
          write: async (o) => writeFile(join(o, 'audio.wav'), VALID_WAV_BYTES),
        }),
        imageId: IMAGE,
        root,
        chownOutput: false,
      })
      const okRes = await okRunner.run(jobOk, { op: 'review_audio', file: 'cut.mp4', maxDurationSec: 15 })
      assert.equal(okRes.outputs.length, 1)
      assert.equal(okRes.outputs[0]?.name, 'audio.wav')

      const jobBad = 'review-wav-bad1'
      const prepBad = await base.prepare(jobBad)
      await writeFile(join(prepBad.inDir, 'cut.mp4'), 'video')
      const badRunner = new ComposeRunner({
        hostLock: lock,
        docker: makeFakeDocker({
          outDir: prepBad.outDir,
          write: async (o) => writeFile(join(o, 'audio.wav'), Buffer.from('NOT_A_WAV_HEADER!!')),
        }),
        imageId: IMAGE,
        root,
        chownOutput: false,
      })
      await assert.rejects(
        () => badRunner.run(jobBad, { op: 'review_audio', file: 'cut.mp4', maxDurationSec: 15 }),
        (err: unknown) =>
          err instanceof ComposeRunnerError &&
          err.code === 'COMPOSE_OUTPUT' &&
          err.message.includes('failed the magic check'),
      )
    })
  })
})
