import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'

import {
  analyzeAudioEnvelope,
  detectAudioBeats,
  parseLoudnormMeasureStderr,
  parseSceneDetectStderr,
} from '../compose/analyze.js'
import { exportWorkflowTimelineToOtio } from '../compose/otio.js'
import { ComposeRunner, type DockerLike, inProcessHostLock } from '../compose/runner.js'
import { buildCommand, ComposeSpecError } from '../compose/spec.js'
import type { WorkflowTimeline } from '../workflow/types.js'

const SAMPLE_RATE = 8000

/** Generate 8 kHz mono s16le PCM with percussive impulses at the requested BPM. */
function synthDrumPcm(bpm: number, durationSec: number, firstHitSec = 0.25): Buffer {
  const totalSamples = Math.floor(durationSec * SAMPLE_RATE)
  const buf = Buffer.alloc(totalSamples * 2)
  const periodSec = 60 / bpm
  const hitLenSamples = Math.floor(0.06 * SAMPLE_RATE) // 60 ms decaying kick

  for (let t = firstHitSec; t < durationSec - 0.05; t += periodSec) {
    const startSample = Math.floor(t * SAMPLE_RATE)
    for (let k = 0; k < hitLenSamples && startSample + k < totalSamples; k++) {
      const env = Math.exp(-k / (0.015 * SAMPLE_RATE))
      const tone = Math.sin((2 * Math.PI * 110 * k) / SAMPLE_RATE)
      const val = Math.round(env * tone * 28000)
      const cur = buf.readInt16LE((startSample + k) * 2)
      const clamped = Math.max(-32768, Math.min(32767, cur + val))
      buf.writeInt16LE(clamped, (startSample + k) * 2)
    }
  }
  return buf
}

