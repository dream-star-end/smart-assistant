import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'

import { type ContainerIdentityRepo, hashSecret } from '../../auth/containerIdentity.js'
import { signAccess } from '../../auth/jwt.js'
import {
  FALLBACK_SYSTEM_VOICES,
  SystemVoiceCache,
  checkVoiceAccess,
  generateVoiceId,
} from '../../minimax/voices.js'
import { studioAccess } from '../access.js'
import {
  GEMINI_TTS_POOL_SERVICE,
  OPENAI_TTS_POOL_SERVICE,
  createStudioAudioPool,
} from '../assemble.js'
import type { StudioBlobStore } from '../blobs.js'
import { dispatchStudioRoute } from '../http.js'
import { STUDIO_AGENT_INTERNAL_PREFIX, makeStudioInternalHandler } from '../internalHttp.js'
import { creativeJob } from '../orchestrator/creativeContract.js'
import { localSound } from '../orchestrator/creativeRunner.js'
import { CreativeProviderError, withGoogleAudio } from '../orchestrator/googleAudio.js'
import type { StudioStore } from '../store.js'
import type { StudioHttpDeps } from '../studioCapabilities.js'
import {
  EDGE_TTS_VOICES,
  GEMINI_TTS_VOICES,
  OPENAI_TTS_VOICES,
  StudioVoiceSearchEngine,
  bindStudioVoiceService,
  createStudioVoiceService,
  matchCanonicalVoice,
  parseVoiceSearchQuery,
} from '../voices/index.js'
import { DIRECTOR_VISUAL_GUIDE } from '../workflow/directorGuidance.js'
import { buildDirectorSystemPrompt, executeDirectorTool } from '../workflow/directorStream.js'
import type { StudioWorkflowStore } from '../workflow/store.js'

