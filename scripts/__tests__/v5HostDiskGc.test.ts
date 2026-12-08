import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const gcScript = path.join(root, 'scripts/v5-host-disk-gc.sh')

function makeSandbox() {
  const base = mkdtempSync(path.join(tmpdir(), 'v5-host-disk-gc-'))
  const optDir = path.join(base, 'opt')
  const varDir = path.join(base, 'var')
  const runDir = path.join(base, 'run')
  const etcDir = path.join(base, 'etc')
  const binDir = path.join(base, 'bin')
  mkdirSync(path.join(optDir, 'worktrees'), { recursive: true })
  mkdirSync(path.join(optDir, 'tmp'), { recursive: true })
  mkdirSync(path.join(optDir, 'openclaude-v5-selfhost'), { recursive: true })
  mkdirSync(path.join(optDir, 'openclaude-v5-aurora'), { recursive: true })
  mkdirSync(path.join(varDir, 'artifact-cache'), { recursive: true })
  mkdirSync(path.join(varDir, 'box-replay-messages'), { recursive: true })
  mkdirSync(path.join(varDir, 'host-log-policy-evidence'), { recursive: true })
  mkdirSync(runDir, { recursive: true })
  mkdirSync(etcDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })

  const stateFile = path.join(runDir, 'cutover-survivor.state')
  writeFileSync(stateFile, 'phase=committed\n')

  const envFile = path.join(etcDir, 'commercial-v5-selfhost.env')
  writeFileSync(
    envFile,
    `${[
      'OC_RUNTIME_IMAGE=openclaude/openclaude-runtime:v5-cli-cc2337',
      'OC_RUNTIME_IMAGE_ID=sha256:0ee2623f54a34dcc1fbc75443a665f20da3670d46f85102e3b637104bca04be3',
    ].join('\n')}\n`,
  )

  const histFile = path.join(etcDir, 'runtime-tuple-selfhost.history')
  writeFileSync(
    histFile,
    `${JSON.stringify({
      schemaVer: 3,
      image: 'openclaude/openclaude-runtime:v5-cli-cc2337',
      image_id: 'sha256:0ee2623f54a34dcc1fbc75443a665f20da3670d46f85102e3b637104bca04be3',
    })}\n`,
  )

  const registryFile = path.join(optDir, 'worktrees-registry.json')
  const activeWt = path.join(optDir, 'worktrees/active-wt')
  const retiredWt = path.join(optDir, 'worktrees/retired-wt')
  mkdirSync(activeWt, { recursive: true })
  mkdirSync(retiredWt, { recursive: true })
  writeFileSync(
    registryFile,
    JSON.stringify({
      worktrees: {
        [activeWt]: { status: 'active' },
        [retiredWt]: { status: 'retired' },
      },
    }),
  )

  // Set mtime > 20 days ago on retiredWt, stale cache, and stale tmp
  const oldTime = new Date(Date.now() - 20 * 86400 * 1000)
  utimesSync(activeWt, oldTime, oldTime)
  utimesSync(retiredWt, oldTime, oldTime)

  const staleCache = path.join(varDir, 'artifact-cache/old-cache.bin')
  writeFileSync(staleCache, 'x'.repeat(4096))
  utimesSync(staleCache, oldTime, oldTime)

  const leaseDb = path.join(varDir, 'lease.db')
  writeFileSync(leaseDb, 'lease')
  utimesSync(leaseDb, oldTime, oldTime)

  const staleTmp = path.join(optDir, 'tmp/old.log')
  writeFileSync(staleTmp, 'old-log')
  utimesSync(staleTmp, oldTime, oldTime)

  const dockerLog = path.join(base, 'docker.log')
  const mockDocker = path.join(binDir, 'docker')
  writeFileSync(
    mockDocker,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${dockerLog}"
case "\${1:-}" in
  ps)
    echo "abc123def456"
    ;;
  inspect)
    printf 'sha256:0ee2623f54a34dcc1fbc75443a665f20da3670d46f85102e3b637104bca04be3\topenclaude/openclaude-runtime:v5-cli-cc2337\n'
    ;;
  images)
    printf 'sha256:0ee2623f54a34dcc1fbc75443a665f20da3670d46f85102e3b637104bca04be3\topenclaude/openclaude-runtime:v5-cli-cc2337\t2026-12-07 07:34:46 +0000 UTC\t18.6GB\n'
    printf 'sha256:57aa2645832f0000000000000000000000000000000000000000000000000000\topenclaude/openclaude-runtime:v5-cli-cc2332\t2026-11-26 09:20:13 +0000 UTC\t14.9GB\n'
    ;;
  rmi|builder)
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`,
  )
  chmodSync(mockDocker, 0o755)

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OC_DISK_GC_DOCKER_BIN: mockDocker,
    OC_DISK_GC_STATE_FILE: stateFile,
    OC_DISK_GC_DEPLOY_LOCK: path.join(runDir, 'deploy.lock'),
    OC_DISK_GC_ENV_FILE: envFile,
    OC_DISK_GC_HISTORY_FILE: histFile,
    OC_DISK_GC_OPT_DIR: optDir,
    OC_DISK_GC_VAR_DIR: varDir,
    OC_DISK_GC_REGISTRY_FILE: registryFile,
    OC_DISK_GC_SKIP_PROCESS_CHECK: '1',
    OC_DISK_GC_NOW_EPOCH: String(Math.floor(Date.UTC(2026, 11, 8, 13, 30, 0) / 1000)),
  }

  return {
    base,
    optDir,
    varDir,
    stateFile,
    envFile,
    activeWt,
    retiredWt,
    staleCache,
    leaseDb,
    staleTmp,
    dockerLog,
    env,
  }
}

describe('v5-host-disk-gc.sh', () => {
  test('passes bash -n syntax check', () => {
    execFileSync('bash', ['-n', gcScript])
  })

  test('exits 75 (SAFE_SKIP) with zero deletions when cutover-survivor.state is not committed', () => {
    const sb = makeSandbox()
    writeFileSync(sb.stateFile, 'phase=verifying\n')
    const res = spawnSync('bash', [gcScript, '--apply'], { encoding: 'utf8', env: sb.env })
    assert.equal(res.status, 75)
    assert.match(res.stderr, /SAFE-SKIP/)
    assert.equal(existsSync(sb.retiredWt), true)
    assert.equal(existsSync(sb.staleCache), true)
    assert.equal(existsSync(sb.dockerLog), false)
  })

  test('exits 75 (SAFE_SKIP) when OC_RUNTIME_IMAGE_ID cannot be resolved', () => {
    const sb = makeSandbox()
    writeFileSync(sb.envFile, 'COMMERCIAL_ENABLED=1\n')
    const res = spawnSync('bash', [gcScript, '--apply'], { encoding: 'utf8', env: sb.env })
    assert.equal(res.status, 75)
    assert.equal(existsSync(sb.retiredWt), true)
    assert.equal(existsSync(sb.staleCache), true)
  })

  test('dry-run identifies old image and stale dirs while leaving everything intact', () => {
    const sb = makeSandbox()
    const res = spawnSync('bash', [gcScript, '--dry-run'], { encoding: 'utf8', env: sb.env })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /\[PROTECTED\] image=0ee2623f54a3/)
    assert.match(res.stdout, /\[CANDIDATE\] image=57aa2645832f/)
    assert.match(
      res.stdout,
      /summary mode=dry-run protected_images=1 delete_images=1 delete_var_entries=1 delete_orphan_entries=2/,
    )
    assert.equal(existsSync(sb.retiredWt), true)
    assert.equal(existsSync(sb.staleCache), true)
    assert.equal(existsSync(sb.staleTmp), true)
  })

  test('apply deletes only non-protected stale targets and preserves active worktree & lease.db', () => {
    const sb = makeSandbox()
    const res = spawnSync('bash', [gcScript, '--apply'], { encoding: 'utf8', env: sb.env })
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /summary mode=apply protected_images=1 delete_images=1/)
    assert.equal(existsSync(sb.activeWt), true)
    assert.equal(existsSync(sb.leaseDb), true)
    assert.equal(existsSync(sb.retiredWt), false)
    assert.equal(existsSync(sb.staleCache), false)
    assert.equal(existsSync(sb.staleTmp), false)
  })
})
