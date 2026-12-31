import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { OUTPUT_CAP, buildCommand, isSpeechTrackHeader, type ComposeOp } from '../compose/spec.js'
import type { ComposeRunnerLike } from '../orchestrator/compose.js'
import { prepareStudioSpeech } from '../workflow/studioSpeech.js'

function pcm() {
  const bytes = Buffer.alloc(44 + 32000)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(32000, 40)
  return bytes
}

// Empty MPEG-2 Layer III frames: 576 samples at 16 kHz, 144 bytes at 32 kb/s.
function encoded(count: number) {
  const frame = Buffer.alloc(144)
  frame.set([0xff, 0xf3, 0x48, 0xc4])
  return Buffer.alloc(count * frame.length, frame)
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-speech-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'blob')
  const ops: ComposeOp[] = []
  const cleaned: string[] = []
  const options = { output: encoded(100), duration: 1200, fail: false }
  const sandbox: ComposeRunnerLike = {
    configured: () => true,
    async prepare(id) {
      const job = join(dir, id)
      await mkdir(job)
      return { inDir: job, outDir: job }
    },
    async run(id, op, signal) {
      signal?.throwIfAborted()
      ops.push(op)
      if (op.op === 'probe') {
        return { outputs: [], stdoutJson: { streams: [{ codec_type: 'audio', duration: options.duration }] } }
      }
      assert.equal(op.op, 'speech_track')
      if (options.fail) throw new Error('no audio stream')
      const dest = join(dir, id, 'speech.mp3')
      await writeFile(dest, options.output)
      return { outputs: [{ name: 'speech.mp3', path: dest, bytes: options.output.length }] }
    },
    async cleanup(id) {
      cleaned.push(id)
      await rm(join(dir, id), { recursive: true, force: true })
    },
  }
  return { path, sandbox, options, ops, cleaned }
}

describe('whole studio speech tracks', () => {
  test('fixed, bounded sandbox argv strips metadata and requires a real full-length audio track', () => {
    const spec = buildCommand({ op: 'speech_track', file: 'source.mp4' })
    assert.deepEqual(spec.outputs, ['speech.mp3'])
    assert.equal(spec.perFileCapBytes, 6 * 1024 * 1024)
    assert.equal(spec.maxOutputBytes, spec.perFileCapBytes)
    assert.equal(spec.argv.includes('-t'), false)
    assert.equal(spec.argv.at(-1), '/work/out/speech.mp3')
    for (const [key, value] of Object.entries({
      '-map': '0:a:0', '-ac': '1', '-ar': '16000', '-c:a': 'libmp3lame', '-b:a': '32k',
      '-map_metadata': '-1', '-map_chapters': '-1', '-write_xing': '0', '-id3v2_version': '0',
      '-protocol_whitelist': 'file', '-fs': String(spec.perFileCapBytes),
    })) {
      assert.equal(spec.argv[spec.argv.indexOf(key) + 1], value)
    }
    assert.throws(() => buildCommand({ op: 'speech_track', file: '../outside.mp4' }))
    assert.ok(isSpeechTrackHeader(encoded(2)))
    assert.equal(isSpeechTrackHeader(pcm()), false)
  })

  test('passes through PCM and MP3 unchanged including silence, without a sandbox', async t => {
    const { path } = await fixture(t)
    for (const [mime, bytes, durationMs] of [
      ['audio/wav', pcm(), 1000],
      ['audio/mpeg', encoded(100), 3600],
      ['audio/mpeg', Buffer.concat([Buffer.from('ID3\x03\0\0\0\0\0\0'), encoded(100)]), 3600],
    ] as const) {
      await writeFile(path, bytes)
      assert.deepEqual(await prepareStudioSpeech({ path, mime }, undefined), { bytes, mime, durationMs })
      await writeFile(path, bytes.subarray(0, bytes.length - 1))
      assert.equal(await prepareStudioSpeech({ path, mime }, undefined), null)
    }
  })

  test('rejects false MIME, malformed headers, links and overlong direct tracks', async t => {
    const { path, sandbox, ops } = await fixture(t)
    await writeFile(path, pcm())
    for (const mime of ['audio/mpeg', 'image/png']) {
      assert.equal(await prepareStudioSpeech({ path, mime }, sandbox), null)
    }
    const bad = pcm()
    bad.writeUInt32LE(100, 28)
    await writeFile(path, bad)
    assert.equal(await prepareStudioSpeech({ path, mime: 'audio/wav' }, sandbox), null)
    await symlink(path, path + '.link')
    assert.equal(await prepareStudioSpeech({ path: path + '.link', mime: 'video/mp4' }, sandbox), null)
    await writeFile(path, encoded(33_334))
    assert.equal(await prepareStudioSpeech({ path, mime: 'audio/mpeg' }, sandbox), null)
    assert.deepEqual(ops, [])
  })

  test('extracts video and non-direct or oversized audio through the typed operation; cleans each job', async t => {
    const { path, sandbox, options, ops, cleaned } = await fixture(t)
    await writeFile(path, 'sandbox input')
    assert.equal(await prepareStudioSpeech({ path, mime: 'video/mp4' }, undefined), null)
    for (const mime of ['video/mp4', 'audio/ogg', 'audio/wav']) {
      if (mime === 'audio/wav') await writeFile(path, Buffer.alloc(OUTPUT_CAP.speechTrack + 1))
      assert.deepEqual(await prepareStudioSpeech({ path, mime }, sandbox), {
        bytes: options.output, mime: 'audio/mpeg', durationMs: 3600,
      })
    }
    assert.deepEqual(ops, ['mp4', 'ogg', 'wav'].map(ext => ({ op: 'speech_track', file: 'source.' + ext })))
    assert.equal(new Set(cleaned).size, 3)
  })

  test('distinguishes boundary encoder padding from overlong content and never returns a prefix', async t => {
    const { path, sandbox, options, ops, cleaned } = await fixture(t)
    const file = { path, mime: 'video/webm' }
    await writeFile(path, 'sandbox input')
    options.output = encoded(33_334)
    assert.equal((await prepareStudioSpeech(file, sandbox))?.durationMs, 1_200_000)
    assert.deepEqual(ops.map(op => op.op), ['speech_track', 'probe'])
    options.duration = 1200.01
    assert.equal(await prepareStudioSpeech(file, sandbox), null)
    for (const bytes of [encoded(34_000), encoded(44_000), pcm(), encoded(20).subarray(0, -1)]) {
      options.output = bytes
      assert.equal(await prepareStudioSpeech(file, sandbox), null)
    }
    options.fail = true
    assert.equal(await prepareStudioSpeech(file, sandbox), null)
    assert.equal(cleaned.length, 7)
  })

  test('propagates cancellation before work and during extraction and always cleans prepared files', async t => {
    const { path, sandbox, cleaned } = await fixture(t)
    const file = { path, mime: 'video/mp4' }
    await writeFile(path, 'sandbox input')
    await assert.rejects(prepareStudioSpeech(file, sandbox, AbortSignal.abort()), { name: 'AbortError' })
    assert.equal(cleaned.length, 0)
    const ctl = new AbortController()
    let forwarded = false
    sandbox.run = async (_id, _op, signal) => {
      forwarded = signal === ctl.signal
      ctl.abort()
      throw new Error('aborted by sandbox')
    }
    await assert.rejects(prepareStudioSpeech(file, sandbox, ctl.signal), { name: 'AbortError' })
    assert.equal(forwarded, true)
    assert.equal(cleaned.length, 1)
  })
})