function mockPoolWithOwned(ownedIds: Set<string>): Pool {
  return {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM minimax_voices') && sql.includes('voice_id=$2')) {
        const vid = String(params[1] ?? '')
        if (ownedIds.has(vid)) {
          return {
            rows: [
              {
                voice_id: vid,
                kind: 'design',
                label: '我的专属旁白',
                created_at: new Date('2026-12-01T00:00:00Z'),
                last_used_at: null,
              },
            ],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM minimax_voices')) {
        return {
          rows: [...ownedIds].map((vid) => ({
            voice_id: vid,
            kind: 'design',
            label: '我的专属旁白',
            created_at: new Date('2026-12-01T00:00:00Z'),
            last_used_at: null,
          })),
          rowCount: ownedIds.size,
        }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Pool
}

describe('OCV5-1711 voice catalogs, API-key audio pool, MiniMax fallback & semantic voice search', () => {
  test('official Gemini 30 voices, OpenAI 13 voices, and Edge 3 voices are validated via shared contract', () => {
    assert.equal(GEMINI_TTS_VOICES.length, 30)
    assert.equal(OPENAI_TTS_VOICES.length, 13)
    assert.equal(EDGE_TTS_VOICES.length, 3)

    // Newly added Gemini voices pass creativeJob
    for (const v of ['Callirrhoe', 'Algieba', 'Gacrux', 'Sadaltager', 'Sulafat', 'Vindemiatrix']) {
      assert.equal(
        creativeJob.safeParse({ kind: 'voice', voice: v, prompt: '测试 Gemini 全量音色' }).success,
        true,
        `expected Gemini voice ${v} to pass`,
      )
      assert.equal(
        creativeJob.safeParse({
          kind: 'dialogue',
          voice: v,
          voice2: 'Charon',
          prompt: 'A: 你好\nB: 欢迎',
        }).success,
        true,
      )
    }

    // Newly added OpenAI gpt-4o-mini-tts voices pass creativeJob
    for (const v of ['ash', 'ballad', 'echo', 'fable', 'shimmer', 'verse']) {
      assert.equal(
        creativeJob.safeParse({
          kind: 'voice',
          channel: 'openai',
          voice: v,
          prompt: 'Testing OpenAI 13 voices',
        }).success,
        true,
        `expected OpenAI voice ${v} to pass`,
      )
      // Mismatched channel still fails
      assert.equal(
        creativeJob.safeParse({ kind: 'voice', voice: v, prompt: 'mismatch' }).success,
        false,
      )
    }

    assert.equal(matchCanonicalVoice(GEMINI_TTS_VOICES, 'sulafat'), 'Sulafat')
    assert.equal(matchCanonicalVoice(OPENAI_TTS_VOICES, 'BALLAD'), 'ballad')
    assert.equal(matchCanonicalVoice(EDGE_TTS_VOICES, 'zh-cn-yunxineural'), 'zh-CN-YunxiNeural')
    assert.equal(matchCanonicalVoice(GEMINI_TTS_VOICES, 'presenter_male'), undefined)
  })

  test('MiniMax checkVoiceAccess: verified fallback allowlist survives cache outage while keeping ownership isolation', async () => {
    const aliceOwn = generateVoiceId(10n)
    const bobOwn = generateVoiceId(20n)
    const pool = mockPoolWithOwned(new Set([aliceOwn]))
    const failedCache = new SystemVoiceCache(async () => {
      throw new Error('network hiccup')
    })

    // Own voice passes
    assert.deepEqual(await checkVoiceAccess(pool, failedCache, 10n, aliceOwn), {
      ok: true,
      owned: true,
    })
    // Another user's generated voice ALWAYS fails closed
    assert.deepEqual(await checkVoiceAccess(pool, failedCache, 10n, bobOwn), { ok: false })

    // Verified fallback system voices pass during transient cache outage
    assert.deepEqual(
      await checkVoiceAccess(pool, failedCache, 10n, 'Chinese (Mandarin)_Radio_Host'),
      { ok: true, owned: false },
    )
    assert.deepEqual(
      await checkVoiceAccess(pool, failedCache, 10n, 'Chinese (Mandarin)_News_Anchor'),
      { ok: true, owned: false },
    )
    assert.deepEqual(await checkVoiceAccess(pool, failedCache, 10n, 'female-yujie'), {
      ok: true,
      owned: false,
    })
    assert.deepEqual(await checkVoiceAccess(pool, failedCache, 10n, 'male-qn-qingse'), {
      ok: true,
      owned: false,
    })

    // Non-existent legacy aliases fail closed!
    for (const invalid of ['presenter_male', 'presenter_female', 'audiobook_male_1', 'audiobook_female_1']) {
      assert.deepEqual(await checkVoiceAccess(pool, failedCache, 10n, invalid), { ok: false })
    }
  })

  test('createStudioAudioPool resolves platform pool → legacy pool → env API key with strict authority isolation', async () => {
    const reported: string[] = []
    const makePool = (opts: {
      active?: string[]
      members?: string[]
      keys?: Record<string, { memberId: string; apiKey: string }>
      env?: NodeJS.ProcessEnv
    }) => {
      const active = new Set(opts.active ?? [])
      const members = new Set([...(opts.members ?? []), ...(opts.active ?? [])])
      return createStudioAudioPool({
        hasActive: (s) => active.has(s),
        hasMembers: (s) => members.has(s),
        shouldQuery: (s) => members.has(s),
        selectKey: async (s) => {
          const hit = opts.keys?.[s]
          return hit ? { service: s, ...hit } : null
        },
        reportOutcome: async (id) => {
          reported.push(id)
        },
        env: opts.env ?? {},
      })
    }

    // 1. Env fallback works when no pool has members
    const envOnly = makePool({
      env: { GEMINI_API_KEY: 'gem-env-key', OPENAI_API_KEY: 'oa-env-key' },
    })
    assert.equal(envOnly.state('gemini'), 'ready')
    assert.equal(envOnly.state('openai'), 'ready')
    assert.equal(envOnly.state('music'), 'empty')
    assert.deepEqual(await envOnly.select('7', 'gemini'), {
      memberId: 'env:gemini',
      apiKey: 'gem-env-key',
    })
    assert.deepEqual(await envOnly.select('7', 'openai'), {
      memberId: 'env:openai',
      apiKey: 'oa-env-key',
    })
    await envOnly.report('env:gemini', 'network')
    await envOnly.report('env:openai', 'format')
    assert.deepEqual(reported, [], 'env fallback memberIds must not hit DB reportApiKeyOutcome')

    // 2. Legacy pool (`gemini` / `openai`) is used when dedicated platform pool has no members
    const legacy = makePool({
      active: ['gemini', 'openai'],
      keys: {
        gemini: { memberId: 'm-gem-legacy', apiKey: 'gem-legacy-key' },
        openai: { memberId: 'm-oa-legacy', apiKey: 'oa-legacy-key' },
      },
      env: { GEMINI_API_KEY: 'gem-env-key', OPENAI_API_KEY: 'oa-env-key' },
    })
    assert.equal(legacy.state('gemini'), 'ready')
    assert.equal(legacy.state('openai'), 'ready')
    assert.equal((await legacy.select('7', 'gemini'))?.apiKey, 'gem-legacy-key')
    assert.equal((await legacy.select('7', 'openai'))?.apiKey, 'oa-legacy-key')
    await legacy.report('m-gem-legacy', 'network')
    assert.deepEqual(reported, ['m-gem-legacy'])

    // 3. Strict authority: a paused dedicated platform pool blocks fallback to legacy pool or env!
    const pausedDedicated = makePool({
      members: ['platform-gemini', 'platform-openai'],
      active: ['gemini', 'openai'],
      keys: {
        gemini: { memberId: 'm-gem-legacy', apiKey: 'gem-legacy-key' },
        openai: { memberId: 'm-oa-legacy', apiKey: 'oa-legacy-key' },
      },
      env: { GEMINI_API_KEY: 'gem-env-key', OPENAI_API_KEY: 'oa-env-key' },
    })
    assert.equal(pausedDedicated.state('gemini'), 'paused')
    assert.equal(pausedDedicated.state('openai'), 'paused')
    assert.equal(await pausedDedicated.select('7', 'gemini'), null)
    assert.equal(await pausedDedicated.select('7', 'openai'), null)
  })

  test('withGoogleAudio works with env-backed Gemini/OpenAI keys, 30/13 voice sets, and Gemini outputs+rawPCM', async () => {
    const audioPool = createStudioAudioPool({
      hasActive: () => false,
      hasMembers: () => false,
      shouldQuery: () => false,
      env: { GEMINI_API_KEY: 'gem-key-1', OPENAI_API_KEY: 'oa-key-1' },
    })
    const seenUrls: string[] = []
    const runner = withGoogleAudio(
      {
        allowed: () => false,
        capabilities: () => ({ engine: false, sfx: false, upscale: false, edge: false }),
        run: async () => assert.fail('unexpected private runner call'),
      },
      () => true,
      audioPool,
      async (url, init) => {
        const s = String(url)
        seenUrls.push(s)
        const headers = new Headers(init?.headers)
        if (s.includes('openai.com')) {
          assert.equal(headers.get('authorization'), 'Bearer oa-key-1')
          const body = JSON.parse(String(init?.body)) as { voice: string }
          assert.equal(body.voice, 'fable')
          return new Response(new Uint8Array(48000).fill(2), {
            headers: { 'content-type': 'audio/pcm' },
          })
        }
        assert.equal(headers.get('x-goog-api-key'), 'gem-key-1')
        const body = JSON.parse(String(init?.body)) as {
          generation_config: { speech_config: Array<{ voice: string }> }
        }
        assert.equal(body.generation_config.speech_config[0]?.voice, 'Sulafat')
        // Test Interactions `outputs` shape with raw PCM mime_type
        return Response.json({
          status: 'completed',
          outputs: [
            {
              type: 'audio',
              mime_type: 'audio/l16;rate=24000',
              data: Buffer.alloc(48000, 1).toString('base64'),
            },
          ],
        })
      },
    )

    const caps = runner.capabilities('42')
    assert.equal(caps.sharedAudio, true)
    assert.equal(caps.audioReady, true)
    assert.equal(caps.openaiReady, true)

    const gemOut = await runner.run(
      '42',
      creativeJob.parse({ kind: 'voice', voice: 'Sulafat', prompt: '你好世界' }),
      {},
      new AbortController().signal,
      true,
    )
    assert.equal(gemOut.mime, 'audio/wav')
    assert.equal(gemOut.durationMs, 1000)

    const oaOut = await runner.run(
      '42',
      creativeJob.parse({ kind: 'voice', channel: 'openai', voice: 'fable', prompt: 'Hello world' }),
      {},
      new AbortController().signal,
      true,
    )
    assert.equal(oaOut.mime, 'audio/wav')
    assert.equal(oaOut.durationMs, 1000)
    assert.equal(seenUrls.length, 2)

    // Also verify owner gcli engine still works when ONLY OpenAI key is configured (no Gemini key)
    const oaOnlyPool = createStudioAudioPool({
      hasActive: () => false,
      hasMembers: () => false,
      shouldQuery: () => false,
      env: { OPENAI_API_KEY: 'oa-key-only' },
    })
    let privateCalled = 0
    const hybridRunner = withGoogleAudio(
      {
        allowed: (uid) => uid === '3',
        capabilities: () => ({ engine: true, sfx: false, upscale: false, edge: false }),
        run: async () => {
          privateCalled++
          return { bytes: localSound({ kind: 'ambient', sound: 'rain', seconds: 1 }), mime: 'audio/wav', durationMs: 1000 }
        },
      },
      () => true,
      oaOnlyPool,
      async () => assert.fail('should not call Gemini HTTP when Gemini pool is empty'),
    )
    assert.equal(hybridRunner.capabilities('3').openaiReady, true)
    assert.equal(hybridRunner.capabilities('3').audioReady, false)
    assert.equal(hybridRunner.capabilities('3').engine, true)
    await hybridRunner.run(
      '3',
      creativeJob.parse({ kind: 'voice', voice: 'Charon', prompt: 'owner gcli' }),
      {},
      new AbortController().signal,
      false,
    )
    assert.equal(privateCalled, 1)
  })

  test('StudioVoiceService & StudioVoiceSearchEngine: semantic vector caching + offline bilingual lexical fallback', async () => {
    const ownedId = generateVoiceId(7n)
    const systemVoices = [
      ...FALLBACK_SYSTEM_VOICES,
      {
        voiceId: 'English_Deep_Narrator',
        voiceName: 'Deep English Narrator',
        description: ['Calm authoritative British male documentary voice'],
      },
    ]
    const systemVoiceCache = new SystemVoiceCache(async () => systemVoices)

    // Semantic embedding mock: projects keywords onto a 4D synthetic vector space
    let docEmbedCalls = 0
    const toVec = (text: string): Float32Array => {
      const t = text.toLowerCase()
      const v = new Float32Array([
        /(纪录|科普|沉稳|播报|documentary|informative|radio_host|charon|sadaltager)/.test(t) ? 1 : 0.05,
        /(女主播|新闻|女声|御姐|news_anchor|female|yujie|kore|gacrux)/.test(t) ? 1 : 0.05,
        /(温暖|闺蜜|少女|甜美|warm|bestie|aoede|sulafat|shaonv)/.test(t) ? 1 : 0.05,
        /(english|british|英文|双语|openai|cedar|marin|fable)/.test(t) ? 1 : 0.05,
      ])
      const norm = Math.hypot(v[0]!, v[1]!, v[2]!, v[3]!)
      return new Float32Array([v[0]! / norm, v[1]! / norm, v[2]! / norm, v[3]! / norm])
    }

    const fakeProviders = {
      get: (id: string) =>
        id === 'minimax-speech' ? { status: () => ({ state: 'ready' }) } : undefined,
      describe: () => ({ kinds: [] }),
    } as never
    const fakeCreative = {
      allowed: () => true,
      capabilities: () => ({
        sharedAudio: true,
        audioReady: true,
        openaiReady: true,
        edge: false,
        sfx: false,
        engine: false,
        upscale: false,
      }),
    } as never

    const svc = createStudioVoiceService({
      providers: fakeProviders,
      creative: fakeCreative,
      systemVoiceCache,
      listUserOwnedVoices: async () => [
        {
          voiceId: ownedId,
          kind: 'clone',
          label: '老板纪录片专属声线',
          createdAt: '2026-12-01T00:00:00Z',
          lastUsedAt: null,
        },
      ],
      prepareEmbedding: async () => () => ({
        backendId: 'mock-embed/v1',
        provider: {
          providerId: 'mock',
          modelId: 'mock-v1',
          dimensions: 4,
          embed: async (texts, kind) => {
            if (kind === 'document') docEmbedCalls++
            return texts.map(toVec)
          },
        },
      }),
    })

    // 1. List mode returns full catalog (MiniMax system + owned + Gemini 30 + OpenAI 13 + Edge 3)
    const listed = await svc.search({ user: { id: '7' } })
    assert.equal(listed.mode, 'list')
    assert.equal(listed.channels.minimax.ready, true)
    assert.equal(listed.channels.minimax.count, systemVoices.length + 1)
    assert.equal(listed.channels.gemini.ready, true)
    assert.equal(listed.channels.gemini.count, 30)
    assert.equal(listed.channels.openai.ready, true)
    assert.equal(listed.channels.openai.count, 13)
    assert.equal(listed.channels.edge.ready, false)
    assert.equal(listed.channels.edge.count, 3)
    assert.equal(listed.voices[0]?.id, ownedId, 'owned voice must appear first in MiniMax list')
    assert.equal(listed.voices[0]?.source, 'owned')

    // 2. Semantic search filters out unavailable Edge by default and caches document embeddings
    const sem1 = await svc.search({ user: { id: '7' }, q: '沉稳纪录片男声', limit: 8 })
    assert.equal(sem1.mode, 'semantic')
    assert.equal(sem1.voices.length, 8)
    assert.ok(sem1.voices.every((v) => v.ready), 'unavailable channels filtered by default when q is set')
    assert.ok(
      sem1.voices.some((v) => v.id === 'Charon' || v.id === 'Chinese (Mandarin)_Radio_Host'),
      'top semantic hits must include steady documentary voices',
    )
    const embedCallsAfterFirst = docEmbedCalls
    assert.ok(embedCallsAfterFirst >= 1)

    // Second semantic query reuses cached document vectors (0 new document embed calls!)
    const sem2 = await svc.search({ user: { id: '7' }, q: '温暖女主播', limit: 6 })
    assert.equal(sem2.mode, 'semantic')
    assert.equal(docEmbedCalls, embedCallsAfterFirst, 'catalog embeddings must be cached across queries')
    assert.ok(
      sem2.voices.slice(0, 4).some((v) => v.gender === 'female'),
      'female anchor query should prioritize female voices',
    )

    // 3. Offline lexical fallback (prepareEmbedding returns null) + includeUnavailable=true
    const lexicalSvc = createStudioVoiceService({
      providers: fakeProviders,
      creative: fakeCreative,
      systemVoiceCache: new SystemVoiceCache(async () => {
        throw new Error('upstream down')
      }),
      listUserOwnedVoices: async () => [],
      prepareEmbedding: async () => null,
    })
    const lexNews = await lexicalSvc.search({ user: { id: '7' }, q: '新闻女主播', limit: 5 })
    assert.equal(lexNews.mode, 'lexical')
    assert.equal(lexNews.voices[0]?.id, 'Chinese (Mandarin)_News_Anchor')

    const lexEdgeExcluded = await lexicalSvc.search({ user: { id: '7' }, q: '免费微软', channel: 'edge' })
    assert.equal(lexEdgeExcluded.voices.length, 0)
    const lexEdgeIncluded = await lexicalSvc.search({
      user: { id: '7' },
      q: '免费微软',
      channel: 'edge',
      includeUnavailable: true,
    })
    assert.ok(lexEdgeIncluded.voices.length > 0)
    assert.equal(lexEdgeIncluded.voices[0]?.ready, false)

    // 4. Embedding runtime failure degrades smoothly to lexical
    const failingEngine = new StudioVoiceSearchEngine(async () => () => ({
      backendId: 'broken/v1',
      provider: {
        providerId: 'broken',
        modelId: 'broken',
        dimensions: 4,
        embed: async () => {
          throw new Error('429 rate limited')
        },
      },
    }))
    const degraded = await failingEngine.search(listed.voices, '御姐', 5)
    assert.equal(degraded.mode, 'lexical')
    assert.ok(degraded.voices.some((v) => v.id === 'female-yujie'))
  })

  test('HTTP GET /api/studio/voices, GET /internal/v3/studio/voices, and director search_voices tool', async () => {
    const jwtSecret = 'test-voice-route-secret-1234567890'
    const containerSecret = 'c'.repeat(64)
    const containerToken = `oc-v3.201.${containerSecret}`

    const studio = {
      access: studioAccess({ OC_STUDIO_ENABLED: true, OC_STUDIO_ALLOWED_UIDS: ['all'] }),
      store: {} as StudioStore,
      blobs: {} as StudioBlobStore,
      providers: {
        get: (id: string) =>
          id === 'minimax-speech' ? { status: () => ({ state: 'ready' }) } : undefined,
        describe: () => ({ kinds: [] }),
      } as never,
      creative: {
        allowed: () => true,
        capabilities: () => ({
          sharedAudio: true,
          audioReady: true,
          openaiReady: true,
          edge: true,
          sfx: false,
          engine: false,
          upscale: false,
        }),
      } as never,
    } as StudioHttpDeps

    const voiceService = createStudioVoiceService({
      providers: studio.providers,
      creative: studio.creative,
      systemVoiceCache: new SystemVoiceCache(async () => [...FALLBACK_SYSTEM_VOICES]),
      listUserOwnedVoices: async () => [],
      prepareEmbedding: async () => null,
    })
    bindStudioVoiceService(studio, voiceService)

    // Browser HTTP route
    const browserSrv: Server = createServer((req, res) => {
      void dispatchStudioRoute(
        req,
        res,
        { requestId: 'r1' } as never,
        { jwtSecret, studio },
      ).catch((err) => {
        res.statusCode = err?.status ?? 500
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: { code: err?.code ?? 'ERR', message: String(err?.message ?? err) } }))
      })
    })
    await new Promise<void>((r) => browserSrv.listen(0, '127.0.0.1', r))
    const browserBase = `http://127.0.0.1:${(browserSrv.address() as AddressInfo).port}`

    // Internal container HTTP route
    const identityRepo: ContainerIdentityRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 201,
          user_id: 7,
          host_uuid: 'host-1',
          bound_ip: '127.0.0.1',
          secret_hash: hashSecret(containerSecret),
        }
      },
    }
    const internalHandler = makeStudioInternalHandler({
      identityRepo,
      studio,
      lookupUserRole: async () => 'member',
    })
    const internalSrv: Server = createServer((req, res) => {
      void internalHandler(req, res, { hostUuid: 'host-1', boundIp: '127.0.0.1' })
    })
    await new Promise<void>((r) => internalSrv.listen(0, '127.0.0.1', r))
    const internalBase = `http://127.0.0.1:${(internalSrv.address() as AddressInfo).port}${STUDIO_AGENT_INTERNAL_PREFIX}`

    try {
      const { token } = await signAccess({ sub: '7', role: 'user' }, jwtSecret)
      const bRes = await fetch(
        `${browserBase}/api/studio/voices?q=${encodeURIComponent('温暖闺蜜')}&channel=minimax&limit=5`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      assert.equal(bRes.status, 200)
      const bJson = (await bRes.json()) as {
        mode: string
        voices: Array<{ id: string; channel: string }>
        channels: Record<string, { ready: boolean; count: number }>
      }
      assert.equal(bJson.mode, 'lexical')
      assert.equal(bJson.voices[0]?.id, 'Chinese (Mandarin)_Warm_Bestie')
      assert.equal(bJson.channels.gemini?.count, 30)
      assert.equal(bJson.channels.openai?.count, 13)

      // Bad query params rejected with 400
      const badChan = await fetch(`${browserBase}/api/studio/voices?channel=invalid`, {
        headers: { authorization: `Bearer ${token}` },
      })
      assert.equal(badChan.status, 400)
      assert.throws(() => parseVoiceSearchQuery(new URLSearchParams({ q: 'a'.repeat(201) })))
      assert.throws(() => parseVoiceSearchQuery(new URLSearchParams({ limit: '501' })))

      // Internal route returns identical contract
      const iRes = await fetch(
        `${internalBase}/voices?q=${encodeURIComponent('英文科技')}&channel=openai&limit=5`,
        { headers: { authorization: `Bearer ${containerToken}` } },
      )
      assert.equal(iRes.status, 200)
      const iJson = (await iRes.json()) as {
        mode: string
        voices: Array<{ id: string; channel: string }>
        channels: Record<string, { ready: boolean; count: number }>
      }
      assert.equal(iJson.mode, 'lexical')
      assert.ok(iJson.voices.every((v) => v.channel === 'openai'))
      assert.ok(iJson.voices.some((v) => v.id === 'cedar' || v.id === 'marin'))

      // Director Copilot search_voices tool
      const toolRes = await executeDirectorTool(
        {
          tool: 'search_voices',
          args: { query: '沉稳纪录片男声', channel: 'all', limit: 6 },
        },
        {
          pool: mockPoolWithOwned(new Set()),
          store: {} as StudioWorkflowStore,
          providers: studio.providers,
          creative: studio.creative,
          voiceService,
          userId: '7',
          projectId: '11111111-1111-4111-8111-111111111111',
        },
      )
      assert.equal(toolRes.ok, true)
      const data = toolRes.data as { voices: Array<{ id: string }>; total: number }
      assert.ok(data.voices.length > 0 && data.voices.length <= 6)
      assert.ok(
        data.voices.some((v) => v.id === 'Charon' || v.id === 'Chinese (Mandarin)_Radio_Host'),
      )

      // Prompt hygiene: zero invalid MiniMax aliases in director guidance & system prompt
      const sysPrompt = buildDirectorSystemPrompt()
      assert.ok(sysPrompt.includes('search_voices'))
      for (const forbidden of ['presenter_male', 'presenter_female', 'audiobook_male_1', 'audiobook_female_1']) {
        assert.equal(DIRECTOR_VISUAL_GUIDE.includes(forbidden), false, `guidance must not mention ${forbidden}`)
        assert.equal(sysPrompt.includes(forbidden), false, `system prompt must not mention ${forbidden}`)
      }
    } finally {
      browserSrv.closeAllConnections()
      internalSrv.closeAllConnections()
      await new Promise<void>((r) => browserSrv.close(() => r()))
      await new Promise<void>((r) => internalSrv.close(() => r()))
    }
  })

  test('OCV5-1729: withGoogleAudio preserves upstream HTTP status and AbortError without penalizing pool', async () => {
    const reported: Array<{ id: string; result: unknown }> = []
    const audioPool = {
      state: () => 'ready' as const,
      select: async () => ({ memberId: 'tts-key-1', apiKey: 'sk-test' }),
      report: async (id: string, result: Response | 'network' | 'format') => {
        reported.push({ id, result })
      },
    }
    const baseRunner = {
      allowed: () => false,
      capabilities: () => ({ engine: false, sfx: false, upscale: false, edge: false }),
      run: async () => assert.fail('unexpected private runner call'),
    }

    // 1. Preserves upstream HTTP status on CreativeProviderError while keeping CREATIVE_PROVIDER_FAILED message
    const runner403 = withGoogleAudio(
      baseRunner,
      () => true,
      audioPool,
      async () => new Response('forbidden', { status: 403 }),
    )
    await assert.rejects(
      () =>
        runner403.run(
          '42',
          creativeJob.parse({ kind: 'voice', voice: 'Kore', prompt: '测试状态码保留' }),
          {},
          new AbortController().signal,
          true,
        ),
      (err: unknown) =>
        err instanceof CreativeProviderError &&
        err.message === 'CREATIVE_PROVIDER_FAILED' &&
        err.upstreamStatus === 403 &&
        err.reason === 'http' &&
        err.route === 'gemini',
    )
    assert.equal(reported.length, 1)

    // 2. Preserves AbortError directly and does NOT penalize the API key pool on caller cancellation
    reported.length = 0
    const ac = new AbortController()
    const runnerAbort = withGoogleAudio(
      baseRunner,
      () => true,
      audioPool,
      async (_url, init) => {
        ac.abort(Object.assign(new Error('user canceled'), { name: 'AbortError' }))
        init?.signal?.throwIfAborted()
        return new Response('', { status: 200 })
      },
    )
    await assert.rejects(
      () =>
        runnerAbort.run(
          '42',
          creativeJob.parse({ kind: 'voice', channel: 'openai', voice: 'coral', prompt: 'cancel me' }),
          {},
          ac.signal,
          true,
        ),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    )
    assert.equal(reported.length, 0, 'aborted TTS call must not report pool failure')
  })

  test('OCV5-1729: createStudioAudioPool isolates dedicated TTS pools and prevents borrowed platform-* health pollution', async () => {
    const reported: string[] = []
    let clock = 1_000_000

    // 1. Dedicated studio-gemini-tts / studio-openai-tts take strict priority over platform-*
    const dedicated = createStudioAudioPool({
      hasActive: (s) => s === GEMINI_TTS_POOL_SERVICE || s === OPENAI_TTS_POOL_SERVICE || s === 'platform-gemini',
      hasMembers: (s) => s === GEMINI_TTS_POOL_SERVICE || s === OPENAI_TTS_POOL_SERVICE || s === 'platform-gemini',
      shouldQuery: (s) => s === GEMINI_TTS_POOL_SERVICE || s === OPENAI_TTS_POOL_SERVICE || s === 'platform-gemini',
      selectKey: async (s) => ({ service: s, memberId: `m-${s}`, apiKey: `key-${s}` }),
      reportOutcome: async (id) => {
        reported.push(id)
      },
      now: () => clock,
    })
    assert.equal((await dedicated.select('7', 'gemini'))?.memberId, `m-${GEMINI_TTS_POOL_SERVICE}`)
    assert.equal((await dedicated.select('7', 'openai'))?.memberId, `m-${OPENAI_TTS_POOL_SERVICE}`)
    await dedicated.report(`m-${GEMINI_TTS_POOL_SERVICE}`, new Response('', { status: 429 }))
    assert.deepEqual(reported, [`m-${GEMINI_TTS_POOL_SERVICE}`])

    // 2. When borrowing from shared platform-gemini, TTS failures stay in local cooldown,
    //    exclude cooled member IDs directly (bypassing user affinity lock-in), and ignore HTTP 400 client errors.
    reported.length = 0
    const seenExcludes: Array<string[]> = []
    const borrowed = createStudioAudioPool({
      hasActive: (s) => s === 'platform-gemini',
      hasMembers: (s) => s === 'platform-gemini',
      shouldQuery: (s) => s === 'platform-gemini',
      selectKey: async (_s, _sticky, _keyFn, opts) => {
        const excluded = opts?.excludeMemberIds ?? new Set<string>()
        seenExcludes.push([...excluded])
        // Simulate user affinity always pinning uid=7 to plat-1 unless explicitly excluded
        if (!excluded.has('plat-1')) {
          return { service: 'platform-gemini', memberId: 'plat-1', apiKey: 'key-1' }
        }
        if (!excluded.has('plat-2')) {
          return { service: 'platform-gemini', memberId: 'plat-2', apiKey: 'key-2' }
        }
        return null
      },
      reportOutcome: async (id) => {
        reported.push(id)
      },
      now: () => clock,
    })
    const first = await borrowed.select('7', 'gemini')
    assert.equal(first?.memberId, 'plat-1')

    // Ordinary HTTP 400 (client_error) must NOT trigger local cooldown
    await borrowed.report('plat-1', new Response('bad request', { status: 400 }))
    assert.deepEqual(reported, [])
    assert.equal((await borrowed.select('7', 'gemini'))?.memberId, 'plat-1', 'HTTP 400 must not cool down key')

    // HTTP 403 cools plat-1 locally without touching shared reportOutcome
    await borrowed.report('plat-1', new Response('', { status: 403 }))
    assert.deepEqual(reported, [], 'TTS error on borrowed platform-gemini key must NOT mutate shared embedding pool health')

    // Local TTS cooldown passes excludeMemberIds=['plat-1'] directly and picks plat-2
    const second = await borrowed.select('7', 'gemini')
    assert.equal(second?.memberId, 'plat-2')
    assert.deepEqual(seenExcludes.at(-1), ['plat-1'])

    // After local cooldown expires (>120s for 403), plat-1 is selectable again
    clock += 121_000
    const third = await borrowed.select('7', 'gemini')
    assert.equal(third?.memberId, 'plat-1')
  })

  test('OCV5-1729: StudioVoiceService prewarms vector index non-blockingly on list so first search hits warm cache', async () => {
    let docEmbedCalls = 0
    let queryEmbedCalls = 0
    const voiceService = createStudioVoiceService({
      systemVoiceCache: new SystemVoiceCache(async () => [...FALLBACK_SYSTEM_VOICES]),
      listUserOwnedVoices: async () => [],
      prepareEmbedding: async () => () => ({
        backendId: 'fake/prewarm-v1',
        provider: {
          providerId: 'fake',
          modelId: 'prewarm-v1',
          dimensions: 2,
          embed: async (texts: readonly string[], kind: 'document' | 'query') => {
            if (kind === 'document') docEmbedCalls++
            else queryEmbedCalls++
            return texts.map((t: string) =>
              t.includes('女') || t.includes('Kore')
                ? new Float32Array([1, 0])
                : new Float32Array([0, 1]),
            )
          },
        },
      }),
    })

    // First catalog list triggers non-blocking prewarm
    const listed = await voiceService.search({
      user: { id: '7', role: 'user' },
      channel: 'gemini',
      q: '',
    })
    assert.equal(listed.mode, 'list')
    assert.equal(await voiceService.prewarm(), true)
    const callsAfterPrewarm = docEmbedCalls
    assert.ok(callsAfterPrewarm >= 1, 'prewarm must populate document vectors')

    // First semantic search hits warm cache without re-embedding documents
    const searchRes = await voiceService.search({
      user: { id: '7', role: 'user' },
      channel: 'gemini',
      q: '女声',
      includeUnavailable: true,
    })
    assert.equal(searchRes.mode, 'semantic')
    assert.equal(docEmbedCalls, callsAfterPrewarm, 'first search after prewarm must not re-embed documents')
    assert.equal(queryEmbedCalls, 1)
  })
})
