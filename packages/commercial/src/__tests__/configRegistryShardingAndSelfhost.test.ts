import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createEngine,
  isEngineEnabled,
  isUnifiedPoolSelfhostEnabled,
  registerEngine,
  registerEnginePoolConfigResolver,
  registerUnifiedPoolAdapterWrapper,
  resolveRemoteDelegateLaneSelfhostPolicy,
  type EngineAdapter,
} from '@openclaude/gateway'
import {
  ALL_CONFIG_SPECS,
  KNOWN_ENV_KEYS,
  L0_SECRET_ENV_KEYS,
  SYSTEM_SETTING_SPECS,
  createDefaultConfigRegistry,
} from '../configRegistry/index.js'
import { ENUM_REMOTE_DELEGATE_LANE_SELFHOST_POLICIES } from '../configRegistry/specs.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SPECS_AGGREGATOR_PATH = path.resolve(HERE, '../configRegistry/specs.ts')

afterEach(() => {
  registerEnginePoolConfigResolver(undefined)
  registerUnifiedPoolAdapterWrapper(undefined)
})

describe('OCV5-1185 P2-1B: ConfigRegistry domain sharding & structured selfhost engine resolution', () => {
  test('isolated Codex hook public key is process metadata, never writable config or an enabling gate', () => {
    const key = 'OC_CODEX_ADMISSION_PUBLIC'
    assert.ok(KNOWN_ENV_KEYS.has(key))
    assert.ok(!ALL_CONFIG_SPECS.some(spec => spec.envKey === key || spec.l0GateEnvKey === key))
  })

  test('specs.ts aggregator stays <120 lines and preserves all catalog specs and R2/selfhost projections', async () => {
    const aggregatorSrc = await readFile(SPECS_AGGREGATOR_PATH, 'utf8')
    const lineCount = aggregatorSrc.split('\n').length
    assert.ok(lineCount < 120, `expected specs.ts < 120 lines, got ${lineCount}`)

    assert.equal(L0_SECRET_ENV_KEYS.size, 66)
    assert.equal(SYSTEM_SETTING_SPECS.length, 28)
    assert.ok(ALL_CONFIG_SPECS.length >= 210)
    assert.deepEqual(ENUM_REMOTE_DELEGATE_LANE_SELFHOST_POLICIES, [
      'disabled',
      'allowlisted',
      'enabled',
    ])

    for (const key of [
      'COMMERCIAL_TAPE_COLD_R2_ENDPOINT',
      'COMMERCIAL_TAPE_COLD_R2_BUCKET',
      'COMMERCIAL_TAPE_COLD_R2_ACCESS_KEY_ID',
      'COMMERCIAL_TAPE_COLD_R2_SECRET_ACCESS_KEY',
      'COMMERCIAL_TAPE_COLD_R2_REGION',
      'COMMERCIAL_TAPE_COLD_R2_PREFIX',
      'COMMERCIAL_LIVE_FRAME_VACUUM_WATERMARK_ROWS',
      'COMMERCIAL_TAPE_COLD_VACUUM_WATERMARK_ROWS',
      'OC_UNIFIED_POOL_SELFHOST_ENABLED',
      'OC_REMOTE_DELEGATE_LANE_SELFHOST_POLICY',
    ]) {
      assert.ok(KNOWN_ENV_KEYS.has(key), `expected ${key} in KNOWN_ENV_KEYS`)
    }

    const reg = createDefaultConfigRegistry({
      envProvider: () => ({
        OC_UNIFIED_POOL_SELFHOST_ENABLED: 'true',
        OC_REMOTE_DELEGATE_LANE_SELFHOST_POLICY: 'allowlisted',
      }),
    })
    assert.equal(reg.get('unified_pool_selfhost_enabled'), true)
    assert.equal(reg.get('remote_delegate_lane_selfhost_policy'), 'allowlisted')

    const projected = reg.projectL2ForContainer({ uid: '42', role: 'user' })
    assert.equal(projected.runtime.OC_UNIFIED_POOL_SELFHOST_ENABLED, true)
    assert.equal(projected.runtime.OC_REMOTE_DELEGATE_LANE_SELFHOST_POLICY, 'allowlisted')
  })

  test('gateway engine registry resolves structured poolConfig and resolver hook before legacy env fallback', () => {
    assert.equal(isUnifiedPoolSelfhostEnabled({}), false)
    assert.equal(resolveRemoteDelegateLaneSelfhostPolicy({}), 'disabled')

    // Structured env projection works without legacy OC_SELFHOST_ENGINE_LOCAL_TURNS
    assert.equal(
      isUnifiedPoolSelfhostEnabled({ OC_UNIFIED_POOL_SELFHOST_ENABLED: '1' }),
      true,
    )
    assert.equal(
      isUnifiedPoolSelfhostEnabled({
        OC_UNIFIED_POOL_SELFHOST_ENABLED: '0',
        OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
      }),
      false,
    )
    assert.equal(
      resolveRemoteDelegateLaneSelfhostPolicy({
        OC_REMOTE_DELEGATE_LANE_SELFHOST_POLICY: 'allowlisted',
      }),
      'allowlisted',
    )

    // Registered structured resolver hook overrides raw env without hardcoded drift
    registerEnginePoolConfigResolver(() => ({
      unifiedPoolEnabled: true,
      remoteDelegateLanePolicy: 'enabled',
      enabledEngines: ['test-structured-engine'],
    }))

    assert.equal(isEngineEnabled('test-structured-engine', {}), true)
    assert.equal(isEngineEnabled('disabled-other-engine', {}), false)
    assert.equal(isUnifiedPoolSelfhostEnabled({}), true)
    assert.equal(resolveRemoteDelegateLaneSelfhostPolicy({}), 'enabled')

    const rawAdapter = { kind: 'raw' } as unknown as EngineAdapter
    const wrappedAdapter = { kind: 'wrapped' } as unknown as EngineAdapter
    registerEngine('test-structured-engine', () => rawAdapter)
    registerUnifiedPoolAdapterWrapper(() => wrappedAdapter)

    assert.equal(
      createEngine('test-structured-engine', {} as never, { env: {} }),
      wrappedAdapter,
    )
    assert.equal(
      createEngine('test-structured-engine', {} as never, {
        env: {},
        poolConfig: { unifiedPoolEnabled: false },
      }),
      rawAdapter,
    )
  })
})
