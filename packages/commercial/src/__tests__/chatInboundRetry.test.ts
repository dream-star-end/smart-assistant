import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareInbound, type InboundRetry } from '../chatApps/prepareInbound.js'
import { feishuInbound } from '../chatApps/feishuContent.js'
import { mediaBudget, type MediaServices } from '../chatApps/mediaStore.js'
import type { InboundMedia, Incoming } from '../chatApps/protocol.js'

const signal = new AbortController().signal
function sample(kind: InboundMedia['kind'], filename?: string, fail = false): InboundMedia {
  return {
    kind,
    filename,
    download: async () => {
      if (fail) throw Error('private-download-token')
      return Buffer.from(filename ?? 'untitled')
    },
  }
}
function fixture() {
  const memory: { inbound?: InboundRetry } = {}
  const saved: string[] = []
  const transcribed: string[] = []
  const guard = { uid: '7', current: async () => true, signal, progress: () => {} }
  const services: MediaServices = {
    open: async () => assert.fail('no reads of generated files'),
    save: async (_uid, item, data) => {
      saved.push(data.toString())
      const audio = item.filename?.endsWith('.wav')
      return {
        filename: item.filename,
        kind: audio || item.kind === 'voice' ? 'audio' : item.kind,
        url: `/api/media/ref${saved.length}`,
        base64: 'inline-preview-never-kept',
        mimeType: audio ? 'audio/wav' : undefined,
      }
    },
    transcribe: async (_uid, data) => {
      transcribed.push(data.toString())
      return `听写${data.toString()}`
    },
  }
  async function send(text: string, media: InboundMedia[] = [], extra: Partial<Incoming> = {}) {
    return prepareInbound(
      { text, media, sender: 'owner', id: 'id', reply: async () => {}, ...extra },
      guard,
      services,
      memory,
    )
  }
  return { memory, saved, transcribed, guard, send }
}

test('Partial comparisons wait for only the missing picture; original positions and successful refs survive', async () => {
  const r = fixture()
  const initial = await r.send('比较甲与乙', [
    { ...sample('image', 'before.png'), textOffset: 3 },
    { ...sample('image', 'after.png', true), textOffset: 5 },
  ])
  assert.equal(initial?.text, undefined)
  assert.match(initial!.notice, /已保留问题.*第2件.*先分析/)
  assert.doesNotMatch(JSON.stringify(r.memory), /inline-preview|private-download-token|after.png/)
  const complete = await r.send('', [sample('image', 'after.png')])
  assert.match(complete!.text!, /比较甲\[图1\]与乙\[图2\]/)
  assert.deepEqual(
    complete!.media?.map((ref) => ref.filename),
    ['before.png', 'after.png'],
  )
  assert.deepEqual(r.saved, ['before.png', 'after.png'])
  assert.equal(complete!.notice, '')
  assert.equal(r.memory.inbound, undefined)
})

test('Missing invoice does not attach itself to an unrelated contract; distinct follow-up needs no repeated upload', async () => {
  const r = fixture()
  await r.send('核对发票', [sample('image', '发票.png', true)])
  const response = await r.send('', [sample('file', '合同.pdf')])
  assert.equal(response?.text, undefined)
  assert.match(response!.notice, /未套用原问题.*单独查看/)
  const independent = await r.send('单独查看')
  assert.doesNotMatch(independent!.text!, /发票/)
  assert.equal(independent?.media?.[0]?.filename, '合同.pdf')
  assert.deepEqual(r.saved, ['合同.pdf'])
  assert.equal(r.memory.inbound, undefined)
})

