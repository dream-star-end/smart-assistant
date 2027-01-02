import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const BIN_DIR = join(REPO_ROOT, 'packages/commercial/agent-sandbox/platform-runtime/bin')

const TSX_WRAPPERS = [
  'oc-cite.sh',
  'oc-connect.sh',
  'oc-figcheck.sh',
  'oc-ingest.sh',
  'oc-ocr.sh',
  'oc-lit.sh',
  'oc-litrag.sh',
  'oc-market.sh',
  'oc-memory.sh',
  'oc-plugin.sh',
  'oc-poster.sh',
  'oc-rank.sh',
  'oc-report.sh',
  'oc-review.sh',
  'oc-skill.sh',
  'oc-slides.sh',
  'oc-task.sh',
  'oc-web.sh',
] as const

describe('oc-* --help fast path', () => {
  test('tsx wrappers print usage on stdout in-process without starting tsx', () => {
    const present = new Set(readdirSync(BIN_DIR))
    for (const file of TSX_WRAPPERS) {
      assert.ok(present.has(file), `${file} missing`)
      const started = Date.now()
      const result = spawnSync('bash', [join(BIN_DIR, file), '--help'], {
        encoding: 'utf8',
        timeout: 2000,
        env: { ...process.env, PATH: '/usr/bin:/bin' },
      })
      const ms = Date.now() - started
      assert.equal(result.status, 0, `${file}: exit ${result.status}\n${result.stderr}`)
      assert.match(result.stdout, /usage:|Usage:/i, `${file}: usage on stdout`)
      assert.equal(result.stderr ?? '', '', `${file}: stderr must be empty`)
      assert.ok(ms < 500, `${file}: --help took ${ms}ms; tsx probably still started`)
      assert.doesNotMatch(readFileSync(join(BIN_DIR, file), 'utf8'), /npx tsx.*--help/)
    }
  })

  test('oc-web-context --help is a real usage line, not unknown-op JSON', () => {
    const result = spawnSync('python3', [join(BIN_DIR, 'oc-web-context.py'), '--help'], {
      encoding: 'utf8',
      timeout: 2000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /oc-web-context/)
    assert.doesNotMatch(result.stdout, /unknown op/)
  })

  test('oc-xlsx --help does not import openpyxl', () => {
    const result = spawnSync('python3', [join(BIN_DIR, 'oc-xlsx.py'), '--help'], {
      encoding: 'utf8',
      timeout: 2000,
      env: { ...process.env, PYTHONPATH: '/nonexistent-openpyxl-on-purpose' },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /oc-xlsx/)
  })

  test('oc-cite.sh --help/-h/help stays synced with ocCiteCli USAGE', () => {
    const cliSource = readFileSync(join(REPO_ROOT, 'packages/gateway/src/ocCiteCli.ts'), 'utf8')
    const usageMatch = /const USAGE = `([\s\S]*?)`;/.exec(cliSource)
    assert.ok(usageMatch, 'ocCiteCli.ts USAGE constant not found')
    const expectedStdout = `${usageMatch[1]}\n`

    for (const flag of ['--help', '-h', 'help']) {
      const result = spawnSync(join(BIN_DIR, 'oc-cite.sh'), [flag], {
        encoding: 'utf8',
        timeout: 2000,
        env: { ...process.env, PATH: '/usr/bin:/bin' },
      })
      assert.equal(result.status, 0, `oc-cite.sh ${flag}: exit ${result.status}\n${result.stderr}`)
      assert.equal(result.stderr ?? '', '', `oc-cite.sh ${flag}: stderr must be empty`)
      for (const token of [
        'oc-cite verify <id...>',
        'oc-cite format <id>',
        'oc-cite check --manifest <file>',
        'oc-cite fix --manifest <file> --docs <docId,...>',
        'doi:/arxiv:/openalex:/pmid:/ads:<bibcode>',
        'gb-t-7714-2015',
        'ieee',
        'nature',
        'apa',
        'bibtex',
        '--doc-id',
        '--span-id',
        '--evidence-grade',
      ]) {
        assert.ok(result.stdout.includes(token), `oc-cite.sh ${flag} missing ${token}`)
      }
      assert.equal(
        result.stdout,
        expectedStdout,
        `oc-cite.sh ${flag} drifted from ocCiteCli.ts USAGE`,
      )
    }
  })
})

test('oc-memory exposes only the mounted platform skill root to read commands, preserving overrides and snapshots', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oc-memory-wrapper-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mount = join(root, 'baseline')
  const snapshots = join(root, 'snapshots')
  const manuals = join(root, 'manuals')
  // Exercise the shipped shell up to its exec boundary. Replace absolute mounts,
  // never use a developer's real skills, project or node executable.
  const source = readFileSync(join(BIN_DIR, 'oc-memory.sh'), 'utf8')
  const cutoff = source.indexOf('\ncd /opt/openclaude\n')
  assert.ok(cutoff > 0)
  const script = source.slice(0, cutoff)
    .replaceAll('/run/oc/claude-config/skills', mount)
    .replaceAll('/run/oc/platform/appkit-skills', snapshots)
    .replaceAll('/run/oc/platform/skill-manuals', manuals)
    .replaceAll("'0:0:", `'${process.getuid!()}:${process.getgid!()}:`)
    .concat('\nprintf "%s" "$OPENCLAUDE_BASELINE_SKILLS_DIR"\n')
  function run(args: string[], override?: string) {
    const result = spawnSync('sh', ['-c', script, fileURLToPath(import.meta.url), ...args], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        ...(override === undefined ? {} : { OPENCLAUDE_BASELINE_SKILLS_DIR: override }),
      },
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  assert.equal(run(['skill-list']), '', 'legacy unmounted shell')
  mkdirSync(mount)
  assert.equal(run(['skill-list', '--source', 'platform']), mount)
  assert.equal(run(['skill-search', 'topic']), mount)
  assert.equal(run(['skill-view', 'browser']), mount)
  assert.equal(run(['core-search', 'topic']), '')
  assert.equal(run(['skill-list'], '/custom'), '/custom')
  const revision = 'a'.repeat(64)
  const snapshot = join(snapshots, revision)
  mkdirSync(join(snapshot, 'coding-suite'), { recursive: true })
  writeFileSync(join(snapshot, 'coding-suite', 'SKILL.md'), 'snapshot')
  symlinkSync(revision, join(snapshots, 'current'))
  assert.equal(run(['skill-view', 'coding-suite', '--subfile', 'README.md']), snapshot)
  assert.equal(run(['skill-view', 'coding-suite'], '/custom'), '/custom')
  assert.equal(run(['skill-search', 'coding-suite']), mount)
  assert.equal(run(['skill-list']), mount)
  // An old container keeps the same baseline. Only subsequent read commands
  // see a completed publication; even skill-list must not combine revisions.
  const current = join(manuals, 'current')
  const next = 'b'.repeat(64)
  const dir = join(manuals, next)
  mkdirSync(dir, { recursive: true })
  chmodSync(manuals, 0o755)
  symlinkSync(next, current)
  assert.equal(run(['skill-view', 'media-studio']), mount)
  const seal = join(dir, '.complete')
  writeFileSync(seal, revision + '\n')
  chmodSync(seal, 0o444)
  chmodSync(dir, 0o555)
  assert.equal(run(['skill-list']), mount, 'mismatched snapshot marker')
  chmodSync(seal, 0o644)
  writeFileSync(seal, next + '\n')
  assert.equal(run(['skill-list']), mount, 'unsealed marker')
  chmodSync(seal, 0o444)
  for (const args of [['skill-view', 'media-studio', '--subfile', 'references/cast.md'],
    ['skill-view', 'coding-suite'], ['skill-list'], ['skill-search', 'studio']]) {
    assert.equal(run(args), dir)
    assert.equal(run(args, mount), dir)
    assert.equal(run(args, '/custom'), '/custom')
    assert.equal(run(args, ''), '')
  }
  assert.equal(run(['archival-search', 'studio']), '')
  rmSync(current)
  symlinkSync(dir, current)
  assert.equal(run(['skill-list']), mount, 'absolute pointers must not override the mount')
  rmSync(current)
  symlinkSync(revision, current)
  symlinkSync(dir, join(manuals, revision))
  assert.equal(run(['skill-list']), mount, 'redirected snapshot')
  rmSync(current)
  assert.equal(run(['skill-view', 'coding-suite']), snapshot)
  chmodSync(dir, 0o755)
  rmdirSync(mount)
  symlinkSync(snapshots, mount)
  assert.equal(run(['skill-list']), '', 'a redirected directory is not the platform mount')
})
