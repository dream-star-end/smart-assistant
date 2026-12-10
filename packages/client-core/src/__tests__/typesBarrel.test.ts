import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import type {
  AuthSession,
  ChatProject,
  CronJob,
  InboxMessage,
  LoginResult,
  MarketplaceCapabilityReadiness,
  MarketplaceCapabilityRef,
  MarketplaceCard,
  MemoryDocResponse,
  OrgMembershipBrief,
  OrgSummary,
  PaymentOrder,
  Session,
  SessionDetail,
  SitesSummaryResponse,
  UsageResponse,
  User,
  UserSiteItem,
  WebhookItem,
} from '../types'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..')

const DOMAIN_MODULES = [
  'session',
  'auth',
  'billing',
  'sites',
  'marketplace',
  'taskboard',
  'org',
  'platform',
] as const

type BarrelSmokeCheck = [
  User,
  AuthSession,
  LoginResult,
  Session,
  SessionDetail,
  UsageResponse,
  PaymentOrder,
  UserSiteItem,
  SitesSummaryResponse,
  MarketplaceCard,
  MarketplaceCapabilityReadiness,
  MarketplaceCapabilityRef,
  ChatProject,
  CronJob,
  WebhookItem,
  OrgMembershipBrief,
  OrgSummary,
  MemoryDocResponse,
  InboxMessage,
]

function collectExportedTypeNames(source: string): string[] {
  const names: string[] = []
  for (const match of source.matchAll(/^export\s+(?:type|interface)\s+([A-Za-z0-9_]+)/gm)) {
    names.push(match[1]!)
  }
  for (const match of source.matchAll(/export\s+type\s*\{([^}]+)\}/g)) {
    for (const raw of match[1]!.split(',')) {
      const cleaned = raw.trim().split(/\s+as\s+/).pop()?.trim()
      if (cleaned) names.push(cleaned)
    }
  }
  return names
}

describe('client-core types barrel & 8 domain modules (P1-3A)', () => {
  it('keeps types.ts under 60 lines as a pure barrel re-exporting all 8 domain modules', () => {
    const barrelPath = join(SRC, 'types.ts')
    const barrel = readFileSync(barrelPath, 'utf8')
    const lineCount = barrel.split('\n').length
    assert.ok(lineCount < 60, `expected types.ts < 60 lines, got ${lineCount}`)
    for (const mod of DOMAIN_MODULES) {
      assert.match(
        barrel,
        new RegExp(`export\\s+type\\s+\\*\\s+from\\s+['"]\\.\\/types\\/${mod}['"]`),
        `types.ts must re-export ./types/${mod}`,
      )
    }
    const smokeCount: BarrelSmokeCheck['length'] = 19
    assert.equal(smokeCount, 19)
  })

  it('splits all 228 exported types across the 8 domain modules with zero duplicates', () => {
    const seen = new Map<string, string>()
    for (const mod of DOMAIN_MODULES) {
      const modPath = join(SRC, 'types', `${mod}.ts`)
      assert.ok(existsSync(modPath), `missing domain module ${mod}.ts`)
      const content = readFileSync(modPath, 'utf8')
      const lines = content.split('\n').length
      assert.ok(lines > 20 && lines < 800, `unexpected line count for ${mod}.ts: ${lines}`)
      const exported = collectExportedTypeNames(content)
      assert.ok(exported.length > 0, `${mod}.ts must export types`)
      for (const name of exported) {
        assert.equal(
          seen.has(name),
          false,
          `duplicate exported type ${name} in ${mod}.ts and ${seen.get(name)}`,
        )
        seen.set(name, `${mod}.ts`)
      }
    }
    assert.equal(seen.size, 228)
  })
})
