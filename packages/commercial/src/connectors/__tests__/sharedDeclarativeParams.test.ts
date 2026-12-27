import assert from 'node:assert/strict'
import test from 'node:test'
import { validateDeclarativeParams } from '../engine/params.js'
import { ConnectorError } from '../errors.js'
import { validateDeclarativeParams as checkSeed } from '../../plugins/contracts/declarativeParams.js'
import type { ExecActionT } from '../../plugins/contracts/connectorSchema.js'
import { ensureConnectorSeedPrincipals } from '../declarativeSeed.js'
import { ensureConnectorSeedPrincipals as sharedSeed } from '../../plugins/catalogPrincipals.js'

test('seed and execution share the same verifier and service-principal entrypoint', () => {
  assert.equal(validateDeclarativeParams, checkSeed)
  assert.equal(ensureConnectorSeedPrincipals, sharedSeed)
})

test('declarative values are validated recursively without coercion or replacing valid inputs', () => {
  const action: ExecActionT = {
    id: 'fixture',
    effect: 'read',
    request: { method: 'GET', pathTemplate: '/fixture' },
    result: { type: 'object' },
    apiCredentialPlacements: [],
    params: {
      type: 'object', additionalProperties: false, required: ['rows', 'mode'],
      properties: {
        rows: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'integer', minimum: 0, maximum: 3 } },
        mode: { type: 'string', enum: ['😀', 'ab', 'abc'], maxLength: 2 },
      },
    },
  }
  const valid = { rows: [0, 3], mode: '😀' }
  assert.equal(checkSeed(action, valid), valid)
  for (const [input, detail] of [
    [{}, 'params/rows: is required'],
    [{ ...valid, other: 0 }, 'params/other: is not allowed'],
    [{ ...valid, rows: [] }, 'params/rows: must contain at least 1 items'],
    [{ ...valid, rows: [3, 3, 3] }, 'params/rows: must contain at most 2 items'],
    [{ ...valid, rows: ['2'] }, 'params/rows/0: must be an integer'],
    [{ ...valid, rows: [4] }, 'params/rows/0: must be <= 3'],
    [{ ...valid, mode: 'abc' }, 'params/mode: must contain at most 2 characters'],
    [{ ...valid, mode: 'z' }, 'params/mode: not in enum'],
  ] as const) {
    assert.throws(() => validateDeclarativeParams(action, input), (error: unknown) =>
      error instanceof ConnectorError && error.code === 'VALIDATION_FAILED' && error.message === detail)
  }
})
