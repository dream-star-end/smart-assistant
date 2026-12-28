import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createChatDeliveryLink, readChatDelivery } from '../bootstrap/chatDeliveryLink.js'

const peer = `im${'9'.repeat(28)}`
const env = { OPENCLAUDE_PUBLIC_ORIGIN: 'https://app.example.org/other?unexpected=1#extra' }
const files = [
  { path: '/home/agent/.openclaude/generated/会议 文档.pdf', filename: '会议 文档.pdf' },
  { path: '/home/agent/.openclaude/uploads/abc.png', filename: '截图.png' },
]
const input = { uid: 'c:123', peer, files }
const owner = async (id: string, userId: string) =>
  id === peer && userId === 'c:123' ? ('owner' as const) : ('forbidden' as const)

function setup() {
  const entries = new Map<string, string>()
  const redis = {
    async get(key: string) {
      return entries.get(key) ?? null
    },
    async set(key: string, value: string, mode: string, seconds: number) {
      assert.equal(mode, 'EX')
      assert.equal(seconds, 86_400)
      entries.set(key, value)
      return 'OK'
    },
  }
  return { redis, entries, issue: createChatDeliveryLink({ env, redis }, owner) }
}

test('opaque chat link: private owner lookup, minimal metadata, revalidate on every open', async () => {
  const { redis, entries, issue } = setup()
  const url = new URL(
    (await issue({
      ...input,
      files: files.map((f) => ({ ...f, content: 'must not be stored' })),
    }))!,
  )
  const id = url.searchParams.get('delivery')!
  assert.match(id, /^[a-f0-9]{32}$/)
  assert.equal(url.href, `https://app.example.org/s/${peer}?delivery=${id}`)
  assert.equal(entries.size, 1)
  const entry = JSON.parse([...entries.values()][0]!)
  assert.deepEqual(entry.files, files)
  assert.deepEqual(Object.keys(entry).sort(), ['expiresAt', 'files', 'peer'])
  assert.notEqual(await issue(input), url.href)
  const view = await readChatDelivery(redis, '123', id, owner)
  assert.deepEqual(view?.files, files)
  assert.ok(view && view.expiresInMs > 0 && view.expiresInMs <= 86_400_000)
  assert.equal(await readChatDelivery(redis, '234', id, async () => 'owner'), undefined)
  assert.equal(await readChatDelivery(redis, input.uid, id, async () => 'not_found'), undefined)
  assert.equal(await readChatDelivery(redis, input.uid, id, async () => 'forbidden'), undefined)
})

test('only valid, owner-scoped files can be issued or read; allow safe generated subdirs and reject traversal/expired entries', async () => {
  const { redis, entries, issue } = setup()
  const bad = [
    '/home/agent/.openclaude/workspace/secret.txt',
    '/home/agent/.openclaude/uploads/.private',
    '/home/agent/.openclaude/uploads/sub/a.txt',
    '/home/agent/.openclaude/generated/../other',
    '/home/agent/.openclaude/generated/.hidden/a.txt',
    '/home/agent/.openclaude/generated/a\\b',
    '/home/agent/.openclaude/generated/a\nb',
    'https://other.example/download',
  ]
  for (const path of bad) {
    assert.equal(await issue({ ...input, files: [{ path, filename: 'test' }] }), undefined)
  }
  assert.equal(await issue({ ...input, files: [{ ...files[0]!, filename: '../foo' }] }), undefined)
  assert.equal(await issue({ ...input, uid: '234' }), undefined)
  assert.equal(await issue({ ...input, peer: 'im../../test' }), undefined)
  assert.equal(entries.size, 0)
  const nestedUrl = await issue({
    ...input,
    files: [{ path: '/home/agent/.openclaude/generated/studio/sub/a.txt', filename: 'a.txt' }],
  })
  assert.ok(nestedUrl)
  entries.clear()
  const id = new URL((await issue(input))!).searchParams.get('delivery')!
  const key = [...entries.keys()][0]!
  entries.set(key, JSON.stringify({ peer, files, expiresAt: Date.now() - 1 }))
  assert.equal(await readChatDelivery(redis, '123', id, owner), undefined)
  entries.set(
    key,
    JSON.stringify({
      peer,
      files: [{ path: bad[0], filename: 'secret' }],
      expiresAt: Date.now() + 1000,
    }),
  )
  assert.equal(await readChatDelivery(redis, '123', id, owner), undefined)
  assert.equal(
    await readChatDelivery({ get: async () => assert.fail() }, '123', 'invalid', owner),
    undefined,
  )
})

test('trusted configured HTTPS origin only; assistant id stays private and outages degrade safely', async () => {
  const { redis } = setup()
  for (const base of [
    'http://app.example.org',
    'https://login:password@app.example.org',
    '',
    'bad',
  ]) {
    assert.equal(
      await createChatDeliveryLink({ env: { COMMERCIAL_BASE_URL: base }, redis }, owner)(input),
      undefined,
    )
  }
  const assistant = { ...input, peer: 'web-assistant-123' }
  const url = await createChatDeliveryLink({ env, redis }, async () => 'owner')(assistant)
  assert.match(url!, /^https:\/\/app\.example\.org\/\?delivery=[0-9a-f]{32}$/)
  const ordinary = `https://app.example.org/s/${peer}`
  assert.equal(await createChatDeliveryLink({ env }, owner)(input), ordinary)
  assert.equal(await createChatDeliveryLink({ env }, async () => 'owner')(assistant), undefined)
  const failed = {
    ...redis,
    set: async () => {
      throw new Error('offline')
    },
  }
  assert.equal(await createChatDeliveryLink({ env, redis: failed }, owner)(input), ordinary)
})
