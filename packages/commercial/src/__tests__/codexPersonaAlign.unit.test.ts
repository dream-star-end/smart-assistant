/**
 * OCV5-1117 — Codex & Persona region/timezone/language alignment and
 * zero-trust external Codex upstream header builder unit tests.
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/codexPersonaAlign.unit.test.ts
 */
import assert from 'node:assert/strict'
import type { IncomingMessage } from 'node:http'
import { describe, test } from 'node:test'
import type { Dispatcher } from 'undici'

import { resolveCodexAccountEgressDispatcher } from '../account-pool/codexEgress.js'
import {
  acceptLanguageForRegion,
  alignPersonaToRegion,
  assertPersona,
  generatePersona,
  isPersonaAlignedWithRegion,
  timezoneForRegion,
} from '../account-pool/persona.js'
import { encrypt } from '../crypto/aead.js'
import { CODEX_REFRESH_USER_AGENT } from '../account-pool/refresh.js'
import {
  CODEX_EXTERNAL_DEFAULT_ORIGINATOR,
  CODEX_EXTERNAL_DEFAULT_USER_AGENT,
  CODEX_UPSTREAM_AUTH_HEADER,
  buildExternalCodexHeaders,
  buildUpstreamHeaders,
} from '../http/codexUpstreamHeaders.js'

const KEY = Buffer.alloc(32, 0x19)
const DISPATCHER = { kind: 'codex-proxy' } as unknown as Dispatcher

function encryptedProxy(url: string) {
  const enc = encrypt(url, Buffer.from(KEY))
  return { proxy_url_enc: enc.ciphertext, proxy_url_nonce: enc.nonce }
}

describe('persona region alignment helpers', () => {
  test('acceptLanguageForRegion and timezoneForRegion map major regions and fall back to en-US / America/New_York', () => {
    const cases: Array<[string | null | undefined, string, string]> = [
      ['US', 'en-US,en;q=0.9', 'America/New_York'],
      ['us-west', 'en-US,en;q=0.9', 'America/New_York'],
      ['JP', 'ja-JP,ja;q=0.9,en;q=0.8', 'Asia/Tokyo'],
      ['GB', 'en-GB,en;q=0.9', 'Europe/London'],
      ['UK', 'en-GB,en;q=0.9', 'Europe/London'],
      ['DE', 'de-DE,de;q=0.9,en;q=0.8', 'Europe/Berlin'],
      ['FR', 'fr-FR,fr;q=0.9,en;q=0.8', 'Europe/Paris'],
      ['SG', 'en-SG,en;q=0.9', 'Asia/Singapore'],
      ['KR', 'ko-KR,ko;q=0.9,en;q=0.8', 'Asia/Seoul'],
      ['TW', 'zh-TW,zh;q=0.9,en;q=0.8', 'Asia/Taipei'],
      ['HK', 'zh-HK,zh;q=0.9,en;q=0.8', 'Asia/Hong_Kong'],
      ['CA', 'en-CA,en;q=0.9', 'America/Toronto'],
      ['AU', 'en-AU,en;q=0.9', 'Australia/Sydney'],
      ['NL', 'nl-NL,nl;q=0.9,en;q=0.8', 'Europe/Amsterdam'],
      ['ZZ', 'en-US,en;q=0.9', 'America/New_York'],
      [null, 'en-US,en;q=0.9', 'America/New_York'],
      [undefined, 'en-US,en;q=0.9', 'America/New_York'],
      ['', 'en-US,en;q=0.9', 'America/New_York'],
    ]

    for (const [region, expectedLang, expectedTz] of cases) {
      assert.equal(acceptLanguageForRegion(region), expectedLang, `lang for ${String(region)}`)
      assert.equal(timezoneForRegion(region), expectedTz, `tz for ${String(region)}`)
      assert.doesNotThrow(
        () => new Intl.DateTimeFormat('en-US', { timeZone: timezoneForRegion(region) }).format(),
        `valid IANA timezone for ${String(region)}`,
      )
    }
  })

  test('isPersonaAlignedWithRegion detects aligned vs drifted or missing personas', () => {
    const jpPersona = generatePersona(undefined, 'JP')
    const usPersona = generatePersona(undefined, 'US')

    assert.equal(isPersonaAlignedWithRegion(jpPersona, 'JP'), true)
    assert.equal(isPersonaAlignedWithRegion(usPersona, 'US'), true)
    assert.equal(isPersonaAlignedWithRegion(usPersona, 'JP'), false)
    assert.equal(isPersonaAlignedWithRegion(jpPersona, 'SG'), false)
    assert.equal(
      isPersonaAlignedWithRegion(
        { accept_language: 'en-US,en;q=0.9', timezone: 'America/Los_Angeles' },
        'US',
      ),
      true,
    )
    assert.equal(
      isPersonaAlignedWithRegion(
        { accept_language: 'en-US,en;q=0.9', timezone: 'Asia/Tokyo' },
        'US',
      ),
      false,
    )
    assert.equal(isPersonaAlignedWithRegion(null, 'JP'), false)
    assert.equal(isPersonaAlignedWithRegion(undefined, 'US'), false)
    assert.equal(isPersonaAlignedWithRegion({}, 'US'), false)
    assert.equal(isPersonaAlignedWithRegion(jpPersona, null), true)
  })

  test('alignPersonaToRegion preserves client fingerprint while aligning locale & timezone', () => {
    const base = generatePersona(Buffer.from('codex-seed-1'), 'US')
    for (const region of ['JP', 'SG', 'GB', 'DE', 'FR', 'KR', 'TW', 'AU']) {
      const aligned = alignPersonaToRegion(base, region)
      assertPersona(aligned)
      assert.equal(aligned.user_agent, base.user_agent)
      assert.equal(aligned.x_stainless_arch, base.x_stainless_arch)
      assert.equal(aligned.x_stainless_os, base.x_stainless_os)
      assert.equal(aligned.x_stainless_runtime_version, base.x_stainless_runtime_version)
      assert.equal(aligned.accept_language, acceptLanguageForRegion(region))
      assert.equal(aligned.timezone, timezoneForRegion(region))
      assert.equal(isPersonaAlignedWithRegion(aligned, region), true)
    }
  })
})

