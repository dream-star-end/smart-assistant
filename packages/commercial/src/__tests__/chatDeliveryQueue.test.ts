import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChatDeliveryLink, readChatDelivery } from '../bootstrap/chatDeliveryLink.js'
import { UnsupportedDingFormat } from '../chatApps/dingFormats.js'
import { ChatHub } from '../chatApps/hub.js'
import {
  type DeliveryFile,
  LinkOnly,
  type MediaServices,
  createMediaStore,
} from '../chatApps/mediaStore.js'
import type { Platform } from '../chatApps/protocol.js'
import { type RetryDelivery, deliveryCommand, sendArtifacts } from '../chatApps/sendMedia.js'
import { deliveryForwardPath, publicChatDelivery } from '../http/chatDeliveryFiles.js'
import { isContainerPathAllowed } from '../middleware/mediaSign.js'

const peer = `im${'d'.repeat(28)}`
function batch(names: string[]): RetryDelivery {
  return {
    peer,
    since: 0,
    until: Date.now() + 60_000,
    files: names.map((filename) => ({
      path: `/home/agent/.openclaude/generated/${filename}`,
      filename,
    })),
  }
}

function harness(platform: Platform, names: string[]) {
  const attempts: string[] = []
  const links: DeliveryFile[][] = []
  const ambiguous = new Set<string>()
  const memory: { archive?: RetryDelivery; retry?: RetryDelivery } = {}
  const services: MediaServices = {
    save: async () => assert.fail(),
    open: async (_uid, file, _since, meta, _until, observed) => {
      observed?.('12:12345:12345:99')
      if (meta) throw new LinkOnly()
      return {
        filename: file.filename,
        kind: 'file',
        mimeType: 'application/pdf',
        content: Buffer.from(file.filename),
      }
    },
    link: async ({ files }) => {
      links.push(files)
      return 'https://example.invalid/?delivery=123'
    },
  }
  async function run(command?: string) {
    const delivery = command ? deliveryCommand(command)!(memory) : batch(names)
    if (typeof delivery === 'string') return delivery
    const result = await sendArtifacts({
      platform,
      uid: '7',
      delivery,
      services,
      signal: new AbortController().signal,
      progress() {},
      current: async () => true,
      message: {
        id: 'i',
        sender: 's',
        text: 't',
        reply: async () => {},
        sendMedia: async ({ filename }) => {
          attempts.push(filename)
          if (filename.endsWith('.pptx')) throw new UnsupportedDingFormat()
          if (ambiguous.has(filename)) throw new Error('unknown')
        },
      },
    })
    assert.ok(result)
    memory.archive = result.archive
    memory.retry = result.retry
    return result.notice
  }
  return { run, attempts, links, ambiguous, memory, services }
}

test('QQ: unattempted B/C precede ambiguous A; selecting original ordinals does not replace the queue', async () => {
  const r = harness('qq', ['A.pdf', 'B.pdf', 'C.pdf'])
  r.ambiguous.add('A.pdf')
  const first = await r.run()
  assert.match(first, /下一份/)
  assert.match(first, /未确认：1；待发：2、3/)
  assert.equal(r.memory.archive?.pendingCount, 3)
  await r.run('重发附件')
  await r.run('重发附件')
  assert.deepEqual(r.attempts, ['A.pdf', 'B.pdf', 'C.pdf'])
  assert.equal(r.memory.archive?.pendingCount, 1)
  assert.match(await r.run('下一份'), /未确认/)
  await r.run('重发第 2 份')
  assert.equal(r.attempts.at(-1), 'B.pdf')
  r.ambiguous.clear()
  await r.run('重发附件')
  assert.equal(r.attempts.at(-1), 'A.pdf')
  assert.equal(r.memory.archive?.pendingCount, 0)
  await r.run('取回上次文件')
  await r.run('下一份')
  assert.deepEqual(r.attempts.slice(-2), ['A.pdf', 'B.pdf'])
  assert.match(await r.run('重发第9份'), /没有这个编号/)
  assert.equal(deliveryCommand('请把这句话翻译为：重发第2份'), undefined)
  r.memory.archive!.until = Date.now() - 1
  assert.match(await r.run('重发第1份'), /时间已过/)
})

