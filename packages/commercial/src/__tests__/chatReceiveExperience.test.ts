import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { mkdtemp, readFile, mkdir, writeFile, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  createMediaStore,
  LinkOnly,
  UnrecognizedMedia,
  type MediaServices,
} from '../chatApps/mediaStore.js'
import { receiveMedia } from '../chatApps/receiveMedia.js'
import { wecomInbound } from '../chatApps/wecomMedia.js'
import { feishuInbound } from '../chatApps/feishuContent.js'
import { dingMedia } from '../chatApps/dingMedia.js'
import { qqMedia } from '../chatApps/qqMedia.js'
import { type Incoming, type InboundMedia, MediaTooLarge } from '../chatApps/protocol.js'

const signal = new AbortController().signal
const guard = { uid: '7', current: async () => true, signal, progress: () => {} }
const channel = { bot: { sender: 'owner', id: 'bot', secret: 'fixture' }, signal }
const png = Buffer.from('89504e470d0a1a0a', 'hex')
const wav = Buffer.from('RIFFxxxxWAVE')
function msg(extra: Partial<Incoming>): Incoming {
  return { sender: 'owner', id: 'id', text: '', reply: async () => {}, ...extra }
}
function file(filename: string, data = png): InboundMedia {
  return { kind: 'file', filename, download: async () => data }
}
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'channel-layout-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const loc = {
    kind: 'ok' as const,
    uid: 7,
    uploads: join(root, 'uploads'),
    generated: join(root, 'generated'),
  }
  const storage: MediaServices = createMediaStore({ resolve: async () => loc })
  return { loc, storage }
}
function ftyp(major: string, compatible = 'mif1') {
  return Buffer.from(`\x00\x00\x00\x14ftyp${major}\x00\x00\x00\x00${compatible}`, 'latin1')
}

test('HEIC/AVIF originals keep the actual format and bytes as files; real MP4 is unaffected', async (t) => {
  const { loc, storage } = await setup(t)
  for (const [input, ext] of [
    [ftyp('mif1', 'heic'), 'heic'],
    [ftyp('mif1', 'avif'), 'avif'],
    [ftyp('mif1'), 'heif'],
  ] as const) {
    for (const kind of ['file', 'image'] as const) {
      const turn = await receiveMedia(
        msg({ media: [{ ...file('原图.bin', input), kind }] }),
        guard,
        storage,
      )
      const ref = turn?.media?.[0]
      assert.equal(ref?.kind, 'file')
      assert.equal(ref?.mimeType, `image/${ext}`)
      assert.equal(ref?.filename, `原图.${ext}`)
      assert.deepEqual(await readFile(join(loc.uploads, basename(ref!.url!))), input)
      assert.match(turn!.notice, /JPEG 或 PNG/)
      assert.match(turn!.text!, /图1对应已收文件1/)
      assert.doesNotMatch(turn!.text!, /mp4/)
    }
  }
  const movie = await storage.save('7', file('视频.mp4'), ftyp('isom', 'mp42'), signal)
  assert.equal(movie.kind, 'video')
  await assert.rejects(
    storage.save('7', file('图片.heic'), ftyp('heic').subarray(0, 15), signal),
    UnrecognizedMedia,
  )
  const large = Buffer.alloc(10 * 1024 * 1024 + 1)
  ftyp('avif').copy(large)
  await assert.rejects(storage.save('7', file('照片.bin'), large, signal), MediaTooLarge)
})

test('WeCom mixed captions retain positions on a failed first photo followed by a quoted photo of the same name', async (t) => {
  const { storage } = await setup(t)
  const text = (content: string) => ({ msgtype: 'text', text: { content } })
  const picture = (url: string) => ({ msgtype: 'image', image: { url } })
  const parsed = wecomInbound(
    {
      msgtype: 'mixed',
      mixed: { msg_item: [text('   🟠改前'), picture('missing'), text('改后'), picture('after')] },
      quote: { msgtype: 'mixed', mixed: { msg_item: [text('原始'), picture('quoted')] } },
    },
    signal,
    async (source) => {
      if (source.url === 'missing') throw new Error('private-url')
      return { filename: 'image.png', content: png }
    },
  )
  const result = await receiveMedia(msg(parsed), guard, storage)
  assert.equal(result?.receivedCount, 2)
  assert.equal(result?.failedCount, 1)
  assert.equal(result?.downloadFailed, true)
  assert.match(result!.text!, /🟠改前\[图1·未收到\]\n改后\[图2\]/)
  assert.match(result!.text!, /仅作上下文.*原始\[引用图3\]/)
  assert.match(result!.text!, /图2对应已收图1；引用图3对应已收图2/)
  assert.doesNotMatch(JSON.stringify(result), /private-url|missing/)
})
test('Feishu post, DingTalk rich text and lazy quote preserve inline order without inserting provider keys', async (t) => {
  const { storage } = await setup(t)
  const feishu = feishuInbound(channel, async () => assert.fail('no request'), 'owner', {
    message_id: 'm',
    chat_id: 'c',
    message_type: 'post',
    content: {
      title: '  检查',
      content: [
        [
          { tag: 'text', text: '改前' },
          { tag: 'img', image_key: 'secret_img_1' },
          { tag: 'text', text: '改后' },
          { tag: 'img', image_key: 'secret_img_2' },
        ],
      ],
    },
  })
  const ding = dingMedia(
    channel,
    {
      senderId: 'owner',
      senderStaffId: 'staff',
      conversationType: '1',
      msgtype: 'richText',
      content: {
        richText: [
          { text: '  改前' },
          { type: 'picture', downloadCode: 'secret_code_1' },
          { text: '改后' },
          { type: 'picture', downloadCode: 'secret_code_2' },
        ],
      },
    },
    {} as never,
  )
  for (const src of [feishu, ding]) {
    assert.match(src.text, /改前改后/)
    const media = src.media!.map((v) => ({ ...v, download: async () => png }))
    const result = await receiveMedia(
      msg({
        text: src.text,
        media,
        loadQuote: async () => ({ text: '旧稿', media: [{ ...media[0]!, textOffset: 2 }] }),
      }),
      guard,
      storage,
    )
    assert.match(result!.text!, /改前\[图1\]改后\[图2\]/)
    assert.match(result!.text!, /仅作上下文.*旧稿\[引用图3\]/)
    assert.doesNotMatch(JSON.stringify(result), /secret_img|secret_code/)
  }
})

