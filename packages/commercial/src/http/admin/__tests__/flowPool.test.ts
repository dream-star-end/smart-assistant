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

it('music login checks the dedicated origin and signed-in controls without generation or navigation', async () => {
  const { MUSIC_LOGIN_CHECK, verifyMusicLogin } = await import('../../../flow/servicePool.js')
  const { runInNewContext } = await import('node:vm')
  const verify = runInNewContext(MUSIC_LOGIN_CHECK, {}, {timeout:1000})
  const page = (url: string, labels: string[]) => ({
    url: () => url,
    getByText: (re: RegExp) => ({first:()=>({isVisible:async()=>labels.some(label=>re.test(label))})}),
  })
  const home = 'https://www.flowmusic.app/'
  const controls = ['New session','Songs']
  assert.equal(await verify(page(home,controls)),true)
  assert.equal(await verify(page(home,['Log in',...controls])),false)
  assert.equal(await verify(page(home,['Send message'])),false)
  assert.equal(await verify(page('https://www.flowmusic.app.example.org/',controls)),false)
  assert.equal(await verify(page('https://flow.google.com/',controls)),false)
  assert.equal(await verifyMusicLogin(9 as 1),false)
})
