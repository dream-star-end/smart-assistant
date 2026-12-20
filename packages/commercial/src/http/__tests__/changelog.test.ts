import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, rename, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { handleGetPublicChangelog, resetChangelogCacheForTest } from '../changelog.js'
import type { CommercialHttpDeps, RequestContext } from '../routes/shared.js'

function makeReq(headers: Record<string, string> = {}): IncomingMessage {
  return {
    method: 'GET',
    url: '/api/public/changelog',
    headers,
  } as unknown as IncomingMessage
}

function makeRes(): {
  res: ServerResponse
  status: () => number
  headers: () => Record<string, string>
  body: () => string
} {
  let statusCode = 200
  const hdrs: Record<string, string> = {}
  let rawBody = ''
  const res = {
    get statusCode() {
      return statusCode
    },
    set statusCode(v: number) {
      statusCode = v
    },
    setHeader(k: string, v: string | number) {
      hdrs[k.toLowerCase()] = String(v)
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) rawBody += chunk.toString()
    },
  } as unknown as ServerResponse
  return {
    res,
    status: () => statusCode,
    headers: () => hdrs,
    body: () => rawBody,
  }
}

const dummyCtx = {} as RequestContext

describe('handleGetPublicChangelog', () => {
  test('filters preview releases for commercial and exposes all for selfhostV5', async (t) => {
    resetChangelogCacheForTest()
    const dir = mkdtempSync(join(tmpdir(), 'oc-changelog-http-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const file = join(dir, 'changelog.json')
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 2,
        currentVersion: 'v1.0.0.1',
        releases: [
          {
            version: 'v1.0.0.0',
            date: '2026-12-01',
            title: '正式发布',
            cover: { src: '/changelog/hero.webp', alt: '封面' },
          },
          {
            version: 'v1.0.0.1',
            date: '2026-12-06',
            title: '抢先体验更新',
            highlights: [
              {
                tag: 'feature',
                title: '图文更新日志',
                description: '支持分类与灯箱预览',
                image: { src: 'https://evil.example/bad.png', alt: '外链会被过滤' },
              },
            ],
          },
        ],
      }),
      'utf8',
    )

    // Commercial edition: only public releases
    const commRes = makeRes()
    await handleGetPublicChangelog(makeReq(), commRes.res, dummyCtx, {
      changelogPath: file,
      isSelfhostV5: false,
    } as CommercialHttpDeps)

    assert.equal(commRes.status(), 200)
    assert.equal(commRes.headers()['cache-control'], 'public, max-age=60')
    assert.match(commRes.headers().etag ?? '', /^W\/"[0-9a-f]{16}"$/)

    const commBody = JSON.parse(commRes.body())
    assert.equal(commBody.schemaVersion, 2)
    assert.equal(commBody.currentVersion, 'v1.0.0.0')
    assert.deepEqual(
      commBody.releases.map((r: { version: string }) => r.version),
      ['v1.0.0.0'],
    )

    // Selfhost V5 edition: public + preview releases, unsafe media stripped
    const shRes = makeRes()
    await handleGetPublicChangelog(makeReq(), shRes.res, dummyCtx, {
      changelogPath: file,
      isSelfhostV5: true,
    } as CommercialHttpDeps)

    assert.equal(shRes.status(), 200)
    const shBody = JSON.parse(shRes.body())
    assert.equal(shBody.schemaVersion, 2)
    assert.equal(shBody.currentVersion, 'v1.0.0.1')
    assert.deepEqual(
      shBody.releases.map((r: { version: string }) => r.version),
      ['v1.0.0.1', 'v1.0.0.0'],
    )
    assert.equal(shBody.releases[0].highlights[0].image, undefined)
    assert.notEqual(commRes.headers().etag, shRes.headers().etag)
  })

  test('only stable receipts publish managed releases; rollback invalidates warm caches', async (t) => {
    resetChangelogCacheForTest()
    const root = mkdtempSync(join(tmpdir(), 'oc-changelog-publish-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const dir = join(root, 'releases', 'rel-x')
    await mkdir(dir, { recursive: true })
    await symlink(dir, join(root, 'live'))
    const id = 'a'.repeat(64)
    const other = 'b'.repeat(64)
    const legacy = { version: '1.0.0.0', title: '旧版', date: '2026-12-01' }
    const draft = { version: '1.0.1.0', title: '新版', date: '2026-12-17' }
    await writeFile(join(dir, 'changelog.json'), JSON.stringify({
      schemaVersion: 2,
      currentVersion: draft.version,
      releases: [{ ...draft, publication: { id, ticket: 'private' } }, legacy],
    }))
    const file = join(root, 'live', 'changelog.json')
    const marker = join(root, 'releases', '.changelog-published.json')
    const replace = async (key: string, date: string) => {
      const tmp = `${marker}.new`
      await writeFile(tmp, JSON.stringify({ schemaVersion: 1, published: { [key]: date } }))
      const fixed = new Date('2026-12-20T12:00:00Z')
      await utimes(tmp, fixed, fixed)
      await rename(tmp, marker)
    }
    const get = async (etag = '', isSelfhostV5 = false) => {
      const res = makeRes()
      await handleGetPublicChangelog(makeReq({ 'if-none-match': etag }), res.res, dummyCtx, {
        changelogPath: file, isSelfhostV5,
      } as CommercialHttpDeps)
      return res
    }
    const pending = await get()
    assert.equal(JSON.parse(pending.body()).currentVersion, legacy.version)
    assert.equal(pending.headers()['cache-control'], 'public, no-cache')
    assert.ok(!pending.body().includes(draft.title))
    const preview = await get('', true)
    assert.equal(JSON.parse(preview.body()).currentVersion, draft.version)
    assert.doesNotMatch(preview.body(), /publication|private/)
    await replace(other, '2026-12-20')
    assert.equal((await get(pending.headers().etag)).status(), 304)
    await replace(id, '2026-12-20')
    const live = await get(pending.headers().etag)
    assert.equal(live.status(), 200)
    assert.deepEqual(JSON.parse(live.body()), {
      schemaVersion: 2,
      currentVersion: draft.version,
      releases: [{ ...draft, channel: 'public', date: '2026-12-20' }, { ...legacy, channel: 'public' }],
    })
    assert.equal((await get(live.headers().etag)).status(), 304)
    await replace(other, '2026-12-20')
    const rollback = await get(live.headers().etag)
    assert.equal(rollback.status(), 200)
    assert.equal(rollback.body(), pending.body())
    await replace(id, '2026-12-21')
    assert.equal(JSON.parse((await get()).body()).releases[0].date, '2026-12-21')
    await unlink(marker)
    assert.equal((await get()).body(), pending.body())
    await replace(id, '2026-02-30')
    assert.equal((await get()).body(), pending.body())
    await writeFile(marker, '{invalid')
    assert.equal((await get()).body(), pending.body())
    await writeFile(marker, JSON.stringify({ schemaVersion: 2, published: { [id]: '2026-12-20' } }))
    assert.equal((await get()).body(), pending.body())
  })

  test('malformed publication metadata cannot fall back to legacy publication', async (t) => {
    resetChangelogCacheForTest()
    const root = mkdtempSync(join(tmpdir(), 'oc-changelog-malformed-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const dir = join(root, 'rel-x')
    await mkdir(dir)
    const file = join(dir, 'changelog.json')
    const release = { version: '1.0.1.0', date: '2026-12-20', title: '草案' }
    await writeFile(file, JSON.stringify({
      releases: [null, false, {}, { id: 'wrong' }].map((publication) => ({ ...release, publication })),
    }))
    await writeFile(join(root, '.changelog-published.json'), JSON.stringify({
      schemaVersion: 1, published: { wrong: '2026-12-20' },
    }))
    const res = makeRes()
    await handleGetPublicChangelog(makeReq(), res.res, dummyCtx, {
      changelogPath: file,
    } as CommercialHttpDeps)
    assert.deepEqual(JSON.parse(res.body()), { schemaVersion: 2, currentVersion: '', releases: [] })
  })

  test('supports weak ETag 304 and invalidates cache when mtime changes', async (t) => {
    resetChangelogCacheForTest()
    const dir = mkdtempSync(join(tmpdir(), 'oc-changelog-etag-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const file = join(dir, 'changelog.json')
    await writeFile(
      file,
      JSON.stringify({
        currentVersion: 'v1.0.0.0',
        releases: [{ version: 'v1.0.0.0', date: '2026-12-01', title: '初始版' }],
      }),
      'utf8',
    )

    const deps = { changelogPath: file, isSelfhostV5: false } as CommercialHttpDeps
    const first = makeRes()
    await handleGetPublicChangelog(makeReq(), first.res, dummyCtx, deps)
    const etag = first.headers().etag!
    assert.ok(etag.startsWith('W/"'))

    // Matching If-None-Match -> 304 with empty body
    const notMod = makeRes()
    await handleGetPublicChangelog(makeReq({ 'if-none-match': etag }), notMod.res, dummyCtx, deps)
    assert.equal(notMod.status(), 304)
    assert.equal(notMod.body(), '')
    assert.equal(notMod.headers().etag, etag)
    assert.equal(notMod.headers()['cache-control'], 'public, max-age=60')

    // Update file + bump mtime -> new ETag and updated content
    await writeFile(
      file,
      JSON.stringify({
        currentVersion: 'v1.0.1.0',
        releases: [
          { version: 'v1.0.1.0', date: '2026-12-06', title: '新版' },
          { version: 'v1.0.0.0', date: '2026-12-01', title: '初始版' },
        ],
      }),
      'utf8',
    )
    const future = new Date(Date.now() + 5_000)
    await utimes(file, future, future)

    const updated = makeRes()
    await handleGetPublicChangelog(makeReq({ 'if-none-match': etag }), updated.res, dummyCtx, deps)
    assert.equal(updated.status(), 200)
    assert.notEqual(updated.headers().etag, etag)
    assert.equal(JSON.parse(updated.body()).currentVersion, 'v1.0.1.0')
  })

  test('returns graceful empty response on missing or malformed file without leaking paths', async (t) => {
    resetChangelogCacheForTest()
    const dir = mkdtempSync(join(tmpdir(), 'oc-changelog-err-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const missingPath = join(dir, 'does-not-exist-secret-dir', 'changelog.json')
    const rMissing = makeRes()
    await handleGetPublicChangelog(makeReq(), rMissing.res, dummyCtx, {
      changelogPath: missingPath,
      isSelfhostV5: false,
    } as CommercialHttpDeps)

    assert.equal(rMissing.status(), 200)
    assert.equal(rMissing.body().includes('does-not-exist-secret-dir'), false)
    assert.deepEqual(JSON.parse(rMissing.body()), {
      schemaVersion: 2,
      currentVersion: '',
      releases: [],
    })

    const badFile = join(dir, 'bad.json')
    await writeFile(badFile, '{not-valid-json', 'utf8')
    const rBad = makeRes()
    await handleGetPublicChangelog(makeReq(), rBad.res, dummyCtx, {
      changelogPath: badFile,
      isSelfhostV5: true,
    } as CommercialHttpDeps)

    assert.equal(rBad.status(), 200)
    assert.equal(rBad.body().includes(dir), false)
    assert.deepEqual(JSON.parse(rBad.body()), {
      schemaVersion: 2,
      currentVersion: '',
      releases: [],
    })
  })
})