test('QQ: next is exactly one selected file, and uncertain deliveries rotate fairly', async () => {
  const r = harness('qq', ['A.pdf', 'B.pdf', 'C.pdf'])
  for (const name of ['A.pdf', 'B.pdf', 'C.pdf']) r.ambiguous.add(name)
  await r.run()
  await r.run('下一份')
  await r.run('下一件')
  await r.run('重发附件')
  await r.run('重发附件')
  assert.deepEqual(r.attempts, ['A.pdf', 'B.pdf', 'C.pdf', 'A.pdf', 'B.pdf'])
})

test('DingTalk: keep the Web-only PPTX reachable, neither re-send the PDF nor retry unsupported uploads', async () => {
  const r = harness('dingtalk', ['A.pdf', 'B.pptx'])
  await r.run()
  assert.equal(r.memory.retry, undefined)
  assert.equal(r.memory.archive?.pendingCount, 1)
  await r.run('取回上次文件')
  await r.run('重发第2份附件')
  assert.deepEqual(
    r.links.map((f) => f.map((i) => i.filename)),
    [['B.pptx'], ['B.pptx'], ['B.pptx']],
  )
  assert.deepEqual(r.attempts, ['A.pdf', 'B.pptx'])
  await r.run('重发第一份')
  assert.deepEqual(r.attempts, ['A.pdf', 'B.pptx', 'A.pdf'])
  assert.equal(r.memory.archive?.pendingCount, 1)
})

test('extra files are selected by original number and never silently replaced after a version change', async () => {
  const r = harness(
    'wecom',
    Array.from({ length: 8 }, (_, i) => `${i + 1}.pdf`),
  )
  await r.run()
  await r.run('重发第７份')
  assert.equal(r.attempts.length, 5)
  assert.deepEqual(
    r.links[1]?.map((f) => f.filename),
    ['7.pdf'],
  )
  r.services.open = async (_uid, _file, _since, meta, _done, observed) => {
    assert.equal(meta, true)
    observed?.('12:12345:23456:88')
    throw new LinkOnly()
  }
  assert.match(await r.run('重发第7份'), /原件已变化/)
  assert.equal(r.memory.archive?.pendingCount, 2)
  assert.equal(r.links.length, 2)
})

test('owner-only Web retrieval: private versions, synthetic paths, per-item changes and TTL are all enforced', async (t) => {
  const generated = await mkdtemp(join(tmpdir(), 'oc-delivery-'))
  t.after(() => rm(generated, { recursive: true, force: true }))
  const r = harness('dingtalk', ['演示.pptx', '另一个.pptx'])
  const store = createMediaStore({
    resolve: async () => ({ kind: 'ok', uid: 7, generated, uploads: generated }),
  })
  Object.assign(r.services, store)
  const hub = new ChatHub({} as never, async () => '', undefined, undefined, undefined, r.services)
  await writeFile(join(generated, '演示.pptx'), 'original')
  await writeFile(join(generated, '另一个.pptx'), 'unchanged')
  await r.run()
  const entries = new Map<string, string>()
  const redis = {
    get: async (key: string) => entries.get(key) ?? null,
    set: async (key: string, raw: string) => {
      entries.set(key, raw)
      return 'OK'
    },
  }
  const owner = async () => 'owner' as const
  const issue = createChatDeliveryLink(
    { env: { OPENCLAUDE_PUBLIC_ORIGIN: 'https://app.example.org' }, redis },
    owner,
  )
  const url = await issue({ uid: '7', peer, files: r.links[0]! })
  const id = new URL(url!).searchParams.get('delivery')!
  const read = (uid: string, key: string) => readChatDelivery(redis, uid, key, owner)
  const view = async () => publicChatDelivery(id, (await read('7', id))!, hub.deliveryChecker('7'))
  const assistant = 'web-assistant-7'
  const primaryUrl = await issue({ uid: '7', peer: assistant, files: r.links[0]! })
  const primary = await read('7', new URL(primaryUrl!).searchParams.get('delivery')!)
  assert.equal(primary?.sessionPath, '/s/web-assistant-primary')
  assert.ok(!JSON.stringify(primary).includes(assistant))
  const before = await view()
  const path = before.files[0]!.path
  assert.equal(before.sessionPath, `/s/${peer}`)
  assert.equal(before.files[0]!.unavailable, undefined)
  assert.ok(isContainerPathAllowed(path))
  assert.doesNotMatch(JSON.stringify(before), /version|generated/)
  const proxy = new URL((await deliveryForwardPath(path, '7', read))!, 'http://localhost')
  assert.equal(proxy.searchParams.get('path'), 'chat-delivery/演示.pptx')
  assert.equal(proxy.searchParams.get('deliveryVersion'), r.links[0]![0]!.version)
  await assert.rejects(deliveryForwardPath(path, '8', read), { status: 410 })
  await assert.rejects(deliveryForwardPath(path.replace('演示', '另一个'), '7', read), {
    status: 409,
  })
  await writeFile(join(generated, '演示.pptx'), 'replacement')
  assert.deepEqual(
    (await view()).files.map((f) => f.unavailable),
    ['changed', undefined],
  )
  assert.match(await r.run('重发第1份'), /已变化/)
  assert.equal(r.links.length, 1)
  entries.clear()
  await assert.rejects(deliveryForwardPath(path, '7', read), { status: 410 })
})

