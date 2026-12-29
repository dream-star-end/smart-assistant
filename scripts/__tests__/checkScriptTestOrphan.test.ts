import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkScriptTests } from '../check-script-test-orphan.js'

const checker = fileURLToPath(new URL('../check-script-test-orphan.ts', import.meta.url))

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'script-orphan-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  function write(file: string, data = '') {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), data)
  }
  for (const file of [
    'ops.test.ts',
    'cli.node-test.mjs',
    'nested/ci.test.py',
    'gate.test.ts',
    'old.test.sh',
    'helper.ts',
  ]) {
    write(`scripts/__tests__/${file}`)
  }
  write(
    'package.json',
    JSON.stringify({
      scripts: {
        'test:v5:ops':
          'npx tsx --test scripts/__tests__/ops.test.ts && node --test ./scripts/__tests__/cli.node-test.mjs',
        lint: 'tsc --noEmit scripts/__tests__/new.test.mjs',
      },
    }),
  )
  write(
    '.github/workflows/ci.yml',
    [
      'on: { push: { paths: [scripts/__tests__/new.test.mjs] } }',
      'jobs:',
      '  tests:',
      '    steps:',
      '      - run: |',
      '          # node --test scripts/__tests__/new.test.mjs',
      '          python3 scripts/__tests__/nested/ci.test.py',
    ].join('\n'),
  )
  write(
    'scripts/run-governance-fast.ts',
    "const RAW_CORE_GATES = [\n  ['gate', 'scripts/__tests__/gate.test.ts'],\n]",
  )
  function setEntries(extra: Record<string, string> = {}) {
    write(
      'scripts/script-test-orphan-allowlist.json',
      JSON.stringify({ 'old.test.sh': 'legacy shell', ...extra }),
    )
  }
  return {
    write,
    check(extra?: Record<string, string>) {
      setEntries(extra)
      return checkScriptTests(cwd)
    },
    run(extra?: Record<string, string>) {
      setEntries(extra)
      return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), checker], {
        cwd,
        encoding: 'utf8',
      })
    },
  }
}

test('accepts package scripts, workflow run steps, fast gates and explicitly grandfathered tests', (t) => {
  const result = fixture(t).run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /PASS.*total=5.*wired=4.*allowlisted=1/)
})

test('rejects new orphans even when mentioned by a typecheck, path filter or comment', (t) => {
  const repo = fixture(t)
  repo.write('scripts/__tests__/new.test.mjs')
  repo.write('scripts/__tests__/nested/ops.test.ts')
  const result = repo.run()
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /new\.test\.mjs/)
  assert.match(result.stderr, /nested\/ops\.test\.ts/)
  assert.match(result.stderr, /test:v5:ops/)
})

test('requires removal of both deleted and newly wired allowlist entries', (t) => {
  const result = fixture(t).run({ 'gone.test.sh': 'legacy shell', 'ops.test.ts': 'legacy ops' })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /deleted.*gone\.test\.sh/)
  assert.match(result.stderr, /wired.*ops\.test\.ts/)
})

const wrapperImports = `
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const base = path.dirname(fileURLToPath(import.meta.url))
`

const launcher = `
function checkChild(interpreter: string, filename: string) {
  const result = spawnSync(interpreter, [path.join(base, filename)], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
`

test('traces a checked direct spawn and named helper from an ops runner without executing either', (t) => {
  const repo = fixture(t)
  repo.write(
    'package.json',
    JSON.stringify({
      scripts: {
        'test:v5:ops':
          'node --import tsx .github/scripts/ops-unit.mjs --test scripts/__tests__/ops.test.ts && node --test scripts/__tests__/cli.node-test.mjs',
      },
    }),
  )
  repo.write('scripts/__tests__/alpha.test.py', 'raise RuntimeError("do not run")')
  repo.write('scripts/__tests__/beta.test.sh', 'exit 1')
  repo.write('scripts/__tests__/gamma.test.py')
  repo.write(
    'scripts/__tests__/ops.test.ts',
    `${wrapperImports}${launcher}
test('direct', () => {
  const p = spawnSync('python3', [path.join(base, 'alpha.test.py')])
  assert.equal(p.status, 0)
})
test('helper', () => {
  const out = checkChild('bash', 'beta.test.sh')
  assert.match(out, /PASS/)
})
test('inline', () => {
  assert.match(checkChild('python3', 'gamma.test.py'), /OK/)
})
`,
  )
  assert.deepEqual(repo.check(), { total: 8, wired: 7, allowlisted: 1, errors: [] })
  const stale = repo.check({ 'beta.test.sh': 'previously exempt' })
  assert.equal(stale.errors.length, 1)
  assert.match(stale.errors[0], /already wired: .*beta\.test\.sh/)
})

test('rejects indirect-looking mentions in skipped, conditional, inert and unverified wrappers', (t) => {
  const repo = fixture(t)
  const leaves = [
    'comment',
    'skip',
    'option',
    'notitle',
    'branch',
    'inert',
    'wrong',
    'dynamic',
    'unchecked',
    'unwired',
    'after',
  ]
  for (const name of leaves) repo.write(`scripts/__tests__/${name}.test.py`)
  repo.write(
    'scripts/__tests__/ops.test.ts',
    `${wrapperImports}${launcher}
// test('comment', () => { const r = checkChild('python3', 'comment.test.py') })
test.skip('skip', () => { const r = checkChild('python3', 'skip.test.py') })
test('option', { skip: true }, () => { const r = checkChild('python3', 'option.test.py') })
test({ skip: true }, () => { const r = checkChild('python3', 'notitle.test.py') })
test('branch', () => { if (false) checkChild('python3', 'branch.test.py') })
test('inert', () => { const s = "checkChild('python3', 'inert.test.py')" })
test('wrong', () => { const r = checkChild('echo', 'wrong.test.py') })
test('dynamic', () => { const r = checkChild('python3', flag ? 'dynamic.test.py' : 'not.py') })
test('unchecked', () => { const p = spawnSync('python3', [path.join(base, 'unchecked.test.py')]) })
test('after', () => { return; const r = checkChild('python3', 'after.test.py') })
`,
  )
  repo.write(
    'scripts/__tests__/loose.test.ts',
    `${wrapperImports}${launcher}
test('never passed to a runner', () => { const r = checkChild('python3', 'unwired.test.py') })
`,
  )
  const result = repo.check({ 'loose.test.ts': 'other lane' })
  assert.deepEqual(
    result.errors,
    leaves.sort().map((name) => `orphan: wire scripts/__tests__/${name}.test.py into test:v5:ops`),
  )
})
