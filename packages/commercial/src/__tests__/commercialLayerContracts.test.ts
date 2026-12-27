import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SupervisorError as SandboxError } from '../agent-sandbox/types.js'
import { ConnectorSpecError as ConnectorError } from '../connectors/spec/types.js'
import { DISPATCH_LEASE_TTL_MS, touchDispatchLeaseOnLiveFrame } from '../db/liveDispatchLease.js'
import { createRuntimePgSessionsDispatchDeps, resetPgSessionsRuntimeDepsForTest } from '../db/sessions/deps.js'
import {
  DISPATCH_LEASE_TTL_MS as dispatchTtl,
  touchDispatchLeaseOnLiveFrame as dispatchTouch,
} from '../dispatch/turnDispatchStore.js'
import { projectSignedConnectorContract } from '../marketplace/connectorProjection.js'
import { ConnectorSpecError } from '../plugins/contracts/verification.js'
import { ContainerUnreadyError, SupervisorError } from '../types/containerErrors.js'
import { ContainerUnreadyError as BridgeError } from '../ws/bridge/constants.js'

test('transport and legacy exports preserve shared runtime error identities', () => {
  assert.ok(new BridgeError(3, 'starting') instanceof ContainerUnreadyError)
  assert.ok(new SandboxError('RuntimeActivationInProgress', 'retry') instanceof SupervisorError)
  assert.ok(new ConnectorError('INVALID_STATE') instanceof ConnectorSpecError)
})

test('marketplace publishes only the public projection of an already verified contract', () => {
  assert.deepEqual(projectSignedConnectorContract({
    authMode: 'none',
    credentialAudiencePolicy: { apiOrigins: ['https://example.org', 'https://example.org'] },
    actions: [{ id: 'read', effect: 'read', internal: 'not for display' }, { id: 'incomplete' }],
    privateMetadata: 'internal',
  }), {
    authMode: 'none',
    approvedOrigins: ['https://example.org'],
    actions: [{ id: 'read', effect: 'read' }],
  })
  assert.equal(projectSignedConnectorContract({ actions: [] }), null)
})

test('one live lease operation and TTL are shared by dispatch and the PG journal', async () => {
  assert.equal(dispatchTouch, touchDispatchLeaseOnLiveFrame)
  assert.equal(dispatchTtl, DISPATCH_LEASE_TTL_MS)
  assert.equal(DISPATCH_LEASE_TTL_MS, 90_000)
  const args: unknown[][] = []
  const q = {
    async query(_sql: string, params: unknown[]) {
      args.push(params)
      return { rows: [], rowCount: 1 }
    },
  }
  assert.equal(await dispatchTouch(q as never, {
    userId: 4n, sessionId: 's', clientMessageId: 'm',
  }), true)
  assert.deepEqual(args, [['4', 's', 'm', 90_000]])
})

test('crash fencing is a required dispatch dependency; missing composition never silently skips it', () => {
  resetPgSessionsRuntimeDepsForTest()
  const deps = createRuntimePgSessionsDispatchDeps()
  assert.throws(
    () => deps.fenceCrashedDockerContainerForTurn({} as never, {
      uid: 1n, sessionId: 's', clientMessageId: 'm', errorCode: 'runner_crashed',
    }),
    /dispatch.fenceCrashedDockerContainerForTurn is not configured/,
  )
})
