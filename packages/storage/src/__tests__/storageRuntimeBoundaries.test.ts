import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { TURN_PROMPT_SCOPE_HEADER } from '@openclaude/protocol'
import {
  getClawhubRegistry,
  hubDownload,
  hubSearch,
  setClawhubRegistryResolver,
} from '../clawhubClient.js'
import { configFromEnv } from '../embedding.js'
import { bindIdentityProjection, bindMarketplaceSync } from '../marketplaceSettings.js'
import {
  ClaudeSummaryProvider,
  isSummaryAvailable,
  summaryConfigFromEnv,
} from '../multimodalSummary.js'
import { paths } from '../paths.js'
import { CohereReranker, JinaReranker } from '../reranker.js'
import { skillEmbeddingConfigFromEnv } from '../skillEmbedding.js'
import {
  defaultProjectWorkspace,
  isProjectSearchEnabled,
  liveSessionsHomeOverride,
  managedRuntimeFlag,
  mediaProbeEnvironment,
  pdfSplitEnvironment,
} from '../storageRuntimeSettings.js'

const originalFetch = globalThis.fetch
const saved = new Map<string, string | undefined>()
function setting(key: string, value?: string) {
  if (!saved.has(key)) saved.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
afterEach(() => {
  globalThis.fetch = originalFetch
  setClawhubRegistryResolver(null)
  for (const [key, value] of saved) setting(key, value)
  saved.clear()
})

test('runtime reads stay lazy; explicit empty input stays empty and imported paths stay fixed', () => {
  const home = paths.home
  setting('OPENCLAUDE_HOME', '/storage-boundary-test')
  setting('OC_PROJECT_CONTEXT', 'yes')
  setting('OC_P5_PROJECT_SEARCH', 'true')
  setting('OPENCLAUDE_DEFAULT_WORKSPACE', '/work')
  setting('OC_MANAGED_AGENT_RUNTIME', '1')
  setting('EMBEDDING_API_KEY', 'fixture')
  assert.equal(paths.home, home)
  assert.equal(liveSessionsHomeOverride(), '/storage-boundary-test')
  assert.equal(isProjectSearchEnabled(), true)
  assert.equal(isProjectSearchEnabled({}), false)
  assert.equal(defaultProjectWorkspace({}), undefined)
  assert.equal(managedRuntimeFlag({}), false)
  assert.equal(configFromEnv({}).apiKey, '')
  setting('OPENCLAUDE_HOME', '')
  assert.equal(liveSessionsHomeOverride(), '')
})

test('media tool environments only project current search paths; only PDF splitters inherit HOME', () => {
  setting('PATH', '/tools')
  setting('HOME', '/profile')
  setting('EMBEDDING_API_KEY', 'fixture')
  assert.deepEqual(mediaProbeEnvironment(), { PATH: '/tools' })
  assert.deepEqual(pdfSplitEnvironment(), { PATH: '/tools', HOME: '/profile' })
  setting('PATH', '')
  assert.deepEqual(mediaProbeEnvironment(), { PATH: '' })
  assert.deepEqual(pdfSplitEnvironment({}), { PATH: undefined, HOME: undefined })
  const source = {
    PATH: '/injected',
    get HOME(): string { throw new Error('probes must not read HOME') },
    get OTHER(): string { throw new Error('never copy the full environment') },
  }
  assert.deepEqual(mediaProbeEnvironment(source), { PATH: '/injected' })
})

test('disabled embedding pool members must not even read their ambient fallback', () => {
  const env = {
    get OPENAI_API_KEY(): string {
      throw new Error('unexpected OpenAI key read')
    },
    get GEMINI_API_KEY(): string {
      throw new Error('unexpected Gemini key read')
    },
  }
  const cfg = skillEmbeddingConfigFromEnv(env, { geminiApiKey: null, openAiApiKey: '  ' })
  assert.equal(cfg.apiKey, '')
})

test('Master sync snapshots are isolated, identity-only admission rejects partial configuration', async () => {
  setting('OPENCLAUDE_V3_MASTER_BASE_URL', 'https://master.invalid/')
  setting('OPENCLAUDE_V3_CONTAINER_TOKEN', 'fixture-a')
  setting('OC_USER_ID')
  assert.throws(bindIdentityProjection, /incomplete container identity/)
  const sync = bindMarketplaceSync()
  assert.ok(sync)
  setting('OPENCLAUDE_V3_CONTAINER_TOKEN', 'fixture-b')
  setting('OC_USER_ID', ' 7 ')
  const identity = bindIdentityProjection()
  assert.ok(identity)
  assert.equal(identity.uid, '7')
  const calls: RequestInit[] = []
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://master.invalid/internal/v3/marketplace/sync')
    calls.push(init!)
    return new Response('{}')
  }
  const signal = new AbortController().signal
  await sync(signal)
  await identity.read('scope')
  assert.equal(calls[0]?.signal, signal)
  assert.deepEqual(calls[0]?.headers, { Authorization: 'Bearer fixture-a' })
  assert.deepEqual(calls[1]?.headers, {
    Authorization: 'Bearer fixture-b',
    'x-oc-identity-only': '1',
    [TURN_PROMPT_SCOPE_HEADER]: 'scope',
  })
})

test('ClawHub resolver wins per call, including an archive download', async () => {
  const urls: string[] = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    return new Response(urls.length === 1 ? '[]' : 'zip')
  }
  setting('CLAWHUB_REGISTRY', 'https://one.invalid')
  assert.deepEqual(await hubSearch('a b', 2), [])
  setClawhubRegistryResolver(() => 'https://two.invalid')
  assert.equal((await hubDownload('safe')).toString(), 'zip')
  assert.deepEqual(urls, [
    'https://one.invalid/api/v1/search?q=a+b&limit=2',
    'https://two.invalid/api/v1/download?slug=safe',
  ])
  setClawhubRegistryResolver(null)
  assert.equal(getClawhubRegistry(), 'https://one.invalid')
})

test('retrieval adapters retain their body, redaction and independent availability checks', async () => {
  setting('SUMMARY_API_KEY', 'fixture')
  setting('SUMMARY_MAX_TOKENS', 'bad')
  assert.equal(isSummaryAvailable(), true)
  assert.throws(summaryConfigFromEnv, /Invalid SUMMARY_MAX_TOKENS/)
  const config = { baseUrl: 'https://provider.invalid', apiKey: 'fixture', model: 'm' }
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://provider.invalid/rerank')
    assert.deepEqual(JSON.parse(String(init?.body)), {
      model: 'm',
      query: 'q',
      documents: ['d'],
      top_n: 1,
    })
    return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.5 }] }))
  }
  for (const Provider of [JinaReranker, CohereReranker]) {
    assert.deepEqual(await new Provider(config).rerank('q', ['d']), [
      { index: 0, relevanceScore: 0.5 },
    ])
  }
  globalThis.fetch = async () => new Response('sk-redact-me', { status: 503 })
  await assert.rejects(new ClaudeSummaryProvider(config).summarizeText('t'), /503: sk-\*\*\*$/)
  await assert.rejects(new JinaReranker(config).rerank('q', ['d']), /503: sk-\*\*\*$/)
})
