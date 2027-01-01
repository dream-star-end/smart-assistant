/**
 * Tests for `.github/scripts/commercial-unit-gate.sh` optional `COMMERCIAL_UNIT_SHARD=k/N`
 * sharding contract:
 *  - Union of shards 1/4..4/4 equals 100% of `package.json` `test:commercial:unit` files
 *  - Pairwise shard intersection is strictly empty (zero overlap)
 *  - Shards are non-empty and load-balanced (max - min <= 1)
 *  - Invalid or empty `COMMERCIAL_UNIT_SHARD` values fail closed (non-zero exit)
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const GATE_SCRIPT = join(REPO_ROOT, '.github/scripts/commercial-unit-gate.sh')
const PACKAGE_JSON = join(REPO_ROOT, 'package.json')

function listShard(shard?: string) {
  const { COMMERCIAL_UNIT_SHARD: _drop, ...baseEnv } = process.env
  const env: NodeJS.ProcessEnv =
    shard === undefined ? baseEnv : { ...baseEnv, COMMERCIAL_UNIT_SHARD: shard }
  return spawnSync('bash', [GATE_SCRIPT, '--list-shard'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

describe('commercial-unit-gate.sh COMMERCIAL_UNIT_SHARD sharding contract', () => {
  test('package.json test:commercial:unit find rule matches gate script enumeration', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as {
      scripts?: Record<string, string>
    }
    const unitScript = pkg.scripts?.['test:commercial:unit'] ?? ''
    assert.match(
      unitScript,
      /find packages\/commercial\/src -type f -name "\*\.test\.ts" ! -name "\*\.integ\.test\.ts"/,
      'package.json test:commercial:unit find expression must match commercial-unit-gate.sh',
    )

    const expected = parseLines(
      execFileSync(
        'bash',
        [
          '-lc',
          'find packages/commercial/src -type f -name "*.test.ts" ! -name "*.integ.test.ts" | LC_ALL=C sort',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      ),
    )
    assert.ok(expected.length > 0, 'must discover commercial unit test files')

    const fullRes = listShard(undefined)
    assert.equal(fullRes.status, 0, fullRes.stderr)
    const actualFull = parseLines(fullRes.stdout)
    assert.deepEqual(actualFull, expected)
  })

  test('4 shards (1/4..4/4) partition the full test suite with 100% coverage and zero overlap', () => {
    const fullRes = listShard(undefined)
    assert.equal(fullRes.status, 0, fullRes.stderr)
    const fullFiles = parseLines(fullRes.stdout)
    assert.ok(fullFiles.length >= 4, `expected at least 4 files, got ${fullFiles.length}`)

    const shards: string[][] = []
    for (let k = 1; k <= 4; k++) {
      const r = listShard(`${k}/4`)
      assert.equal(r.status, 0, `shard ${k}/4 failed: ${r.stderr}`)
      const files = parseLines(r.stdout)
      assert.ok(files.length > 0, `shard ${k}/4 must be non-empty`)
      shards.push(files)
    }

    // Load balance: round-robin modulo implies max - min <= 1
    const counts = shards.map((s) => s.length)
    assert.ok(
      Math.max(...counts) - Math.min(...counts) <= 1,
      `shards should be balanced, got counts=${counts.join(',')}`,
    )

    // Pairwise zero intersection
    const seen = new Map<string, number>()
    for (let idx = 0; idx < shards.length; idx++) {
      for (const f of shards[idx]!) {
        assert.equal(
          seen.has(f),
          false,
          `file ${f} duplicated across shard ${seen.get(f)! + 1}/4 and ${idx + 1}/4`,
        )
        seen.set(f, idx)
      }
    }

    // Exact union equality with full file list (LC_ALL=C byte order)
    const unionSorted = [...seen.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    assert.equal(unionSorted.length, fullFiles.length)
    assert.deepEqual(unionSorted, fullFiles)

    // Sanity check 1/1 equals full list
    const single = listShard('1/1')
    assert.equal(single.status, 0, single.stderr)
    assert.deepEqual(parseLines(single.stdout), fullFiles)
  })

  test('invalid or empty COMMERCIAL_UNIT_SHARD values fail closed', () => {
    const invalidSpecs = [
      '0/4',
      '5/4',
      '-1/4',
      '1/0',
      '1/-4',
      '01/4',
      '1/04',
      'abc',
      '1/',
      '/4',
      '1/4/2',
      ' 1/4',
      '1/4 ',
      '99999/99999', // valid syntax but selects 0 files -> fail-closed
    ]

    for (const spec of invalidSpecs) {
      const r = listShard(spec)
      assert.notEqual(
        r.status,
        0,
        `expected fail-closed non-zero exit for COMMERCIAL_UNIT_SHARD=${JSON.stringify(spec)}`,
      )
      assert.match(r.stderr, /::error::/, `expected ::error:: message for ${JSON.stringify(spec)}`)
    }
  })

  test('commercial-unit-gate.sh preserves unsharded path and invokes test-mutex + diff-known-failures for shards', () => {
    const src = readFileSync(GATE_SCRIPT, 'utf8')
    assert.match(src, /npm run test:commercial:unit > "\$tap_out" 2>&1 &/)
    assert.match(
      src,
      /bash scripts\/test-mutex\.sh commercial \\\s*\n\s*'npx tsx --import \.\/scripts\/lib\/test-blocking-stdio\.mjs --test --test-force-exit "\$@"' \\\s*\n\s*"\$\{shard_files\[@\]\}"/,
    )
    assert.match(
      src,
      /bash \.github\/scripts\/diff-known-failures\.sh "\$tap_out" "\$baseline" "\$status"/,
    )
  })
})

// Exercise the real gate + baseline diff, not a copy of their decision rules.
// Synthetic worker, no PG/Redis/ports shared with the commercial suite.
test('unit watchdog keeps file/process/resource evidence off TAP and preserves red exits', { timeout: 60_000 }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'unit-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const d of ['.github/scripts', 'scripts', 'packages/commercial/src']) {
    mkdirSync(join(dir, d), { recursive: true })
  }
  for (const file of ['commercial-unit-gate.sh', 'diff-known-failures.sh']) {
    const rel = join('.github/scripts', file)
    copyFileSync(join(REPO_ROOT, rel), join(dir, rel))
  }
  writeFileSync(join(dir, 'packages/commercial/src/probe.test.ts'), `
    const test = require('node:test')
    test('before', () => {})
    // Bound the fixture itself if a broken gate leaves a worker behind.
    test('probe', { timeout: 12_000 }, async () => {
      if (process.env.MODE === 'fail') require('node:assert/strict').fail('real failure')
      if (process.env.MODE !== 'hang') return
      setInterval(() => {}, 60000)
      require('node:fs').writeFileSync('ready', '')
      await new Promise(() => {})
    })
  `)
  writeFileSync(join(dir, 'scripts/test-mutex.sh'), `
    shift 2
    if [[ $MODE == hang ]]; then exec node --test --test-force-exit "$@"; fi
    node --test --test-force-exit "$@" > result
    rc=$?
    case "$MODE" in
      no-plan) sed '/^1\\.\\./d' result ;;
      no-summary) sed '/^# tests /d' result ;;
      crash) cat result; exit 17 ;;
      *) cat result ;;
    esac
    exit "$rc"
  `)
  // Only the fixture's sleep is virtual. Keep all 24 ten-tick idle samples.
  writeFileSync(join(dir, 'sleep'), `#!/bin/bash
    if [[ $1 == 1 && ! -e ready ]]; then exec /bin/sleep 0.05; fi
    if [[ $1 == 8 ]]; then
      for i in {1..100}; do
        grep -qs ' snapshot .*probe.test.ts .*Timeout:' reports/commercial-unit-reports.*/events && break
        /bin/sleep 0.05
      done
    fi
    exit 0
  `, { mode: 0o755 })

  for (const mode of ['pass', 'no-plan', 'no-summary', 'crash', 'fail', 'hang']) {
    const tap = join(dir, mode + '.tap')
    const r = spawnSync('bash', ['.github/scripts/commercial-unit-gate.sh'], {
      cwd: dir, encoding: 'utf8', timeout: 15_000,
      env: {
        PATH: dir + ':' + process.env.PATH, CI: 'true', MODE: mode, TAP_OUT: tap,
        COMMERCIAL_UNIT_SHARD: '1/1', COMMERCIAL_UNIT_REPORT_DIR: join(dir, 'reports'),
        KNOWN_FAILURES: join(REPO_ROOT, '.github/known-failures/commercial-unit.txt'),
      },
    })
    assert.equal(r.status, mode === 'pass' ? 0 : 1, mode + ': ' + (r.error ?? r.stderr))
    assert.doesNotMatch(readFileSync(tap, 'utf8'), /unit-diag|hang-watchdog|Writing Node.js report|resources=/)
    assert.doesNotMatch(r.stdout, /\[unit-diag\]/)
    assert.ok(r.stderr.split('\n').filter(line => line.startsWith('[unit-diag]')).length <= 94)
    if (mode === 'pass') {
      assert.doesNotMatch(r.stderr, /\[unit-diag\]/)
      continue
    }
    assert.match(r.stderr, /start pid=\d+ ppid=\d+ file=packages\/commercial\/src\/probe.test.ts/)
    if (mode !== 'hang') assert.match(r.stderr, /end pid=.*probe.test.ts code=\d+ .*resources=/)
    if (mode === 'no-plan') assert.match(r.stderr, /TAP 缺顶层 plan/)
    if (mode === 'no-summary') assert.match(r.stderr, /TAP 缺汇总行 .*# tests/)
    if (mode === 'crash') assert.match(r.stderr, /test runner exited 17/)
    if (mode === 'fail') assert.match(r.stderr, /NEW test failures/)
    if (mode === 'hang') {
      assert.match(r.stdout, /test runner exit: 124/)
      assert.match(r.stderr, /not grown for 240s/)
      assert.match(r.stderr, /PID\s+PPID.*WCHAN/)
      assert.match(r.stderr, /active pid=\d+ ppid=\d+ file=.*probe.test.ts/)
      assert.match(r.stderr, /snapshot pid=.*probe.test.ts .*resources=.*Timeout:/)
    }
  }
})
