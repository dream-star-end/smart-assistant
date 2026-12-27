import * as legacyReview from '../connectors/spec/review.js'
import * as pluginReview from '../plugins/declarativeReview.js'
import { contractNeedsOfficialArtifact } from '../connectors/official/index.js'
import * as artifactRules from '../plugins/contracts/official/index.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as sdk from '../connectors/spec/compiler.js'
import { BUILTIN_REGISTRY, builtinMeta } from '../connectors/builtins/registry.js'
import * as shared from '../plugins/contracts/connectorCompiler.js'
import * as builtins from '../plugins/contracts/builtinCatalog.js'
import { containsAsciiControl } from '../plugins/contracts/actionShape.js'
import { OFFICIAL_MARKET_CONNECTORS } from '../plugins/contracts/official/index.js'

test('both entry points use exactly one compiler, version and builtin catalog', () => {
  assert.equal(sdk.compileSpec, shared.compileSpec)
  assert.equal(sdk.AUTH_CONTRACT_VERSION, 1)
  assert.equal(sdk.COMPILER_VERSION, 2)
  assert.equal(builtinMeta, builtins.builtinMeta)
  assert.equal(BUILTIN_REGISTRY, builtins.BUILTIN_REGISTRY)
  for (const source of OFFICIAL_MARKET_CONNECTORS) {
    const artifact = sdk.compileSpec(source.spec, source.decision)
    assert.deepEqual(artifact, shared.compileSpec(structuredClone(source.spec), structuredClone(source.decision)))
  }
})

test('connector text policy preserves the exact C0 + DEL boundary across UTF-16', () => {
  for (let code = 0; code <= 0xffff; code++) {
    const sample = `甲${String.fromCharCode(code)}乙`
    assert.equal(containsAsciiControl(sample), code <= 31 || code === 127)
  }
})

test('marketplace and connector loader share all review operations and the official-only predicate', () => {
  assert.equal(contractNeedsOfficialArtifact, artifactRules.contractNeedsOfficialArtifact)
  assert.deepEqual(Object.keys(legacyReview).sort(), Object.keys(pluginReview).sort())
  for (const op of Object.keys(pluginReview) as Array<keyof typeof pluginReview>) {
    assert.equal(pluginReview[op], legacyReview[op])
  }
})
