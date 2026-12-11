import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  compareAgainstBaseline,
  compareBaselineMonotonic,
  isVoidErrProductionFile,
  scanSourceForVoidErr,
} from '../check-void-err-ratchet.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const localTsx = path.join(root, 'node_modules/.bin/tsx')
const tsx = existsSync(localTsx) ? localTsx : 'tsx'

describe('void-err AST scanner (pure)', () => {
  test('production file filter includes packages/*/src TS/TSX and excludes tests, .d.ts, generated, agent-sandbox', () => {
    assert.equal(
      isVoidErrProductionFile('packages/commercial/src/db/sessions/pgSessionClaimAndMetaStore.ts'),
      true,
    )
    assert.equal(isVoidErrProductionFile('packages/web-react/src/App.tsx'), true)
    assert.equal(isVoidErrProductionFile('packages/channels/wechat/src/worker.ts'), true)

    assert.equal(isVoidErrProductionFile('packages/commercial/src/foo.test.ts'), false)
    assert.equal(isVoidErrProductionFile('packages/commercial/src/__tests__/foo.ts'), false)
    assert.equal(isVoidErrProductionFile('packages/protocol/src/types.d.ts'), false)
    assert.equal(isVoidErrProductionFile('packages/protocol/src/generated/client.ts'), false)
    assert.equal(
      isVoidErrProductionFile(
        'packages/commercial/agent-sandbox/platform-runtime/entrypoint/entrypoint.ts',
      ),
      false,
    )
    assert.equal(isVoidErrProductionFile('scripts/check-void-err-ratchet.ts'), false)
  })

  test('flags naked void err in catch and .catch() while respecting string literals', () => {
    const code = `
export async function demo(p: Promise<void>) {
  try { work() } catch (e) { void e }
  try { work() } catch (err) { void err; return []; }
  try { work() } catch (err) { void err; fallback = 0; }
  await p.catch((err) => void err)
  await p.catch((e) => { void e })
  const fake = "try { work() } catch (err) { void err }"
  const tmpl = \`p.catch((e) => void e) \${fake}\`
  return tmpl
}
`
    const { count, hits } = scanSourceForVoidErr('packages/kernel/src/demo.ts', code)
    assert.equal(count, 5)
    assert.equal(hits.filter((h) => h.kind === 'catch-void-err').length, 3)
    assert.equal(hits.filter((h) => h.kind === 'promise-catch-void-err').length, 2)
  })

  test('allows catch blocks with // best-effort: <reason>, structured logging, or throw; requires non-empty reason', () => {
    const code = `
export async function allowed(p: Promise<void>, log: { warn: (m: string) => void }) {
  try { work() } catch (err) {
    // best-effort: socket already closed
    void err
  }
  try { work() } catch (err) {
    void err /* best-effort: cleanup temp dir */
  }
  // best-effort: fire-and-forget cache delete
  void p.catch((err) => void err)
  try { work() } catch (err) {
    void err
    log.warn('non-fatal parse failure')
  }
  try { work() } catch (err) {
    void err
    console.error('failed')
  }
  try { work() } catch (err) {
    void err
    throw new Error('bad input')
  }
  try { work() } catch (err) {
    // best-effort:
    void err
  }
  try { work() } catch (err) {
    // silently ignore
    void err
  }
}
`
    const { count, hits } = scanSourceForVoidErr('packages/kernel/src/allowed.ts', code)
    // Only the last two (`// best-effort:` with empty reason and `// silently ignore` without best-effort:<reason>) fail.
    assert.equal(count, 2)
    assert.equal(hits.length, 2)
  })

  test('evaluates nested catch scopes independently', () => {
    const code = `
export function nested() {
  try {
    outer()
  } catch (err) {
    console.warn('outer failed')
    try {
      cleanup()
    } catch (closeErr) {
      void closeErr
    }
  }
}
`
    const { count, hits } = scanSourceForVoidErr('packages/kernel/src/nested.ts', code)
    assert.equal(count, 1)
    assert.equal(hits[0]?.param, 'closeErr')
  })

  test('compareAgainstBaseline & compareBaselineMonotonic catch per-file moves and baseline raises', () => {
    const base = {
      schemaVersion: 1 as const,
      generatedAt: '2026-12-11',
      total: 1,
      files: {
        'packages/kernel/src/a.ts': 1,
      },
    }
    assert.deepEqual(compareAgainstBaseline({}, base), [])

    // Moving 1 hit from a.ts to new file b.ts (total unchanged) must fail
    const moved = compareAgainstBaseline({ 'packages/kernel/src/b.ts': 1 }, base)
    assert.equal(moved.length, 1)
    assert.equal(moved[0]?.kind, 'new-file-void-err')
    assert.equal(moved[0]?.file, 'packages/kernel/src/b.ts')

    // Raising baseline fails monotonic check
    const raised = compareBaselineMonotonic(base, {
      ...base,
      total: 2,
      files: { 'packages/kernel/src/a.ts': 2 },
    })
    assert.ok(raised.length >= 1)
    assert.equal(raised[0]?.kind, 'baseline-raised')
  })
})

