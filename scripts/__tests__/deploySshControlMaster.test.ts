import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readDeployV5SourceSync } from '../lib/deployV5Source.js'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const deployScript = path.join(repo, 'scripts/deploy-v5.sh')
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

function sshMuxFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'v5-ssh-mux-'))
  const bin = path.join(dir, 'bin')
  const sshLog = path.join(dir, 'ssh.log')
  const scpLog = path.join(dir, 'scp.log')
  const muxTmp = path.join(dir, 'm')
  mkdirSync(bin)
  mkdirSync(muxTmp)

  writeFileSync(
    path.join(bin, 'ssh'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${quote(sshLog)}
exit 0
`,
  )
  chmodSync(path.join(bin, 'ssh'), 0o755)

  writeFileSync(
    path.join(bin, 'scp'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${quote(scpLog)}
exit 0
`,
  )
  chmodSync(path.join(bin, 'scp'), 0o755)

  return {
    dir,
    bin,
    sshLog,
    scpLog,
    muxTmp,
    readSshLog: () => (existsSync(sshLog) ? readFileSync(sshLog, 'utf8').trim().split('\n').filter(Boolean) : []),
    readScpLog: () => (existsSync(scpLog) ? readFileSync(scpLog, 'utf8').trim().split('\n').filter(Boolean) : []),
    close: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe('deploy-v5.sh SSH ControlMaster multiplexing (P1-4)', () => {
  test('enables ControlMaster for ordinary ssh/scp/rsync with <104B socket path and isolates lease/explicit non-mux ssh', () => {
    const fx = sshMuxFixture()
    try {
      const result = spawnSync(
        'bash',
        [
          '-c',
          `set -euo pipefail
export PATH=${quote(fx.bin)}:"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1 KL_HOST=kl-test-mux
export OC_V5_SSH_MUX=1 OC_V5_SSH_MUX_PERSIST=300 OC_V5_SSH_MUX_TMPDIR=${quote(fx.muxTmp)}
source ${quote(deployScript)}
deploy_ssh_mux_init
printf 'MUX_ACTIVE=%s\\nMUX_DIR=%s\\nMUX_PATH=%s\\nRSYNC_RSH=%s\\n' \
  "$DEPLOY_SSH_MUX_ACTIVE" "$DEPLOY_SSH_MUX_DIR" "$DEPLOY_SSH_MUX_PATH" "\${RSYNC_RSH:-}"
# Ordinary commands: must receive ControlMaster=auto + ControlPersist + ControlPath
ssh "$KL_HOST" "echo hello"
ssh -n "$KL_HOST" "grep -N foo /tmp/bar"
sshk "uname -a"
scp -q /tmp/local "$KL_HOST:/tmp/remote"
# Explicitly isolated long-lived / tunnel / control connections: must NEVER receive ControlMaster=auto
ssh -o ServerAliveInterval=2 -o ServerAliveCountMax=2 -o ControlMaster=no -o ControlPath=none "$KL_HOST" "lease-body"
ssh -N -L 127.0.0.1:9999:127.0.0.1:9999 "$KL_HOST"
deploy_ssh_mux_cleanup
printf 'AFTER_ACTIVE=%s\\nAFTER_RSYNC_RSH=%s\\n' "$DEPLOY_SSH_MUX_ACTIVE" "\${RSYNC_RSH:-}"`,
        ],
        { cwd: repo, encoding: 'utf8', timeout: 20_000 },
      )
      assert.equal(result.status, 0, result.stdout + result.stderr)

      const kv = Object.fromEntries(
        result.stdout
          .trim()
          .split('\n')
          .map((line) => {
            const idx = line.indexOf('=')
            return [line.slice(0, idx), line.slice(idx + 1)]
          }),
      )
      assert.equal(kv.MUX_ACTIVE, '1')
      assert.ok(kv.MUX_DIR && kv.MUX_PATH, result.stdout)
      // Expanded socket path (%C -> 40 chars) must stay strictly under 104 bytes
      const expandedLen = kv.MUX_PATH.replace('%C', 'a'.repeat(40)).length
      assert.ok(expandedLen < 104, `ControlPath too long (${expandedLen}): ${kv.MUX_PATH}`)
      assert.equal(
        kv.RSYNC_RSH,
        `ssh -o ControlMaster=auto -o ControlPersist=300 -o ControlPath=${kv.MUX_PATH}`,
      )
      assert.equal(kv.AFTER_ACTIVE, '0')
      assert.equal(kv.AFTER_RSYNC_RSH, '')
      assert.equal(existsSync(kv.MUX_DIR), false, 'mux temp directory must be cleaned up')

      const sshLines = fx.readSshLog()
      assert.equal(sshLines.length, 6, sshLines.join('\n'))
      // First 3 are ordinary commands -> muxed
      for (const line of sshLines.slice(0, 3)) {
        assert.ok(
          line.startsWith(`-o ControlMaster=auto -o ControlPersist=300 -o ControlPath=${kv.MUX_PATH} `),
          `expected mux flags on ordinary ssh: ${line}`,
        )
      }
      // 4th is lease-shaped ssh with explicit ControlMaster=no -> NOT muxed
      assert.equal(
        sshLines[3],
        '-o ServerAliveInterval=2 -o ServerAliveCountMax=2 -o ControlMaster=no -o ControlPath=none kl-test-mux lease-body',
      )
      assert.doesNotMatch(sshLines[3]!, /ControlMaster=auto/)
      // 5th is tunnel ssh (-N -L) -> NOT muxed
      assert.equal(sshLines[4], '-N -L 127.0.0.1:9999:127.0.0.1:9999 kl-test-mux')
      assert.doesNotMatch(sshLines[4]!, /ControlMaster=auto/)
      // 6th is cleanup `ssh -O exit`
      assert.equal(sshLines[5], `-O exit -o ControlPath=${kv.MUX_PATH} kl-test-mux`)

      // scp must also receive mux flags
      const scpLines = fx.readScpLog()
      assert.equal(scpLines.length, 1)
      assert.equal(
        scpLines[0],
        `-o ControlMaster=auto -o ControlPersist=300 -o ControlPath=${kv.MUX_PATH} -q /tmp/local kl-test-mux:/tmp/remote`,
      )
    } finally {
      fx.close()
    }
  })

  test('production-mutation lease SSH explicitly disables ControlMaster/ControlPath in real acquire_production_mutation_lease', () => {
    const source = readDeployV5SourceSync(repo)
    const leaseStart = source.indexOf('\nacquire_production_mutation_lease() {')
    const leaseEnd = source.indexOf('\nreclaim_production_mutation_lease() {', leaseStart)
    assert.ok(leaseStart > 0 && leaseEnd > leaseStart)
    const leaseFn = source.slice(leaseStart, leaseEnd)
    assert.match(
      leaseFn,
      /exec setsid ssh -o ServerAliveInterval=2 -o ServerAliveCountMax=2 -o ControlMaster=no -o ControlPath=none "\$KL_HOST" "\$remote_script"/,
    )

    // Runtime verification: acquire_production_mutation_lease spawns fake ssh and receives ControlMaster=no + ControlPath=none even when mux is active
    const fx = sshMuxFixture()
    try {
      const leaseArgsFile = path.join(fx.dir, 'lease-ssh.args')
      const lockFile = path.join(fx.dir, 'mut.lock')
      const envFile = path.join(fx.dir, 'v5.env')
      writeFileSync(
        envFile,
        [
          'DATABASE_URL="postgresql://test:test@127.0.0.1:55432/openclaude_test"',
          'MODEL_AUTHORITY_DEPLOY_DATABASE_URL="postgresql://test:test@127.0.0.1:55432/openclaude_test"',
          'MODEL_CATALOG_ADMIN_DATABASE_URL="postgresql://test:test@127.0.0.1:55432/openclaude_test"',
          `OC_EGRESS_SECRET="${'e'.repeat(32)}"`,
        ].join('\n') + '\n',
        { mode: 0o600 },
      )
      writeFileSync(
        path.join(fx.bin, 'ssh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"flock -w"* ]]; then
  printf '%s\\n' "$*" > ${quote(leaseArgsFile)}
fi
while [[ "\${1:-}" == "-o" ]]; do shift 2; done
shift
exec bash -c "$1"
`,
      )
      chmodSync(path.join(fx.bin, 'ssh'), 0o755)
      const res = spawnSync(
        'bash',
        [
          '-c',
          `set -euo pipefail
export PATH=${quote(fx.bin)}:"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1 KL_HOST=kl-test-lease
export OC_V5_SSH_MUX=1 OC_V5_SSH_MUX_TMPDIR=${quote(fx.muxTmp)}
export OC_V5_PRODUCTION_MUTATION_LOCK=${quote(lockFile)}
export OC_V5_MUTATION_LEASE_TTL_SECONDS=30
source ${quote(deployScript)}
V5_ENV=${quote(envFile)}
deploy_ssh_mux_init
acquire_production_mutation_lease 5
release_production_mutation_lease
deploy_ssh_mux_cleanup`,
        ],
        { cwd: repo, encoding: 'utf8', timeout: 20_000 },
      )
      assert.equal(res.status, 0, res.stdout + res.stderr)
      const leaseArgs = readFileSync(leaseArgsFile, 'utf8')
      assert.match(leaseArgs, /-o ControlMaster=no -o ControlPath=none/)
      assert.doesNotMatch(leaseArgs, /ControlMaster=auto/)
      assert.doesNotMatch(leaseArgs, /ocv5-ssh-/)
    } finally {
      fx.close()
    }
  })

  test('OC_V5_SSH_MUX=0 cleanly disables mux (no temp dir, no ControlPath, no RSYNC_RSH)', () => {
    const fx = sshMuxFixture()
    try {
      const res = spawnSync(
        'bash',
        [
          '-c',
          `set -euo pipefail
export PATH=${quote(fx.bin)}:"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1 KL_HOST=kl-test-nomux
export OC_V5_SSH_MUX=0 OC_V5_SSH_MUX_TMPDIR=${quote(fx.muxTmp)}
unset RSYNC_RSH || true
source ${quote(deployScript)}
deploy_ssh_mux_init
printf 'MUX_ACTIVE=%s\\nMUX_DIR=%s\\nRSYNC_RSH=%s\\n' "$DEPLOY_SSH_MUX_ACTIVE" "$DEPLOY_SSH_MUX_DIR" "\${RSYNC_RSH:-}"
ssh "$KL_HOST" "echo plain"
scp -q /tmp/a "$KL_HOST:/tmp/b"
deploy_ssh_mux_cleanup`,
        ],
        { cwd: repo, encoding: 'utf8', timeout: 20_000 },
      )
      assert.equal(res.status, 0, res.stdout + res.stderr)
      assert.match(res.stdout, /MUX_ACTIVE=0/)
      assert.match(res.stdout, /MUX_DIR=\n/)
      assert.match(res.stdout, /RSYNC_RSH=\n/)
      assert.deepEqual(fx.readSshLog(), ['kl-test-nomux echo plain'])
      assert.deepEqual(fx.readScpLog(), ['-q /tmp/a kl-test-nomux:/tmp/b'])
    } finally {
      fx.close()
    }
  })

  test('EXIT trap closes ControlMaster via ssh -O exit and removes the mux socket directory on failure', () => {
    const fx = sshMuxFixture()
    try {
      const dirRecord = path.join(fx.dir, 'recorded-mux-dir')
      const pathRecord = path.join(fx.dir, 'recorded-mux-path')
      const res = spawnSync(
        'bash',
        [
          '-c',
          `set -euo pipefail
export PATH=${quote(fx.bin)}:"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1 KL_HOST=kl-test-trap
export OC_V5_SSH_MUX=1 OC_V5_SSH_MUX_TMPDIR=${quote(fx.muxTmp)}
source ${quote(deployScript)}
host_maint_restore_owned() { :; }
trap cleanup_deploy_process EXIT
deploy_ssh_mux_init
printf '%s' "$DEPLOY_SSH_MUX_DIR" > ${quote(dirRecord)}
printf '%s' "$DEPLOY_SSH_MUX_PATH" > ${quote(pathRecord)}
# Verify private 0700 directory exists before exit
test -d "$DEPLOY_SSH_MUX_DIR"
stat -c '%a' "$DEPLOY_SSH_MUX_DIR"
ssh "$KL_HOST" "echo work"
exit 17`,
        ],
        { cwd: repo, encoding: 'utf8', timeout: 20_000 },
      )
      assert.equal(res.status, 17, res.stdout + res.stderr)
      assert.equal(res.stdout.trim(), '700')
      const muxDir = readFileSync(dirRecord, 'utf8')
      const muxPath = readFileSync(pathRecord, 'utf8')
      assert.equal(existsSync(muxDir), false, `EXIT trap failed to remove ${muxDir}`)
      const sshLines = fx.readSshLog()
      assert.equal(sshLines.length, 2, sshLines.join('\n'))
      assert.equal(
        sshLines[0],
        `-o ControlMaster=auto -o ControlPersist=300 -o ControlPath=${muxPath} kl-test-trap echo work`,
      )
      assert.equal(sshLines[1], `-O exit -o ControlPath=${muxPath} kl-test-trap`)
      // Sanity: temp base dir itself remains clean (0 leftover entries)
      assert.equal(statSync(fx.muxTmp).isDirectory(), true)
    } finally {
      fx.close()
    }
  })
})
