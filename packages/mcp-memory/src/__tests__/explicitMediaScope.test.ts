import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'
import { ASSISTANT_SESSIONS_INTERNAL_PATH } from '@openclaude/protocol'
import type { MediaSearchHit } from '../mediaTools.js'

const home = mkdtempSync(join(tmpdir(), 'explicit-media-'))
Object.assign(process.env, { OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
const { getSessionsDb, paths, writeMemoryTurnPolicy } = await import('@openclaude/storage')
assert.equal(paths.home, home)
const db = await getSessionsDb()
after(() => {
  db.close()
  rmSync(home, { recursive: true, force: true })
})
const { handleMediaSearch } = await import('../mediaTools.js')
const key = 'agent:main:webchat:dm:web-test'
const env = {
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
  OC_MANAGED_AGENT_RUNTIME: '1',
  OC_USER_ID: '915',
  OPENCLAUDE_SESSION_KEY: key,
  OPENCLAUDE_AGENT_ID: 'main',
  OPENCLAUDE_PROJECT_ID: 'board-1',
}
const sha = '1'.repeat(64)
const path = join(paths.uploadsDir, `${sha}.mp4`)
const hit: MediaSearchHit = {
  id: 'v1',
  filePath: path,
  mimeType: 'video/mp4',
  score: 1,
  pageStart: null,
  pageEnd: null,
  sha256: sha,
  sizeBytes: 1,
  mtimeMs: 1,
  startSec: 60,
  endSec: 85,
}
const row = {
  id: '2'.repeat(64),
  digest: sha,
  path,
  locator: 'h:web-a',
  sessionId: 'web-a',
  chat: 'chat-1',
}
const query = { query: 'private chart text' }
const policy = () => writeMemoryTurnPolicy(key, { allowed: true, reason: 'explicit_continuity' })

test('managed historical media uses same-project grants twice; a failed proof never searches globally', async () => {
  await policy()
  const requests: Record<string, unknown>[] = []
  let mode = 'allow'
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const request = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(request)
    if (
      req.headers.authorization !== 'Bearer mock' ||
      req.url !== ASSISTANT_SESSIONS_INTERNAL_PATH ||
      mode === 'failure'
    ) {
      res.writeHead(403).end()
      return
    }
    const other = { ...row, id: '3'.repeat(64) }
    const bad = { ...row, path: '/foreign.mp4', digest: '4'.repeat(64), chat: 'chat-2' }
    res.end(
      JSON.stringify({
        ok: true,
        owner: mode === 'foreign' ? 'c:901' : 'c:915',
        projectId: request.ids && mode === 'moved' ? 'chat-2' : 'chat-1',
        next: null,
        sources:
          request.ids && mode === 'deleted' ? [] : mode === 'sibling' ? [row, other] : [row, bad],
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const connection = {
      ...env,
      OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${address.port}`,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'mock',
    }
    let searches = 0
    const run = () =>
      handleMediaSearch(query, {
        env: connection,
        searchFn: async (_, opts) => {
          searches++
          assert.deepEqual(opts?.candidates, new Map([[path, sha]]))
          assert.equal(opts?.allowPath?.('/foreign.mp4'), false)
          if (mode === 'withdraw') {
            db.exec('CREATE TABLE memory_media_control(ref TEXT PRIMARY KEY, hidden INTEGER)')
            db.prepare('INSERT INTO memory_media_control VALUES(?,1)').run(
              sha256Hex(JSON.stringify(['media', '915', row.id, row.digest])).slice(0, 32),
            )
          }
          return { status: 'ok', hits: [hit, { ...hit, filePath: '/foreign.mp4' }] }
        },
      })
    const allowed = await run()
    assert.match(allowed.content[0]!.text, /60s–85s/)
    assert.doesNotMatch(allowed.content[0]!.text, /foreign/)
    assert.deepEqual(requests[0], {
      action: 'media_proof',
      originId: 'web-test',
      agentId: 'main',
      project: 'board-1',
    })
    assert.deepEqual(requests[1], {
      ...requests[0],
      ids: [row.id],
      peers: ['web-a'],
      locators: ['h:web-a'],
    })
    for (mode of ['failure', 'foreign']) assert.equal((await run()).isError, true)
    assert.equal(searches, 1)
    for (mode of ['deleted', 'moved', 'withdraw'])
      assert.doesNotMatch((await run()).content[0]!.text, /\.mp4/)
    mode = 'sibling'
    assert.match((await run()).content[0]!.text, /\.mp4/)
    assert.deepEqual(requests.at(-1)?.ids, ['3'.repeat(64)])
  } finally {
    server.close()
  }
})

test('legacy explicit search permits manually indexed files but vetoes content forgotten during ranking', async () => {
  await policy()
  const result = await handleMediaSearch(query, {
    env,
    searchFn: async () => {
      db.exec('CREATE TABLE memory_media_withdrawn (sha256 TEXT PRIMARY KEY NOT NULL)')
      db.prepare('INSERT INTO memory_media_withdrawn VALUES(?)').run(sha)
      return {
        status: 'ok',
        hits: [hit, { ...hit, filePath: '/tmp/manual.mp4', sha256: 'a'.repeat(64) }],
      }
    },
  })
  assert.match(result.content[0]!.text, /manual\.mp4/)
  assert.ok(!result.content[0]!.text.includes(path))
})