describe('resolveCodexAccountEgressDispatcher persona & region alignment', () => {
  test('returns aligned personaTimezone & acceptLanguage with personaDrifted=false when persona matches ep.region', async () => {
    const warnings: Array<{ msg: string; meta: unknown }> = []
    const jpPersona = generatePersona(Buffer.from('jp-ok'), 'JP')

    const res = await resolveCodexAccountEgressDispatcher(53n, {
      keyFn: () => Buffer.from(KEY),
      dispatcherFactory: async () => DISPATCHER,
      logger: {
        warn(msg: string, meta?: unknown) {
          warnings.push({ msg, meta })
        },
      },
      queryFn: async () =>
        ({
          rows: [
            {
              id: '53',
              provider: 'codex',
              status: 'active',
              egress_proxy_id: '4',
              persona: jpPersona,
              proxy_status: 'active',
              proxy_region: 'JP',
              ...encryptedProxy('http://jp-proxy.example:8080'),
            },
          ],
        }) as never,
    })

    assert.equal(res.proxyRegion, 'JP')
    assert.equal(res.personaTimezone, 'Asia/Tokyo')
    assert.equal(res.acceptLanguage, 'ja-JP,ja;q=0.9,en;q=0.8')
    assert.equal(res.personaDrifted, false)
    assert.equal(warnings.length, 0)
  })

  test('aligns to ep.region, sets personaDrifted=true, and logs warning when persona drifted or missing', async () => {
    const warnings: Array<{ msg: string; meta: unknown }> = []
    const usPersona = generatePersona(Buffer.from('us-on-sg'), 'US')

    const drifted = await resolveCodexAccountEgressDispatcher(54n, {
      keyFn: () => Buffer.from(KEY),
      dispatcherFactory: async () => DISPATCHER,
      logger: {
        warn(msg: string, meta?: unknown) {
          warnings.push({ msg, meta })
        },
      },
      queryFn: async () =>
        ({
          rows: [
            {
              id: '54',
              provider: 'codex',
              status: 'active',
              egress_proxy_id: '5',
              persona: usPersona,
              proxy_status: 'active',
              proxy_region: 'SG',
              ...encryptedProxy('http://sg-proxy.example:8080'),
            },
          ],
        }) as never,
    })

    assert.equal(drifted.proxyRegion, 'SG')
    assert.equal(drifted.personaTimezone, 'Asia/Singapore')
    assert.equal(drifted.acceptLanguage, 'en-SG,en;q=0.9')
    assert.equal(drifted.personaDrifted, true)
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0]!.msg, 'codex_egress_persona_region_drift')

    const missing = await resolveCodexAccountEgressDispatcher(55n, {
      keyFn: () => Buffer.from(KEY),
      dispatcherFactory: async () => DISPATCHER,
      logger: {
        warn(msg: string, meta?: unknown) {
          warnings.push({ msg, meta })
        },
      },
      queryFn: async () =>
        ({
          rows: [
            {
              id: '55',
              provider: 'codex',
              status: 'active',
              egress_proxy_id: '6',
              persona: null,
              proxy_status: 'active',
              proxy_region: 'DE',
              ...encryptedProxy('http://de-proxy.example:8080'),
            },
          ],
        }) as never,
    })

    assert.equal(missing.proxyRegion, 'DE')
    assert.equal(missing.personaTimezone, 'Europe/Berlin')
    assert.equal(missing.acceptLanguage, 'de-DE,de;q=0.9,en;q=0.8')
    assert.equal(missing.personaDrifted, true)
    assert.equal(warnings.length, 2)
  })
})

