// The full SDK is for standalone execution. Neither of the two deployed
// startup paths may pull this barrel (or its implicit registration) back in.
// Uses blacklist negative assertions so normal new helper imports never break CI.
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

function valueFacts(file: string, source = read(file)) {
  const facts = factsOf(file, source)
  assert.equal(facts.dynamicNonLiteral, 0, `${file}: non-literal dynamic import forbidden`)
  return {
    facts,
    specs: facts.imports.filter(edge => !edge.type).map(edge => edge.spec),
  }
}

function assertNoForbiddenSpecs(file: string, specs: string[], forbidden: RegExp[]) {
  for (const spec of specs) {
    for (const pattern of forbidden) {
      assert.doesNotMatch(spec, pattern, `${file} must not import ${spec}`)
    }
  }
}

test('command selects concrete entries, never the full SDK root barrel or ambient registration', () => {
  const file = 'packages/cli/src/commands/gateway.ts'
  const rootBarrels = [
    /^@openclaude\/(gateway|commercial)(\/index(\.js)?)?$/,
  ]
  const checkCommand = (source: string) => {
    const { facts, specs } = valueFacts(file, source)
    assert.equal(facts.exportStar, 0, `${file}: export * forbidden`)
    assertNoForbiddenSpecs(file, specs, rootBarrels)
    assert.ok(
      specs.some(spec => spec.startsWith('@openclaude/gateway/')),
      `${file}: expected concrete @openclaude/gateway/* subpath entry`,
    )
  }

  checkCommand(read(file))
  // Benign helper import is allowed; root barrel pull-in is rejected.
  checkCommand(`${read(file)}\nimport { helper } from './gatewayHelper.js'`)
  assert.throws(() => checkCommand(`${read(file)}\nimport '@openclaude/gateway'`), assert.AssertionError)
  assert.throws(() => checkCommand(`${read(file)}\nimport '@openclaude/commercial'`), assert.AssertionError)

  const regFile = 'packages/commercial/src/registration.ts'
  const reg = valueFacts(regFile)
  assert.equal(reg.facts.exportStar, 0, `${regFile}: export * forbidden`)
  assertNoForbiddenSpecs(regFile, reg.specs, [
    /^@openclaude\/gateway(\/|$)/,
    /^@openclaude\/cli(\/|$)/,
  ])

  const app = files(['gatewayApplication', 'gatewayBindings', 'gatewayLifecycle', 'gatewayBind', 'launch'])
  for (const entry of app) {
    const mod = graph.moduleOf(entry)!
    assert.deepEqual(graph.get(mod).scope, ['master', 'container'])
    const { facts, specs } = valueFacts(entry)
    assert.equal(facts.exportStar, 0, `${entry}: export * forbidden`)
    assertNoForbiddenSpecs(entry, specs, [
      /\/(turnHost|delegateGatewayWork|cronTaskWebhook|worker|embedded|server|standaloneRuntime|index)\.js$/,
      /^@openclaude\/gateway$/,
    ])
  }
})

test('role entrypoints reject cross-role leaks, outbound wire in embedded, and root barrel imports while allowing helper imports', () => {
  const forbiddenByEntry: Array<[string, RegExp[]]> = [
    [
      `${gw}embedded.ts`,
      [/\/(v3WechatOutbound|outboundIdentity|worker|server|standaloneRuntime|index)\.js$/, /^@openclaude\/gateway$/],
    ],
    [
      `${gw}worker.ts`,
      [/\/(embedded|server|standaloneRuntime|index)\.js$/, /^@openclaude\/gateway$/],
    ],
    [
      `${gw}server.ts`,
      [/\/(embedded|index)\.js$/, /^@openclaude\/gateway$/],
    ],
    [
      `${gw}standaloneRuntime.ts`,
      [/\/(embedded|server|index)\.js$/, /^@openclaude\/gateway$/],
    ],
    [
      `${gw}contracts/runtimeInstallation.ts`,
      [
        /\/(turnHost|delegateGatewayWork|cronTaskWebhook|v3WechatOutbound|worker|embedded|server|standaloneRuntime|gatewayApplication|gatewayBindings|gatewayLifecycle|gatewayBind|launch|index)\.js$/,
        /^@openclaude\/gateway$/,
      ],
    ],
  ]

  for (const [entry, forbidden] of forbiddenByEntry) {
    const source = read(entry)
    const { facts, specs } = valueFacts(entry, source)
    assert.equal(facts.exportStar, 0, `${entry}: export * forbidden`)
    assertNoForbiddenSpecs(entry, specs, forbidden)
    // Adding a normal helper import remains allowed
    const withHelper = valueFacts(entry, `${source}\nimport { helper } from './helperUtil.js'`)
    assertNoForbiddenSpecs(entry, withHelper.specs, forbidden)
  }

  // Negative checks: embedded pulling outbound wire or worker pulling root barrel must fail
  assert.throws(
    () => assertNoForbiddenSpecs(`${gw}embedded.ts`, ['./v3WechatOutbound.js'], forbiddenByEntry[0]![1]),
    assert.AssertionError,
  )
  assert.throws(
    () => assertNoForbiddenSpecs(`${gw}worker.ts`, ['./index.js'], forbiddenByEntry[1]![1]),
    assert.AssertionError,
  )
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
