import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import * as v3Env from '../v3SupervisorEnv.js'

describe('configRegistry/v3SupervisorEnv', () => {
  test('parses trimmed paths, booleans, symlink flag, and defaults', () => {
    assert.equal(v3Env.readV3CodexContainerDir('/default/codex', {}), '/default/codex')
    assert.equal(
      v3Env.readV3CodexContainerDir('/default/codex', { OC_V3_CODEX_CONTAINER_DIR: ' /opt/c ' }),
      '/opt/c',
    )
    assert.equal(v3Env.readV3CcbBaselineDir('/d', { OC_V3_CCB_BASELINE_DIR: '  ' }), '/d')
    assert.equal(v3Env.readV3CcbBaselineDir('/d', { OC_V3_CCB_BASELINE_DIR: '/srv/b' }), '/srv/b')
    assert.equal(v3Env.readV3CcbBaselineOptional({ OC_V3_CCB_BASELINE_OPTIONAL: ' YES ' }), true)
    assert.equal(v3Env.readV3CcbBaselineOptional({ OC_V3_CCB_BASELINE_OPTIONAL: 'on' }), false)
    assert.equal(v3Env.readV3PlatformBundleOptional({ OC_PLATFORM_BUNDLE_OPTIONAL: ' 1 ' }), true)
    assert.equal(v3Env.readV3PlatformBundleOptional({ OC_PLATFORM_BUNDLE_OPTIONAL: 'true' }), false)
    assert.equal(v3Env.readV3RuntimeSymlinkMount({}), undefined)
    assert.equal(v3Env.readV3RuntimeSymlinkMount({ OC_RUNTIME_SYMLINK_MOUNT: 'ON' }), true)
    assert.equal(v3Env.readV3RuntimeSymlinkMount({ OC_RUNTIME_SYMLINK_MOUNT: 'off' }), false)
    assert.equal(v3Env.readV3RuntimeSymlinkMount({ OC_RUNTIME_SYMLINK_MOUNT: 'maybe' }), undefined)
    assert.equal(
      v3Env.isV3LosslessTurnTapeRuntimeBatchingEnabled({
        LOSSLESS_TURN_TAPE_RUNTIME_BATCHING: 'on',
      }),
      true,
    )
    assert.equal(
      v3Env.isV3LosslessTurnTapeRuntimeBatchingEnabled({
        LOSSLESS_TURN_TAPE_RUNTIME_BATCHING: 'no',
      }),
      false,
    )
  })

  test('assembles feature, observability, market-skill, and raw passthrough snapshots', () => {
    const env: NodeJS.ProcessEnv = {
      OC_TOOL_FAILURE_AUDIT: '1',
      OC_PROJECT_CONTEXT: '1',
      OC_P5_PROJECT_SEARCH: ' Yes ',
      OC_RESEARCH_WORKSPACE: '1',
      OC_LOCAL_OBSERVABILITY_RETENTION: '30',
      OC_LOCAL_EVENT_RETENTION_DAYS: 'bad',
      OC_LOCAL_USAGE_RETENTION_DAYS: '14',
      OC_REDACT_TOOL_EVENT_PREVIEWS: '1',
      OC_MARKET_SKILL_USAGE: '0',
      OC_V3_MEMORY_MB: '8192',
      OC_V3_CPUS: '2',
      OC_V3_PIDS_LIMIT: '2048',
      OC_V3_IMAGE_GUARD: 'warn',
      OC_CLAUDE_CODE_HTTPS_PROXY: 'http://127.0.0.1:8080',
      NO_PROXY: 'localhost',
      OC_USER_TZ: 'Asia/Taipei',
      OC_V5_CURSOR_CREDENTIAL_UIDS: '1,3',
      OC_V5_CURSOR_OWNER_UID: '3',
      OC_V5_CURSOR_AUTH_DIR: '/run/cursor',
      OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
      OC_ADVISOR_OPEN_ENGINES: 'codex',
      OPENCLAUDE_QMD_MODEL_DIR: '/models/qmd',
    }
    assert.deepEqual(v3Env.readV3MasterFeatureFlagContainerEnv(env), [
      'OC_TOOL_FAILURE_AUDIT=1',
      'OC_PROJECT_CONTEXT=1',
      'OC_P5_PROJECT_SEARCH=1',
      'OC_RESEARCH_WORKSPACE=1',
    ])
    assert.deepEqual(v3Env.readV3ObservabilityContainerEnv(env), [
      'OC_LOCAL_OBSERVABILITY_RETENTION=30',
      'OC_LOCAL_USAGE_RETENTION_DAYS=14',
      'OC_REDACT_TOOL_EVENT_PREVIEWS=1',
    ])
    assert.equal(v3Env.readV3MarketSkillUsageEnvEntry(env), 'OC_MARKET_SKILL_USAGE=0')
    assert.equal(v3Env.readV3MarketSkillUsageEnvEntry({}), 'OC_MARKET_SKILL_USAGE=1')
    assert.deepEqual(v3Env.readV3ResourceLimitRawEnv(env), {
      memoryMb: '8192',
      cpus: '2',
      pidsLimit: '2048',
    })
    assert.equal(v3Env.readV3ImageGuardRaw(env), 'warn')
    assert.deepEqual(v3Env.readV3TransportProxyRawEnv(env), {
      proxyUrl: 'http://127.0.0.1:8080',
      noProxy: 'localhost',
      userTz: 'Asia/Taipei',
    })
    assert.deepEqual(v3Env.readV5CursorAuthRawEnv(env), {
      credentialUids: '1,3',
      ownerUid: '3',
      authDir: '/run/cursor',
    })
    assert.deepEqual(v3Env.readV3ModelAuthorityRawEnv(env), {
      selfhostEngineLocalTurns: '1',
      advisorOpenEnginesRaw: 'codex',
    })
    assert.equal(v3Env.readV3QmdModelDirRaw(env), '/models/qmd')
  })

  test('reads live process.env dynamically without module-load freezing', () => {
    const prev = process.env.OC_PLATFORM_BUNDLE_OPTIONAL
    try {
      process.env.OC_PLATFORM_BUNDLE_OPTIONAL = '0'
      assert.equal(v3Env.readV3PlatformBundleOptional(), false)
      process.env.OC_PLATFORM_BUNDLE_OPTIONAL = '1'
      assert.equal(v3Env.readV3PlatformBundleOptional(), true)
      assert.equal(v3Env.getV3SupervisorProcessEnv(), process.env)
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, 'OC_PLATFORM_BUNDLE_OPTIONAL')
      else process.env.OC_PLATFORM_BUNDLE_OPTIONAL = prev
    }
  })
})
