import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkIncrementalHygiene,
  findNewEmptyCatchesInSource,
  main,
  parseAddedLinesByFile,
  resolveDefaultBaseRef,
} from '../check-incremental-hygiene.ts'

const createdDirs: string[] = []

function makeTempGitRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'oc-inc-hygiene-'))
  createdDirs.push(dir)

  const put = (rel: string, content: string) => {
    const abs = path.join(dir, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }

  put(
    'arch/modules.json',
    JSON.stringify(
      {
        schema: 1,
        modules: {
          connectors: {
            layer: 'L3',
            match: ['packages/commercial/src/connectors/**'],
            scope: ['master'],
          },
          'gateway-runtime': {
            layer: 'L3',
            match: ['packages/gateway/src/**'],
            scope: ['container'],
          },
          billing: {
            layer: 'L3',
            match: ['packages/commercial/src/billing/**'],
            scope: ['master'],
            authorities: ['billing-sql'],
          },
          'platform-pg': {
            layer: 'L2',
            match: ['packages/commercial/src/db/**'],
            scope: ['master'],
            subdomains: {
              'db-core': {
                rank: 0,
                match: ['packages/commercial/src/db/**'],
              },
              'db-live-tape': {
                rank: 1,
                match: ['packages/commercial/src/db/liveFrame*.ts'],
              },
            },
          },
          'app-desktop': {
            layer: 'F5',
            match: ['apps/desktop/src/**'],
            scope: ['desktop'],
          },
        },
      },
      null,
      2,
    ),
  )

  // Legacy file that ALREADY has an unmapped path & an empty catch block before base commit
  put(
    'packages/commercial/src/legacy-unmapped/oldFile.ts',
    [
      'export function legacySwallow() {',
      '  try {',
      '    return JSON.parse("{")',
      '  } catch {}',
      '}',
      '',
    ].join('\n'),
  )
  put(
    'packages/commercial/src/connectors/existing.ts',
    [
      'export function oldHelper() {',
      '  try {',
      '    return 1',
      '  } catch {}',
      '}',
      'export function untouched() {',
      '  return 2',
      '}',
      '',
    ].join('\n'),
  )

  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' })
  git('init', '-q', '-b', 'feat/v5-aurora-rewrite')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  git('add', '-A')
  git('commit', '-qm', 'chore: seed legacy baseline')
  git('tag', 'base-ref')
  return dir
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const d = createdDirs.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

describe('check-incremental-hygiene', () => {
  it('passes cleanly when modifying a legacy file without touching its pre-existing empty catch or unmapped status', () => {
    const dir = makeTempGitRepo()
    // Edit a legacy unmapped file and a legacy file with pre-existing empty catch (only adding clean lines)
    writeFileSync(
      path.join(dir, 'packages/commercial/src/legacy-unmapped/oldFile.ts'),
      [
        'export function legacySwallow() {',
        '  try {',
        '    return JSON.parse("{")',
        '  } catch {}',
        '}',
        'export function cleanAddition() {',
        '  return 42',
        '}',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(dir, 'packages/commercial/src/connectors/existing.ts'),
      [
        'export function oldHelper() {',
        '  try {',
        '    return 1',
        '  } catch {}',
        '}',
        'export function untouched() {',
        '  return 3',
        '}',
        '',
      ].join('\n'),
    )

    const res = checkIncrementalHygiene({ root: dir, baseRef: 'base-ref' })
    expect(res.violations).toEqual([])
    expect(main(['--root', dir, '--base', 'base-ref'])).toBe(0)
  })

  it('blocks a newly added production file that is unmapped in arch/modules.json and suggests closest module', () => {
    const dir = makeTempGitRepo()
    const newFile = path.join(dir, 'packages/commercial/src/new-feature/worker.ts')
    mkdirSync(path.dirname(newFile), { recursive: true })
    writeFileSync(newFile, 'export const ok = true\n', 'utf8')

    const res = checkIncrementalHygiene({ root: dir, baseRef: 'base-ref' })
    expect(res.violations).toHaveLength(1)
    expect(res.violations[0]?.rule).toBe('INC-UNMAPPED-MODULE')
    expect(res.violations[0]?.file).toBe('packages/commercial/src/new-feature/worker.ts')
    expect(res.violations[0]?.suggestion).toContain('connectors')
    expect(main(['--root', dir, '--base', 'base-ref', '--enforce'])).toBe(1)
  })

  it('blocks newly added uncommented empty catch {} in modified and added files', () => {
    const dir = makeTempGitRepo()
    // 1. Add a new empty catch in an existing file
    writeFileSync(
      path.join(dir, 'packages/commercial/src/connectors/existing.ts'),
      [
        'export function oldHelper() {',
        '  try {',
        '    return 1',
        '  } catch {}',
        '}',
        'export function newlyAddedBad() {',
        '  try {',
        '    return JSON.parse("x")',
        '  } catch (err) {}',
        '}',
        '',
      ].join('\n'),
    )
    // 2. Add a new mapped file with an uncommented empty catch
    const newMapped = path.join(dir, 'packages/gateway/src/newMapped.ts')
    mkdirSync(path.dirname(newMapped), { recursive: true })
    writeFileSync(
      newMapped,
      [
        'export function run() {',
        '  try {',
        '    return 1',
        '  } catch {',
        '  }',
        '}',
        '',
      ].join('\n'),
    )

    const res = checkIncrementalHygiene({ root: dir, baseRef: 'base-ref' })
    const catchViolations = res.violations.filter((v) => v.rule === 'INC-EMPTY-CATCH')
    expect(catchViolations).toHaveLength(2)
    expect(catchViolations.map((v) => v.file)).toEqual([
      'packages/commercial/src/connectors/existing.ts',
      'packages/gateway/src/newMapped.ts',
    ])
    // Line 4 (legacy empty catch) must NOT be flagged; line 9 (newly added) MUST be flagged!
    expect(catchViolations[0]?.line).toBe(9)
    expect(catchViolations[1]?.line).toBe(4)
  })

  it('allows explicitly commented empty catch blocks (/* ignore */, /* best-effort */, // intentional) and ignores test files', () => {
    const dir = makeTempGitRepo()
    const commentedFile = path.join(dir, 'packages/gateway/src/commentedCatch.ts')
    mkdirSync(path.dirname(commentedFile), { recursive: true })
    writeFileSync(
      commentedFile,
      [
        'export function safeCleanup() {',
        '  try {',
        '    return 1',
        '  } catch { /* ignore */ }',
        '  try {',
        '    return 2',
        '  } catch {',
        '    /* best-effort cleanup */',
        '  }',
        '  try {',
        '    return 3',
        '  } catch {',
        '    // intentionally ignored during shutdown',
        '  }',
        '  const fake = "try { x() } catch {}"',
        '  return fake',
        '}',
        '',
      ].join('\n'),
    )
    // Test file with empty catch and unmapped path must be ignored
    const testFile = path.join(dir, 'packages/commercial/src/new-feature/foo.test.ts')
    mkdirSync(path.dirname(testFile), { recursive: true })
    writeFileSync(testFile, 'try { throw 1 } catch {}\n', 'utf8')

    const res = checkIncrementalHygiene({ root: dir, baseRef: 'base-ref' })
    expect(res.violations).toEqual([])
  })

  it('parses unified diff added lines accurately and ignores strings containing catch {}', () => {
    const diff = [
      'diff --git a/packages/a/src/x.ts b/packages/a/src/x.ts',
      '--- a/packages/a/src/x.ts',
      '+++ b/packages/a/src/x.ts',
      '@@ -10,0 +11,3 @@',
      '+try {',
      '+  doWork()',
      '+} catch {}',
    ].join('\n')
    const map = parseAddedLinesByFile(diff)
    expect([...(map.get('packages/a/src/x.ts') ?? [])]).toEqual([11, 12, 13])

    const hits = findNewEmptyCatchesInSource(
      'packages/a/src/x.ts',
      'const msg = "catch {}"\ntry { a() } catch { /* */ }\n',
      new Set([1, 2]),
    )
    // Empty comment `/* */` has no rationale text -> still flagged; string literal on line 1 -> ignored
    expect(hits).toHaveLength(1)
    expect(hits[0]?.line).toBe(2)
  })

  it('resolveDefaultBaseRef prefers origin/feat/v5-aurora-rewrite then feat/v5-aurora-rewrite and skips self-comparison on clean trunk HEAD', () => {
    const dir = makeTempGitRepo()
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
    const baseSha = git('rev-parse', 'HEAD')

    // Single-commit clean trunk repo: feat/v5-aurora-rewrite === HEAD and no HEAD~1 -> falls back to HEAD
    expect(resolveDefaultBaseRef(dir)).toBe('HEAD')

    // Second commit on trunk with origin/feat/v5-aurora-rewrite === HEAD and clean worktree -> skips self-comparison -> HEAD~1
    writeFileSync(path.join(dir, 'packages/commercial/src/connectors/existing.ts'), 'export const v = 2\n', 'utf8')
    git('add', '-A')
    git('commit', '-qm', 'chore: second trunk commit')
    const secondSha = git('rev-parse', 'HEAD')
    git('update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', secondSha)
    expect(resolveDefaultBaseRef(dir)).toBe('HEAD~1')

    // Dirty worktree when HEAD === origin/feat/v5-aurora-rewrite -> keeps origin/feat/v5-aurora-rewrite
    writeFileSync(path.join(dir, 'packages/commercial/src/connectors/existing.ts'), 'export const v = 3\n', 'utf8')
    expect(resolveDefaultBaseRef(dir)).toBe('origin/feat/v5-aurora-rewrite')
    git('checkout', '--', 'packages/commercial/src/connectors/existing.ts')

    // Feature branch ahead of origin/feat/v5-aurora-rewrite -> selects origin/feat/v5-aurora-rewrite
    git('update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', baseSha)
    expect(resolveDefaultBaseRef(dir)).toBe('origin/feat/v5-aurora-rewrite')

    // Feature branch ahead of local feat/v5-aurora-rewrite (without origin ref) -> selects feat/v5-aurora-rewrite
    git('update-ref', '-d', 'refs/remotes/origin/feat/v5-aurora-rewrite')
    git('checkout', '-qb', 'feat/work-branch')
    git('branch', '-f', 'feat/v5-aurora-rewrite', baseSha)
    expect(resolveDefaultBaseRef(dir)).toBe('feat/v5-aurora-rewrite')
  })

  it('INC-NEW-FILE-SIZE: blocks newly added production files > 800 lines in packages/ and apps/, allows <= 800 lines and legacy > 800 line edits', () => {
    const dir = makeTempGitRepo()
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' })

    // Seed a pre-existing 850-line legacy file before base-ref2
    const legacyLarge = path.join(dir, 'packages/gateway/src/legacyLarge.ts')
    mkdirSync(path.dirname(legacyLarge), { recursive: true })
    writeFileSync(
      legacyLarge,
      Array.from({ length: 850 }, (_, i) => `export const L${i} = ${i}`).join('\n') + '\n',
      'utf8',
    )
    git('add', '-A')
    git('commit', '-qm', 'chore: seed large legacy file')
    git('tag', 'base-size')

    // 1. Editing the pre-existing 850-line legacy file must NOT trigger INC-NEW-FILE-SIZE
    writeFileSync(
      legacyLarge,
      Array.from({ length: 851 }, (_, i) => `export const L${i} = ${i}`).join('\n') + '\n',
      'utf8',
    )

    // 2. Newly added 800-line file (exact boundary) -> allowed
    const ok800 = path.join(dir, 'packages/gateway/src/ok800.ts')
    writeFileSync(
      ok800,
      Array.from({ length: 800 }, (_, i) => `export const K${i} = ${i}`).join('\n') + '\n',
      'utf8',
    )

    // 3. Newly added 801-line file in packages/ and apps/ -> BOTH blocked
    const tooBigPkg = path.join(dir, 'packages/gateway/src/tooBig.ts')
    writeFileSync(
      tooBigPkg,
      Array.from({ length: 801 }, (_, i) => `export const B${i} = ${i}`).join('\n') + '\n',
      'utf8',
    )
    const tooBigApp = path.join(dir, 'apps/desktop/src/tooBig.mjs')
    mkdirSync(path.dirname(tooBigApp), { recursive: true })
    writeFileSync(
      tooBigApp,
      Array.from({ length: 805 }, (_, i) => `export const A${i} = ${i}`).join('\n') + '\n',
      'utf8',
    )

    // 4. Newly added 900-line test file -> ignored
    const bigTest = path.join(dir, 'packages/gateway/src/big.test.ts')
    writeFileSync(
      bigTest,
      Array.from({ length: 900 }, (_, i) => `const T${i} = ${i}`).join('\n') + '\n',
      'utf8',
    )

    const res = checkIncrementalHygiene({ root: dir, baseRef: 'base-size' })
    const sizeHits = res.violations.filter((v) => v.rule === 'INC-NEW-FILE-SIZE')
    expect(sizeHits.map((v) => v.file)).toEqual([
      'apps/desktop/src/tooBig.mjs',
      'packages/gateway/src/tooBig.ts',
    ])
  })

  it('INC-BILLING-SQL: blocks new raw billing DML outside billing-sql authority, allows billing module & untouched legacy lines', () => {
    const dir = makeTempGitRepo()
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' })

    const legacyNonBilling = path.join(dir, 'packages/commercial/src/connectors/legacySql.ts')
    mkdirSync(path.dirname(legacyNonBilling), { recursive: true })
    writeFileSync(
      legacyNonBilling,
      [
        'export const OLD_SQL = "INSERT INTO credit_ledger (user_id) VALUES ($1)"',
        'export const untouched = 1',
        '',
      ].join('\n'),
      'utf8',
    )
    git('add', '-A')
    git('commit', '-qm', 'chore: seed legacy billing sql')
    git('tag', 'base-sql')

    // 1. Modify unrelated line in legacyNonBilling -> must NOT penalize untouched OLD_SQL
    writeFileSync(
      legacyNonBilling,
      [
        'export const OLD_SQL = "INSERT INTO credit_ledger (user_id) VALUES ($1)"',
        'export const untouched = 2',
        '// UPDATE users SET credits = 0 (comment only)',
        '',
      ].join('\n'),
      'utf8',
    )

    // 2. Add new billing DML in non-billing module -> blocked
    const badNonBilling = path.join(dir, 'packages/commercial/src/connectors/badWrite.ts')
    writeFileSync(
      badNonBilling,
      [
        'export function cheat(uid: string) {',
        '  return `UPDATE users SET credits = 999 WHERE id = ${uid}`',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )

    // 3. Add billing DML inside authorized `billing` module -> allowed
    const okBilling = path.join(dir, 'packages/commercial/src/billing/ledgerWrite.ts')
    mkdirSync(path.dirname(okBilling), { recursive: true })
    writeFileSync(
      okBilling,
      'export const SQL = "INSERT INTO credit_ledger (user_id, delta) VALUES ($1, $2)"\n',
      'utf8',
    )

    const res = checkIncrementalHygiene({ root: dir, baseRef: 'base-sql' })
    const sqlHits = res.violations.filter((v) => v.rule === 'INC-BILLING-SQL')
    expect(sqlHits).toHaveLength(1)
    expect(sqlHits[0]?.file).toBe('packages/commercial/src/connectors/badWrite.ts')
    expect(sqlHits[0]?.line).toBe(2)
  })

  it('INC-FILE-CYCLE: blocks newly introduced static and dynamic value-import cycles, allows import type cycles', () => {
    const dir = makeTempGitRepo()
    const aPath = path.join(dir, 'packages/gateway/src/cycleA.ts')
    const bPath = path.join(dir, 'packages/gateway/src/cycleB.ts')
    mkdirSync(path.dirname(aPath), { recursive: true })
    // Dynamic import cycle (like coreMemorySemantic <-> coreMemoryLocalSemantic)
    writeFileSync(
      aPath,
      'export async function loadB() { return import("./cycleB.js") }\nexport const A = 1\n',
      'utf8',
    )
    writeFileSync(bPath, 'import { A } from "./cycleA.js"\nexport const B = A + 1\n', 'utf8')

    // Pure `import type` cycle -> allowed
    const taPath = path.join(dir, 'packages/gateway/src/typeOnlyA.ts')
    const tbPath = path.join(dir, 'packages/gateway/src/typeOnlyB.ts')
    writeFileSync(taPath, 'import type { TB } from "./typeOnlyB.js"\nexport interface TA { b?: TB }\n', 'utf8')
    writeFileSync(tbPath, 'import type { TA } from "./typeOnlyA.js"\nexport interface TB { a?: TA }\n', 'utf8')

    const res = checkIncrementalHygiene({ root: dir, baseRef: 'base-ref' })
    const cycleHits = res.violations.filter((v) => v.rule === 'INC-FILE-CYCLE')
    expect(cycleHits).toHaveLength(1)
    expect(cycleHits[0]?.detail).toContain('packages/gateway/src/cycleA.ts')
    expect(cycleHits[0]?.detail).toContain('packages/gateway/src/cycleB.ts')
  })

  it('INC-INTRAMODULE-BOUNDARY: blocks lower-rank subdomain importing higher-rank subdomain, allows downward & import type', () => {
    const dir = makeTempGitRepo()
    const liveFile = path.join(dir, 'packages/commercial/src/db/liveFrameWriter.ts')
    const coreBad = path.join(dir, 'packages/commercial/src/db/coreBad.ts')
    const coreTypeOk = path.join(dir, 'packages/commercial/src/db/coreTypeOk.ts')
    mkdirSync(path.dirname(liveFile), { recursive: true })

    // rank 1 (`db-live-tape`) importing rank 0 (`db-core`) -> allowed
    writeFileSync(
      liveFile,
      'import { coreVal } from "./coreTypeOk.js"\nexport type LiveOpt = { x: number }\nexport const liveVal = coreVal + 1\n',
      'utf8',
    )
    // rank 0 (`db-core`) importing rank 1 (`db-live-tape`) via `import type` -> allowed
    writeFileSync(
      coreTypeOk,
      'import type { LiveOpt } from "./liveFrameWriter.js"\nexport const coreVal = 1\nexport type Wrap = LiveOpt\n',
      'utf8',
    )
    // rank 0 (`db-core`) value-importing rank 1 (`db-live-tape`) -> blocked!
    writeFileSync(
      coreBad,
      'import { liveVal } from "./liveFrameWriter.js"\nexport const broken = liveVal\n',
      'utf8',
    )

    const res = checkIncrementalHygiene({ root: dir, baseRef: 'base-ref' })
    const boundaryHits = res.violations.filter((v) => v.rule === 'INC-INTRAMODULE-BOUNDARY')
    expect(boundaryHits).toHaveLength(1)
    expect(boundaryHits[0]?.file).toBe('packages/commercial/src/db/coreBad.ts')
    expect(boundaryHits[0]?.detail).toContain('platform-pg:db-core->db-live-tape')
  })

  it('covers apps/*/src/**/*.{ts,tsx,mts,mjs} for INC-UNMAPPED-MODULE and INC-EMPTY-CATCH', () => {
    const dir = makeTempGitRepo()

    // 1. Mapped app file with clean code -> allowed
    const mappedOk = path.join(dir, 'apps/desktop/src/clean.mjs')
    mkdirSync(path.dirname(mappedOk), { recursive: true })
    writeFileSync(mappedOk, 'export const ok = true\n', 'utf8')

    // 2. Mapped app file with empty catch -> INC-EMPTY-CATCH
    const mappedCatch = path.join(dir, 'apps/desktop/src/badCatch.mjs')
    writeFileSync(mappedCatch, 'export function run() { try { return 1 } catch {} }\n', 'utf8')

    // 3. Unmapped app file -> INC-UNMAPPED-MODULE
    const unmappedApp = path.join(dir, 'apps/unknown-client/src/entry.ts')
    mkdirSync(path.dirname(unmappedApp), { recursive: true })
    writeFileSync(unmappedApp, 'export const hi = 1\n', 'utf8')

    const res = checkIncrementalHygiene({ root: dir, baseRef: 'base-ref' })
    expect(res.violations.filter((v) => v.rule === 'INC-UNMAPPED-MODULE').map((v) => v.file)).toEqual([
      'apps/unknown-client/src/entry.ts',
    ])
    expect(res.violations.filter((v) => v.rule === 'INC-EMPTY-CATCH').map((v) => v.file)).toEqual([
      'apps/desktop/src/badCatch.mjs',
    ])
  })
})
