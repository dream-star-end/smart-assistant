import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, test } from 'node:test'
import type { WorkspaceApiRoutesIo } from '../routes/workspaceApi.js'
import { dispatchRoutes } from '../routes/routeTable.js'

const home = mkdtempSync(join(tmpdir(), 'skill-learning-api-'))
// Exercise the independent opt-in contract outside personal selfhost.
delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
process.env.OPENCLAUDE_HOME = home
const { closeSessionsDb, paths, skillLearningSettings, observeSkillSuggestion } = await import('@openclaude/storage')
assert.equal(paths.home, home)
const { skillLearningRoute, handleSkillLearning } = await import('../routes/skillLearning.js')
const { SKILL_LEARNING_BRIDGE_HEADER } = await import('../bridgeApiAllowlist.js')
after(async () => {
  await closeSessionsDb()
  rmSync(home, { force: true, recursive: true })
})

const path = '/api/skills/lifecycle/settings'
function request(method: string, body?: string, url = path) {
  return Object.assign(Readable.from(body ? [body] : []), {
    url, method, headers: { 'content-type': 'application/json' },
  }) as unknown as IncomingMessage
}

function response() {
  let finish!: (value: { status: number; text: string }) => void
  const done = new Promise<{ status: number; text: string }>(resolve => { finish = resolve })
  const res: ServerResponse = { end: (text: string) => finish({ status: res.statusCode, text }) } as unknown as ServerResponse
  return { res, done }
}

test('direct unverified requests never reach the lifecycle store, even with a marker', () => {
  for (const [verified, marked] of [[true, false], [false, true], [false, false]]) {
    for (const method of ['GET', 'POST']) {
      const req = request(method)
      if (marked) req.headers[SKILL_LEARNING_BRIDGE_HEADER] = 'selfhost'
      req.headers['x-openclaude-codex-native'] = 'selfhost'
      const seen: number[] = []
      const io = {
        checkBridgeBypass: () => verified,
        sendJson: (_res: ServerResponse, code: number) => seen.push(code),
      } as unknown as WorkspaceApiRoutesIo
      assert.ok(dispatchRoutes([skillLearningRoute], io, req, {} as ServerResponse, new URL(path, 'http://test')))
      assert.deepEqual(seen, [403])
    }
  }
})

test('authenticated settings dispatch persists opt-in, rejects stale writes and clears only the private ledger', async () => {
  async function call(method: string, action?: object) {
    const req = request(method, JSON.stringify(action))
    req.headers[SKILL_LEARNING_BRIDGE_HEADER] = 'selfhost'
    const { res, done } = response()
    const io = {
      checkBridgeBypass: () => true,
      sendInternalError: (_res: ServerResponse, err: unknown) => assert.fail(String(err)),
    } as unknown as WorkspaceApiRoutesIo
    assert.ok(dispatchRoutes([skillLearningRoute], io, req, res, new URL(path, 'http://test')))
    const { status, text } = await done
    return { status, data: JSON.parse(text) }
  }
  assert.deepEqual(await call('GET'), { status: 200, data: { revision: 0, enabled: false, items: [] } })
  const enabled = await call('POST', { action: 'enable', revision: 0 })
  assert.equal(enabled.status, 200)
  assert.equal(enabled.data.enabled, true)
  assert.equal((await call('POST', { action: 'disable', revision: 0 })).status, 409)
  assert.equal((await skillLearningSettings()).enabled, true)
  await observeSkillSuggestion({
    agentId: 'main', sessionKey: 'agent:main:webchat:dm:private-session', operation: 'save', name: 'my-workflow',
  })
  const observed = await call('GET')
  assert.equal(observed.data.items.length, 1)
  assert.doesNotMatch(JSON.stringify(observed.data), /private-session|my-workflow/)
  const cleared = await call('POST', { action: 'clear', revision: observed.data.revision })
  assert.equal(cleared.status, 200)
  assert.deepEqual(cleared.data.items, [])
  assert.equal(cleared.data.enabled, true)
  const off = await call('POST', { action: 'disable', revision: cleared.data.revision })
  assert.equal(off.status, 200)
  assert.equal((await skillLearningSettings()).enabled, false)
})

test('reject malformed, oversized and content-bearing writes before storage; redact unexpected failures', async () => {
  let calls = 0
  async function call(req: IncomingMessage) {
    const { res, done } = response()
    await handleSkillLearning(req, res, async () => {
      calls++
      throw Error('private-db-detail')
    })
    return await done
  }
  for (const body of ['', '[', 'null', '{}', '{"action":"clear","revision":1,"body":"rejected"}',
    '{"action":"pause","revision":1}', '{"action":"clear","revision":1,"userId":"different"}']) {
    assert.equal((await call(request('POST', body))).status, 400)
  }
  const wrong = request('POST', '{"action":"clear","revision":1}')
  wrong.headers['content-type'] = 'text/plain'
  assert.equal((await call(wrong)).status, 400)
  assert.equal((await call(request('POST', 'x'.repeat(4097)))).status, 413)
  assert.equal((await call(request('GET', undefined, path + '?uid=7'))).status, 400)
  assert.equal((await call(request('DELETE'))).status, 405)
  assert.equal(calls, 0)
  const failed = await call(request('GET'))
  assert.equal(failed.status, 500)
  assert.equal(calls, 1)
  assert.doesNotMatch(failed.text, /private-db-detail/)
})
