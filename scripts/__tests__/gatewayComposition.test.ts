// The full SDK is for standalone execution. Neither of the two deployed
// startup paths may pull this barrel (or its implicit registration) back in.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { factsOf, ModuleMap } from '../check-architecture.ts'
import { checkIntramoduleEdge } from '../lib/archMapUpgrades.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const read = (file: string) => readFileSync(join(root, file), 'utf8')
const graph = new ModuleMap(JSON.parse(read('arch/modules.json')))
const gw = 'packages/gateway/src/'
const files = (names: string[]) => names.map(name => `${gw + name}.ts`)
function values(file: string, source = read(file)) {
  const { imports, dynamicNonLiteral } = factsOf(file, source)
  assert.equal(dynamicNonLiteral, 0, file)
  return imports.filter(edge => !edge.type).map(edge => edge.spec)
}

test('command selects concrete entries, never the full SDK or an ambient registration', () => {
  const file = 'packages/cli/src/commands/gateway.ts'
  const select = (text: string) => values(file, text).filter(
    spec => /^@openclaude\/(gateway|commercial)(\/|$)/.test(spec),
  ).sort()
  const expected = [
    '@openclaude/commercial/registration', '@openclaude/gateway/embedded',
    '@openclaude/gateway/launch', '@openclaude/gateway/web-assets', '@openclaude/gateway/worker',
  ]
  assert.deepEqual(select(read(file)), expected)
  assert.notDeepEqual(select(`${read(file)}\nimport '@openclaude/gateway'`), expected)
  assert.deepEqual(values('packages/commercial/src/registration.ts'), ['./index.js'])
  const app = files(['gatewayApplication', 'gatewayBindings', 'gatewayLifecycle', 'gatewayBind', 'launch'])
  for (const path of app) {
    const mod = graph.moduleOf(path)!
    assert.deepEqual(graph.get(mod).scope, ['master', 'container'])
    const facts = factsOf(path, read(path))
    assert.equal(facts.handlerAuth + facts.env + facts.net, 0, path)
    for (const spec of values(path)) {
      assert.doesNotMatch(spec, /\/(turnHost|delegateGatewayWork|cronTaskWebhook|worker|embedded|server|standaloneRuntime|index)\.js$/)
    }
  }
})

test('each role owns an explicit runtime recipe, only workers receive the outbound wire', () => {
  const recipe = ['./contracts/runtimeInstallation.js', './turnHost.js', './delegateGatewayWork.js', './cronTaskWebhook.js']
  assert.deepEqual(values(`${gw}embedded.ts`).sort(), recipe.sort())
  assert.deepEqual(values(`${gw}worker.ts`).sort(), [...recipe, './v3WechatOutbound.js', './settings/outboundIdentity.js'].sort())
  assert.deepEqual(values(`${gw}server.ts`), ['./standaloneRuntime.js', './gatewayApplication.js', './gatewayBindings.js'])
  assert.deepEqual(values(`${gw}standaloneRuntime.ts`).sort(), ['./contracts/runtimeInstallation.js', './worker.js'])
  assert.deepEqual(values(`${gw}contracts/runtimeInstallation.ts`), [])
})

test('composition direction, role and registration boundaries reject reverse and bypass imports', () => {
  for (const [module, from, to] of [
    ['commercial-bootstrap', 'registry', 'gateway-command'],
    ['commercial-bootstrap', 'gateway-command', 'services'],
    ['commercial-bootstrap', 'gateway-command', 'registry'],
    ['commercial-bootstrap', 'executable', 'registration'],
    ['gateway-interface', 'application', 'launch'],
    ['gateway-interface', 'launch', 'http-ws'],
    ['gateway-interface', 'http-ws', 'application'],
    ['gateway-shell', 'standalone', 'sdk'],
    ['gateway-shell', 'sdk', 'standalone'],
    ['gateway-turn', 'session-host', 'turn-dispatch'],
  ]) {
    const sub = graph.get(module).subdomains!
    assert.ok(sub[from] && sub[to])
    assert.ok(checkIntramoduleEdge(module, sub, from, to), `${module}:${from}->${to}`)
  }
})