describe('compose/spec scene_detect, loudnorm_measure, and two-pass loudnorm', () => {
  test('buildCommand builds safe scene_detect command with defaults and custom params', () => {
    const defCmd = buildCommand({ op: 'scene_detect', file: 'clip1.mp4' })
    assert.equal(defCmd.captureStderr, true)
    assert.deepEqual(defCmd.outputs, [])
    assert.equal(defCmd.maxOutputBytes, 0)
    assert.equal(defCmd.perFileCapBytes, 0)
    assert.equal(defCmd.timeoutMs, 90_000)
    assert.ok(defCmd.argv.includes('-loglevel'))
    assert.equal(defCmd.argv[defCmd.argv.indexOf('-loglevel') + 1], 'info')
    assert.equal(defCmd.argv[defCmd.argv.indexOf('-t') + 1], '120')
    assert.equal(
      defCmd.argv[defCmd.argv.indexOf('-vf') + 1],
      'scdet=t=12,blackdetect=d=0.25:pic_th=0.98,freezedetect=n=-60dB:d=0.6',
    )
    assert.ok(defCmd.argv.includes('-an'))
    assert.equal(defCmd.argv[defCmd.argv.indexOf('-f') + 1], 'null')
    assert.equal(defCmd.argv.at(-1), '-')

    const custom = buildCommand({
      op: 'scene_detect',
      file: 'clip2.mp4',
      maxDurationSec: 45,
      sceneThreshold: 20,
      blackDurationSec: 0.5,
      freezeDurationSec: 1.2,
    })
    assert.equal(custom.argv[custom.argv.indexOf('-t') + 1], '45')
    assert.equal(
      custom.argv[custom.argv.indexOf('-vf') + 1],
      'scdet=t=20,blackdetect=d=0.5:pic_th=0.98,freezedetect=n=-60dB:d=1.2',
    )

    assert.throws(
      () => buildCommand({ op: 'scene_detect', file: '../escape.mp4' }),
      ComposeSpecError,
    )
    assert.throws(
      () => buildCommand({ op: 'scene_detect', file: 'a.mp4', sceneThreshold: 1 }),
      ComposeSpecError,
    )
    assert.throws(
      () => buildCommand({ op: 'scene_detect', file: 'a.mp4', maxDurationSec: 999 }),
      ComposeSpecError,
    )
  })

  test('buildCommand builds loudnorm_measure command and validates targetLufs', () => {
    const cmd = buildCommand({ op: 'loudnorm_measure', file: 'mix.mp4' })
    assert.equal(cmd.captureStderr, true)
    assert.deepEqual(cmd.outputs, [])
    assert.equal(cmd.maxOutputBytes, 0)
    assert.equal(cmd.perFileCapBytes, 0)
    assert.equal(cmd.timeoutMs, 90_000)
    assert.equal(
      cmd.argv[cmd.argv.indexOf('-af') + 1],
      'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json',
    )

    const custom = buildCommand({ op: 'loudnorm_measure', file: 'mix.mp4', targetLufs: -14 })
    assert.equal(
      custom.argv[custom.argv.indexOf('-af') + 1],
      'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json',
    )

    assert.throws(
      () => buildCommand({ op: 'loudnorm_measure', file: 'mix.mp4', targetLufs: -30 }),
      ComposeSpecError,
    )
  })

  test('buildCompose preserves single-pass loudnorm and appends two-pass linear params when measured', () => {
    const baseSpec = {
      width: 1280,
      height: 720,
      fps: 30 as const,
      clips: [{ file: 'c1.mp4', inSec: 0, outSec: 4 }],
      voice: [{ file: 'v1.wav', startSec: 0 }],
    }

    const singlePass = buildCommand({
      op: 'compose',
      spec: { ...baseSpec, loudness: { targetLufs: -16 } },
    })
    const fc1 = singlePass.argv[singlePass.argv.indexOf('-filter_complex') + 1]!
    assert.ok(fc1.includes('loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000'))
    assert.ok(!fc1.includes('measured_I='))

    const twoPass = buildCommand({
      op: 'compose',
      spec: {
        ...baseSpec,
        loudness: {
          targetLufs: -14,
          measured: {
            inputI: -22.5,
            inputTp: -3.2,
            inputLra: 6.4,
            inputThresh: -33.1,
            targetOffset: 0.15,
          },
        },
      },
    })
    const fc2 = twoPass.argv[twoPass.argv.indexOf('-filter_complex') + 1]!
    assert.ok(
      fc2.includes(
        'loudnorm=I=-14:TP=-1.5:LRA=11:measured_I=-22.5:measured_TP=-3.2:measured_LRA=6.4:measured_thresh=-33.1:linear=true:offset=0.15,aresample=48000',
      ),
    )

    assert.throws(
      () =>
        buildCommand({
          op: 'compose',
          spec: {
            ...baseSpec,
            loudness: {
              targetLufs: -16,
              measured: { inputI: 5, inputTp: -1, inputLra: 5, inputThresh: -30 },
            },
          },
        }),
      ComposeSpecError,
    )
  })
})

