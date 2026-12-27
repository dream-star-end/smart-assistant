import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isDaemonModeEnabled, resolveDaemonSocketPath } from '../daemonProtocol.js'
import { daemonFingerprintSettings } from '../memoryRuntimeSettings.js'
import { DAEMON_GLOBAL_ENV_KEYS, bindMemoryStartup, createStdioLaunchSession } from '../sessionContext.js'
import { resolveServerCmd } from '../stdioProxy.js'

test('proxy snapshots one client and keeps daemon, v1 hello and legacy projections distinct', () => {
  const client = {
    OPENCLAUDE_HOME: '/work/.openclaude',
    HOME: '/work/.openclaude/antigravity-cli/launch/a',
    OPENCLAUDE_AGENT_ID: 'client-a',
    OC_MCP_MEMORY_DAEMON_CMD: JSON.stringify(['node', 'server.cjs']),
    OC_MCP_MEMORY_DAEMON: '1',
    OPTIONAL: undefined,
  }
  const expectedSocket = resolveDaemonSocketPath(client, 10)
  const launch = createStdioLaunchSession(client, '/work/a')
  client.OPENCLAUDE_AGENT_ID = 'client-b'
  client.OC_MCP_MEMORY_DAEMON = 'off'
  assert.equal('env' in launch, false)
  assert.ok(Object.isFrozen(launch.daemonEnv))
  assert.equal(launch.daemonEnv.OPENCLAUDE_AGENT_ID, undefined)
  assert.equal(launch.daemonEnv.HOME, '/work')
  assert.equal(resolveDaemonSocketPath(launch.daemonEnv, 10), expectedSocket)
  assert.ok(isDaemonModeEnabled(launch.daemonEnv))
  assert.deepEqual(resolveServerCmd(launch.daemonEnv), ['node', 'server.cjs'])

  const hello = launch.helloFields()
  assert.equal(hello.cwd, '/work/a')
  assert.equal(hello.env.HOME, client.HOME)
  assert.equal(hello.env.OPENCLAUDE_AGENT_ID, 'client-a')
  assert.equal('OPTIONAL' in hello.env, false)
  hello.env.OPENCLAUDE_AGENT_ID = 'changed'
  const legacy = launch.legacyChildOptions()
  assert.equal(legacy.cwd, '/work/a')
  assert.equal(legacy.env.OPENCLAUDE_AGENT_ID, 'client-a')
  assert.equal(legacy.env.OC_MCP_MEMORY_DAEMON, '0')
  assert.equal(launch.helloFields().env.OC_MCP_MEMORY_DAEMON, '1')
})

test('an explicitly empty client does not inherit ambient process settings', () => {
  const launch = createStdioLaunchSession({}, '/session')
  assert.deepEqual(launch.daemonEnv, {})
  assert.deepEqual(launch.helloFields(), { cwd: '/session', env: {} })
  assert.deepEqual(launch.legacyChildOptions(), {
    cwd: '/session',
    env: { OC_MCP_MEMORY_DAEMON: '0' },
  })
})

test('legacy startup snapshots the caller; daemon startup resolves before scrubbing the actual source', () => {
  const input: NodeJS.ProcessEnv = {
    OPENCLAUDE_HOME: '/state', OPENCLAUDE_AGENT_ID: 'caller', OC_SESSION_KEY: 'dm:test',
    OC_MCP_MEMORY_DAEMON_DIR: '/socket-root', OC_MCP_MEMORY_DAEMON_IDLE_MS: '0',
  }
  const startup = bindMemoryStartup(input)
  const legacy = startup.legacyContext()
  const socketEnv = { ...daemonFingerprintSettings(DAEMON_GLOBAL_ENV_KEYS, input), ...startup.socketOverrides() }
  assert.equal(resolveDaemonSocketPath(socketEnv, 13), resolveDaemonSocketPath(input, 13))
  assert.equal('OPENCLAUDE_AGENT_ID' in socketEnv, false)
  assert.deepEqual(startup.scrubSession().sort(), ['OC_SESSION_KEY', 'OPENCLAUDE_AGENT_ID'])
  assert.equal(input.OPENCLAUDE_AGENT_ID, undefined)
  assert.equal(input.OPENCLAUDE_HOME, '/state')
  assert.equal(legacy.agentId, 'caller')
  assert.equal(startup.idleExitMs(), 0)
})
