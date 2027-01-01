import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { albumThumb, type MediaGardenItem } from '../mediaGarden.js'
import { handleMediaAlbum } from '../routes/mediaAlbum.js'

const row: MediaGardenItem = {
  id: '1'.repeat(64),
  kind: 'image',
  createdAt: 1765890060000,
  title: '素材',
  path: '/home/agent/secret.png',
  digest: '2'.repeat(64),
  preference: '配色',
  revision: 5,
  task: '参考 /home/agent/private.png，重绘',
  group: 'private:project-id',
}

async function request(
  options: {
    method?: string
    enabled?: boolean
    query?: string
    data?: unknown
    read?: (ids?: readonly string[]) => Promise<MediaGardenItem[]>
    thumb?: (item: MediaGardenItem) => Promise<string | undefined>
    change?: (id: string, note: string | null, expected?: number) => Promise<boolean>
  } = {},
) {
  const req = Readable.from([JSON.stringify(options.data ?? {})]) as IncomingMessage
  req.method = options.method ?? 'GET'
  const headers = new Map<string, string>()
  const capture = { body: '' }
  const res = {
    setHeader(key: string, value: string) {
      headers.set(key, value)
    },
    end(data: string) {
      capture.body = String(data)
    },
  } as unknown as ServerResponse
  const url = new URL(`/api/agents/main/memory/media${options.query ?? ''}`, 'https://example.org')
  await handleMediaAlbum(req, res, url, {
    enabled: options.enabled ?? true,
    album: {
      readMediaGarden: options.read ?? (async () => [row]),
      albumThumb: options.thumb ?? (async () => assert.fail('unexpected thumbnail')),
      updateMediaGarden: options.change ?? (async () => assert.fail('unexpected write')),
    },
  })
  assert.match(headers.get('Cache-Control') ?? '', /no-store/)
  return { status: res.statusCode, raw: capture.body, data: JSON.parse(capture.body) }
}

test('only personal runtime, exact methods and valid selectors can read media', async () => {
  let reads = 0
  const read = async () => {
    reads++
    return [row]
  }
  assert.equal((await request({ read, enabled: false })).status, 404)
  assert.equal((await request({ read, method: 'POST' })).status, 405)
  assert.equal((await request({ read, query: '?path=/tmp/test' })).status, 400)
  assert.equal((await request({ read, query: '?previews=../bad' })).status, 400)
  const many = Array.from({ length: 13 }, (_, i) => String(i).padStart(64, '0'))
  assert.equal((await request({ read, query: `?previews=${many.join(',')}` })).status, 400)
  assert.equal(reads, 0)
})

test('album response is allowlisted; raw source path, hash, group and errors stay private', async () => {
  const result = await request()
  assert.equal(result.status, 200)
  assert.equal(result.data.items[0].id, row.id)
  assert.equal(result.data.items[0].task, '参考 附件，重绘')
  assert.doesNotMatch(result.raw, /private|\/home|"path"|digest|2{64}/)
  const offline = await request({
    read: async () => {
      throw new Error('/home/agent/private')
    },
  })
  assert.equal(offline.status, 503)
  assert.doesNotMatch(offline.raw, /private/)
})

test('only the current source and revision can be corrected or forgotten', async () => {
  const { revision } = (await request()).data.items[0]
  const data = { id: row.id, revision, note: '  仅参考构图  ' }
  const method = 'PUT'
  const changes: unknown[] = []
  const change = async (id: string, note: string | null, expected?: number) => {
    changes.push([id, note, expected])
    return true
  }
  for (const invalid of [
    { id: row.id, revision },
    { ...data, note: '' },
    { ...data, path: '/tmp' },
  ]) {
    assert.equal((await request({ method, change, data: invalid })).status, 400)
  }
  assert.equal((await request({ method, data, change, read: async () => [] })).status, 409)
  assert.equal(
    (await request({ method, data, change, read: async () => [{ ...row, revision: 6 }] })).status,
    409,
  )
  assert.equal((await request({ method, data, change: async () => false })).status, 409)
  assert.equal((await request({ method, data, change })).status, 200)
  assert.equal((await request({ method, data: { ...data, note: null }, change })).status, 200)
  assert.deepEqual(changes, [
    [row.id, '仅参考构图', 5],
    [row.id, null, 5],
  ])
})

test('preview uses the album provider and drops any result invalidated while rendering', async () => {
  const query = `?previews=${row.id}`
  const thumb = async (item: MediaGardenItem) => item === row ? 'preview' : undefined
  const visible = await request({ query, thumb })
  assert.deepEqual(visible.data.previews, { [row.id]: 'preview' })
  let reads = 0
  const changed = await request({
    query, thumb,
    read: async () => [reads++ === 0 ? row : { ...row, revision: 6 }],
  })
  assert.equal(reads, 2)
  assert.deepEqual(changed.data.previews, {})
  const missing = await request({ query, thumb: async () => { throw new Error('private path') } })
  assert.deepEqual(missing.data.previews, {})
  assert.doesNotMatch(missing.raw, /private path/)
})

test('thumbnail must match the authorized content and cannot be redirected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'album-'))
  try {
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const path = join(dir, 'a.png')
    const digest = createHash('sha256').update(bytes).digest('hex')
    await writeFile(path, bytes)
    assert.match(
      (await albumThumb({ ...row, path, digest }, [dir])) ?? '',
      /^data:image\/webp;base64,/,
    )
    assert.equal(await albumThumb({ ...row, path }, [dir]), undefined)
    await assert.rejects(albumThumb({ ...row, path, digest }, [join(dir, 'other')]))
    const alias = join(dir, 'b.png')
    await symlink(path, alias)
    await assert.rejects(albumThumb({ ...row, path: alias, digest }, [dir]))
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})
