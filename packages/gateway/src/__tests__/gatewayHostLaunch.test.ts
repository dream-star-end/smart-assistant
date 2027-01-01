import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { Session } from 'node:inspector/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Gateway, GatewayDeps } from '@openclaude/gateway/launch'
import type { GatewayLifecycleHost } from '../gatewayLifecycle.js'

const roles = ['embedded', 'worker', 'standalone'] as const
type Role = (typeof roles)[number]

// Observe the actual child module graph, not source text. An in-process
// inspector session does not open a debug listener. Disconnect before boot.
async function importLaunch() {
  const session = new Session()
  const scripts: string[] = []
  session.connect()
  try {
    session.on('Debugger.scriptParsed', ({ params }) => {
      const path = params.url.split('?')[0]!
      if (path.includes('/gateway/src/')) scripts.push(path.split('/gateway/src/')[1]!)
    })
    await session.post('Debugger.enable')
    const entry = await import('@openclaude/gateway/launch')
    assert.ok(scripts.includes('launch.ts'), 'probe must observe the launch module')
    assert.deepEqual(
      scripts.filter((path) =>
        /^(engine\/|worker\.|embedded\.|standaloneRuntime\.|gatewayApplication\.|server\.|turnHost\.|subprocessRunner\.)/.test(
          path,
        ),
      ),
      [],
    )
    return entry
  } finally {
    session.disconnect()
  }
}

async function selectRole(role: Role, deps: GatewayDeps): Promise<Gateway> {
  if (role === 'standalone') {
    const sdk = await import('@openclaude/gateway')
    return new sdk.Gateway(deps)
  }
  const { prepareGateway } = await importLaunch()
  const { requireGatewayRuntime } = await import('../contracts/runtimeInstallation.js')
  assert.throws(requireGatewayRuntime)
  const entry =
    role === 'worker'
      ? await import('@openclaude/gateway/worker')
      : await import('@openclaude/gateway/embedded')
  const { gatewayRuntime } = entry
  assert.equal('makeV3WechatOutboundAdapter' in entry, role === 'worker')
  assert.equal('makeV3QqbotOutboundAdapter' in entry, role === 'worker')
  // A malformed first installation must not poison the singleton or cause
  // a failed application import to be cached by the ESM loader.
  for (const part of ['turn', 'delegation', 'schedule'] as const) {
    for (const bad of [undefined, {}, { ...gatewayRuntime[part] }]) {
      const malformed = { ...gatewayRuntime, [part]: bad }
      await assert.rejects(
        Reflect.apply(prepareGateway, undefined, [malformed]),
        /Incomplete gateway runtime/,
      )
      assert.throws(requireGatewayRuntime)
    }
  }
  const [create, again] = await Promise.all([
    prepareGateway(gatewayRuntime),
    prepareGateway({ ...gatewayRuntime }),
  ])
  const installed = requireGatewayRuntime()
  assert.ok(Object.isFrozen(installed))
  for (const part of ['turn', 'delegation', 'schedule'] as const) {
    assert.equal(installed[part], gatewayRuntime[part])
    // The same functions in a different namespace are not the same owner.
    const replacement = { ...gatewayRuntime, [part]: { ...gatewayRuntime[part] } }
    await assert.rejects(prepareGateway(replacement), /Cannot replace/)
    assert.equal(requireGatewayRuntime(), installed)
  }
  const instance = (role === 'worker' ? create : again)(deps)
  assert.ok(instance instanceof installed.turn.TurnSessionRuntime)
  return instance
}

async function probe(role: Role) {
  const home = process.env.OPENCLAUDE_HOME!
  mkdirSync(join(home, 'data'), { recursive: true })
  const gateway = await selectRole(role, {
    config: {
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: randomUUID() },
      auth: { mode: 'subscription', claudeCodePath: join(home, 'disabled') },
      defaults: { model: 'fixture', permissionMode: 'default' },
      channels: { webchat: { enabled: false } },
    },
    agentsConfig: { agents: [{ id: 'main' }], routes: [], default: 'main' },
    channelFactories: [],
  })
  const { loadMediaAlbum } = await import('../contracts/featurePorts.js')
  const album = await loadMediaAlbum()
  assert.equal(typeof album.readMediaGarden, 'function')
  assert.equal(typeof album.updateMediaGarden, 'function')
  assert.equal(typeof album.albumThumb, 'function')
  // Boot before importing the SDK on both CLI paths: the standalone entry
  // must not be what installs the runtime for either concrete role.
  await gateway.start()
  const { gatewayHostView } = await import('../gatewayLifecycle.js')
  const server = gatewayHostView<GatewayLifecycleHost>(gateway).httpServer
  try {
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object' && addr.address === '127.0.0.1' && addr.port > 0)
    const res = await fetch(`http://127.0.0.1:${addr.port}/healthz`, {
      signal: AbortSignal.timeout(8000),
    })
    assert.equal(res.status, 200)
    const status: unknown = await res.json()
    assert.ok(status && typeof status === 'object' && 'ok' in status && status.ok === true)

    const sdk = await import('@openclaude/gateway')
    const legacy = await import('../server.js')
    const application = await import('../gatewayApplication.js')
    const typed: InstanceType<typeof sdk.Gateway> = gateway
    const old: InstanceType<typeof legacy.Gateway> = typed
    assert.equal(old.constructor, legacy.Gateway)
    for (const key of [
      'Gateway',
      'createGateway',
      'runSessionPreheat',
      '_buildHealthzDeps',
    ] as const) {
      assert.equal(typeof sdk[key], 'function')
      assert.equal(sdk[key], application[key])
      assert.equal(legacy[key], sdk[key])
    }
    assert.ok(gateway instanceof sdk.Gateway)
    assert.equal(sdk.registeredEngines().length, 6)
  } finally {
    await gateway.shutdown(false)
  }
  assert.equal(server.listening, false)
}

const childRole = roles.find((name) => process.argv[2] === `--gateway-host-probe=${name}`)
if (childRole) {
  await probe(childRole)
  console.log(`gateway-host-ok:${childRole}`)
  process.exit(0)
} else {
  for (const role of roles) {
    test(`gateway runtime in an isolated process: ${role}`, (t) => {
      const home = mkdtempSync(join(tmpdir(), 'gateway-host-'))
      t.after(() => rmSync(home, { recursive: true, force: true }))
      const result = spawnSync(
        process.execPath,
        ['--import', 'tsx', fileURLToPath(import.meta.url), `--gateway-host-probe=${role}`],
        {
          cwd: new URL('../../', import.meta.url),
          env: {
            PATH: process.env.PATH,
            HOME: home,
            OPENCLAUDE_HOME: home,
            NODE_ENV: 'test',
            OC_TASKBOARD_ENABLED: '0',
          },
          timeout: 120_000,
          encoding: 'utf8',
        },
      )
      assert.ifError(result.error)
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.ok(result.stdout.includes(`gateway-host-ok:${role}`), result.stdout)
    })
  }
}
