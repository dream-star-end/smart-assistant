import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const COMMERCIAL_SRC = join(ROOT, 'packages/commercial/src')
const DEPLOY_SH = join(ROOT, 'scripts/deploy-v5.sh')

// Explicit v3-only shared-domain schedulers that intentionally never start on v5 master
// and therefore must NOT be added to the v5 smoke allowlist.
const V3_ONLY_SHARED_EXEMPT = new Set(['imagePromote', 'lifecycle', 'wechatBroker'])

// Historical removed schedulers retained in deploy-v5.sh allowlist for safe rollback smoke
// against older releases; must not grow silently.
const LEGACY_ROLLBACK_COMPAT = new Set(['incidentSnapshot', 'mediaGeneration'])

function collectTrackedSchedulers(files: { name: string; content: string }[]): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression
      const isTrackCall =
        (ts.isIdentifier(expr) && expr.text === 'trackScheduler') ||
        (ts.isPropertyAccessExpression(expr) && expr.name.text === 'trackScheduler')
      if (
        isTrackCall &&
        node.arguments.length >= 2 &&
        ts.isStringLiteralLike(node.arguments[0]!) &&
        ts.isStringLiteralLike(node.arguments[1]!)
      ) {
        const name = node.arguments[0]!.text
        const domain = node.arguments[1]!.text
        let domains = found.get(name)
        if (!domains) {
          domains = new Set<string>()
          found.set(name, domains)
        }
        domains.add(domain)
      }
    }
    ts.forEachChild(node, visit)
  }
  for (const file of files) {
    const sf = ts.createSourceFile(file.name, file.content, ts.ScriptTarget.Latest, true)
    visit(sf)
  }
  return found
}

function extractSmokeAllowlist(deploySource: string): Set<string> {
  const m =
    /^\s*allowed="([^"]+)"\r?\n\s*allowed="\$allowed ([^"]+)"/m.exec(deploySource)
  assert.ok(m, 'failed to locate smoke() scheduler allowlist in scripts/deploy-v5.sh')
  const items = `${m[1]} ${m[2]}`.trim().split(/\s+/).filter(Boolean)
  assert.ok(items.length > 0, 'smoke() scheduler allowlist must not be empty')
  return new Set(items)
}

function checkAllowlistContract(
  tracked: Map<string, Set<string>>,
  allowed: Set<string>,
): { missingInAllowlist: string[]; invalidExemptDomain: string[]; unexpectedStale: string[] } {
  const missingInAllowlist: string[] = []
  const invalidExemptDomain: string[] = []
  for (const [name, domains] of tracked.entries()) {
    if (allowed.has(name)) continue
    if (V3_ONLY_SHARED_EXEMPT.has(name)) {
      if (domains.size !== 1 || !domains.has('shared')) {
        invalidExemptDomain.push(`${name}(${[...domains].join(',')})`)
      }
      continue
    }
    missingInAllowlist.push(`${name}(${[...domains].join(',')})`)
  }
  const unexpectedStale: string[] = []
  for (const name of allowed) {
    if (!tracked.has(name) && !LEGACY_ROLLBACK_COMPAT.has(name)) {
      unexpectedStale.push(name)
    }
  }
  return {
    missingInAllowlist: missingInAllowlist.sort(),
    invalidExemptDomain: invalidExemptDomain.sort(),
    unexpectedStale: unexpectedStale.sort(),
  }
}

test('every trackScheduler() in commercial index.ts + bootstrap/*.ts matches deploy-v5.sh smoke() allowlist (OCV5-962)', () => {
  const bootstrapDir = join(COMMERCIAL_SRC, 'bootstrap')
  const bootstrapFiles = readdirSync(bootstrapDir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.integ.test.ts'))
    .sort()
    .map((f) => ({ name: `bootstrap/${f}`, content: readFileSync(join(bootstrapDir, f), 'utf8') }))
  const sources = [
    { name: 'index.ts', content: readFileSync(join(COMMERCIAL_SRC, 'index.ts'), 'utf8') },
    ...bootstrapFiles,
  ]

  const tracked = collectTrackedSchedulers(sources)
  assert.ok(tracked.size >= 40, `expected >= 40 tracked schedulers, found ${tracked.size}`)

  const allowed = extractSmokeAllowlist(readFileSync(DEPLOY_SH, 'utf8'))
  const result = checkAllowlistContract(tracked, allowed)

  assert.deepEqual(
    result.missingInAllowlist,
    [],
    `unregistered v5 scheduler(s) would fail deploy-v5.sh smoke() healthz allowlist: ${result.missingInAllowlist.join(', ')}`,
  )
  assert.deepEqual(
    result.invalidExemptDomain,
    [],
    `v3-only exempt scheduler changed domain away from shared: ${result.invalidExemptDomain.join(', ')}`,
  )
  assert.deepEqual(
    result.unexpectedStale,
    [],
    `unexpected stale allowlist entry not in source or legacy compat set: ${result.unexpectedStale.join(', ')}`,
  )
})

test('allowlist checker catches unregistered v5-owned schedulers and domain drift (red case)', () => {
  const allowed = extractSmokeAllowlist(readFileSync(DEPLOY_SH, 'utf8'))
  const synthetic = collectTrackedSchedulers([
    {
      name: 'bootstrap/newBootstrap.ts',
      content: `
        trackScheduler("brandNewV5Poller", "v5-owned", startBrandNewV5Poller());
        trackScheduler("lifecycle", "v5-owned", startLifecycle());
      `,
    },
  ])
  const result = checkAllowlistContract(synthetic, allowed)
  assert.deepEqual(result.missingInAllowlist, ['brandNewV5Poller(v5-owned)'])
  assert.deepEqual(result.invalidExemptDomain, ['lifecycle(v5-owned)'])
})