describe('codexUpstreamHeaders — buildExternalCodexHeaders & acceptLanguageOverride', () => {
  test('buildExternalCodexHeaders constructs clean zero-trust Codex CLI headers with zero caller passthrough', () => {
    const h = buildExternalCodexHeaders({
      upstreamAuth: 'tok_codex_oauth_123',
      chatgptAccountId: 'ws-acct-99',
      acceptLanguage: 'ja-JP,ja;q=0.9,en;q=0.8',
      sessionId: 'sess-uuid-42',
    })

    assert.equal(h.get('authorization'), 'Bearer tok_codex_oauth_123')
    assert.equal(h.get('chatgpt-account-id'), 'ws-acct-99')
    assert.equal(h.get('accept-language'), 'ja-JP,ja;q=0.9,en;q=0.8')
    assert.equal(h.get('session_id'), 'sess-uuid-42')
    assert.equal(h.get('session-id'), 'sess-uuid-42')
    assert.equal(h.get('user-agent'), CODEX_EXTERNAL_DEFAULT_USER_AGENT)
    assert.equal(CODEX_EXTERNAL_DEFAULT_USER_AGENT, 'codex_cli_rs/0.174.0 (Linux; x86_64)')
    assert.equal(CODEX_REFRESH_USER_AGENT, CODEX_EXTERNAL_DEFAULT_USER_AGENT)
    assert.equal(h.get('originator'), CODEX_EXTERNAL_DEFAULT_ORIGINATOR)
    assert.equal(h.get('content-type'), 'application/json')
    assert.equal(h.get('accept'), 'text/event-stream')
    assert.equal(h.get('accept-encoding'), 'identity')
    assert.equal(h.get('x-forwarded-for'), null)

    // Already-prefixed Bearer token is not doubled, and null chatgptAccountId is omitted
    const h2 = buildExternalCodexHeaders({
      upstreamAuth: 'Bearer already_prefixed',
      chatgptAccountId: null,
      acceptLanguage: 'en-US,en;q=0.9',
      sessionId: 'sess-2',
      originator: 'codex_cli_rs',
      userAgent: 'codex_cli_rs/0.170.0 (macOS; aarch64)',
    })
    assert.equal(h2.get('authorization'), 'Bearer already_prefixed')
    assert.equal(h2.get('chatgpt-account-id'), null)
    assert.equal(h2.get('user-agent'), 'codex_cli_rs/0.170.0 (macOS; aarch64)')

    assert.throws(
      () =>
        buildExternalCodexHeaders({
          upstreamAuth: '   ',
          acceptLanguage: 'en-US,en;q=0.9',
          sessionId: 'sess-3',
        }),
      TypeError,
    )
  })

  test('buildUpstreamHeaders supports optional acceptLanguageOverride while preserving default projection', () => {
    const fakeReq = {
      headers: {
        'content-type': 'application/json',
        'accept-language': 'zh-CN,zh;q=0.9',
        'user-agent': 'codex_cli_rs/0.170.0',
        'x-custom-secret': 'blocked',
        [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer internal-tok',
      },
    } as unknown as IncomingMessage

    const defaultHeaders = buildUpstreamHeaders(fakeReq)
    assert.equal(defaultHeaders.get('accept-language'), 'zh-CN,zh;q=0.9')
    assert.equal(defaultHeaders.get('authorization'), 'Bearer internal-tok')
    assert.equal(defaultHeaders.get('x-custom-secret'), null)

    const overridden = buildUpstreamHeaders(fakeReq, {
      acceptLanguageOverride: 'ja-JP,ja;q=0.9,en;q=0.8',
    })
    assert.equal(overridden.get('accept-language'), 'ja-JP,ja;q=0.9,en;q=0.8')
    assert.equal(overridden.get('authorization'), 'Bearer internal-tok')
  })
})