test('Uncertain identity or more than one like candidate needs an explicit slot, including unnamed videos', async () => {
  const r = fixture()
  await r.send('比较两份', [sample('file', 'a.pdf', true), sample('file', 'b.pdf', true)])
  const uncertain = await r.send('', [sample('file', 'b.pdf')])
  assert.equal(uncertain?.text, undefined)
  assert.match(uncertain!.notice, /补传第1件.*补传第2件/)
  const second = await r.send('补传第2件')
  assert.equal(second?.text, undefined)
  assert.match(second!.notice, /还缺|补发第1件/)
  const done = await r.send('补传第1件', [sample('file', 'signed-a.pdf')])
  assert.deepEqual(
    done?.media?.map((ref) => ref.filename),
    ['signed-a.pdf', 'b.pdf'],
  )
  await r.send('找出视频剪辑痕迹', [sample('video', 'video.mp4', true)])
  const ask = await r.send('', [sample('video', 'video.mp4')])
  assert.match(ask!.notice, /补传第1件.*不用重发/)
  const video = await r.send('补传第1件')
  assert.match(video!.text!, /找出视频剪辑痕迹/)
  assert.deepEqual(r.saved, ['b.pdf', 'signed-a.pdf', 'video.mp4'])
  await r.send('整理片段', [sample('video', 'cut.mp4', true)])
  assert.match((await r.send('', [sample('video', 'cut.mp4')]))!.text!, /整理片段/)
})

test('Explicit preselection, partial analysis, cancellation, expiry and a changed topic never smuggle in a previous caption', async () => {
  const r = fixture()
  const awaitImage = () => r.send('比较新旧', [sample('image', undefined, true), sample('image')])
  await awaitImage()
  assert.equal((await r.send('补传第1件'))?.text, undefined)
  assert.match((await r.send('', [sample('image')]))!.text!, /比较新旧/)
  await awaitImage()
  const partial = await r.send('先分析')
  assert.match(partial!.text!, /只分析已收到.*未收到/)
  assert.equal(partial?.media?.length, 1)
  await awaitImage()
  assert.equal((await r.send('取消补传'))?.text, undefined)
  assert.doesNotMatch((await r.send('', [sample('image')]))!.text!, /比较新旧/)
  await awaitImage()
  r.memory.inbound!.until = 0
  assert.match((await r.send('补传第1件'))!.notice, /已过/)
  await awaitImage()
  const fresh = await r.send('看看新文件', [sample('file', 'next.pdf')])
  assert.doesNotMatch(fresh!.text!, /比较新旧/)
  assert.equal(r.memory.inbound, undefined)
})

test('Repeated files cannot exceed the original byte budget; revoked downloads never advance the slot', async () => {
  const r = fixture()
  await r.send('比较', [sample('file', 'a.txt'), sample('file', 'b.txt', true)])
  let limit = 0
  const item: InboundMedia = {
    ...sample('file', 'b.txt'),
    download: async (_, bytes) => {
      limit = bytes
      r.guard.current = async () => false
      return Buffer.from('b.txt')
    },
  }
  const rejected = await r.send('', [item])
  assert.equal(limit, mediaBudget - Buffer.byteLength('a.txt'))
  assert.equal(rejected, undefined)
  assert.deepEqual(r.saved, ['a.txt'])
  assert.equal(r.memory.inbound?.batch.slots[1]?.ref, undefined)
})

test('ASR is caption-authorized and item scoped: new vs quoted, prohibition and unrelated negative instructions', async () => {
  for (const [text, expected] of [
    ['请转写这段录音，引用仅供参考', ['new.wav']],
    ['请转写这段录音，不用总结', ['new.wav']],
    ['只转写引用的录音', ['old.wav']],
    ['不要转写新录音，请转写引用中的录音', ['old.wav']],
    ['不要转写这段录音', []],
    ['转写这段录音，不要转写这段录音', []],
    ['仅看文件大小', []],
  ] as const) {
    const r = fixture()
    const result = await r.send(text, [sample('file', 'new.wav')], {
      loadQuote: async () => ({ text: '请转写全部录音', media: [sample('file', 'old.wav')] }),
    })
    assert.deepEqual(r.transcribed, expected, text)
    if (expected[0] === 'old.wav') assert.match(result!.text!, /引用语音，仅作上下文.*听写old.wav/)
  }
})