test('remote metadata listing and ownership are reused only within the current delivery view', async () => {
  let scans = 0
  let locations = 0
  const files = batch(['A.pdf', 'B.pdf']).files.map((f) => ({ ...f, version: '10:1000:2000' }))
  const store = createMediaStore({
    resolve: async () => {
      locations++
      return {
        kind: 'fail',
        reason: 'remote-host',
        hostUuid: 'r',
        uid: 7,
        generated: '/generated',
        uploads: '/uploads',
        logCtx: {},
      }
    },
    usage: async () => {
      scans++
      return {
        usedBytes: 20,
        truncated: false,
        files: files.map((f) => ({ name: f.filename, size: 10, mtimeMs: scans * 1000 })),
      }
    },
    pull: async () => assert.fail('never pull when checking metadata'),
  })
  const listing = () =>
    publicChatDelivery('1'.repeat(32), { files, expiresInMs: 8000 }, store.deliveryChecker!('7'))
  assert.deepEqual(
    (await listing()).files.map((f) => f.unavailable),
    [undefined, undefined],
  )
  assert.deepEqual(
    (await listing()).files.map((f) => f.unavailable),
    ['changed', 'changed'],
  )
  assert.deepEqual([locations, scans], [2, 2])
})

test('deliveryForwardPath allows safe generated/ subpaths and rejects traversal or hidden segments', async () => {
  const id = 'a'.repeat(32)
  const subFile = {
    path: '/home/agent/.openclaude/generated/reports/2026/summary.pdf',
    filename: 'summary.pdf',
    version: '12:1000:1000:1',
  }
  const relNameFile = {
    path: '/home/agent/.openclaude/generated/reports/2026/deck.pptx',
    filename: 'reports/2026/deck.pptx',
    version: '15:1000:1000:2',
  }
  const badFile = {
    path: '/home/agent/.openclaude/generated/reports/../secret.txt',
    filename: 'secret.txt',
    version: '9:1000:1000:3',
  }
  const read = async () => ({
    files: [subFile, relNameFile, badFile],
    expiresInMs: 60_000,
  })
  const p0 = new URL(
    (await deliveryForwardPath(`/home/agent/.openclaude/.chat-delivery/${id}/0/summary.pdf`, '7', read))!,
    'http://localhost',
  )
  assert.equal(p0.searchParams.get('path'), 'chat-delivery/reports/2026/summary.pdf')
  assert.equal(p0.searchParams.get('deliveryVersion'), subFile.version)

  const p1 = new URL(
    (await deliveryForwardPath(
      `/home/agent/.openclaude/.chat-delivery/${id}/1/reports/2026/deck.pptx`,
      '7',
      read,
    ))!,
    'http://localhost',
  )
  assert.equal(p1.searchParams.get('path'), 'chat-delivery/reports/2026/deck.pptx')

  await assert.rejects(
    deliveryForwardPath(`/home/agent/.openclaude/.chat-delivery/${id}/2/secret.txt`, '7', read),
    { status: 409 },
  )
})
