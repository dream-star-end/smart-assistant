import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import {
  GEMINI_EMBEDDING_2_DIMENSIONS,
  GEMINI_EMBEDDING_2_MODEL,
  GEMINI_EMBEDDING_BASE_URL,
  GeminiEmbeddingProvider,
  configFromEnv,
  createEmbeddingProvider,
  defaultEmbeddingBatchSize,
  getEmbeddingProvider,
  isEmbeddingAvailable,
  resetEmbeddingProvider,
} from '../embedding.js'

const KEYS = [
  'EMBEDDING_PROVIDER',
  'EMBEDDING_MODEL',
  'EMBEDDING_DIMENSIONS',
  'EMBEDDING_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'EMBEDDING_BASE_URL',
  'EMBEDDING_BATCH_SIZE',
  'EMBEDDING_TIMEOUT_MS',
] as const

const saved = new Map<string, string | undefined>()

function stashEnv(): void {
  for (const key of KEYS) saved.set(key, process.env[key])
}

function restoreEnv(): void {
  for (const key of KEYS) {
    const value = saved.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetEmbeddingProvider()
}

describe('embedding env config', () => {
  stashEnv()
  afterEach(restoreEnv)

  it('unknown names retain legacy defaults but cannot instantiate an embedding provider', () => {
    for (const name of ['constructor', '__proto__', 'other']) {
      const cfg = configFromEnv({ EMBEDDING_PROVIDER: name, OPENAI_API_KEY: 'fixture' })
      assert.equal(cfg.provider, name)
      assert.equal(cfg.model, 'text-embedding-3-small')
      assert.equal(cfg.dimensions, 1536)
      assert.throws(() => createEmbeddingProvider(cfg), /Unknown embedding provider/)
    }
  })

  it('only Gemini opts into pooling; unavailable or mismatched pool never revives direct credentials', () => {
    const pooled = {
      EMBEDDING_PROVIDER: 'gemini',
      OC_MEMORY_GEMINI_POOL: '1',
      OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
      OPENCLAUDE_V3_MASTER_BASE_URL: 'https://master.invalid',
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
      get EMBEDDING_API_KEY(): string { throw new Error('unexpected direct key read') },
      get GEMINI_API_KEY(): string { throw new Error('unexpected provider key read') },
    }
    const config = configFromEnv(pooled)
    assert.equal(config.apiKey, '')
    assert.equal(typeof config.memoryPool, 'function')
    for (const mismatch of [
      { OPENCLAUDE_V3_CONTAINER_TOKEN: '' },
      { OC_SELFHOST_ENGINE_LOCAL_TURNS: '0' },
      { OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC: '0' },
      { EMBEDDING_BASE_URL: 'https://other.invalid' },
      { EMBEDDING_DIMENSIONS: '768' },
      { EMBEDDING_MODEL: 'other' },
    ]) {
      // Do not spread the throwing getters into the test input.
      const rejected = configFromEnv(Object.assign(Object.create(pooled), mismatch))
      assert.equal(rejected.memoryPool, undefined)
      assert.equal(rejected.apiKey, '')
    }
    const normal = configFromEnv({ EMBEDDING_PROVIDER: 'openai', OC_MEMORY_GEMINI_POOL: '1', OPENAI_API_KEY: 'fixture' })
    assert.equal(normal.memoryPool, undefined)
    assert.equal(normal.apiKey, 'fixture')
  })

  it('defaults DashScope compatible-mode to batch size 10 and Gemini/OpenAI to 100', () => {
    assert.equal(
      defaultEmbeddingBatchSize('https://dashscope.aliyuncs.com/compatible-mode/v1'),
      10,
    )
    assert.equal(defaultEmbeddingBatchSize('https://api.openai.com/v1'), 100)
    assert.equal(defaultEmbeddingBatchSize(GEMINI_EMBEDDING_BASE_URL), 100)
  })

  it('configFromEnv reads batch and timeout and DashScope default', () => {
    delete process.env.EMBEDDING_API_KEY
    delete process.env.OPENAI_API_KEY
    delete process.env.EMBEDDING_BATCH_SIZE
    delete process.env.EMBEDDING_TIMEOUT_MS
    process.env.EMBEDDING_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    process.env.EMBEDDING_MODEL = 'text-embedding-v4'
    process.env.EMBEDDING_DIMENSIONS = '1024'
    const cfg = configFromEnv()
    assert.equal(cfg.batchSize, 10)
    assert.equal(cfg.timeoutMs, 30_000)
    assert.equal(cfg.dimensions, 1024)
    assert.equal(cfg.model, 'text-embedding-v4')
    assert.equal(isEmbeddingAvailable(), false)
  })

  it('explicit EMBEDDING_BATCH_SIZE wins over DashScope default', () => {
    process.env.EMBEDDING_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    process.env.EMBEDDING_BATCH_SIZE = '8'
    process.env.EMBEDDING_TIMEOUT_MS = '1200'
    process.env.EMBEDDING_API_KEY = 'sk-test'
    const cfg = configFromEnv()
    assert.equal(cfg.batchSize, 8)
    assert.equal(cfg.timeoutMs, 1200)
    assert.equal(isEmbeddingAvailable(), true)
  })

  it('invalid EMBEDDING_BATCH_SIZE makes the provider unavailable', () => {
    process.env.EMBEDDING_API_KEY = 'sk-test'
    process.env.EMBEDDING_BATCH_SIZE = '10abc'
    assert.equal(isEmbeddingAvailable(), false)
  })

  it('configFromEnv supports EMBEDDING_PROVIDER=gemini defaults and GEMINI_API_KEY fallback', () => {
    for (const key of [
      'EMBEDDING_MODEL',
      'EMBEDDING_DIMENSIONS',
      'EMBEDDING_BASE_URL',
      'EMBEDDING_API_KEY',
      'EMBEDDING_BATCH_SIZE',
      'EMBEDDING_TIMEOUT_MS',
    ]) {
      Reflect.deleteProperty(process.env, key)
    }
    process.env.EMBEDDING_PROVIDER = 'gemini'
    process.env.GEMINI_API_KEY = 'AIzaSyEnvFallback'

    const cfg = configFromEnv()
    assert.equal(cfg.provider, 'gemini')
    assert.equal(cfg.model, GEMINI_EMBEDDING_2_MODEL)
    assert.equal(cfg.dimensions, GEMINI_EMBEDDING_2_DIMENSIONS)
    assert.equal(cfg.baseUrl, GEMINI_EMBEDDING_BASE_URL)
    assert.equal(cfg.apiKey, 'AIzaSyEnvFallback')
    assert.equal(cfg.batchSize, 100)
    assert.equal(isEmbeddingAvailable(), true)

    const prov = getEmbeddingProvider()
    assert.ok(prov instanceof GeminiEmbeddingProvider)
    assert.equal(prov.providerId, 'gemini')
    assert.equal(prov.modelId, GEMINI_EMBEDDING_2_MODEL)
    assert.equal(prov.dimensions, GEMINI_EMBEDDING_2_DIMENSIONS)

    process.env.EMBEDDING_API_KEY = 'AIzaSyExplicitOverride'
    assert.equal(configFromEnv().apiKey, 'AIzaSyExplicitOverride')

    Reflect.deleteProperty(process.env, 'EMBEDDING_API_KEY')
    Reflect.deleteProperty(process.env, 'GEMINI_API_KEY')
    assert.equal(isEmbeddingAvailable(), false)
  })
})