test('Only explicit requests on an ordinary recording enable bounded ASR; no quoted trigger or automatic QQ audio-file transcription', async (t) => {
  const { storage } = await setup(t)
  let calls = 0
  storage.transcribe = async () => {
    calls++
    return '听写结果'
  }
  const clip = file('请转写.wav', wav)
  const qq = qqMedia(
    {} as never,
    {
      attachments: [
        {
          filename: '普通录音.wav',
          content_type: 'audio/wav',
          url: 'https://example.invalid/test',
        },
      ],
    } as never,
    signal,
    async () => wav,
  )
  assert.equal(qq.media?.[0]?.kind, 'file')
  for (const text of [
    '',
    '只看文件大小',
    '不要转写',
    '如何转写？',
    '[语音转写] 请转写',
    '转写是否收费？',
    'do not transcribe this',
  ]) {
    const result = await receiveMedia(
      msg({ text, media: qq.media, quote: '请转写' }),
      guard,
      storage,
    )
    assert.equal(result?.media?.[0]?.kind, 'audio')
    assert.match(result!.text!, /普通录音文件未请求转写/)
  }
  assert.equal(calls, 0)
  for (const text of [
    '请帮我转写这份录音',
    '把录音转成文字',
    '請將這段錄音轉為文字',
    'Please transcribe this clip',
  ]) {
    const result = await receiveMedia(msg({ text, media: [clip] }), guard, storage)
    assert.match(result!.text!, /\[语音转写\] 听写结果/)
  }
  assert.equal(calls, 4)
  const unsupported = await receiveMedia(
    msg({ text: '转写', media: [file('a.m4a', ftyp('M4A ', 'mp42'))] }),
    guard,
    storage,
  )
  assert.match(unsupported!.notice, /转成 WAV 或 MP3/)
  assert.equal(calls, 4)
  storage.transcribe = async () => undefined
  const noTranscript = await receiveMedia(msg({ text: '请转写', media: [clip] }), guard, storage)
  assert.match(noTranscript!.notice, /长录音.*90 秒/)
})

test('Only original captions survive total failure. Policy limits and quota are not channel outages', async (t) => {
  const { storage } = await setup(t)
  const failed = {
    ...file('private-file'),
    download: async () => {
      throw new Error('private-url')
    },
  }
  const caption = '请比较两份材料'
  const broken = await receiveMedia(msg({ text: caption, media: [failed] }), guard, storage)
  assert.equal(broken?.text, undefined)
  assert.equal(broken?.retryCaption, caption)
  assert.equal(broken?.downloadFailed, true)
  assert.doesNotMatch(JSON.stringify(broken), /private-/)
  const quoted = await receiveMedia(
    msg({ text: caption, quote: 'other', media: [failed] }),
    guard,
    storage,
  )
  assert.equal(quoted?.retryCaption, undefined)
  const limited = await receiveMedia(
    msg({ text: caption, media: [{ ...failed, size: 80 * 1024 * 1024 }] }),
    guard,
    storage,
  )
  assert.equal(limited?.downloadFailed, false)
  assert.equal(limited?.failedCount, 1)
  storage.save = async () => {
    throw new Error('quota')
  }
  const quota = await receiveMedia(msg({ text: caption, media: [file('x')] }), guard, storage)
  assert.equal(quota?.downloadFailed, false)
  assert.equal(quota?.failedCount, 1)
})

test('Link-only validation enforces issuer, real regular file and post-completion stability while allowing prior generated files', async (t) => {
  const { storage, loc } = await setup(t)
  await mkdir(loc.generated)
  const filename = '第六份报告.pdf'
  const dest = join(loc.generated, filename)
  const ref = { path: `/home/agent/.openclaude/generated/${filename}`, filename }
  await writeFile(dest, 'document')
  const since = Date.now() - 5000
  const done = Date.now() + 5000
  await assert.rejects(storage.open('7', ref, since, true), LinkOnly)
  await assert.rejects(storage.open('8', ref, since, true), (e) => !(e instanceof LinkOnly))
  await utimes(dest, 1, 1)
  await assert.rejects(storage.open('7', ref, since, true), LinkOnly)
  await utimes(dest, new Date(done + 60_000), new Date(done + 60_000))
  await assert.rejects(storage.open('7', ref, since, true, done), (e) => !(e instanceof LinkOnly))
})
