import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { paths } from '@openclaude/storage'
import {
  buildAntigravityProjectionFingerprint,
  updateAntigravityProjectionForTurn,
} from '../engine/antigravity/projectionReuse.js'
import { projectAntigravityPlatform } from '../engine/antigravityPlatform.js'
import { GatewayToolBrokerRuntime } from '../toolBrokerRuntime.js'

const actionPolicyPath = join(paths.home, 'action-policy.yaml')
const validPolicy = 'version: 1\nrules: []\n'

for (const change of ['custom YAML', 'invalid YAML', 'session denylist', 'read-only mode']) {
  test(`Antigravity invalidates a warm local guard before renewal: ${change}`, (t) => {
    const runtime = new GatewayToolBrokerRuntime({
      homeDir: paths.home, actionPolicyPath, registerAntigravityHook: true,
    })
    t.after(() => {
      runtime.dispose()
      rmSync(actionPolicyPath, { force: true })
    })
    const sessionKey = 'agent:main:webchat:dm:projection-policy'
    const input = {
      credential: { accessToken: 'tok', accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString() },
      agentId: 'main', sessionKey, gatewayPort: 18790, gatewayToken: 'gw-tok', delegationDepth: 0, hostBin: null,
    }
    const fingerprint = () => buildAntigravityProjectionFingerprint(input)
    const before = fingerprint()
    assert.equal(runtime.activeTurnKeepaliveCount, 0)
    const warm = projectAntigravityPlatform(input)
    t.after(() => warm.cleanup?.())
    assert.ok(warm.brokerHook)
    assert.equal(warm.localToolsAllowed, true)
    assert.match(readFileSync(warm.brokerHook.guardScriptPath, 'utf8'), /^LOCAL_TOOLS = True$/m)
    assert.equal(fingerprint(), before)
    assert.equal(updateAntigravityProjectionForTurn(warm, input), true)

    if (change === 'custom YAML' || change === 'invalid YAML') {
      writeFileSync(actionPolicyPath, change === 'custom YAML' ? validPolicy : 'rules: [')
      assert.equal(runtime.loadAuthoritativeActionPolicy().source, change === 'custom YAML' ? 'file' : 'invalid')
    } else if (change === 'session denylist') {
      runtime.setSessionPolicy(sessionKey, {
        schemaVersion: 1, mode: 'normal', allowedTools: [], deniedTools: ['read_file'],
        allowNetworkEgress: true, allowWorkspaceWrite: true, allowSubprocessSpawn: true,
      })
    } else {
      runtime.tightenSessionMode(sessionKey, 'read_only')
    }
    const after = fingerprint()
    assert.notEqual(after, before)
    let renewals = 0
    warm.renewBrokerTokens = () => { renewals++; return true }
    assert.equal(updateAntigravityProjectionForTurn(warm, input), false)
    assert.equal(renewals, 0)
    assert.equal(warm.renewBrokerTokens, null)
    assert.equal(existsSync(warm.brokerHook.hookTokenFile), false)
    assert.equal(existsSync(warm.launchHome), false)
    assert.equal(runtime.activeTurnKeepaliveCount, 0)

    const fresh = projectAntigravityPlatform(input)
    t.after(() => fresh.cleanup?.())
    assert.ok(fresh.brokerHook)
    assert.equal(fresh.localToolsAllowed, false)
    assert.match(readFileSync(fresh.brokerHook.guardScriptPath, 'utf8'), /^LOCAL_TOOLS = False$/m)
    assert.equal(fingerprint(), after)
    if (change === 'custom YAML') {
      writeFileSync(actionPolicyPath, 'version: 1\nextendsDefaults: false\nrules: []\n')
      assert.equal(runtime.loadAuthoritativeActionPolicy().source, 'file')
      assert.notEqual(fingerprint(), after, 'policy contents matter even when both guards require the broker')
    }
  })
}
