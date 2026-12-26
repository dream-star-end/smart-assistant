import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import type { IncomingMessage } from 'node:http'
import { signAccess } from '../auth/jwt.js'
import { admitRequest, getVerifiedAdminForRequest } from '../middleware/requestAdmission.js'
import { setVerifiedAdminForRequest } from '../http/admin/modelPoolBindings.js'
import { IdentityError } from '../auth/proxyIdentity.js'
import { IdentityError as WireError } from '../types/proxyIdentityError.js'

test('router and direct handler share identity only for the same request', async () => {
  const deps = { jwtSecret: randomBytes(32) }
  const admin = { id: '23', jti: 'fixture', role: 'admin' as const }
  const { token } = await signAccess({ sub: '7', role: 'user' }, deps.jwtSecret)
  const headers = { authorization: 'Bearer ' + token }
  const req = { headers } as IncomingMessage
  setVerifiedAdminForRequest(req, admin)
  assert.equal(getVerifiedAdminForRequest(req), admin)
  assert.equal(getVerifiedAdminForRequest({ headers } as IncomingMessage), null)
  assert.equal((await admitRequest('signed-in', req, deps)).id, '7')
  await assert.rejects(admitRequest('admin-read', req, deps), { status: 403 })
  await assert.rejects(admitRequest('admin-live', req, deps), { status: 403 })
  assert.throws(() => admitRequest('other' as never, req, deps), TypeError)
  assert.equal(IdentityError, WireError)
})
