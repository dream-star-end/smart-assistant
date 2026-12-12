import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { skillEmbeddingConfigFromEnv } from '@openclaude/storage'
import {
  API_KEY_SERVICE_RE,
  apiKeyHint,
  apiKeyPoolShouldQuery,
  installApiKeyPoolSnapshotForTests,
  resetApiKeyPoolSnapshotForTests,
} from '../account-pool/apiKeyPool.js'
import { buildCoreMemoryEmbeddingContainerEnv } from '../agent-sandbox/coreMemoryEmbeddingEnv.js'
import {
  GEMINI_PLATFORM_POOL_SERVICE,
  resetGeminiPlatformKeyCacheForTests,
  selectGeminiPlatformKey,
} from '../gemini/geminiPlatformKey.js'
import { apiKeyServices } from '../http/admin/pools.js'
import { createAntigravityDirectorAdapter } from '../http/proxy/antigravityDirectorAdapter.js'
import { resetOpenAiPlatformKeyCacheForTests } from '../openai/openAiPlatformKey.js'
import { resolvePlatformSkillEmbeddingConfig } from '../openai/platformSkillEmbedding.js'

describe('gemini api key pool', () => {
  test('apiKeyServices accepts gemini and isolated platform-gemini exactly once', () => {
    const services = apiKeyServices()
    assert.equal(services.filter((service) => service === 'gemini').length, 1)
    assert.equal(services.filter((service) => service === GEMINI_PLATFORM_POOL_SERVICE).length, 1)
    assert.equal(API_KEY_SERVICE_RE.test('gemini'), true)
    assert.equal(API_KEY_SERVICE_RE.test(GEMINI_PLATFORM_POOL_SERVICE), true)
  })

  test('hint shows only the last 4 characters', () => {
    const secret = 'AIzaSyTestPoolKey9876'
    const hint = apiKeyHint(secret)
    assert.equal(hint, '\u20269876')
    assert.equal(hint.includes('AIzaSy'), false)
    assert.equal(hint.includes(secret), false)
    assert.equal(apiKeyHint('short'), '')
  })

  test('unprimed pool does not query and returns null when GEMINI_API_KEY is missing', async () => {
    const prev = process.env.GEMINI_API_KEY
    process.env.GEMINI_API_KEY = ''
    resetGeminiPlatformKeyCacheForTests()
    resetApiKeyPoolSnapshotForTests()
    try {
      assert.equal(apiKeyPoolShouldQuery('gemini'), false)
      const started = Date.now()
      const key = await selectGeminiPlatformKey()
      assert.equal(key, null)
      assert.ok(Date.now() - started < 1000)
    } finally {
      resetGeminiPlatformKeyCacheForTests()
      process.env.GEMINI_API_KEY = prev ?? ''
    }
  })

  test('empty pool falls back to GEMINI_API_KEY', async () => {
    const prev = process.env.GEMINI_API_KEY
    process.env.GEMINI_API_KEY = '  AIzaSyEnvFallback4321  '
    resetGeminiPlatformKeyCacheForTests()
    installApiKeyPoolSnapshotForTests([{ id: 'openai-only', service: 'openai', status: 'active' }])
    try {
      assert.equal(apiKeyPoolShouldQuery('gemini'), false)
      const key = await selectGeminiPlatformKey('skill-embed')
      assert.equal(key, 'AIzaSyEnvFallback4321')
    } finally {
      resetGeminiPlatformKeyCacheForTests()
      resetApiKeyPoolSnapshotForTests()
      process.env.GEMINI_API_KEY = prev ?? ''
    }
  })

  test('active pool member takes priority over GEMINI_API_KEY', async () => {
    resetGeminiPlatformKeyCacheForTests()
    let queriedService = ''
    let queriedSticky = ''
    try {
      const key = await selectGeminiPlatformKey('core-memory-embed', {
        shouldQuery: (service) => service === 'gemini',
        hasMembers: (service) => service === 'gemini',
        selectKey: async (service, sticky) => {
          queriedService = service
          queriedSticky = sticky
          return { apiKey: 'AIzaSyPooledKey1111' }
        },
        env: { GEMINI_API_KEY: 'AIzaSyEnvShouldNotWin' },
      })
      assert.equal(queriedService, 'gemini')
      assert.equal(queriedSticky, 'core-memory-embed')
      assert.equal(key, 'AIzaSyPooledKey1111')
    } finally {
      resetGeminiPlatformKeyCacheForTests()
    }
  })

  test('disabled and cooling pool members do not fall back to GEMINI_API_KEY', async () => {
    const prev = process.env.GEMINI_API_KEY
    process.env.GEMINI_API_KEY = 'AIzaSyEnvValid1234'
    const explicitEnv = {
      GEMINI_API_KEY: 'AIzaSyEnvValid1234',
      OPENAI_API_KEY: 'sk-env-openai-5678',
      DASHSCOPE_API_KEY: 'dash-key',
    }
    resetGeminiPlatformKeyCacheForTests()
    installApiKeyPoolSnapshotForTests([
      { id: 'gemini-disabled', service: 'gemini', status: 'disabled' },
      {
        id: 'gemini-cooling',
        service: 'gemini',
        status: 'active',
        cooldownUntil: new Date(Date.now() + 60 * 60 * 1000),
      },
      { id: 'gemini-cooldown-status', service: 'gemini', status: 'cooldown' },
    ])
    try {
      const key = await selectGeminiPlatformKey('embedding-pool-disabled')
      assert.equal(key, null)

      const skillWithOpenAi = skillEmbeddingConfigFromEnv(explicitEnv, { geminiApiKey: key })
      assert.equal(skillWithOpenAi.provider, 'openai')
      assert.equal(skillWithOpenAi.model, 'text-embedding-3-large')
      assert.equal(skillWithOpenAi.apiKey, 'sk-env-openai-5678')

      const skillDashScope = skillEmbeddingConfigFromEnv(explicitEnv, {
        geminiApiKey: key,
        openAiApiKey: null,
      })
      assert.equal(skillDashScope.model, 'text-embedding-v4')
      assert.equal(skillDashScope.apiKey, 'dash-key')

      const container = buildCoreMemoryEmbeddingContainerEnv(explicitEnv, {
        geminiApiKey: key,
        openAiApiKey: null,
      })
      assert.equal(
        container.some((value) => value.includes('AIzaSyEnvValid1234')),
        false,
      )
      assert.equal(container.includes('EMBEDDING_PROVIDER=gemini'), false)
      assert.equal(container.includes('EMBEDDING_MODEL=gemini-embedding-2'), false)
      assert.ok(container.includes('EMBEDDING_BATCH_SIZE=10'))
    } finally {
      resetGeminiPlatformKeyCacheForTests()
      resetApiKeyPoolSnapshotForTests()
      process.env.GEMINI_API_KEY = prev ?? ''
    }
  })

  test('caches resolved key for 15s TTL and refreshes after expiry', async () => {
    resetGeminiPlatformKeyCacheForTests()
    let now = 1_000_000
    let selectCalls = 0
    let poolKey = 'AIzaSyFirstKey0001'
    const deps = {
      shouldQuery: () => true,
      hasMembers: () => true,
      selectKey: async () => {
        selectCalls += 1
        return { apiKey: poolKey }
      },
      now: () => now,
      env: {},
    }
    try {
      assert.equal(await selectGeminiPlatformKey('skill-embed', deps), 'AIzaSyFirstKey0001')
      assert.equal(selectCalls, 1)

      poolKey = 'AIzaSyRotatedKey0002'
      now += 14_999
      assert.equal(await selectGeminiPlatformKey('skill-embed', deps), 'AIzaSyFirstKey0001')
      assert.equal(selectCalls, 1)

      now += 1
      assert.equal(await selectGeminiPlatformKey('skill-embed', deps), 'AIzaSyRotatedKey0002')
      assert.equal(selectCalls, 2)
    } finally {
      resetGeminiPlatformKeyCacheForTests()
    }
  })

  test('rejects keys containing CR, LF, or NUL in env and pool without leaking', async () => {
    resetGeminiPlatformKeyCacheForTests()
    try {
      for (const bad of ['AIzaSyBad\nINJECT=1', 'AIzaSyBad\rINJECT=1', 'AIzaSyBad\0tail']) {
        resetGeminiPlatformKeyCacheForTests()
        const fromEnv = await selectGeminiPlatformKey('skill-embed', {
          shouldQuery: () => false,
          env: { GEMINI_API_KEY: bad },
        })
        assert.equal(fromEnv, null)

        resetGeminiPlatformKeyCacheForTests()
        const fromPool = await selectGeminiPlatformKey('skill-embed', {
          shouldQuery: () => true,
          hasMembers: () => true,
          selectKey: async () => ({ apiKey: bad }),
          env: { GEMINI_API_KEY: 'AIzaSyEnvMustNotRevive' },
        })
        assert.equal(fromPool, null)
      }
    } finally {
      resetGeminiPlatformKeyCacheForTests()
    }
  })

  test('resolvePlatformSkillEmbeddingConfig prefers Gemini, falls back to OpenAI, then DashScope', async () => {
    const keys = [
      'GEMINI_API_KEY',
      'OPENAI_API_KEY',
      'DASHSCOPE_API_KEY',
      'EMBEDDING_API_KEY',
      'EMBEDDING_PROVIDER',
      'EMBEDDING_MODEL',
      'EMBEDDING_BASE_URL',
    ] as const
    const saved = new Map<string, string | undefined>(keys.map((k) => [k, process.env[k]]))
    try {
      process.env.GEMINI_API_KEY = 'AIzaSyPlatformSkillKey1234'
      process.env.OPENAI_API_KEY = 'sk-platform-openai-5678'
      process.env.DASHSCOPE_API_KEY = 'dash-platform-key'
      for (const k of [
        'EMBEDDING_API_KEY',
        'EMBEDDING_PROVIDER',
        'EMBEDDING_MODEL',
        'EMBEDDING_BASE_URL',
      ]) {
        Reflect.deleteProperty(process.env, k)
      }

      resetGeminiPlatformKeyCacheForTests()
      resetOpenAiPlatformKeyCacheForTests()
      resetApiKeyPoolSnapshotForTests()

      const geminiCfg = await resolvePlatformSkillEmbeddingConfig()
      assert.equal(geminiCfg.provider, 'gemini')
      assert.equal(geminiCfg.model, 'gemini-embedding-2')
      assert.equal(geminiCfg.dimensions, 1536)
      assert.equal(geminiCfg.apiKey, 'AIzaSyPlatformSkillKey1234')

      // Disabled gemini pool falls back to OpenAI without reviving GEMINI_API_KEY
      resetGeminiPlatformKeyCacheForTests()
      resetOpenAiPlatformKeyCacheForTests()
      installApiKeyPoolSnapshotForTests([{ id: 'gem-off', service: 'gemini', status: 'disabled' }])
      const openAiCfg = await resolvePlatformSkillEmbeddingConfig()
      assert.equal(openAiCfg.provider, 'openai')
      assert.equal(openAiCfg.model, 'text-embedding-3-large')
      assert.equal(openAiCfg.apiKey, 'sk-platform-openai-5678')

      // Both gemini and openai pools disabled fall back to DashScope
      resetGeminiPlatformKeyCacheForTests()
      resetOpenAiPlatformKeyCacheForTests()
      installApiKeyPoolSnapshotForTests([
        { id: 'gem-off', service: 'gemini', status: 'disabled' },
        { id: 'oai-off', service: 'openai', status: 'disabled' },
      ])
      const dashCfg = await resolvePlatformSkillEmbeddingConfig()
      assert.equal(dashCfg.model, 'text-embedding-v4')
      assert.equal(dashCfg.apiKey, 'dash-platform-key')
    } finally {
      resetGeminiPlatformKeyCacheForTests()
      resetOpenAiPlatformKeyCacheForTests()
      resetApiKeyPoolSnapshotForTests()
      for (const [k, v] of saved) {
        if (v === undefined) Reflect.deleteProperty(process.env, k)
        else process.env[k] = v
      }
    }
  })

  test('isolated platform-gemini pool takes priority over gemini and never leaks to LLM chat/director', async () => {
    resetGeminiPlatformKeyCacheForTests()
    const queried: string[] = []
    try {
      const key = await selectGeminiPlatformKey('skill-embed', {
        shouldQuery: (service) => service === GEMINI_PLATFORM_POOL_SERVICE || service === 'gemini',
        hasMembers: (service) => service === GEMINI_PLATFORM_POOL_SERVICE || service === 'gemini',
        selectKey: async (service) => {
          queried.push(service)
          if (service === GEMINI_PLATFORM_POOL_SERVICE) return { apiKey: 'AQ.DedicatedPlatformKey1' }
          return { apiKey: 'AIzaSyChatPoolShouldNotWin' }
        },
        env: { GEMINI_API_KEY: 'AIzaSyEnvShouldNotWin' },
      })
      assert.equal(key, 'AQ.DedicatedPlatformKey1')
      assert.deepEqual(queried, [GEMINI_PLATFORM_POOL_SERVICE])

      // Disabled dedicated gemini-platform pool must NOT fall through to legacy gemini LLM pool or env
      resetGeminiPlatformKeyCacheForTests()
      const queriedOnDisabled: string[] = []
      const disabledKey = await selectGeminiPlatformKey('skill-embed', {
        shouldQuery: (service) => service === GEMINI_PLATFORM_POOL_SERVICE || service === 'gemini',
        hasMembers: (service) => service === GEMINI_PLATFORM_POOL_SERVICE || service === 'gemini',
        selectKey: async (service) => {
          queriedOnDisabled.push(service)
          if (service === GEMINI_PLATFORM_POOL_SERVICE) return null
          return { apiKey: 'AIzaSyChatPoolMustStayIsolated' }
        },
        env: { GEMINI_API_KEY: 'AIzaSyEnvMustStayIsolated' },
      })
      assert.equal(disabledKey, null)
      assert.deepEqual(queriedOnDisabled, [GEMINI_PLATFORM_POOL_SERVICE])

      // Anti-leak proof: keys only in gemini-platform are invisible to LLM/Director gemini pool queries
      installApiKeyPoolSnapshotForTests([
        { id: 'gp-1', service: GEMINI_PLATFORM_POOL_SERVICE, status: 'active' },
      ])
      assert.equal(apiKeyPoolShouldQuery(GEMINI_PLATFORM_POOL_SERVICE), true)
      assert.equal(apiKeyPoolShouldQuery('gemini'), false)
      const director = createAntigravityDirectorAdapter({
        clientSecret: () => '',
        pickAccount: async () => null,
      })
      assert.equal(await director.hasAntigravityDirectorAccount('antigravity-gemini-4-neon'), false)
    } finally {
      resetGeminiPlatformKeyCacheForTests()
      resetApiKeyPoolSnapshotForTests()
    }
  })
})
