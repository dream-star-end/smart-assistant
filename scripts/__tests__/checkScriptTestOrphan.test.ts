import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'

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
  return {
    write,
    run(extra: Record<string, string> = {}) {
      write(
        'scripts/script-test-orphan-allowlist.json',
        JSON.stringify({ 'old.test.sh': 'legacy shell', ...extra }),
      )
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
