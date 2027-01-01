import assert from 'node:assert/strict'
import { test } from 'node:test'

import { continuityPrompt, parseContinuity, reviewCoverage } from '../workflow/continuityReview.js'

const clips = [
  { clipId: 'phone', nodeId: 'father', startSec: 0, endSec: 3, inSec: 0.08, outSec: 3.08 },
  { clipId: 'memory', nodeId: 'child', startSec: 2.65, endSec: 4, inSec: 2, outSec: 3.35 },
  { clipId: 'kitchen', nodeId: 'father', startSec: 4, endSec: 10, inSec: 3.1, outSec: 9.1 },
]
const av = { durationSec: 10, videoDurationSec: 8, audioDurationSec: 6 }
const issue = { category: 'age', atSec: 5, compareSec: 1, evidence: '父亲鬓角变化不明显', suggestion: '仅复核重逢镜头' }

test('compare the actual occurrences, including source trims and overlapping transitions, never an inferred first use', () => {
  const [finding] = parseContinuity([issue], clips, av)
  assert.deepEqual(finding, {
    category: 'age', number: 3, nodeId: 'father', clipId: 'kitchen', atSec: 5, sourceSec: 4.1,
    compare: { number: 1, nodeId: 'father', clipId: 'phone', atSec: 1, sourceSec: 1.08 },
    evidence: issue.evidence, suggestion: issue.suggestion, startSec: 3.5, endSec: 6.5,
  })
  for (const error of [
    { atSec: -1 }, { atSec: 8 }, { atSec: NaN }, { atSec: '4' }, { compareSec: 2.9 },
    { compareSec: 4.9 }, { compareSec: 8.5 }, { clipIndex: 0 }, { clipId: 'phone' },
    { evidence: '' }, { suggestion: {} }, { category: '__proto__' },
  ]) assert.deepEqual(parseContinuity([{ ...issue, ...error }], clips, av), [], JSON.stringify(error))
  assert.deepEqual(parseContinuity([null, 'bad', issue], undefined, av), [])
})

test('no lip reading from contact sheets or truncated sound; dialogue requires explicit audio coverage', () => {
  const sheet = { mode: 'frames_and_audio' as const, hasAudio: true, sampledPoints: 6, audioDurationSec: 7 }
  const seen = reviewCoverage(sheet, 10, false)
  const heard = reviewCoverage(sheet, 10, true)
  const point = { ...issue, atSec: 6, compareSec: 2 }
  const dialogue = { ...point, category: 'dialogue' }
  const sync = { ...point, category: 'lip_sync' }
  assert.equal(parseContinuity([point, dialogue, sync, issue], clips, seen).length, 1)
  assert.deepEqual(parseContinuity([point, dialogue, sync, issue], clips, heard).map(row => row.category), ['age', 'dialogue'])
  assert.deepEqual(parseContinuity([sync], clips, av), [])
  assert.equal(parseContinuity([{ ...sync, atSec: 5.6 }], clips, av).length, 1)
  const prompt = continuityPrompt(clips, seen, [{ text: '小满', speaker: '爸爸', startSec: 1, endSec: 2 }], new Map([['father', '父亲，58岁']]))
  assert.match(prompt, /父亲，58岁/)
  assert.match(prompt, /爸爸.*小满/)
  assert.match(prompt, /0.2、2、4、6、8、9.8/)
  assert.match(prompt, /不能替代实听/)
})
