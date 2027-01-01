import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { toAss, toSrt } from '../compose/ass.js'
import { phrases } from '../compose/finish.js'
import { repairTranscriptBoundaries } from '../compose/subtitleSegments.js'
import { parseTranscript } from '../orchestrator/creativeContract.js'

describe('OCV5-1604 subtitle full-chain fixes', () => {
  test('parseTranscript preserves exact short timestamped cue behavior', () => {
    const cues = parseTranscript('[00:00] 风\n[00:00:01.50] 雨', 4)
    assert.deepEqual(cues, [
      { startSec: 0, endSec: 1.5, text: '风' },
      { startSec: 1.5, endSec: 4, text: '雨' },
    ])
    assert.throws(() => parseTranscript('', 4), /invalid transcript/)
    assert.throws(() => parseTranscript('[00:05] 越界', 4), /invalid transcript/)
    assert.throws(() => parseTranscript('[00:00] 负时长', 0), /invalid transcript/)
  })

  test('parseTranscript strips preamble before first timestamp, markdown fences and extra line wraps', () => {
    const raw = [
      '以下是音频的完整转写结果：',
      '```text',
      '[00:00] 清晨的阳光穿过薄雾',
      '[00:03.20] 照亮了山谷里的',
      '雪松森林',
      '```',
    ].join('\n')
    const cues = parseTranscript(raw, 7)
    assert.equal(cues.length, 2)
    assert.equal(cues[0]?.text, '清晨的阳光穿过薄雾')
    assert.equal(cues[0]?.startSec, 0)
    assert.equal(cues[0]?.endSec, 3.2)
    assert.equal(cues[1]?.text, '照亮了山谷里的雪松森林')
    assert.equal(cues[1]?.startSec, 3.2)
    assert.equal(cues[1]?.endSec, 7)
  })

  test('parseTranscript splits 251-char unpunctuated zero-timestamp wall of text into balanced short cues', () => {
    const unpunctuated = '极光在北极夜空中静静流淌带电粒子与高层大气碰撞出绚烂光芒'
      .repeat(9)
      .slice(0, 251)
    assert.equal(unpunctuated.length, 251)
    const cues = parseTranscript(unpunctuated, 55)
    assert.ok(cues.length >= 13 && cues.length <= 18, `expected ~14 cues, got ${cues.length}`)
    assert.equal(cues[0]?.startSec, 0)
    assert.equal(cues.at(-1)?.endSec, 55)
    assert.equal(cues.map((c) => c.text).join(''), unpunctuated)
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i]!
      assert.ok(c.endSec > c.startSec)
      assert.ok(c.endSec - c.startSec >= 0.55)
      assert.ok(c.text.length <= 18, `cue ${i} too long: ${c.text.length}`)
      if (i > 0) assert.ok(Math.abs(c.startSec - cues[i - 1]!.endSec) < 1e-9)
    }
  })

  test('parseTranscript splits coarse paragraph timestamps and multi-clause cues without <0.55s flicker', () => {
    const coarse = [
      '好的，转写如下：',
      '[00:00] 在遥远的北极圈夜空里，当太阳风携带高能带电粒子撞击地球高层大气时，就会绽放出梦幻般的绿色与紫色极光。',
      '[00:14] 千百年来无数探险家仰望这片夜空，试图揭开光幕背后的电磁奥秘与宇宙密码，留下了许多动人的传说与科学观测记录。',
      '[00:29] 如今我们通过极轨卫星与地面全天相机阵列，已经能够精确追踪每一次日冕物质抛射抵达地球磁层顶的完整物理过程。',
      '[00:43] 让我们跟随镜头走进冰雪覆盖的观测站，一起见证这场跨越一亿五千万公里的星际光影奇迹吧！',
    ].join('\n')
    const cues = parseTranscript(coarse, 55)
    assert.ok(cues.length >= 10 && cues.length <= 24)
    for (const c of cues) {
      assert.ok(c.endSec > c.startSec)
      assert.ok(c.endSec - c.startSec >= 0.55)
      assert.ok(c.text.length <= 26, `expected short cue, got ${c.text.length}: ${c.text}`)
      assert.doesNotMatch(c.text, /好的，转写如下/)
    }

    // Multi-clause cue <= 18 chars splits cleanly when rhythm allows
    const twoClauses = parseTranscript('[00:00] 春风吹过山岗，万物悄悄复苏。', 4)
    assert.equal(twoClauses.length, 2)
    assert.equal(twoClauses[0]?.text, '春风吹过山岗，')
    assert.equal(twoClauses[1]?.text, '万物悄悄复苏。')

    // Rapid short cue merges < 0.55s fragments to avoid subtitle flicker
    const rapid = parseTranscript('[00:00] 快看，流星！', 0.8)
    assert.equal(rapid.length, 1)
    assert.equal(rapid[0]?.text, '快看，流星！')

    // English unpunctuated run splits along word boundaries
    const eng = parseTranscript(
      'The northern lights dance quietly across the arctic horizon every winter night',
      12,
    )
    assert.ok(eng.length >= 4)
    assert.equal(
      eng.map((c) => c.text).join(' '),
      'The northern lights dance quietly across the arctic horizon every winter night',
    )
    for (const c of eng) assert.ok(c.text.length <= 20)
  })

  test('STT repairs a cut inside a word at the nearest pause without retiming either cue', () => {
    const raw = [
      '[00:00] 假设这颗硅藻直径100微米，',
      '[00:02] 30颗排成一行，刚好横',
      '[00:04.366] 跨一滴直径3毫米的水。',
    ].join('\n')
    const cues = parseTranscript(raw, 6.732)
    assert.deepEqual(cues, [
      { startSec: 0, endSec: 2, text: '假设这颗硅藻直径100微米，' },
      { startSec: 2, endSec: 4.366, text: '30颗排成一行，' },
      { startSec: 4.366, endSec: 6.732, text: '刚好横跨一滴直径3毫米的水。' },
    ])
    const portrait = cues.flatMap((c) => phrases(c, 10))
    assert.equal(portrait.map((c) => c.text).join(''), cues.map((c) => c.text).join(''))
    for (const word of ['硅藻', '直径100微米', '30颗', '横跨', '直径3毫米']) {
      assert.ok(
        portrait.some((c) => c.text.includes(word)),
        word,
      )
    }
    assert.ok(portrait.every((c) => c.endSec - c.startSec >= 0.65))
    assert.equal(portrait[0]?.startSec, 0)
    assert.equal(portrait.at(-1)?.endSec, 6.732)
    for (let i = 1; i < portrait.length; i++) {
      assert.equal(portrait[i]?.startSec, portrait[i - 1]?.endSec)
    }
  })

  test('STT repair respects real gaps, natural word boundaries and separate English words', () => {
    const gap = [
      { startSec: 0, endSec: 2, text: '30颗排成一行，刚好横' },
      { startSec: 2.2, endSec: 5, text: '跨一滴直径3毫米的水。' },
    ]
    assert.deepEqual(repairTranscriptBoundaries(gap), gap)
    for (const [first, second] of [
      ['30颗排成一行，刚好', '横跨一滴直径3毫米的水。'],
      ['Heading to', 'the river'],
      ['风', '雨'],
    ]) {
      const track = [
        { startSec: 0, endSec: 2, text: first },
        { startSec: 2, endSec: 5, text: second },
      ]
      assert.deepEqual(repairTranscriptBoundaries(track), track)
    }
    for (const [left, right, quantity] of [
      ['水珠的直径为3.', '5毫米左右。', '3.5毫米'],
      ['直径约为100', '微米的硅藻。', '100微米'],
      ['直径约为3.5', 'mm的水珠。', '3.5mm'],
    ]) {
      const parts = parseTranscript(`[00:00] ${left}\n[00:02] ${right}`, 5)
      assert.ok(
        parts.some((c) => c.text.includes(quantity)),
        quantity,
      )
      assert.equal(parts.map((c) => c.text).join(''), left + right)
      assert.equal(parts[0]?.endSec, 2)
      assert.equal(parts[1]?.startSec, 2)
    }
  })

  test('short captions keep values, units, model names and closing marks together', () => {
    for (const [text, word] of [
      ['每滴水的直径3.5毫米左右。', '3.5毫米'],
      ['里程为1,203.5公里左右。', '1,203.5公里'],
      ['实验一共耗时 1.5 秒左右。', '1.5 秒'],
      ['总量约为12.5%左右。', '12.5%'],
      ['升级 omni-1.2-flash 之后速度大幅提升。', 'omni-1.2-flash'],
      ['“这颗硅藻的直径非常微小！”', '！”'],
    ]) {
      const parts = phrases({ startSec: 2, endSec: 10, text }, 10)
      assert.ok(parts.length > 1)
      assert.ok(
        parts.some((c) => c.text.includes(word)),
        word,
      )
      assert.equal(parts.map((c) => c.text).join(''), text)
      assert.ok(parts.every((c) => !/^[，。！”]/u.test(c.text)))
    }
  })

  test('parseTranscript enforces <= 240 cues and <= 200 chars on dense long transcripts', () => {
    const lines = Array.from(
      { length: 160 },
      (_, i) =>
        `[${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}] 第一分句内容稳定推进，第二分句紧随其后落地。`,
    ).join('\n')
    const cues = parseTranscript(lines, 320)
    assert.ok(cues.length <= 240)
    assert.ok(cues.every((c) => c.endSec > c.startSec && c.text.length <= 200))
  })

  test('phrases splits unpunctuated long cues, merges <0.65s slivers instead of aborting, and preserves decimals', () => {
    // Total span < 0.8s stays untouched
    const briefCue = {
      startSec: 0,
      endSec: 0.75,
      text: '这是一段总时长不足零点八秒的快速旁白内容。',
    }
    assert.deepEqual(phrases(briefCue, 10), [briefCue])

    // Short sliver (<0.65s) merges into neighbor instead of falling back to unsplit block
    const withSliver = {
      startSec: 0,
      endSec: 5.5,
      text: '嗯，今天我们深入观察极光在磁层顶的高能粒子激发过程与色彩变化。',
    }
    const splitSliver = phrases(withSliver, 16)
    assert.ok(splitSliver.length >= 2)
    assert.equal(splitSliver.map((c) => c.text).join(''), withSliver.text)
    assert.equal(splitSliver[0]?.startSec, 0)
    assert.equal(splitSliver.at(-1)?.endSec, 5.5)
    assert.ok(splitSliver.every((c) => c.endSec - c.startSec >= 0.65 && [...c.text].length <= 24))

    // Unpunctuated 251-char single cue splits cleanly on both 55s audio and 4s clip without 200-char truncation
    const wall = '太阳风携带大量高能带电粒子穿越星际空间抵达地球南北极上空'.repeat(10).slice(0, 251)
    const wall55 = phrases({ startSec: 0, endSec: 55, text: wall }, 16)
    assert.ok(wall55.length >= 15)
    assert.equal(wall55.map((c) => c.text).join(''), wall)
    assert.ok(wall55.every((c) => [...c.text].length <= 16 && c.endSec > c.startSec))

    const wallShort = phrases({ startSec: 0, endSec: 4, text: wall }, 16)
    assert.ok(wallShort.length >= 7)
    assert.equal(wallShort.map((c) => c.text).join(''), wall)
    assert.ok(wallShort.every((c) => c.text.length <= 32 && c.endSec > c.startSec))

    // Decimal numbers and model versions are not broken at '.'
    const tech = phrases(
      { startSec: 0, endSec: 6, text: '耗时 1.5 秒完成渲染，使用 omni-1.2-flash 提升画面稳定性。' },
      16,
    )
    assert.ok(tech.some((c) => c.text.includes('1.5')))
    assert.ok(tech.some((c) => c.text.includes('omni-1.2-flash')))
  })

  test('toAss uses high-contrast default typography, responsive vertical font size, and lossless end-to-end SRT/ASS output', () => {
    const cues = [{ startSec: 0.6, endSec: 4.4, text: '清晨，北方的雪松林慢慢醒来。' }]

    // 1280x720 landscape keeps Fontsize=32 compatibility while upgrading bold/outline/shadow/marginV
    const ass720 = toAss(cues, 1280, 720)
    assert.match(
      ass720,
      /Style: Default,Noto Sans CJK SC,32,&H00FFFFFF,&H00FFFFFF,&H14000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,60,60,54,1/,
    )

    // 1080x1920 vertical caps font size by width (50px instead of oversized 86px) and sets 7.5% bottom margin (144px)
    const assVert = toAss(cues, 1080, 1920)
    assert.match(
      assVert,
      /Style: Default,Noto Sans CJK SC,50,&H00FFFFFF,&H00FFFFFF,&H14000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,60,60,144,1/,
    )

    // End-to-end 251-char transcript -> phrases -> toAss & toSrt loses zero characters
    const raw251 = '北极光在冬夜寒风中悄然舞动照亮整片静谧冰原与远方雪山之巅'
      .repeat(10)
      .slice(0, 251)
    const parsed = parseTranscript(raw251, 55).flatMap((c) => phrases(c, 16))
    const assFull = toAss(parsed, 1920, 1080)
    const srtFull = toSrt(parsed)
    assert.ok(parsed.every((c) => c.text.length <= 18))
    for (const c of parsed) {
      assert.ok(assFull.includes(c.text))
      assert.ok(srtFull.includes(c.text))
    }
  })
})