test('Multiple direct recordings default to all targets; natural phrasing and re-uploaded audio honor caption authorization', async () => {
  const r = fixture()
  const audio = [sample('file', '1.wav'), sample('file', '2.wav')]
  const multi = await r.send('请转写这段录音', audio)
  assert.ok(multi?.text)
  assert.deepEqual(r.transcribed, ['1.wav', '2.wav'])
  await r.send('请转写第2段录音', audio)
  assert.deepEqual(r.transcribed, ['1.wav', '2.wav', '2.wav'])
  await r.send('把全部录音转成文字', audio)
  assert.deepEqual(r.transcribed, ['1.wav', '2.wav', '2.wav', '1.wav', '2.wav'])
  await r.send('帮我把这段会议录音转成文字并总结要点', [sample('file', 'meeting.wav')])
  assert.deepEqual(r.transcribed, ['1.wav', '2.wav', '2.wav', '1.wav', '2.wav', 'meeting.wav'])
  await r.send('如何转写语音？', [sample('file', 'q1.wav')])
  await r.send('转写是否收费？', [sample('file', 'q2.wav')])
  assert.deepEqual(r.transcribed, ['1.wav', '2.wav', '2.wav', '1.wav', '2.wav', 'meeting.wav'])
  await r.send('转写', [sample('file', 'recording.wav', true)])
  const retried = await r.send('', [sample('file', 'recording.wav')])
  assert.ok(retried?.text)
  assert.match(retried!.text!, /听写recording\.wav/)
  assert.deepEqual(r.transcribed, [
    '1.wav',
    '2.wav',
    '2.wav',
    '1.wav',
    '2.wav',
    'meeting.wav',
    'recording.wav',
  ])
})

test('Feishu visible links keep labels and targets without fetching, changing offsets or exposing card actions', () => {
  const picture = { tag: 'img', image_key: 'image_key' }
  const links = [
    { tag: 'a', text: '第一份', href: 'https://example.org/one?q=x' },
    picture,
    { tag: 'a', text: '第二份', href: 'http://example.org/two' },
    { tag: 'a', text: '仅文字', href: 'app://secret' },
    { tag: 'a', text: '凭据', href: 'https://private:secret@example.org/one' },
    { tag: 'a', text: '换行', href: 'https://example.org/\nsecret' },
  ]
  const parse = (message_type: string, content: unknown) =>
    feishuInbound(
      { bot: { id: 'id', sender: 'owner', secret: 'test' }, signal },
      async () => assert.fail('no fetch'),
      'owner',
      { message_id: 'm', chat_id: 'chat', message_type, content },
    )
  const post = parse('post', { content: [links] })
  const first = '第一份（https://example.org/one?q=x）'
  assert.equal(post.text, `${first}第二份（http://example.org/two）仅文字凭据换行`)
  assert.equal(post.media?.[0]?.textOffset, first.length)
  assert.equal(post.media?.length, 1)
  assert.equal(parse('interactive', { elements: [links] }).text, '第一份第二份仅文字凭据换行')
})

test('An ambiguous batch can fill ordered gaps only after confirmation and never needs a second upload', async () => {
  const r = fixture()
  await r.send('比较三份', [
    sample('file', 'a.pdf', true),
    sample('file', 'b.pdf'),
    sample('file', 'c.pdf', true),
  ])
  const ask = await r.send('', [sample('file', '1.pdf'), sample('file', '3.pdf')])
  assert.equal(ask?.text, undefined)
  assert.match(ask!.notice, /第1件.*第3件.*按顺序补传/)
  const combined = await r.send('按顺序补传')
  assert.deepEqual(
    combined?.media?.map((ref) => ref.filename),
    ['1.pdf', 'b.pdf', '3.pdf'],
  )
  assert.deepEqual(r.saved, ['b.pdf', '1.pdf', '3.pdf'])
  assert.equal(r.memory.inbound, undefined)
})

test('An abbreviated exception excludes that recording; a failed earlier generic file makes an ordinal unsafe', async () => {
  const r = fixture()
  const audio = [sample('file', '1.wav'), sample('file', '2.wav')]
  await r.send('转写全部录音，第二段不用', audio)
  assert.deepEqual(r.transcribed, ['1.wav'])
  const unsure = await r.send('转写第2段录音', [sample('file', 'unknown', true), ...audio])
  assert.equal(unsure?.text, undefined)
  assert.match(unsure!.notice, /注明要转写哪段/)
  assert.deepEqual(r.transcribed, ['1.wav'])
})
