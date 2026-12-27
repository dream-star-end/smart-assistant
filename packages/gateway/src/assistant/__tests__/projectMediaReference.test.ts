import '../../__tests__/fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { PROJECT_CONTEXT_PATH } from '@openclaude/protocol'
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

test('missing, replaced, misbound, ambiguous or truncated pinned material never selects another file', async t => {
  const a = fixture(t)
  const duplicate = { ...a.asset, id: 'second', containerPath: null }
  for (const patch of [
    { userId: 'c:4' }, { chatProjectId: 'other' }, { boardProjectId: 'other' }, { pinnedAssets: [] },
    { pinnedAssets: [a.asset, duplicate] },
    { pinnedAssets: [a.asset, ...Array.from({ length: PROJECT_ASSET_PINNED_INJECT_MAX - 1 },
      () => ({ ...duplicate, mime: 'text/plain' }))] },
  ]) {
    a.lookup(() => ({ ...a.proof, ...patch }))
    assert.equal(await a.read(), undefined)
  }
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
  const other = join(a.root, 'unrelated.png')
  writeFileSync(other, a.body)
  symlinkSync(other, a.path)
  try { assert.equal(await a.read(), undefined) } finally { unlinkSync(a.path) }
  assert.ok(a.calls.length > 0)
})

test('no delivery on unpin, rebind, replacement, turn abort or scope revocation during verification', async t => {
  for (const change of ['unpin', 'rebind', 'readonly', 'revision', 'replace', 'cancel', 'invalidate', 'detach', 'offline']) {
    const a = fixture(t)
    a.lookup(n => {
      if (n === 1) return a.proof
      if (change === 'offline') throw new Error('offline')
      if (change === 'unpin') return { ...a.proof, pinnedAssets: [] }
      if (change === 'revision') return { ...a.proof, assetsRevision: 2 }
      if (change === 'rebind') a.s.turnChatProjectId = 'other'
      if (change === 'readonly') a.s._turnReadOnly = true
      if (change === 'replace') writeFileSync(a.path, Buffer.alloc(a.body.length))
      if (change === 'cancel') a.s._externalTurnAbort?.abort()
      if (change === 'invalidate') invalidateMemoryHints(a.s.agentId)
      if (change === 'detach') a.close()
      return a.proof
    })
    assert.equal(await a.read(), undefined, change)
    assert.deepEqual(a.calls, ['current', 'current'])
  }
})

test('default registration asks the scoped master only about this session, never sends the query or bytes', async t => {
  const a = fixture(t)
  const vars = {
    OC_USER_ID: '3', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
    OPENCLAUDE_V3_MASTER_BASE_URL: 'http://fixture.invalid', OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture-only',
  }
  for (const [key, value] of Object.entries(vars)) {
    const saved = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (saved === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = saved
    })
  }
  // Materialise the two fixture responses before the lookup. Node may lazily
  // load its entire fetch implementation on the first Response constructor.
  const responses = [Response.json(a.proof), Response.json(a.proof)]
  const calls: Array<{ url: string; init: RequestInit }> = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return responses.shift()
  })
  const host = {}
  const off = attachBrief(host, async () => undefined)
  t.after(off)
  assert.equal(await readAssistantTail(host, a.s, query, false), undefined)
  assert.equal(calls.length, 0)
  const hint = await readAssistantTail(host, a.s, query, true)
  assert.equal(calls.length, 2)
  for (const { url, init } of calls) {
    assert.equal(url, `${vars.OPENCLAUDE_V3_MASTER_BASE_URL}${PROJECT_CONTEXT_PATH}?sessionId=current`)
    assert.equal(init.body, undefined)
    assert.equal(init.redirect, 'error')
    assert.ok(init.signal)
  }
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
    assert.deepEqual(a.calls, ['current', 'current'])
    assert.equal(withAssistantTail(input, result).length, 2)
    for (const type of ['image', 'file', 'video', 'audio', 'image_url']) {
      const attached = [...input, { type }]
      assert.equal(withAssistantTail(attached, result), attached)
    }
    assert.deepEqual(input, [{ type: 'text', text }])
  }
})
