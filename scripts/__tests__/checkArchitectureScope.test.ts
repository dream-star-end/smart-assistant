// OCV5-1624: mapping a file is not equivalent to analysing it or running a business test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { architectureScope } from '../check-architecture-scope.ts'
import { checkIncrementalHygiene } from '../check-incremental-hygiene.ts'
import { isProductionSourceFile } from '../lib/incrementalHygieneArch.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'arch-scope-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (file: string, body: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), body)
  }
  const modules = {
    service: { layer: 'L3', match: ['packages/service/src/**'] },
    desktop: { layer: 'F5', match: ['apps/desk/src/**'] },
    phone: { layer: 'F5', match: ['apps/phone/entry/src/**'] },
    empty: { layer: 'F5', match: ['apps/missing/src/**'] },
  }
  put('arch/modules.json', JSON.stringify({ schema: 1, modules }))
  put('apps/desk/package.json', '{"name":"@example/desk"}')
  put('packages/service/src/start.ts', 'export const start = 1')
  return { root, put }
}

test('JS/CJS/MJS all enter incremental hygiene; exclusions and independent native languages stay explicit', () => {
  for (const ext of ['js', 'mjs', 'cjs']) {
    assert.equal(isProductionSourceFile(`apps/desktop/src/a.${ext}`), true, ext)
    assert.equal(isProductionSourceFile(`packages/service/src/a.${ext}`), true)
    assert.equal(isProductionSourceFile(`apps/desktop/src/a.test.${ext}`), false)
    assert.equal(isProductionSourceFile(`apps/desktop/src/vendor/a.${ext}`), false)
  }
  assert.equal(isProductionSourceFile('apps/phone/entry/src/app.ets'), false)
  assert.equal(isProductionSourceFile('apps/android/src/Main.java'), false)
})

test('a real JS → CJS → JS cycle is visible in the incremental checker', (t) => {
  const { root, put } = fixture(t)
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'baseline')
  put('apps/desk/src/entry.js', 'import "./preload.cjs"')
  put('apps/desk/src/preload.cjs', 'require("./entry.js")')
  git('add', '-A')
  const result = checkIncrementalHygiene({ root, baseRef: 'HEAD' })
  assert.ok(
    result.violations.some((v) => v.rule === 'INC-FILE-CYCLE'),
    JSON.stringify(result),
  )
})

const script = fileURLToPath(new URL('../check-architecture-scope.ts', import.meta.url))
function run(root: string) {
  const file = path.join(root, 'report.json')
  execFileSync(process.execPath, ['--import', 'tsx', script, '--root', root, '--json', file])
  return JSON.parse(readFileSync(file, 'utf8'))
}

test('scope CLI accounts for real dependencies, native metadata, exceptions and modules without input', (t) => {
  const { root, put } = fixture(t)
  put('apps/desk/src/entry.mjs', 'import "./preload.cjs"; import(name)')
  put('apps/desk/src/preload.cjs', 'require("./overlay.js")')
  put('apps/desk/src/overlay.js', 'import "./missing.js"')
  put('apps/desk/src/vendor/v.mjs', 'module.exports = 1')
  put('apps/desk/src/spec.test.mjs', 'import "./excluded"')
  put('apps/phone/entry/src/ctrl.ets', 'class State {}')
  put('packages/commercial/node-agent/run.go', 'package main')
  put('packages/commercial/node-agent/run_test.go', 'package main')
  put('scripts/agent-remote/drivers/agent.py', 'raise Exception("must not execute")')
  put('packages/commercial/agent-sandbox/platform-runtime/bin/tool.py', 'print(1)')
  const r = run(root)
  assert.equal(r.businessValidation, 'unverified')
  assert.deepEqual(r.zeroInput, ['empty'])
  assert.deepEqual(r.zeroBaselineInput, ['desktop', 'empty', 'phone'])
  assert.deepEqual(r.totals, {
    candidates: 9,
    baselineEligible: 1,
    incrementalEligible: 4,
    parsedAdditional: 3,
    specialistPending: 4,
    excludedVendor: 1,
    unknown: 0,
    unmapped: 0,
  })
  assert.equal(r.modules.desktop.candidates, 4)
  assert.equal(r.modules.phone.specialistPending, 1)
  assert.equal(r.surfaces['go.node-agent'].specialistPending, 1)
  assert.equal(r.surfaces['python.runtime'].specialistPending, 1)
  assert.equal(r.surfaces['python.drivers'].specialistPending, 1)
  const byPath = new Map(r.files.map((f: { file: string }) => [f.file, f]))
  assert.deepEqual(byPath.get('apps/desk/src/entry.mjs'), {
    file: 'apps/desk/src/entry.mjs',
    surface: 'apps/desk',
    moduleId: 'desktop',
    incrementalEligible: true,
    level: 'value-imports',
    dynamic: 1,
    internal: [{ spec: './preload.cjs', line: 1, targets: ['apps/desk/src/preload.cjs'] }],
  })
  const desktop = r.files.filter((f: { level: string }) => f.level === 'value-imports')
  assert.equal(desktop.length, 3)
  assert.deepEqual(desktop[1].internal, [{ spec: './missing.js', line: 1, targets: [] }])
  assert.deepEqual(desktop[2].internal[0].targets, ['apps/desk/src/overlay.js'])
})

test('a broken JS file, missing module and unsupported language are never credited as parsed', (t) => {
  const { root, put } = fixture(t)
  put('apps/desk/src/bad.cjs', 'const = 4')
  put('apps/unknown/src/main.novel-extension', 'unknown source')
  const report = architectureScope(root)
  assert.equal(report.totals.parsedAdditional, 0)
  assert.equal(report.totals.unknown, 2)
  assert.equal(report.totals.unmapped, 1)
  assert.deepEqual(
    report.files
      .filter((f) => f.level === 'unknown')
      .map((f) => ('reason' in f ? f.reason : undefined)),
    ['parse-error', 'unsupported-source'],
  )
})
