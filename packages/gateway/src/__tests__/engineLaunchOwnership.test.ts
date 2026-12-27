import assert from 'node:assert/strict'
import { test } from 'node:test'

import * as bridge from '../mcpRemoteBridgeEntry.js'
import * as launch from '../remoteMcpLaunch.js'
import * as legacyHost from '../hostStaticProviders.js'
import * as host from '../engine/hostStaticProviderEnv.js'
import { isV3ContainerRuntime } from '../engine/containerIdentity.js'
import { TelemetryChannel } from '../engine/telemetryChannel.js'
import { TelemetryChannel as LegacyTelemetryChannel } from '../telemetryChannel.js'
import * as session from '../taskboard/domain.js'
import * as patrol from '../contracts/patrolSessionKey.js'
import * as legacyResume from '../remotePool/resumeId.js'
import * as resume from '../contracts/remoteResumeId.js'

test('engine launch and gateway registration share one host key seam and identity check', () => {
  assert.equal(legacyHost.setHostStaticProviderKeys, host.setHostStaticProviderKeys)
  assert.equal(legacyHost.getHostStaticProviderKeys, host.getHostStaticProviderKeys)
  assert.equal(legacyHost.resolveHostStaticProviderEnv, host.resolveHostStaticProviderEnv)
  assert.equal(legacyHost.isV3ContainerRuntime, isV3ContainerRuntime)
  assert.equal(LegacyTelemetryChannel, TelemetryChannel)
})

test('remote MCP discovery and its fallback state have one owner for all callers', () => {
  assert.equal(bridge.resolveMcpRemoteBridgeEntry, launch.resolveMcpRemoteBridgeEntry)
  assert.equal(bridge.resolveMcpRemoteBridgeLaunch, launch.resolveMcpRemoteBridgeLaunch)
  assert.equal(bridge.hasRemoteMcpBridgeEndpoint, launch.hasRemoteMcpBridgeEndpoint)
  assert.equal(bridge.buildRemoteMcpBridgeEnv, launch.buildRemoteMcpBridgeEnv)
  const env = {
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'must-never-be-forwarded',
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: '/run/oc/token-file',
    OPENCLAUDE_REMOTE_MCP_BRIDGE_DISABLED: '1',
  }
  assert.equal(launch.hasRemoteMcpBridgeEndpoint(env), false)
  assert.deepEqual(launch.buildRemoteMcpBridgeEnv({ env }), {
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE,
  })
})

test('session and remote-lane identifiers use the same codecs at both boundaries', () => {
  assert.equal(session.buildPatrolSessionKey, patrol.buildPatrolSessionKey)
  assert.equal(session.isPatrolSessionKey, patrol.isPatrolSessionKey)
  assert.equal(legacyResume.parseRemoteV4ResumeId, resume.parseRemoteV4ResumeId)
  assert.equal(legacyResume.isRemoteV4ResumeId, resume.isRemoteV4ResumeId)
  const key = patrol.buildPatrolSessionKey('main', 'ticket', 'stage', 'run')
  assert.equal(patrol.isPatrolSessionKey(key), true)
  assert.equal(patrol.isPatrolSessionKey('agent:main:web:taskboard:ticket'), false)
  assert.equal(resume.parseRemoteV4ResumeId('remotev4:missing-binding:session'), null)
})
