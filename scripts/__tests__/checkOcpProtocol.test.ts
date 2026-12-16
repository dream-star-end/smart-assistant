import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { DEFAULT_KERNEL_LIMITS, type LimitDeclaration } from '../../packages/kernel/src/index.js'
import {
  METRICS_REGISTRY_REL,
  PROTOCOL_OCP_INDEX_REL,
  PROTOCOL_SPEC_REL,
  main as runOcpMain,
  scanCompatTtlInFile,
  scanL3LegacyLimitsInFile,
  validateLimitDeclarationsTtl,
  validateMetricsRegistryYaml,
} from '../check-ocp-protocol.ts'

function runInProc(args: string[]): { status: number; stdout: string; stderr: string } {
  const out: string[] = []
  const err: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => out.push(a.map(String).join(' '))
  console.error = (...a: unknown[]) => err.push(a.map(String).join(' '))
  try {
    return { status: runOcpMain(args), stdout: out.join('\n'), stderr: err.join('\n') }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

function makeFixtureRepo(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'oc-ocp-proto-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (rel: string, content: string) => {
    const abs = path.join(dir, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  put('packages/gateway/src/boot.ts', 'export const ok = true\n')
  return { dir, put }
}

const VALID_METRICS_YAML = `
schemaVersion: 1
metrics:
  - id: ocp.turn.p95_latency_ms
    category: os_perf
    governance_tier: trend_guardrail
    remediation: Profile turn dispatch hot path and trim blocking I/O
    direction: lower_is_better
  - id: ocp.limits.unregistered_count
    category: safety
    governance_tier: hard_gate
    remediation: Migrate hardcoded cap into LimitRegistry
    direction: lower_is_better
`

const VALID_PROTOCOL_SPEC = `# OpenClaude V6 Protocol Specification

## OCP-01 LimitRegistry
All hard limits must be declared with tier, rationale, and onHit behavior.
`

const VALID_OCP_INDEX = `export const OCP_VERSION = '6.2' as const
export type OcpEnvelope = { version: typeof OCP_VERSION }
`

describe('check-ocp-protocol (OCP compliance & TTL gate)', () => {
  test('compat-layer TTL scanner enforces expiration, rejects bad dates, and ignores string literals', () => {
    const src = `
// ocp-compat-expires: 2026-12-16
export const stillValidToday = true
// ocp-compat-expires: 2027-01-15
export const validFuture = true
const ignoredString = '// ocp-compat-expires: 2020-01-01'
const ignoredTemplate = \`/* ocp-compat-expires: 2020-01-01 */\`
/* ocp-compat-expires: 2026-12-10 */
export const expiredBlock = true
// ocp-compat-expires: 2026-02-31
export const badCalendar = true
`
    const res = scanCompatTtlInFile('packages/commercial/src/compat.ts', src, '2026-12-16')
    assert.equal(res.hits.length, 4)
    assert.equal(res.violations.length, 2)
    assert.equal(res.violations[0]?.code, 'OCP-COMPAT-EXPIRED')
    assert.equal(res.violations[0]?.line, 8)
    assert.match(res.violations[0]!.detail, /6d overdue/)
    assert.equal(res.violations[1]?.code, 'OCP-COMPAT-INVALID-DATE')
    assert.equal(res.violations[1]?.line, 10)
  })

  test('L3_legacy_ttl static scanner validates dates, catches missing/expired TTL, and isolates nested closures', () => {
    const src = `
export type Tier = 'L0_physical' | 'L3_legacy_ttl'
export function isLegacy(tier: Tier) {
  return tier === 'L3_legacy_ttl'
}
export function registerAll(reg: { register: (d: unknown) => void }) {
  // L3_legacy_ttl comment inside outer block must not duplicate inner hits
  reg.register({
    id: 'legacy.active.cap',
    tier: 'L3_legacy_ttl',
    expiresAfter: '2027-03-01',
    derive: () => {
      const id = 'shadowed.id'
      return id.length
    },
  })
  reg.register({
    id: 'legacy.expired.cap',
    tier: 'L3_legacy_ttl',
    expiresAfter: '2026-12-01',
    value: 10,
  })
  reg.register({
    id: 'legacy.missing.ttl',
    tier: 'L3_legacy_ttl',
    value: 20,
  })
}
`
    const res = scanL3LegacyLimitsInFile('packages/gateway/src/legacyLimits.ts', src, '2026-12-16')
    assert.equal(res.hits.length, 3)
    assert.deepEqual(
      res.hits.map((h) => h.id),
      ['legacy.active.cap', 'legacy.expired.cap', 'legacy.missing.ttl'],
    )
    assert.equal(res.violations.length, 2)
    assert.equal(res.violations[0]?.code, 'OCP-L3-EXPIRED-TTL')
    assert.match(res.violations[0]!.detail, /legacy\.expired\.cap/)
    assert.equal(res.violations[1]?.code, 'OCP-L3-INVALID-TTL')
    assert.match(res.violations[1]!.detail, /legacy\.missing\.ttl/)
  })

  test('runtime validateLimitDeclarationsTtl passes DEFAULT_KERNEL_LIMITS and catches expired L3 declarations', () => {
    assert.deepEqual(validateLimitDeclarationsTtl(DEFAULT_KERNEL_LIMITS, '2026-12-16'), [])

    const synthetic: LimitDeclaration[] = [
      {
        id: 'legacy.old.window',
        domain: 'legacy',
        tier: 'L3_legacy_ttl',
        unit: 'ms',
        rationale: 'Temporary window during Wave 1 migration',
        onHit: 'fail_loud',
        owner: 'kernel',
        expiresAfter: '2026-11-30',
        value: 5000,
      },
    ]
    const errs = validateLimitDeclarationsTtl(synthetic, '2026-12-16')
    assert.equal(errs.length, 1)
    assert.equal(errs[0]?.code, 'OCP-L3-EXPIRED-TTL')
  })

  test('metrics-registry.yaml validator requires id/category/governance_tier/remediation/direction and unique ids', () => {
    const ok = validateMetricsRegistryYaml(VALID_METRICS_YAML)
    assert.equal(ok.metricCount, 2)
    assert.deepEqual(ok.violations, [])

    const broken = validateMetricsRegistryYaml(`
metrics:
  - id: m1
    category: os_perf
    governance_tier: hard_gate
    remediation: TBD
    direction: ''
  - id: m1
    category: safety
    governance_tier: hard_gate
    remediation: Fix it
    direction: lower_is_better
`)
    const codes = broken.violations.map((v) => v.code)
    assert.ok(codes.includes('OCP-METRICS-MISSING-FIELD'))
    assert.ok(codes.includes('OCP-METRICS-DUPLICATE-ID'))
    assert.equal(broken.violations.filter((v) => v.code === 'OCP-METRICS-MISSING-FIELD').length, 2)
  })

  test('gracefully skips absent Wave 0 sibling files in normal mode and requires them in --strict mode', (t) => {
    const { dir, put } = makeFixtureRepo(t)

    // Normal mode skips absent sibling files and exits 0
    const soft = runInProc(['--root', dir, '--today', '2026-12-16'])
    assert.equal(soft.status, 0, soft.stderr)
    assert.match(soft.stdout, /skip arch\/metrics-registry\.yaml/)
    assert.match(soft.stdout, /skip docs\/architecture\/V6_PROTOCOL_SPEC\.md/)
    assert.match(soft.stdout, /skip packages\/protocol\/src\/ocp\/index\.ts/)

    // Strict mode fails when any sibling file is absent
    const strictFail = runInProc(['--root', dir, '--today', '2026-12-16', '--strict'])
    assert.equal(strictFail.status, 1)
    assert.match(strictFail.stderr, /OCP-MISSING-ARTIFACT/)

    // Adding all 3 valid sibling files makes --strict pass
    put(METRICS_REGISTRY_REL, VALID_METRICS_YAML)
    put(PROTOCOL_SPEC_REL, VALID_PROTOCOL_SPEC)
    put(PROTOCOL_OCP_INDEX_REL, VALID_OCP_INDEX)

    const strictPass = runInProc(['--root', dir, '--today', '2026-12-16', '--strict'])
    assert.equal(strictPass.status, 0, strictPass.stderr)

    // Corrupting packages/protocol/src/ocp/index.ts with a node:* import fails even without --strict
    put(
      PROTOCOL_OCP_INDEX_REL,
      "import { readFileSync } from 'node:fs'\nexport const bad = readFileSync\n",
    )
    const badExport = runInProc(['--root', dir, '--today', '2026-12-16'])
    assert.equal(badExport.status, 1)
    assert.match(badExport.stderr, /OCP-PROTOCOL-EXPORTS-INVALID/)
  })

  test('fails closed with exit 2 on invalid --today date', (t) => {
    const { dir } = makeFixtureRepo(t)
    const bad = runInProc(['--root', dir, '--today', '2026-02-31'])
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /invalid --today/)
  })
})
