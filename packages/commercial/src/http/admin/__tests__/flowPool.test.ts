import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { it } from 'node:test'
import { buildCurrentActionParityInventory } from '../../../../scripts/action-parity-inventory.js'
import { signAccess } from '../../../auth/jwt.js'
import type { CommercialHttpDeps, RequestContext } from '../../handlers.js'
import { handleAdminFlowPoolPatch } from '../pools.js'

it('keeps Flow account activation and suspension out of automated agent operations', () => {
  const actions = buildCurrentActionParityInventory().entries.filter(
    entry => entry.actionKey === 'http_commercial:PATCH:/api/admin/pools/google-flow',
  )
  assert.equal(actions.length, 1)
  const action = actions[0]!
  assert.equal(action.businessHandler, 'handleAdminFlowPoolPatch')
  assert.equal(action.coverageStatus, 'manual_l3')
  assert.equal(action.businessCapability, 'manual_only')
  assert.equal(action.criticalDomain, true)
  assert.deepEqual(action.operationIds, [])
})

it('refuses anonymous and ordinary callers before any state or account operation', async () => {
  const jwtSecret = 'flow-pool-auth-boundary-test-only'
  const { token } = await signAccess({ sub: '247', role: 'user' }, jwtSecret)
  const deps = { jwtSecret, flowHub: { poolView: () => assert.fail('unauthorized state read') } }
  for (const auth of ['', 'Bearer ' + token]) {
    const req = { headers: { authorization: auth } } as IncomingMessage
    await assert.rejects(handleAdminFlowPoolPatch(req, {} as ServerResponse, {} as RequestContext,
      deps as unknown as CommercialHttpDeps), { status: auth ? 403 : 401 })
  }
})

it('owner readiness requires a clean dedicated editor or signed-in project control, never clearing a draft', async () => {
  const { FLOW_WORKSPACE_CHECK } = await import('../../../flow/servicePool.js')
  const { runInNewContext } = await import('node:vm')
  const verify = runInNewContext(FLOW_WORKSPACE_CHECK, {}, { timeout: 1000 })
  const project = 'https://flow.google.com/project/abcdefgh'
  const page = (url = project, text = '', images = 0, dialog = 0, links = 1, empty = true) => ({
    url: () => url,
    getByRole: (role: string) => ({
      count: async () => dialog, waitFor: async () => {}, isVisible: async () => role === 'button',
    }),
    locator: (selector: string) => ({
      isVisible: async () => selector.includes('role=textbox') ||
        (empty && selector === 'flow-chat-empty-state') || selector.includes('a[href="/project/abcdefgh"]'),
      filter: () => ({ count: async () => links, isVisible: async () => selector.includes('a[href="/project/abcdefgh"]') }),
      innerText: async () => text,
      count: async () => selector === 'flow-grid-tile-container' ? 0 : images,
    }),
  })
  const fresh = project+'/chat/new'
  assert.equal(await verify(page(fresh)), true)
  assert.equal(await verify(page(fresh,'未发送')), false)
  assert.equal(await verify(page(fresh,'',1)), false)
  assert.equal(await verify(page(fresh,'',0,1)), false)
  assert.equal(await verify(page(fresh,'',0,0,2)), false)
  assert.equal(await verify(page(fresh,'',0,0,1,false)), false)
  assert.equal(await verify(page(project+'/chat/old')), false)
  assert.equal(await verify(page('https://other.invalid/project/abcdefgh/chat/new')), false)
  assert.equal(await verify(page('https://flow.google.com/')), true)
  assert.equal(await verify(page()), true)
  assert.equal(await verify(page('https://accounts.google.com/')), false)
  assert.equal(await verify(page(project, '未发草稿')), false)
  assert.equal(await verify(page(project, '', 1)), false)
  assert.equal(await verify(page(project, '', 0, 1)), false)
})

it('music login checks the dedicated origin and signed-in controls without generation or navigation', async () => {
  const { MUSIC_LOGIN_CHECK, MUSIC_SESSION_CHECK, verifyMusicLogin } = await import('../../../flow/servicePool.js')
  const { runInNewContext } = await import('node:vm')
  const verify = runInNewContext(MUSIC_LOGIN_CHECK, {}, {timeout:1000})
  const inspect = runInNewContext(MUSIC_SESSION_CHECK, {}, {timeout:1000})
  const page = (url: string, labels: string[]) => ({
    url: () => url,
    getByText: (re: RegExp) => ({first:()=>({isVisible:async()=>labels.some(label=>re.test(label))})}),
    locator: (selector: string) => ({
      getByText: (re: RegExp) => ({isVisible: async () =>
        selector === 'button[aria-label="Settings menu"]' && labels.includes('Settings menu') &&
        labels.some(label=>re.test(label))}),
    }),
    getByRole: (role: string, {name}: {name:string}) => ({
      isVisible: async () => labels.includes(name) && role === (name === 'Chat message' ? 'textbox' : 'button'),
    }),
  })
  const home = 'https://www.flowmusic.app/'
  const controls = ['New session','Songs']
  assert.equal(await verify(page(home,controls)),true)
  assert.equal(await verify(page(home,['Log in',...controls])),false)
  assert.equal(await verify(page(home,['Send message'])),false)
  assert.equal(await verify(page('https://www.flowmusic.app.example.org/',controls)),false)
  assert.equal(await verify(page('https://flow.google.com/',controls)),false)
  const producer = ['Settings menu','MEMBER','Chat message','Producer settings','Songs']
  const session = home + 'session/example'
  assert.equal(await verify(page(session,producer)),true)
  assert.equal((await inspect(page(session,producer))).direct,false)
  assert.equal((await inspect(page(home,[...controls,'Open compose panel']))).direct,true)
  for (const missing of ['Settings menu','MEMBER','Chat message','Producer settings']) {
    assert.equal(await inspect(page(session,producer.filter(v=>v!==missing))),false)
  }
  assert.equal(await inspect(page(session,[...producer,'Sign in'])),false)
  assert.equal(await inspect(page('https://www.flowmusic.app.example.org/',producer)),false)
  let current = session
  const changed = page(current,producer)
  changed.url = () => { const first = current; current = 'https://example.org/'; return first }
  assert.equal(await inspect(changed),false)
  assert.equal(await verifyMusicLogin(9 as 1),false)
})
