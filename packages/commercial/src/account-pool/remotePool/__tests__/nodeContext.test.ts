import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readBoxBridgeMod } from '@openclaude/gateway/box-bridge'
import { loadBoxBridgeMod } from '@openclaude/gateway'
import {
  buildBridgeFilesForDriver,
  buildDefaultDriverContextForNode,
  prepareNodeContext,
} from '../modelResolution.js'

const spec = {
  driverId: 'cc', sshUser: 'agent', profileName: 'probe', controllerSha256: 'c'.repeat(64),
}

test('bridge resource entry, sync gateway and both stages of a probe use identical bytes', async () => {
  const bundle = loadBoxBridgeMod()
  assert.deepEqual(await readBoxBridgeMod(), bundle)
  const render = await prepareNodeContext({ ...spec, includeBridgeFiles: true })
  const first = render()
  const second = render(' 2.1.0 ')
  assert.equal(second.cliPath, '/home/agent/.oc-remote-cc/claude-2.1.0')
  assert.equal(first.cliPath, '/home/agent/.oc-remote-cc/claude-2.1.316')
  assert.equal(first.bridgeSha256, bundle.sha256)
  assert.notEqual(first.bridgeFiles, second.bridgeFiles)
  assert.deepEqual(second, { ...first, cliPath: second.cliPath })
  const expected = Object.fromEntries(
    Object.entries(bundle.files).map(([path, bytes]) => [`mod/oc-bridge/${path}`, bytes]),
  )
  expected['host.py'] = Buffer.from(bundle.hostPy, 'utf8').toString('base64')
  assert.deepEqual(first.bridgeFiles, expected)
  assert.deepEqual(await buildBridgeFilesForDriver('cc'), expected)
  const thin = await buildDefaultDriverContextForNode(spec)
  assert.equal(thin.bridgeSha256, bundle.sha256)
  assert.equal('bridgeFiles' in thin, false)
})

test('non-CC drivers never inherit bridge bytes or a bridge digest', async () => {
  for (const driverId of ['antigravity', 'codex']) {
    const ctx = await buildDefaultDriverContextForNode({ ...spec, driverId, includeBridgeFiles: true })
    assert.equal('bridgeFiles' in ctx, false)
    assert.equal('bridgeSha256' in ctx, false)
    assert.equal(await buildBridgeFilesForDriver(driverId), undefined)
  }
})
