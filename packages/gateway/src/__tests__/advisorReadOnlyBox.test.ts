import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BOX_GPT_WEB_MODELS, isBoxGptWebModel } from '@openclaude/protocol'
import { readBoxBridgeMod } from '../engine/boxBridgeBundle.js'
import { BOX_CC_INTERACTIVE_LAUNCH_SCRIPT } from '../engine/boxCcLaunch.js'
import { isBoxGptWebCatalogModel, remoteClaudeArgs } from '../engine/cursorBoxCcExec.js'
import {
  boxCcInteractiveLaunchExec,
  loadBoxBridgeMod,
  remoteInteractiveClaudeArgs,
} from '../engine/cursorBoxCcInteractive.js'
import { buildOfficialClaudeCliArgs } from '../subprocessSpawnConfig.js'

for (const convert of [remoteClaudeArgs, remoteInteractiveClaudeArgs]) {
  test(`${convert.name} preserves no-write tools and closes remote MCP discovery`, () => {
    const original = buildOfficialClaudeCliArgs({
      model: 'box-claude-sonnet-5',
      permissionMode: 'bypassPermissions',
      readOnly: true,
      mcpConfigFile: '/container/restricted-mcp.json',
      resumeSessionId: 'original-session',
    })
    const remote = convert(original)
    assert.equal(remote[remote.indexOf('--tools') + 1], 'Read,Glob,Grep')
    assert.ok(remote.includes('--strict-mcp-config'))
    assert.deepEqual(JSON.parse(remote[remote.indexOf('--mcp-config') + 1]!), { mcpServers: {} })
    assert.equal(remote.includes('/container/restricted-mcp.json'), false)
    assert.equal(remote[remote.indexOf('--resume') + 1], 'original-session')
    const ordinary = convert(buildOfficialClaudeCliArgs({ permissionMode: 'bypassPermissions' }))
    assert.equal(ordinary.includes('--tools'), false)
    assert.equal(ordinary.includes('--strict-mcp-config'), false)
    const launch = boxCcInteractiveLaunchExec(
      {
        fifo: '/tmp/oc-box-cc-test.aaaaaaaa.fifo',
        cwd: '/workspace',
        remoteClaude: '/home/box/.local/bin/claude',
      } as never,
      remote,
      { files: {}, sha256: 'test', hostPy: '' },
    )
    assert.equal(launch.args[launch.args.indexOf('--tools') + 1], 'Read,Glob,Grep')
    assert.throws(
      () => convert(['--tools', 'Bash', '--strict-mcp-config']),
      /BOX_ADVISOR_READ_ONLY_POLICY_INVALID/,
    )
    assert.throws(
      () => convert(['--tools', 'Read,Glob,Grep']),
      /BOX_ADVISOR_READ_ONLY_POLICY_INVALID/,
    )
  })
}

test('interactive runner and shared launch use one bridge bundle and never pass transport fields', async () => {
  const mod = loadBoxBridgeMod()
  assert.deepEqual(mod, await readBoxBridgeMod())

  const control = {
    fifo: '/tmp/oc-box-cc-test.aaaaaaaa.fifo',
    cwd: '/workspace',
    remoteClaude: '/home/box/.local/bin/claude',
    execUrl: 'not-a-launch-arg',
    execToken: 'transport-only',
    networkToken: 'transport-only',
  }
  const args = remoteInteractiveClaudeArgs([
    '--model',
    'box-claude-sonnet-5',
    '--resume',
    'session',
  ])
  assert.deepEqual(args, ['--model', 'claude-sonnet-5', '--resume', 'session'])
  const request = boxCcInteractiveLaunchExec(control, args, mod)
  assert.equal(request.args[1], BOX_CC_INTERACTIVE_LAUNCH_SCRIPT)
  assert.deepEqual(request.args.slice(3), [control.fifo, control.remoteClaude, ...args])
  assert.deepEqual(Object.keys(request.environment).sort(), [
    'HOME',
    'LANG',
    'OC_BOX_HOST_PY',
    'OC_BOX_MOD_FILES',
    'OC_BOX_MOD_SHA256',
    'PATH',
  ])
  assert.equal(request.environment.OC_BOX_MOD_SHA256, mod.sha256)
  assert.equal(
    boxCcInteractiveLaunchExec(control, args, mod, 'team-a').environment.OC_BOX_CLAUDE_PROFILE,
    'team-a',
  )
  assert.throws(
    () => boxCcInteractiveLaunchExec(control, args, mod, '../other'),
    /BOX_INTERACTIVE_PROFILE_INVALID/,
  )
  assert.throws(
    () => boxCcInteractiveLaunchExec(control, args, { ...mod, hostPy: '界'.repeat(41_000) }),
    /BOX_INTERACTIVE_MOD_TOO_LARGE/,
  )
})

test('the plain-node Box bridge and the engine watchdog agree on catalog-only GPT IDs', () => {
  for (const { id, upstreamModel } of BOX_GPT_WEB_MODELS) {
    assert.equal(isBoxGptWebCatalogModel(id), true)
    for (const candidate of [id, upstreamModel, `${id} `, '', undefined]) {
      assert.equal(isBoxGptWebCatalogModel(candidate), isBoxGptWebModel(candidate))
    }
  }
})
