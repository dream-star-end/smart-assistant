// Module permissions cannot limit a consumer to a single named import. Pin
// that narrower boundary against the checked-in map and real runtime imports.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { ModuleMap, factsOf, productionFiles, resolveSpec } from '../check-architecture.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const read = (file: string) => readFileSync(path.join(root, file), 'utf8')
const map = new ModuleMap(JSON.parse(read('arch/modules.json')))
const dir = 'packages/gateway'
const gateway = { ...JSON.parse(read(`${dir}/package.json`)), dir }
const logger = `${dir}/src/logger.ts`
const relay = `${dir}/src/relayReceipt/codexRelayEvidence.ts`
const settings = `${dir}/src/gatewayRuntimeSettings.ts`

function settingsEdges(file: string, text: string) {
  return factsOf(file, text).imports.flatMap(({ spec, type }) => {
    if (type) return []
    return resolveSpec(root, [gateway], file, spec)
      .files.filter((target) => map.moduleOf(target) === 'gateway-settings')
      .map((target) => ({ file, target, spec }))
  })
}

function checkEdges(sources: Map<string, string>): void {
  const edges = Array.from(sources, ([file, text]) => settingsEdges(file, text)).flat()
  assert.deepEqual(edges, [{ file: logger, target: settings, spec: './gatewayRuntimeSettings.js' }])

  const ast = ts.createSourceFile(logger, sources.get(logger)!, ts.ScriptTarget.Latest)
  const imports = ast.statements
    .filter(ts.isImportDeclaration)
    .filter(
      (node) =>
        !node.importClause?.isTypeOnly &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === edges[0].spec,
    )
  assert.equal(imports.length, 1)
  const clause = imports[0].importClause
  assert.ok(
    clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings),
  )
  const names = clause.namedBindings.elements.map((e) => (e.propertyName ?? e.name).text)
  assert.deepEqual(names, ['gatewayLogInputs'])
}

test('only the gateway logger consumes live log inputs; relay receipts have no settings edge', () => {
  assert.equal(map.moduleOf(logger), 'gateway-core')
  assert.equal(map.moduleOf(relay), 'gateway-relay-receipts')
  assert.equal(map.get('gateway-core').allow?.includes('gateway-settings'), true)
  assert.equal(
    map.get('gateway-relay-receipts').allow?.includes('gateway-settings') ?? false,
    false,
  )
  const sources = new Map<string, string>()
  for (const file of productionFiles(root)) {
    const owner = map.moduleOf(file)
    if (owner === 'gateway-core' || owner === 'gateway-relay-receipts')
      sources.set(file, read(file))
  }
  checkEdges(sources)
})

test('reject broader imports, a second core reader, and direct relay settings even through dynamic import', () => {
  const base = "import { gatewayLogInputs } from './gatewayRuntimeSettings.js'"
  const sources = new Map([[logger, base]])
  checkEdges(sources)
  for (const code of [
    "import * as all from './gatewayRuntimeSettings.js'",
    "import { isEngineLocalTurnExempt as gatewayLogInputs } from './gatewayRuntimeSettings.js'",
    "import { gatewayLogInputs, memberTimeoutSetting } from './gatewayRuntimeSettings.js'",
    "export { gatewayLogInputs } from './gatewayRuntimeSettings.js'",
  ]) {
    assert.throws(() => checkEdges(new Map([[logger, code]])), assert.AssertionError)
  }
  for (const [file, code] of [
    [`${dir}/src/metrics.ts`, "import { actionPolicySettings } from './settings/sessionPolicy.js'"],
    [relay, "void import('../gatewayRuntimeSettings.js')"],
  ]) {
    assert.throws(() => checkEdges(new Map([...sources, [file, code]])), assert.AssertionError)
  }
})
