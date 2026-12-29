import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'ocv5-s1-ops-ci-'))
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('P0-3B worktree lease, GC, systemd templates, and swap breaker', () => {
  test('systemd templates for worktree-gc, disk-gc, pressure-gc, and cold-backup point to immutable -live and allow exit 75', () => {
    const wtSvc = readFileSync(path.join(ROOT, 'deploy/v5-selfhost/openclaude-v5-worktree-gc.service'), 'utf8')
    const wtTimer = readFileSync(path.join(ROOT, 'deploy/v5-selfhost/openclaude-v5-worktree-gc.timer'), 'utf8')
    const diskSvc = readFileSync(path.join(ROOT, 'deploy/v5-selfhost/openclaude-v5-disk-gc.service'), 'utf8')
    const diskTimer = readFileSync(path.join(ROOT, 'deploy/v5-selfhost/openclaude-v5-disk-gc.timer'), 'utf8')
    const pressureSvc = readFileSync(path.join(ROOT, 'deploy/v5-selfhost/openclaude-v5-pressure-gc.service'), 'utf8')
    const coldBackupSvc = readFileSync(
      path.join(ROOT, 'deploy/v5-selfhost/openclaude-commercial-cold-files-backup.service'),
      'utf8',
    )
    const genColdSvc = readFileSync(path.join(ROOT, 'scripts/host/oc-v5-generated-cold.service'), 'utf8')

    assert.match(wtSvc, /openclaude-v5-selfhost-live\/scripts\/gc-merged-worktrees\.sh --apply --scheduled/)
    assert.doesNotMatch(wtSvc, /openclaude-v5-selfhost\/scripts\//)
    assert.match(wtSvc, /SuccessExitStatus=75/)
    assert.match(wtTimer, /OnCalendar=\*-\*-\* \*:15:00/)

    assert.match(diskSvc, /openclaude-v5-selfhost-live\/scripts\/v5-host-disk-gc\.sh --apply/)
    assert.doesNotMatch(diskSvc, /openclaude-v5-selfhost\/scripts\//)
    assert.match(diskSvc, /SuccessExitStatus=75/)
    assert.match(diskTimer, /OnCalendar=\*-\*-\* 03:45:00/)

    assert.match(pressureSvc, /openclaude-v5-selfhost-live\/scripts\/v5-host-disk-gc\.sh --apply/)
    assert.doesNotMatch(pressureSvc, /openclaude-v5-selfhost\/scripts\//)
    assert.match(pressureSvc, /SuccessExitStatus=75/)

    assert.match(coldBackupSvc, /SuccessExitStatus=75/)
    assert.match(genColdSvc, /SuccessExitStatus=75/)
  })

  test('gc-merged-worktrees.sh skips worktrees with active .oc-wt-lease.json and removes expired ones', () => {
    const ws = path.join(tmpDir, 'workspace')
    const mainRepo = path.join(ws, 'openclaude-v5-selfhost')
    mkdirSync(mainRepo, { recursive: true })
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    }
    execFileSync('git', ['init', '-b', 'feat/v5-aurora-rewrite'], { cwd: mainRepo, env: gitEnv })
    writeFileSync(path.join(mainRepo, 'README.md'), 'init\n')
    execFileSync('git', ['add', 'README.md'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, env: gitEnv })

    const activeWt = path.join(ws, 'wt-active-lease')
    const expiredWt = path.join(ws, 'wt-expired-lease')
    execFileSync('git', ['worktree', 'add', '-b', 'feat/active', activeWt, 'feat/v5-aurora-rewrite'], {
      cwd: mainRepo,
      env: gitEnv,
    })
    execFileSync('git', ['worktree', 'add', '-b', 'feat/expired', expiredWt, 'feat/v5-aurora-rewrite'], {
      cwd: mainRepo,
      env: gitEnv,
    })

    const futureIso = new Date(Date.now() + 3600_000).toISOString()
    const pastIso = new Date(Date.now() - 3600_000).toISOString()
    writeFileSync(path.join(activeWt, '.oc-wt-lease.json'), JSON.stringify({ expiresAt: futureIso }))
    writeFileSync(path.join(expiredWt, '.oc-wt-lease.json'), JSON.stringify({ expiresAt: pastIso }))

    const oldEpoch = Math.floor(Date.now() / 1000) - 48 * 3600
    for (const wt of [activeWt, expiredWt]) {
      utimesSync(wt, oldEpoch, oldEpoch)
      const gitDir = execFileSync('git', ['-C', wt, 'rev-parse', '--absolute-git-dir'], {
        encoding: 'utf8',
        env: gitEnv,
      }).trim()
      for (const f of ['HEAD', 'index', 'logs/HEAD']) {
        const p = path.join(gitDir, f)
        if (f === 'logs/HEAD') {
          writeFileSync(p, readFileSync(p, 'utf8').replace(/> \d+ ([+-]\d{4})/g, `> ${oldEpoch} $1`))
        }
        if (existsSync(p)) utimesSync(p, oldEpoch, oldEpoch)
      }
    }

    const r = spawnSync(
      'bash',
      [
        path.join(ROOT, 'scripts/gc-merged-worktrees.sh'),
        '--apply',
        '--repo',
        mainRepo,
        '--target-branch',
        'feat/v5-aurora-rewrite',
        '--min-age-hours',
        '24',
      ],
      { encoding: 'utf8', env: gitEnv, timeout: 5000 },
    )
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
    assert.match(r.stdout, /\[SKIP:leased\].*wt-active-lease/)
    assert.equal(existsSync(activeWt), true)
    assert.equal(existsSync(expiredWt), false)
  })

  test('oc-host-cmd-gate.sh swap breaker rejects heavy scope when swap >= OC_HOST_CMD_MAX_SWAP_PCT', () => {
    const meminfoPath = path.join(tmpDir, 'meminfo')
    const slotsDir = path.join(tmpDir, 'slots')
    mkdirSync(slotsDir, { recursive: true })
    writeFileSync(
      meminfoPath,
      `${[
        'MemTotal:        8000000 kB',
        'MemFree:          500000 kB',
        'MemAvailable:    4000000 kB',
        'SwapTotal:       4000000 kB',
        'SwapFree:         200000 kB',
      ].join('\n')}\n`,
    )

    const r = spawnSync('bash', [path.join(ROOT, 'scripts/host/oc-host-cmd-gate.sh')], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        OC_HOST_GATE_ACTIVE: '0',
        OC_HOST_SYSTEMD_RUN_BIN: 'none',
        SSH_ORIGINAL_COMMAND: 'npm run typecheck',
        OC_HOST_MEMINFO_FILE: meminfoPath,
        OC_HOST_GATE_SLOTS_DIR: slotsDir,
        OC_HOST_CMD_MAX_SWAP_PCT: '85',
        OC_HOST_CMD_SWAP_BREAKER_ENFORCE: '1',
      },
    })
    assert.equal(r.status, 75, `${r.stdout}\n${r.stderr}`)
    assert.match(r.stderr, /swap\/memory breaker/)
    assert.match(r.stderr, /SwapUsed: 95%/)
  })
})
