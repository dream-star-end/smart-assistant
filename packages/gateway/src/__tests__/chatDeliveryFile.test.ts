import assert from 'node:assert/strict'
import { openSync } from 'node:fs'
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { test } from 'node:test'
import type { HttpMiscHandlersHost } from '../httpMiscHandlers.js'

test('delivery checks the authorized descriptor, including replacements after listing or signing and Range requests', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-delivery-fd-'))
  const { paths } = await import('@openclaude/storage')
  const previous = paths.generatedDir
  paths.generatedDir = dir
  t.after(async () => {
    paths.generatedDir = previous
    await rm(dir, { recursive: true, force: true })
  })
  const { handleApiFile } = await import('../httpMiscHandlers.js')
  const path = join(dir, 'result.pdf')
  await writeFile(path, 'original')
  const st = await stat(path)
  const local = [st.size, st.mtimeMs, st.ctimeMs, st.ino].join(':')
  const remote = [st.size, Math.floor(st.mtimeMs), Math.ceil(st.ctimeMs)].join(':')
  const host = {
    getUserId: () => 'user',
    _resolveMediaDirs: async () => ({ kind: 'legacy', generated: dir, uploads: dir }),
    _filePolicy: {
      makeUserScopedMediaPredicate: () => () => true,
      isFileAllowed: (p: string) => p === path,
      isFileBlocked: () => false,
    },
    deps: { agentsConfig: { agents: [] } },
    openFileHardened: (_res: ServerResponse, target: string) => openSync(target, 'r'),
  } as unknown as HttpMiscHandlersHost
  async function fetch(version: string, range?: string) {
    const url = new URL('http://localhost/api/file?path=chat-delivery/result.pdf')
    url.searchParams.set('deliveryVersion', version)
    url.searchParams.set('deliveryUntil', String(Date.now() + 60_000))
    const chunks: Buffer[] = []
    let status = 0
    const stream = Object.assign(
      new Writable({
        write(data, _enc, cb) {
          chunks.push(data)
          cb()
        },
      }),
      {
        writeHead(code: number) {
          status = code
        },
      },
    )
    const req = { method: 'GET', headers: { range } } as unknown as IncomingMessage
    await handleApiFile.call(host, req, stream as unknown as ServerResponse, url)
    await finished(stream)
    return { status, body: Buffer.concat(chunks).toString() }
  }
  assert.deepEqual(await fetch(local), { status: 200, body: 'original' })
  assert.deepEqual(await fetch(remote, 'bytes=1-3'), { status: 206, body: 'rig' })
  assert.equal((await fetch('')).status, 400)
  await writeFile(path, 'replaced')
  await utimes(path, st.atime, st.mtime)
  for (const version of [local, remote]) {
    const got = await fetch(version, 'bytes=0-7')
    assert.equal(got.status, 409)
    assert.doesNotMatch(got.body, /replaced/)
  }
})

test('Office previews use the same checked original before the cache and stop admitting new pages at expiry', async (t) => {
  const { snapshotSafeOfficeFile } = await import('../officePreview.js')
  const { ContainerOfficePreviewRegistry } = await import('../routes/officePreviewRoute.js')
  const dir = await mkdtemp(join(tmpdir(), 'oc-delivery-office-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'deck.pptx')
  await writeFile(path, 'original')
  const st = await stat(path)
  const version = [st.size, st.mtimeMs, st.ctimeMs, st.ino].join(':')
  const snapshot = () => snapshotSafeOfficeFile(path, [dir], dir, undefined, version)
  const original = snapshot()
  original.cleanup()
  await writeFile(path, 'replaced text')
  assert.throws(snapshot, { code: 'CHAT_DELIVERY_CHANGED', httpStatus: 409 })
  const registry = new ContainerOfficePreviewRegistry()
  const key = registry.register({
    cacheRoot: dir,
    pages: [{ index: 1, imgPath: '1.png' }],
    now: 100,
    until: 200,
  })
  assert.ok(registry.resolve(key, 1, 199))
  assert.equal(registry.resolve(key, 1, 200), null)
})
