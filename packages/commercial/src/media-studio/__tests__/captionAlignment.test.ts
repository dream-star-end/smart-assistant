import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeAudioEnvelope } from '../compose/analyze.js'
import { toSrt } from '../compose/ass.js'
import { alignCaptionTrack, readCaptionAlignment } from '../workflow/captionAlignment.js'
import { readCaptionTrack } from '../workflow/captionTrack.js'

function waveform(...ranges: [number, number][]) {
  const pcm = Buffer.alloc(5 * 16000)
  for (const [start, end] of ranges) pcm.fill(20, start * 16000, end * 16000)
  return analyzeAudioEnvelope(pcm, 5, { buckets: 250 })
}

const transcript = [
  { startSec: 0, endSec: 1, text: '我28岁了。' },
  { startSec: 1, endSec: 1.6, text: '小满' },
  { startSec: 1.6, endSec: 3.2, text: '生日快乐！' },
  { startSec: 3.2, endSec: 5, text: '爸。哎？' },
]
const script = '女儿：我二十八岁了。\n父亲: 小满，生日快乐！\n女儿：爸？\n父亲：哎！'

test('script anchors split a shared STT cue, separate pauses and recover an onset past the end of a subtitle', () => {
  const input = readCaptionAlignment({ script, cues: transcript, offsetSec: 2.125 })
  const audio = waveform([0.12, 1.12], [1.76, 2.08], [2.4, 3.14], [3.6, 3.88], [4.32, 4.8])
  const { captionTrack, review } = alignCaptionTrack(input, audio)
  assert.deepEqual(captionTrack.cues, [
    { speaker: '女儿', startSec: 2.245, endSec: 3.245, text: '我二十八岁了。' },
    { speaker: '父亲', startSec: 3.885, endSec: 4.205, text: '小满，' },
    { speaker: '父亲', startSec: 4.525, endSec: 5.265, text: '生日快乐！' },
    { speaker: '女儿', startSec: 5.725, endSec: 6.005, text: '爸？' },
    { speaker: '父亲', startSec: 6.445, endSec: 6.925, text: '哎！' },
  ])
  assert.ok(review.some((r) => r.index === 1))
  assert.doesNotMatch(toSrt(captionTrack.cues), /父亲|女儿/)
  assert.equal(transcript[1]!.startSec, 1)
  const quoted = readCaptionAlignment({
    script: '小满：“爸？”',
    cues: [{ text: '爸', startSec: 0, endSec: 1 }],
  })
  assert.equal(alignCaptionTrack(quoted, waveform([0.4, 1])).captionTrack.cues[0]!.text, '“爸？”')
})

test('indistinct onsets and corrected words are reviewable estimates, not claimed as verified', () => {
  const input = readCaptionAlignment({
    script: script.replace('生日快乐', '生日快樂'),
    cues: transcript,
  })
  const { review } = alignCaptionTrack(input, waveform([0, 5]))
  assert.equal(review.length, 5)
  assert.ok(review.every((r) => r.reasons.join().includes('估计')))
  assert.ok(
    review
      .find((r) => r.index === 2)
      ?.reasons.join()
      .includes('差异'),
  )
})

test('reject silence, unrelated script, missing speaker line, invalid speaker and oversized/out-of-range input', () => {
  const data = { script, cues: transcript }
  const audio = waveform([0, 5])
  assert.throws(() => alignCaptionTrack(readCaptionAlignment(data), waveform()), /发声区间/)
  assert.throws(
    () => alignCaptionTrack(readCaptionAlignment({ ...data, script: 'A: 不相关' }), audio),
    /差异过大/,
  )
  assert.throws(
    () => alignCaptionTrack(readCaptionAlignment({ ...data, script: `${script}\nB: 嘿` }), audio),
    /文字锚点/,
  )
  assert.throws(() => readCaptionAlignment({ ...data, script: '少了角色' }), /角色/)
  assert.throws(
    () => readCaptionAlignment({ ...data, script: `A:${'哈'.repeat(50)}\n`.repeat(65) }),
    /3200/,
  )
  assert.throws(() => readCaptionTrack({ cues: [{ ...transcript[0], speaker: 'X\nY' }] }), /角色/)
  assert.throws(
    () => alignCaptionTrack(readCaptionAlignment({ ...data, offsetSec: 599 }), audio),
    /时间无效/,
  )
})