describe('void-err ratchet CLI integration against a temp git repo', () => {
  let repo: string

  const write = (rel: string, content: string) => {
    const abs = path.join(repo, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }

  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }

  const cli = (...args: string[]) => {
    const r = spawnSync(
      tsx,
      [path.join(root, 'scripts/check-void-err-ratchet.ts'), '--root', repo, ...args],
      { cwd: repo, encoding: 'utf8' },
    )
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` }
  }

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'void-err-ratchet-'))
    write(
      'packages/kernel/src/legacy.ts',
      `export function f() {\n  try { return JSON.parse('{}') } catch (err) { void err; return [] }\n}\n`,
    )
    write(
      'packages/kernel/src/clean.ts',
      `export function clean(v: string) {\n  return v + "catch (err) { void err }"\n}\n`,
    )
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 't@t')
    git('config', 'user.name', 't')
    git('add', '-A')
    git('commit', '-qm', 'init')
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  test('--write-baseline -> default enforce passes -> new void err fails with actionable hint -> best-effort/log passes -> raised baseline fails', () => {
    const w = cli('--write-baseline')
    assert.equal(w.status, 0, w.out)

    const baseline = JSON.parse(
      readFileSync(path.join(repo, 'arch/void-err-baseline.json'), 'utf8'),
    )
    assert.equal(baseline.total, 1)
    assert.equal(baseline.files['packages/kernel/src/legacy.ts'], 1)
    assert.equal(baseline.files['packages/kernel/src/clean.ts'], undefined)

    git('add', '-A')
    git('commit', '-qm', 'add baseline')
    git('tag', 'base')

    // Default invocation enforces and passes
    const ok = cli('--json')
    assert.equal(ok.status, 0, ok.out)
    assert.equal(JSON.parse(ok.stdout).ok, true)

    // Add a new file with naked void err -> fails with structured log / best-effort guidance
    write(
      'packages/kernel/src/newFile.ts',
      'export function g() { try { a() } catch (e) { void e } }\n',
    )
    const failNew = cli()
    assert.equal(failNew.status, 1, failNew.out)
    assert.match(failNew.out, /best-effort:\s*<reason>/)
    assert.match(failNew.out, /structured error logging/i)

    // Document with // best-effort: <reason> -> passes
    write(
      'packages/kernel/src/newFile.ts',
      'export function g() { try { a() } catch (e) {\n  // best-effort: optional cache warmup\n  void e\n} }\n',
    )
    assert.equal(cli().status, 0)

    // Replace legacy.ts naked void err with structured logging -> shrink passes
    write(
      'packages/kernel/src/legacy.ts',
      `export function f() {\n  try { return JSON.parse('{}') } catch (err) { console.warn('parse failed', err); return [] }\n}\n`,
    )
    assert.equal(cli().status, 0)

    // Attempt to raise baseline against --base -> fails
    const tampered = {
      ...baseline,
      total: 2,
      files: { 'packages/kernel/src/legacy.ts': 2 },
    }
    write('arch/void-err-baseline.json', JSON.stringify(tampered, null, 2))
    const failBase = cli('--base', 'base')
    assert.equal(failBase.status, 1, failBase.out)
    assert.match(failBase.out, /baseline-raised/)
  })
})
