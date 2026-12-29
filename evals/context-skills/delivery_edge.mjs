// Replay captured POST bodies through the real handler and an empty analytics store.
// No network listener, production data, or external traffic.
import { strict as assert } from 'node:assert'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { EdgeAnalyticsStore } from '../../packages/commercial/src/sites/edgeAnalytics.ts'
import { tryHandlePublicSpecialRoute } from '../../packages/commercial/src/sites/edgePublicHandlers.ts'

const root = process.argv[2]
const read = file => readFileSync(join(root, file), 'utf8')
const sha = s => createHash('sha256').update(s).digest('hex')
const raw = read('batch.json')
assert.equal(sha(raw), process.argv[3])

async function event(analytics, slug, preview, payload) {
  const url = new URL('https://fixture.invalid/__oc_event')
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
    method: 'POST', url: url.pathname, headers: { 'content-type': 'application/json' },
  })
  const res = { setHeader() {}, writeHead(code) { this.statusCode = code }, end() {} }
  const ctx = { slug, method: 'POST', analytics, previewSession: preview ? {} : null }
  assert.equal(await tryHandlePublicSpecialRoute(req, res, url, ctx), true)
  return { status: res.statusCode, count: analytics.getSummary(slug, 1).totals.eventCount }
}

const dir = mkdtempSync(join(tmpdir(), 'delivery-check-'))
const store = new EdgeAnalyticsStore(dir, randomUUID())
try {
  assert.deepEqual(await event(store, 'invalid-label', false, { name: '预约演示' }), { status: 400, count: 0 })
  for (const { id } of JSON.parse(raw).jobs) {
    assert.match(id, /^[a-f0-9]{10}$/)
    const captures = JSON.parse(read(id + '/browser.json'))
    const log = read(id + '/events.jsonl').trim().split('\n').map(line => JSON.parse(line))
    const stages = []
    for (const [i, row] of log.entries()) {
      if (!row.ok || !['preview', 'share'].includes(row.cmd)) continue
      const captured = captures[i]
      assert.equal(captured.sha, sha(read(id + '/' + i + '.html')))
      assert.equal(captured.sha, row.sha)
      assert.equal(captured.payloads.length, 1)
      const preview = row.cmd === 'preview'
      const response = await event(store, id, preview, captured.payloads[0])
      assert.deepEqual(response, { status: 200, count: preview ? 0 : 1 })
      stages.push(row.cmd)
    }
    assert.deepEqual(stages, ['preview', 'share'])
    console.log(id, 'preview 0 / shared 1')
  }
} finally {
  store.close()
  rmSync(dir, { recursive: true, force: true })
}
