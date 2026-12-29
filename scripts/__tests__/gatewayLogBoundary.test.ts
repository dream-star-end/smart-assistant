// Blacklist boundary assertions for gateway-core and gateway-relay-receipts:
// - relay receipts must never pull in gateway-settings (static or dynamic);
// - gateway-core consumers of gateway-settings must not wildcard-import, re-export settings,
//   or pull the root gateway barrel, while remaining free to add normal named helper imports.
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

function resolvedTargets(file: string, spec: string): string[] {
  return resolveSpec(root, [gateway], file, spec).files
}

function checkBoundary(sources: Map<string, string>): void {
  for (const [file, text] of sources) {
    const owner = map.moduleOf(file)
    const facts = factsOf(file, text)
    assert.equal(facts.exportStar, 0, `${file}: export * forbidden`)

    for (const { spec, type } of facts.imports) {
      if (type) continue
      assert.doesNotMatch(
        spec,
        /(^|\/)index\.js$|^@openclaude\/gateway$/,
        `${file}: must not pull root gateway barrel (${spec})`,
      )
      const targets = resolvedTargets(file, spec)
      if (owner === 'gateway-relay-receipts') {
        const settingsHit = targets.find((target) => map.moduleOf(target) === 'gateway-settings')
        assert.equal(
          settingsHit,
          undefined,
          `${file}: relay receipts must not import gateway-settings (${spec})`,
        )
      }
    }

    if (owner === 'gateway-core') {
      const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
      for (const stmt of ast.statements) {
        if (
          ts.isExportDeclaration(stmt) &&
          !stmt.isTypeOnly &&
          stmt.moduleSpecifier &&
          ts.isStringLiteral(stmt.moduleSpecifier)
        ) {
          const targets = resolvedTargets(file, stmt.moduleSpecifier.text)
          assert.equal(
            targets.some((t) => map.moduleOf(t) === 'gateway-settings'),
            false,
            `${file}: must not re-export gateway-settings (${stmt.moduleSpecifier.text})`,
          )
        }
        if (
          ts.isImportDeclaration(stmt) &&
          !stmt.importClause?.isTypeOnly &&
          ts.isStringLiteral(stmt.moduleSpecifier)
        ) {
          const targets = resolvedTargets(file, stmt.moduleSpecifier.text)
          if (!targets.some((t) => map.moduleOf(t) === 'gateway-settings')) continue
          const bindings = stmt.importClause?.namedBindings
          assert.equal(
            Boolean(bindings && ts.isNamespaceImport(bindings)),
            false,
            `${file}: must not namespace-import gateway-settings (${stmt.moduleSpecifier.text})`,
          )
        }
      }
    }
  }
}

test('relay receipts have no gateway-settings edge and gateway-core avoids wildcard/re-export/barrel leaks', () => {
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
  checkBoundary(sources)
})

test('allows normal named helper imports in gateway-core while rejecting wildcard imports, re-exports, barrel pull-in, and relay settings access', () => {
  // Normal named helper/config imports in logger.ts and metrics.ts are permitted
  const okSources = new Map([
    [logger, "import { gatewayLogInputs, memberTimeoutSetting } from './gatewayRuntimeSettings.js'"],
    [`${dir}/src/metrics.ts`, "import { actionPolicySettings } from './settings/sessionPolicy.js'"],
    [relay, 'export const receipt = 1'],
  ])
  checkBoundary(okSources)

  // Forbidden in gateway-core: namespace import, settings re-export, export *, root barrel import
  for (const code of [
    "import * as all from './gatewayRuntimeSettings.js'",
    "export { gatewayLogInputs } from './gatewayRuntimeSettings.js'",
    "export * from './gatewayRuntimeSettings.js'",
    "import { start } from './index.js'",
  ]) {
    assert.throws(() => checkBoundary(new Map([[logger, code]])), assert.AssertionError)
  }

  // Forbidden in gateway-relay-receipts: static or dynamic import of gateway-settings
  for (const code of [
    "import { gatewayLogInputs } from '../gatewayRuntimeSettings.js'",
    "void import('../gatewayRuntimeSettings.js')",
  ]) {
    assert.throws(() => checkBoundary(new Map([[relay, code]])), assert.AssertionError)
  }
})
