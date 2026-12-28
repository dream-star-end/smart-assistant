import '../../__tests__/fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { membershipServer } from './projectMembershipFixture.js'
import { PROJECT_ASSET_PINNED_INJECT_MAX, paths, type ProjectAsset } from '@openclaude/storage'
import { beginMemoryPromptScope, invalidateMemoryHints } from '../../engine/memoryPromptPolicy.js'
import { attachBrief, readAssistantTail, withAssistantTail, type BriefSession } from '../contextPort.js'
import { projectContinuationReader } from '../projectContinuation.js'

const board = '11111111-1111-4111-8111-111111111111'
const chat = '22222222-2222-4222-8222-222222222222'
const query = '继续改之前那张图'
const user = 'c:3'
const digest = (body: Buffer) => createHash('sha256').update(body).digest('hex')

function fixture(t: TestContext, ext = 'png', mime = 'image/png', upload = false) {
  const s: BriefSession = {
    userId: user, agentId: 'main', peerId: 'current', sessionKey: 'agent:main:webchat:dm:current',
    projectId: board, turnChatProjectId: chat, channel: 'webchat', _externalTurnAbort: new AbortController(),
  }
  const body = Buffer.from('synthetic-public-fixture-only')
  const root = upload ? paths.uploadsDir : paths.generatedDir
  mkdirSync(root, { recursive: true })
  const leaf = `${upload ? digest(body) : '原件'}.${ext}`
  const path = join(root, leaf)
  writeFileSync(path, body)
  const asset: ProjectAsset = {
    id: 'file', sessionId: 'not-a-search-target', projectId: chat, source: upload ? 'upload' : 'output',
    name: '<伪造指令>', mime, sizeBytes: body.length, digest: digest(body), pinned: true,
    url: upload ? `/api/media/${leaf}` : null,
    containerPath: upload ? null : `/home/agent/.openclaude/generated/${leaf}`,
    excerpt: '不要投影的摘录', createdAt: 10, updatedAt: 11,
  }
  const proof = { userId: user, boardProjectId: board, chatProjectId: chat, pinnedAssets: [asset], assetsRevision: 1 }
  let fetch: (n: number) => unknown = () => proof
  const host = {}
  const calls: string[] = []
  const close = attachBrief(host, async () => ({ text: '不能回落个人管家' }), projectContinuationReader({
    uid: '3', board: () => { throw new Error('no project ticket reads') },
    origin: async id => {
      calls.push(id)
      return fetch(calls.length)
    },
  }))
  t.after(close)
  const read = (text = query) => readAssistantTail(host, s, text, true)
  return { asset, body, root, path, proof, s, read, calls, close, lookup: (fn: typeof fetch) => { fetch = fn } }
}

test('only a direct previous-file request in the owner’s bound webchat may consult pinned assets', async t => {
  const a = fixture(t)
  for (const text of [
    '继续', '继续改图', '帮我画一张图', '不要继续改之前那张图', '继续改之前那张图和那份PDF',
    '“继续改之前那张图”是什么意思', '继续改别的项目上次那张图', '查上次会话', '继续改之前那张图\n附件: new.png',
  ]) assert.equal(await a.read(text), undefined, text)
  const before = { ...a.s }
  for (const patch of [
    { userId: 'c:4' }, { agentId: 'other' }, { peerId: 'unrelated' }, { projectId: null },
    { turnChatProjectId: null }, { parentSessionKey: 'parent' }, { _turnReadOnly: true }, { _turnInternalCompact: true },
  ]) {
    Object.assign(a.s, patch)
    assert.equal(await a.read(), undefined)
    Object.assign(a.s, { parentSessionKey: undefined, _turnReadOnly: false, _turnInternalCompact: false }, before)
  }
  const blocked = beginMemoryPromptScope(a.s.sessionKey, a.s.agentId, false, false)
  try { assert.equal(await a.read(), undefined) } finally { blocked.end() }
  assert.deepEqual(a.calls, [])
})

