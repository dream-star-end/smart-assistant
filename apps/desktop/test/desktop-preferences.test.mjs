import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createDesktopPreferencesBridge, hasSessionWorkspace, readPermissionMode, savePermissionMode, setSessionWorkspace } from '../src/desktop-preferences.mjs'
import { classifyDesktopShellTrigger, PINNED_APP_ORIGIN } from '../src/security-policy.mjs'
import { createPendingApprovalStore } from '../src/approvalWindow.mjs'
import { showPrivateApprovals } from '../src/private-approvals.mjs'

test('project-free opt-in is specific to one device, not a filesystem or approval grant', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'desktop-empty-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const one = path.join(dir, 'one')
  const two = path.join(dir, 'two')
  assert.equal(await hasSessionWorkspace(one), false)
  await setSessionWorkspace(one, true)
  assert.equal(await hasSessionWorkspace(one), true)
  assert.equal(await hasSessionWorkspace(two), false)
  assert.equal(await readPermissionMode(one), 'default')
  await savePermissionMode(two, 'bypassPermissions')
  assert.equal(await hasSessionWorkspace(two), false)
  await setSessionWorkspace(one, false)
  assert.equal(await hasSessionWorkspace(one), false)
  await writeFile(path.join(one, 'session-workspace'), 'malformed')
  assert.equal(await hasSessionWorkspace(one), false)
})

const request = randomUUID()
const scope = randomUUID()
const folder = randomUUID()
function parse(params, options = {}) {
  return classifyDesktopShellTrigger({
    currentUrl: PINNED_APP_ORIGIN, targetUrl: `${PINNED_APP_ORIGIN}/__desktop/preferences?${new URLSearchParams(params)}`,
    ...options,
  })
}
test('product preferences accept fixed verbs only, never approval replies, paths, arbitrary modes or foreign pages', () => {
  assert.equal(parse({ request, op: 'refresh' }).action, 'preferences')
  assert.equal(parse({ request, op: 'full-access', scope }).op, 'full-access')
  assert.equal(parse({ request, op: 'remove-folder', scope, folder }).folder, folder)
  for (const op of ['approve-op', 'deny-op', 'bypassPermissions', 'set-workspace']) assert.equal(parse({ request, op, scope }), null)
  assert.equal(parse({ request, op: 'remove-folder', scope, folder: '/Users/alice/Projects' }), null)
  assert.equal(parse({ request, op: 'remove-folder', scope }), null)
  assert.equal(parse({ request, op: 'full-access' }), null)
  assert.equal(parse({ request, op: 'automatic', scope, path: '/root' }), null)
  assert.equal(parse({ request, op: 'refresh' }, { currentUrl: 'https://example.org/' }), null)
  assert.equal(parse({ request, op: 'refresh' }, { windowKind: 'auth' }), null)
})
test('only opaque folder handles come back; stale views, replays and identity changes cannot modify a folder', async () => {
  let account = {}
  const ctx = { page: {}, origin: PINNED_APP_ORIGIN }
  const calls = []
  const receipts = []
  const bridge = createDesktopPreferencesBridge({
    owner: () => ({ ...ctx, account }),
    snapshot: async () => ({ workspaceItems: [{ path: '/Users/alice/Projects', valid: true }] }),
    perform: async (op, target) => { calls.push([op, target]) },
    reply: (_, receipt) => receipts.push(receipt),
  })
  await bridge(parse({ request, op: 'refresh' }))
  const first = receipts.at(-1)
  assert.equal(JSON.stringify(first).includes('alice'), false)
  assert.equal(first.state.folders[0].name, 'Projects')
  const input = parse({ request, scope: first.scope, op: 'remove-folder', folder: first.state.folders[0].id })
  await bridge(input)
  assert.deepEqual(calls, [['remove-folder', '/Users/alice/Projects']])
  const second = receipts.at(-1)
  await bridge(input)
  assert.ok(receipts.at(-1).error)
  account = {}
  await bridge(parse({ request, op: 'full-access', scope: second.scope }))
  assert.equal(calls.length, 1)
})
test('rebind wakes the preferences card without passing the previous account snapshot', async () => {
  const ctx = { page: {}, origin: PINNED_APP_ORIGIN }
  const receipts = []
  const handle = createDesktopPreferencesBridge({
    owner: () => ({ ...ctx }),
    snapshot: async () => ({ workspaceItems: [] }),
    perform: async () => { ctx.device = randomUUID() },
    reply: (_, receipt) => receipts.push(receipt),
  })
  await handle(parse({ request, op: 'refresh' }))
  await handle(parse({ request, op: 'rebind', scope: receipts[0].scope }))
  assert.deepEqual(receipts.at(-1), { request, refresh: true })
})
test('native modes are device-scoped and missing, unknown or corrupt values default to automatic', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'clarvy-mode-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const first = path.join(root, 'first')
  assert.equal(await readPermissionMode(first), 'default')
  await savePermissionMode(first, 'bypassPermissions')
  assert.equal(await readPermissionMode(first), 'bypassPermissions')
  assert.equal(await readPermissionMode(path.join(root, 'second')), 'default')
  await savePermissionMode(first, 'acceptEdits')
  assert.equal(await readPermissionMode(first), 'default')
  await writeFile(path.join(first, 'permissions.json'), '{')
  assert.equal(await readPermissionMode(first), 'default')
})
test('isolated decisions match private live requests only, never remote, foreign, delayed or duplicate decisions', async () => {
  const store = createPendingApprovalStore()
  const detail = { channel: 'webchat', peerId: 'session-9', toolName: 'Bash' }
  store.add({ id: 'private', detail })
  store.add({ id: 'remote', detail: { ...detail, remoteAllowed: true } })
  store.add({ id: 'expired', detail, deadlineAt: Date.now() - 1 })
  store.add({ id: 'other-channel', detail: { ...detail, channel: 'telegram' } })
  const reply = async opId => showPrivateApprovals({
    executeJavaScriptInIsolatedWorld: async (id, [{ code }]) => {
      assert.ok(id !== 0 && id !== 999)
      assert.doesNotMatch(code, /"remote"|"expired"|"other-channel"/)
      assert.match(code, /"session-9"/)
      return { opId, allow: true }
    },
  }, PINNED_APP_ORIGIN, store.list())
  for (const id of ['remote', 'expired', 'foreign']) assert.equal(await reply(id), null)
  const result = await reply('private')
  assert.equal(store.resolve(result.opId, result.allow).ok, true)
  assert.equal(store.resolve(result.opId, result.allow).ok, false)
})