describe('compose/runner captureStderr support', () => {
  test('ComposeRunner returns stderrText only when cmd.captureStderr is true', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc-dsp-runner-'))
    try {
      const makeDocker = (stderrPayload: string, stdoutPayload = ''): DockerLike => ({
        async createContainer() {
          const stream = new PassThrough()
          return {
            async attach() {
              return stream
            },
            async start() {
              setImmediate(() => {
                stream.end()
              })
            },
            async wait() {
              return { StatusCode: 0 }
            },
            async kill() {},
            async remove() {},
          } as unknown as Awaited<ReturnType<DockerLike['createContainer']>>
        },
        async listContainers() {
          return []
        },
        getContainer() {
          throw new Error('not expected')
        },
        modem: {
          demuxStream(stream, out, err) {
            stream.resume()
            if (stdoutPayload) out.write(Buffer.from(stdoutPayload))
            if (stderrPayload) err.write(Buffer.from(stderrPayload))
          },
        },
      })

      const imageId = `sha256:${'a'.repeat(64)}`
      const jobId = 'job-12345678'

      const runner1 = new ComposeRunner({
        docker: makeDocker('[scdet @ 0x1] lavfi.scd.score: 21.5, lavfi.scd.time: 2.5\n'),
        imageId,
        root,
        chownOutput: false,
        hostLock: inProcessHostLock(),
        freeBytes: async () => 10 * 1024 * 1024 * 1024,
      })
      const { inDir } = await runner1.prepare(jobId)
      await writeFile(join(inDir, 'clip.mp4'), Buffer.from('0000ftypmp42'))

      const res1 = await runner1.run(jobId, { op: 'scene_detect', file: 'clip.mp4' })
      assert.deepEqual(res1.outputs, [])
      assert.ok(res1.stderrText?.includes('lavfi.scd.score: 21.5'))

      const runner2 = new ComposeRunner({
        docker: makeDocker('ignored stderr', '{"format":{"duration":"5.0"}}'),
        imageId,
        root,
        chownOutput: false,
        hostLock: inProcessHostLock(),
        freeBytes: async () => 10 * 1024 * 1024 * 1024,
      })
      const res2 = await runner2.run(jobId, { op: 'probe', file: 'clip.mp4' })
      assert.equal('stderrText' in res2, false)
      assert.deepEqual(res2.stdoutJson, { format: { duration: '5.0' } })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('compose/analyze video cut, loudnorm, and beat DSP', () => {
  test('parseSceneDetectStderr parses scdet, blackdetect, freezedetect and computes safe trims', () => {
    const stderr = [
      '[blackdetect @ 0x55a1] black_start:0 black_end:0.45 black_duration:0.45',
      '[scdet @ 0x55a2] lavfi.scd.mafd: 8.12, lavfi.scd.score: 18.42, lavfi.scd.time: 2.133',
      '[scdet @ 0x55a2] lavfi.scd.score: 31.7, lavfi.scd.time: 5.5',
      '[freezedetect @ 0x55a3] lavfi.freezedetect.freeze_start: 8.8',
      '[freezedetect @ 0x55a3] lavfi.freezedetect.freeze_duration: 1.2',
      '[freezedetect @ 0x55a3] lavfi.freezedetect.freeze_end: 10.0',
    ].join('\n')

    const res = parseSceneDetectStderr(stderr, 10)
    assert.equal(res.durationSec, 10)
    assert.deepEqual(res.sceneCuts, [
      { timeSec: 2.133, score: 18.42 },
      { timeSec: 5.5, score: 31.7 },
    ])
    assert.deepEqual(res.blackRanges, [{ startSec: 0, endSec: 0.45 }])
    assert.deepEqual(res.freezeRanges, [{ startSec: 8.8, endSec: 10 }])
    assert.equal(res.suggestedTrimInSec, 0.45)
    assert.equal(res.suggestedTrimOutSec, 8.8)

    // All-black clip keeps at least 0.5s valid range (falls back to full span)
    const allBlack = parseSceneDetectStderr(
      '[blackdetect @ 0x1] black_start:0 black_end:3.0 black_duration:3.0',
      3,
    )
    assert.equal(allBlack.suggestedTrimInSec, 0)
    assert.equal(allBlack.suggestedTrimOutSec, 3)

    // Empty / invalid duration handled safely
    const empty = parseSceneDetectStderr('', 0)
    assert.equal(empty.durationSec, 0)
    assert.deepEqual(empty.sceneCuts, [])
  })

  test('parseLoudnormMeasureStderr extracts trailing JSON and rejects -inf / malformed blocks', () => {
    const validStderr = [
      'Input #0, mp4, from "/work/in/a.mp4":',
      'Stream mapping: {not json}',
      '[Parsed_loudnorm_0 @ 0x7f] ',
      '{',
      '  "input_i" : "-21.34",',
      '  "input_tp" : "-2.85",',
      '  "input_lra" : "7.20",',
      '  "input_thresh" : "-32.10",',
      '  "output_i" : "-16.01",',
      '  "output_tp" : "-1.50",',
      '  "output_lra" : "6.10",',
      '  "output_thresh" : "-26.50",',
      '  "normalization_type" : "dynamic",',
      '  "target_offset" : "0.01"',
      '}',
    ].join('\n')

    assert.deepEqual(parseLoudnormMeasureStderr(validStderr), {
      inputI: -21.34,
      inputTp: -2.85,
      inputLra: 7.2,
      inputThresh: -32.1,
      targetOffset: 0.01,
    })

    const silentStderr = `{
      "input_i" : "-inf",
      "input_tp" : "-inf",
      "input_lra" : "0.00",
      "input_thresh" : "-inf",
      "target_offset" : "inf"
    }`
    assert.equal(parseLoudnormMeasureStderr(silentStderr), null)
    assert.equal(parseLoudnormMeasureStderr('no json here'), null)
  })

  test('detectAudioBeats detects 120 BPM synthetic drums accurately and handles silence/short PCM', () => {
    const pcm120 = synthDrumPcm(120, 8, 0.25)
    const res120 = detectAudioBeats(pcm120, 8)
    assert.equal(res120.durationSec, 8)
    assert.ok(
      res120.estimatedBpm !== null && res120.estimatedBpm >= 116 && res120.estimatedBpm <= 124,
      `expected BPM in [116, 124], got ${res120.estimatedBpm}`,
    )
    assert.ok(res120.confidence >= 0.4, `expected confidence >= 0.4, got ${res120.confidence}`)
    assert.ok(res120.onsetTimestampsSec.length >= 12)
    assert.ok(res120.beatTimestampsSec.length >= 12)
    assert.equal(
      res120.downbeatTimestampsSec.length,
      Math.ceil(res120.beatTimestampsSec.length / 4),
    )

    // Verify beats align closely with the 0.5s grid starting at 0.25s
    const alignedCount = res120.beatTimestampsSec.filter((t) => {
      const k = Math.round((t - 0.25) / 0.5)
      return Math.abs(t - (0.25 + k * 0.5)) <= 0.055
    }).length
    assert.ok(
      alignedCount >= Math.floor(res120.beatTimestampsSec.length * 0.8),
      `expected >=80% beats aligned to 120 BPM grid, got ${alignedCount}/${res120.beatTimestampsSec.length}`,
    )

    // Respect maxBeats option
    const capped = detectAudioBeats(pcm120, 8, { maxBeats: 6 })
    assert.equal(capped.beatTimestampsSec.length, 6)

    // Silence returns null BPM and empty arrays
    const silence = Buffer.alloc(SAMPLE_RATE * 4 * 2)
    const silentRes = detectAudioBeats(silence, 4)
    assert.equal(silentRes.estimatedBpm, null)
    assert.equal(silentRes.confidence, 0)
    assert.deepEqual(silentRes.beatTimestampsSec, [])

    // Too short (<1.5s) returns null BPM safely
    const shortPcm = synthDrumPcm(120, 1.0, 0.2)
    const shortRes = detectAudioBeats(shortPcm, 1.0)
    assert.equal(shortRes.estimatedBpm, null)
    assert.equal(shortRes.confidence, 0)

    // Backward-compatible analyzeAudioEnvelope still works
    const env = analyzeAudioEnvelope(pcm120, 8)
    assert.equal(env.durationSec, 8)
    assert.ok(env.peakTimestampsSec.length > 0)
  })
})

describe('compose/otio OpenTimelineIO Timeline.1 export', () => {
  test('exportWorkflowTimelineToOtio builds valid Timeline.1 with transitions, gaps, and metadata', () => {
    const timeline: WorkflowTimeline = {
      composeNodeId: 'node-compose',
      resolution: '1080p',
      subtitles: 'burn',
      clips: [
        {
          id: 'c1',
          nodeId: 'n1',
          blobSha: 'sha-clip-1',
          label: 'Shot 1',
          inSec: 0.5,
          outSec: 4.5,
          durationSec: 5,
          transition: 'cut',
        },
        {
          id: 'c2',
          nodeId: 'n2',
          label: 'Shot 2',
          inSec: 0,
          outSec: 3,
          durationSec: 4,
          transition: 'fade',
          volume: 0.8,
        },
        {
          id: 'c3',
          label: 'Shot 3',
          inSec: 1,
          outSec: 4,
          durationSec: 5,
          transition: 'dissolve',
        },
      ],
      audioTracks: [
        {
          id: 'a-voice',
          kind: 'voice',
          nodeId: 'nv1',
          label: 'Narration 1',
          startSec: 1.5,
          durationSec: 3.0,
          gain: 1.0,
          fadeInSec: 0.1,
          fadeOutSec: 0.2,
        },
        {
          id: 'a-music',
          kind: 'music',
          label: 'BGM',
          startSec: 0,
          durationSec: 10,
          inSec: 2,
          outSec: 12,
          gain: 0.4,
          ducking: true,
          fadeInSec: 1,
          fadeOutSec: 2,
        },
        {
          id: 'a-sfx',
          kind: 'sfx',
          label: 'Whoosh',
          startSec: 3.8,
          durationSec: 0.8,
          gain: 0.9,
        },
      ],
    }

    const doc = exportWorkflowTimelineToOtio({
      projectTitle: 'Demo Film',
      fps: 24,
      timeline,
      clipSources: new Map([['c2', 'file:///media/shot2.mp4']]),
      audioSources: new Map([['a-voice', 'file:///media/voice1.wav']]),
    })

    assert.equal(doc.OTIO_SCHEMA, 'Timeline.1')
    assert.equal(doc.name, 'Demo Film')
    assert.equal(doc.global_start_time.OTIO_SCHEMA, 'RationalTime.1')
    assert.equal(doc.global_start_time.rate, 24)
    assert.equal(doc.tracks.OTIO_SCHEMA, 'Stack.1')

    // 1 Video track + 3 Audio tracks (voice, music, sfx)
    assert.equal(doc.tracks.children.length, 4)
    const [video, voice, music, sfx] = doc.tracks.children
    assert.equal(video?.kind, 'Video')
    assert.equal(voice?.kind, 'Audio')
    assert.equal(music?.kind, 'Audio')
    assert.equal(sfx?.kind, 'Audio')

    // Video track: Clip1, Transition(fade), Clip2, Transition(dissolve), Clip3
    assert.deepEqual(
      video?.children.map((c) => c.OTIO_SCHEMA),
      ['Clip.2', 'Transition.1', 'Clip.2', 'Transition.1', 'Clip.2'],
    )
    const clip1 = video?.children[0]
    const clip2 = video?.children[2]
    assert.equal(clip1?.OTIO_SCHEMA, 'Clip.2')
    assert.equal(clip2?.OTIO_SCHEMA, 'Clip.2')
    if (clip1?.OTIO_SCHEMA === 'Clip.2' && clip2?.OTIO_SCHEMA === 'Clip.2') {
      assert.equal(clip1.media_reference.target_url, 'clarvy://blob/sha-clip-1')
      assert.equal(clip1.source_range.start_time.value, 12) // 0.5s * 24fps
      assert.equal(clip1.source_range.duration.value, 96) // 4s * 24fps
      assert.equal(clip2.media_reference.target_url, 'file:///media/shot2.mp4')
    }

    // Voice track: Gap(1.5s) + Clip(3.0s) with clarvy metadata
    assert.deepEqual(
      voice?.children.map((c) => c.OTIO_SCHEMA),
      ['Gap.1', 'Clip.2'],
    )
    const voiceGap = voice?.children[0]
    const voiceClip = voice?.children[1]
    if (voiceGap?.OTIO_SCHEMA === 'Gap.1' && voiceClip?.OTIO_SCHEMA === 'Clip.2') {
      assert.equal(voiceGap.source_range.duration.value, 36) // 1.5s * 24fps
      assert.equal(voiceClip.media_reference.target_url, 'file:///media/voice1.wav')
      const meta = voiceClip.metadata.clarvy as Record<string, unknown>
      assert.equal(meta.gain, 1.0)
      assert.equal(meta.fadeInSec, 0.1)
      assert.equal(meta.fadeOutSec, 0.2)
      assert.equal(meta.editedBy, 'clarvy-editor')
    }

    // Music track: no leading gap, preserves ducking in metadata.clarvy
    assert.deepEqual(
      music?.children.map((c) => c.OTIO_SCHEMA),
      ['Clip.2'],
    )
    const musicClip = music?.children[0]
    if (musicClip?.OTIO_SCHEMA === 'Clip.2') {
      assert.equal(musicClip.source_range.start_time.value, 48) // 2s * 24fps
      const meta = musicClip.metadata.clarvy as Record<string, unknown>
      assert.equal(meta.ducking, true)
      assert.equal(meta.gain, 0.4)
    }

    // SFX track: Gap(3.8s) + Clip(0.8s)
    assert.deepEqual(
      sfx?.children.map((c) => c.OTIO_SCHEMA),
      ['Gap.1', 'Clip.2'],
    )
  })
})
