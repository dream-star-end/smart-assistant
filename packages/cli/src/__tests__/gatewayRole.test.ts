import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// Run the unmodified command, settings and launch projection in fresh ESM
// processes. The fixture has no package-root entry for gateway or commercial:
// loading either entire SDK, or both concrete roles, is an observable error.
function fixture(root: string) {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
  for (const dir of ['commands', 'runtime']) mkdirSync(join(root, dir))
  for (const file of ['commands/gateway.ts', 'runtime/gatewaySettings.ts']) {
    copyFileSync(new URL(`../${file}`, import.meta.url), join(root, file))
  }
  writeFileSync(
    join(root, 'runtime/gatewayTransport.js'),
    'export function installGatewayHttpProxy() {}',
  )
  function module(name: string, entries: Record<string, string>) {
    const dir = join(root, 'node_modules', '@openclaude', name)
    mkdirSync(dir, { recursive: true })
    const exports: Record<string, string> = {}
    for (const [key, code] of Object.entries(entries)) {
      const file = key === '.' ? './index.js' : `${key}.js`
      exports[key] = file
      writeFileSync(join(dir, file), code)
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', exports }))
  }
  const publicModule = (name: string) => JSON.stringify(import.meta.resolve(name))
  module('gateway', {
    './launch': `
      export async function prepareGateway(role) {
        await Promise.resolve()
        record('prepared:' + role)
        return deps => gateway(role, deps)
      }
      export { log, readV3WechatOutboundConfig } from ${publicModule('@openclaude/gateway/launch')}`,
    './web-assets': `export { resolveV5WebAssetsPool, resolveV5WebRoot } from ${publicModule('@openclaude/gateway/web-assets')}`,
    './embedded': `
      record('load:embedded')
      export const gatewayRuntime = 'embedded'
    `,
    './worker': `
      record('load:worker')
      export const gatewayRuntime = 'worker'
      export const makeV3WechatOutboundAdapter = ({config}) => 'outbound:' + config.agentId
      export const makeV3QqbotOutboundAdapter = ({config}) => 'qq:' + config.agentId
    `,
  })
  module('commercial', {
    './registration': `
      record('load:commercial')
      process.env.OPENCLAUDE_GATEWAY_PORT = '18795'
      export async function registerCommercial(parent, opts) {
        if (process.env.FAIL_REGISTRATION) throw Error('offline registration failure')
        record(['registered', parent, opts])
        return { wechatBroker: { onInbound: message => 'broker:' + message } }
      }
    `,
  })
  module('storage', {
    '.': `
      export async function readConfig() {
        record('read:config')
        return { gateway: { port: 18790 }, channels: {
          wechat: { enabled: true }, telegram: { enabled: true, mentionRequired: false },
        } }
      }
      export async function readAgentsConfig() { return {} }
    `,
  })
  module('channel-wechat', {
    '.': `
      record('load:wechat')
      export const wechatChannelFactory = opts => opts.onInboundOverride?.('wechat') ?? 'wechat'
    `,
  })
  module('channel-telegram', {
    '.': `export const telegramChannelFactory = opts => 'telegram:' + opts.mentionRequired`,
  })
}

const probe = `
  globalThis.record = value => console.log('event:' + JSON.stringify(value))
  globalThis.gateway = (role, deps) => ({
    async start() {
      record(['start', role, !!deps.commercial, deps.channelFactories.map(create => create())])
    },
  })
  const { gatewayCmd } = await import('./commands/gateway.ts')
  record('command:ready')
  await gatewayCmd({ webDir: '/public' })
`

test('CLI picks one live gateway role and installs ports before commercial registration and channel setup', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cli-role-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  fixture(root)
  const run = (env: NodeJS.ProcessEnv, status = 0) => {
    const result = spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', probe],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          HOME: root,
          PATH: process.env.PATH,
          OPENCLAUDE_GATEWAY_PORT: '18791',
          OPENCLAUDE_TELEGRAM_BOT_TOKEN: 'fixture-only',
          ...env,
        },
      },
    )
    assert.equal(result.status, status, result.stderr)
    return result.stdout
      .split('\n')
      .filter((line) => line.startsWith('event:'))
      .map((line) => JSON.parse(line.slice(6)))
  }
  const workerEnv = {
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'unused-test-value',
    OPENCLAUDE_V3_MASTER_BASE_URL: 'http://worker.invalid',
    OPENCLAUDE_AGENT_ID: 'test-agent',
  }
  for (const worker of [false, true]) {
    for (const commercial of [false, true]) {
      const role = worker ? 'worker' : 'embedded'
      const events = run({
        ...(worker ? workerEnv : { OPENCLAUDE_V3_MASTER_BASE_URL: 'http://partial.invalid' }),
        COMMERCIAL_ENABLED: commercial ? '1' : '0',
        OC_RUNTIME_CHANNEL: worker ? 'v3' : 'v5',
      })
      const opts = { gatewayPort: 18795, ...(worker ? {} : { webDistDir: '/public' }) }
      const channels = [commercial ? 'broker:wechat' : 'wechat', 'telegram:false']
      if (worker) channels.push('outbound:test-agent', 'qq:test-agent')
      assert.deepEqual(events, [
        'command:ready',
        `load:${role}`,
        `prepared:${role}`,
        'read:config',
        ...(commercial ? ['load:commercial', ['registered', null, opts]] : []),
        'load:wechat',
        ['start', role, commercial, channels],
      ])
    }
  }
  assert.deepEqual(run({ COMMERCIAL_ENABLED: '1', FAIL_REGISTRATION: '1' }, 1), [
    'command:ready',
    'load:embedded',
    'prepared:embedded',
    'read:config',
    'load:commercial',
  ])
})