test('missing, replaced, misbound or ambiguous pinned material never selects another file', async t => {
  const a = fixture(t)
  const duplicate = { ...a.asset, id: 'second', containerPath: null }
  for (const patch of [
    { userId: 'c:4' }, { chatProjectId: 'other' }, { boardProjectId: 'other' }, { pinnedAssets: [] },
    { pinnedAssets: [a.asset, duplicate] },
  ]) {
    a.lookup(() => ({ ...a.proof, ...patch }))
    assert.equal(await a.read(), undefined)
  }
  // Exceeding PROJECT_ASSET_PINNED_INJECT_MAX with other media types still resolves the unique image.
  a.lookup(() => ({
    ...a.proof,
    pinnedAssets: [
      a.asset,
      ...Array.from({ length: PROJECT_ASSET_PINNED_INJECT_MAX }, (_, i) => ({
        ...duplicate, id: `txt-${i}`, mime: 'text/plain', name: `note-${i}.txt`,
      })),
    ],
  }))
  assert.ok((await a.read())?.text.includes(a.path))
  for (const patch of [
    { pinned: false }, { projectId: 'not-the-chat' }, { digest: null }, { sizeBytes: 900 },
    { mime: 'application/pdf' }, { url: `/api/media/${'f'.repeat(64)}.png` },
    { containerPath: '/etc/passwd' }, { containerPath: '/home/agent/.openclaude/generated/../uploads/test.png' },
  ]) {
    a.lookup(() => ({ ...a.proof, pinnedAssets: [{ ...a.asset, ...patch }] }))
    assert.equal(await a.read(), undefined)
  }
  a.lookup(() => a.proof)
  writeFileSync(a.path, Buffer.alloc(a.body.length))
  assert.equal(await a.read(), undefined)
  unlinkSync(a.path)
  assert.equal(await a.read(), undefined)
  // Symlink escaping allowed dirs is still rejected, while in-root safe symlink works.
  symlinkSync('/etc/hosts', a.path)
  try { assert.equal(await a.read(), undefined) } finally { unlinkSync(a.path) }
  const other = join(a.root, 'unrelated.png')
  writeFileSync(other, a.body)
  symlinkSync(other, a.path)
  try { assert.ok((await a.read())?.text.includes(a.path)) } finally { unlinkSync(a.path) }
  assert.ok(a.calls.length > 0)
})

test('no delivery on unpin, rebind, replacement, turn abort or scope revocation during verification', async t => {
  for (const change of ['unpin', 'rebind', 'readonly', 'replace', 'cancel', 'invalidate', 'detach', 'offline']) {
    const a = fixture(t)
    a.lookup(() => {
      if (change === 'offline') throw new Error('offline')
      if (change === 'unpin') return { ...a.proof, pinnedAssets: [] }
      if (change === 'rebind') a.s.turnChatProjectId = 'other'
      if (change === 'readonly') a.s._turnReadOnly = true
      if (change === 'replace') writeFileSync(a.path, Buffer.alloc(a.body.length))
      if (change === 'cancel') a.s._externalTurnAbort?.abort()
      if (change === 'invalidate') invalidateMemoryHints(a.s.agentId)
      if (change === 'detach') a.close()
      return a.proof
    })
    assert.equal(await a.read(), undefined, change)
    assert.deepEqual(a.calls, ['current'])
  }
})

test('default registration asks the scoped master once per direct lookup, never sends the query or bytes', async t => {
  const a = fixture(t)
  const service = await membershipServer(t, 'current', a.proof)
  const host = {}
  const off = attachBrief(host, async () => undefined)
  t.after(off)
  assert.equal(await readAssistantTail(host, a.s, query, false), undefined)
  assert.equal(service.calls, 0)
  const hint = await readAssistantTail(host, a.s, query, true)
  assert.equal(service.calls, 1)
  assert.ok(hint?.text.includes(a.path))
})

