import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const deploySh = path.join(root, 'scripts/deploy-v5.sh')

test('deploy-v5.sh unpacks every git archive without group/other write bits (OCV5-951)', () => {
  const src = readFileSync(deploySh, 'utf8')
  const lines = src.split('\n')
  const archivePipeLines = lines
    .map((line, i) => ({ line, num: i + 1 }))
    .filter(({ line }) => /^\s*(?:if\s+!\s+)?git\b.*\barchive\b.*--format=tar/.test(line))

  assert.equal(archivePipeLines.length, 3, `expected 3 git archive --format=tar pipelines in deploy-v5.sh, found ${archivePipeLines.length}`)

  for (const { line, num } of archivePipeLines) {
    assert.match(line, /-c\s+tar\.umask=0022\b/, `line ${num} must pass -c tar.umask=0022 to git archive`)
    const windowText = lines.slice(num - 1, num + 5).join('\n')
    assert.match(
      windowText,
      /umask\s+022\s+&&\s+tar\s+--no-same-permissions\s+--no-same-owner\s+-x\b/,
      `lines ${num}-${num + 5} must extract with umask 022 && tar --no-same-permissions --no-same-owner -x`,
    )
  }
})

test('git -c tar.umask=0022 archive + umask 022 tar strips go+w while preserving +x and passes load_registry', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'oc-v5-archive-umask-'))
  try {
    const extract = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        'git -c tar.umask=0022 -C "$1" archive --format=tar HEAD scripts/agent-remote scripts/deploy-v5.sh | ( umask 022 && tar --no-same-permissions --no-same-owner -x -C "$2" )',
        '_',
        root,
        tmp,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(extract.status, 0, extract.stderr)

    const regPath = path.join(tmp, 'scripts/agent-remote/drivers/registry.json')
    const regMode = statSync(regPath).mode & 0o777
    assert.equal(regMode & 0o022, 0, `expected no group/other write bits on registry.json, got 0o${regMode.toString(8)}`)

    const deployPath = path.join(tmp, 'scripts/deploy-v5.sh')
    const deployMode = statSync(deployPath).mode & 0o777
    assert.equal(deployMode & 0o022, 0, `expected no group/other write bits on deploy-v5.sh, got 0o${deployMode.toString(8)}`)
    assert.equal(deployMode & 0o111, 0o111, `expected executable bits preserved on deploy-v5.sh, got 0o${deployMode.toString(8)}`)

    const py = spawnSync(
      'python3',
      ['-c', 'from core.contract import load_registry; reg = load_registry(); assert "codex" in reg'],
      {
        encoding: 'utf8',
        env: { ...process.env, PYTHONPATH: path.join(tmp, 'scripts/agent-remote') },
      },
    )
    assert.equal(py.status, 0, `load_registry() failed: ${py.stderr}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