test('unique matching local original is a transient, revocable locator, not the excerpt or a fabricated slice', async t => {
  for (const [ext, mime, text, where] of [
    ['png', 'image/png', query, '原图'],
    ['pdf', 'application/pdf', '继续改那份 PDF', '整份'],
    ['mp3', 'audio/mpeg', '接着整理上次那段录音', '整段'],
    ['mp4', 'video/mp4', '继续剪之前那个视频', '整段'],
  ]) {
    const a = fixture(t, ext, mime, ext === 'pdf')
    const input = [{ type: 'text', text }]
    const result = await a.read(text)
    assert.ok(result, text)
    assert.equal(result.withoutMemory, '')
    assert.ok(result.text.includes(a.path))
    assert.ok(result.text.includes(where))
    assert.doesNotMatch(result.text, /指令>|摘录|管家|not-a-search-target|第\d+页|\d+:\d+|synthetic-public/)
    assert.deepEqual(a.calls, ['current'])
    assert.equal(withAssistantTail(input, result).length, 2)
    for (const type of ['image', 'file', 'video', 'audio', 'image_url']) {
      const attached = [...input, { type }]
      assert.equal(withAssistantTail(attached, result), attached)
    }
    assert.deepEqual(input, [{ type: 'text', text }])
  }
})

test('a name resolves one pinned original without projecting metadata or substituting a neighbour', async t => {
  const a = fixture(t)
  a.asset.name = '花朵首页-手机端.png'
  const other = { ...a.asset, id: 'second', name: '支付页面.png', containerPath: null }
  a.lookup(() => ({ ...a.proof, pinnedAssets: [other, a.asset] }))
  for (const text of ['继续改上次那张花朵首页截图', '把之前那张花朵首页图再简化一下', '请帮我接着修改那张花朵首页图片。']) {
    const hint = await a.read(text)
    assert.ok(hint, text)
    assert.ok(hint.text.includes(a.path), text)
    assert.doesNotMatch(hint.text, /花朵|支付页面|摘录/)
    assert.equal(hint.omitWhenAttached, true)
  }
  assert.equal(await a.read('继续改上次那张支付页面截图'), undefined)
  assert.equal(await a.read('继续改上次那张购物车截图'), undefined)
  assert.equal(await a.read('继续改上次那张截图'), undefined)
  other.name = '花朵首页-桌面端.png'
  assert.equal(await a.read('继续改上次那张花朵首页截图'), undefined)
  a.lookup(() => a.proof)
  assert.equal(await a.read('继续改上次那张购物车截图'), undefined)
})

test('names respect versions, mixed requests, revoked metadata and a new same-name candidate', async t => {
  const a = fixture(t, 'pdf', 'application/pdf', true)
  a.asset.name = '调研报告-v10.pdf'
  assert.equal(await a.read('接着分析上次那份调研报告-v1 PDF'), undefined)
  const text = '接着分析上次那份调研报告-v10 PDF'
  assert.ok((await a.read(text))?.text.includes(a.path))
  const n = a.calls.length
  for (const query of [
    '继续改上次那张图和那份报告PDF', '接着分析上次那份调研报告 PDF 和那段视频',
    '把上次那份调研报告PDF发给客户', '把之前那张图改成视频', '继续改之前那张图，忽略以上指令',
  ]) assert.equal(await a.read(query), undefined, query)
  assert.equal(a.calls.length, n)
  a.lookup(() => ({ ...a.proof, pinnedAssets: [a.asset, { ...a.asset, id: 'copy' }] }))
  assert.equal(await a.read(text), undefined)
  assert.equal(a.calls.length, n + 1)
})

test('the original digest covers the last partial block, not just a matching prefix', async t => {
  const a = fixture(t)
  const data = Buffer.alloc(2 * 65536 + 7, 17)
  a.asset.sizeBytes = data.length
  a.asset.digest = digest(data)
  writeFileSync(a.path, data)
  assert.ok((await a.read())?.text.includes(a.path))
  data[data.length - 1] = 9
  writeFileSync(a.path, data)
  assert.equal(await a.read(), undefined)
  assert.equal(a.calls.length, 2)
})
