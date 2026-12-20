import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const snapshot = fileURLToPath(new URL('../v5-commercial-candidate-snapshot.sh', import.meta.url))

test('local Git + snapshot and plan: no forwarded deploy arguments, no invented dual-slot evidence', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'commercial-observation-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { HOME: cwd, PATH: cwd + ':' + process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  const put = (file, value) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), value, { mode: file === 'ssh' ? 0o700 : 0o600 })
  }
  // The transport runs the actual acquisition shell in a child with local
  // fixtures. Block external SSH even if a future change drops the function.
  put('ssh', '#!/bin/sh\nexit 97\n')
  put('scripts/deploy-v5.sh', `
[[ "$V5_DEPLOY_SOURCE_ONLY" == 1 && "$#" == 1 && "$1" == --env=prod ]]
KL_HOST=kl-mirror V5_ENV=local.env RUNTIME_INPUT_DIGEST_V4_ALG=v4-rsync-excludes-bun
rel=/opt/openclaude/openclaude-v5-releases/rel-123456789-20261213-043121
ds_read_row() { echo "174|stable|B||$rel||B|B|0|salt|0||123|\${rel%1}0"; }
bg_current_release() { echo "$rel"; }
slot_src() { echo "$1"; }
egress_running_cwd() { echo "$rel"; }
release_marker_probe() { printf 'strong\\t%s\\n' "$ACTIVE"; }
assert_release_metadata_matches_commit() { [[ "$2" == "$ACTIVE" ]]; }
oc_hotcfg__die() { return 1; }
oc_hotcfg_resolve_bun_bin() { echo bun; }
oc_hotcfg_resolve_bun_version() { echo 1.3.14; }
compute_runtime_input_digest() { [[ "$1" == "$TARGET" && "$2" == "$IMAGE" ]] && echo "$DIGEST"; }
commercial_runtime_digest_with_bun() { [[ "$2" == 1.3.14 ]] && echo "$1"; }
hotcfg_rmt() { exit 98; }
ssh() {
  [[ "$*" == "kl-mirror bash -s -- local.env $rel v4-rsync-excludes-bun" ]] || return 99
  shift 4
  local payload; payload="$(cat)"
  bash -s -- "$@" <<EOF
$(declare -f realpath df du jq docker psql)
$payload
EOF
}
realpath() { echo "$2"; }
df() { printf 'Avail\\n32000000000\\n'; }
du() { echo 10000000; }
docker() { [[ "$1 $2" == 'image inspect' ]] && echo "$IMAGE"; }
psql() {
  [[ "$PGOPTIONS" == *default_transaction_read_only=on* && "$*" == *'SELECT json_agg(version ORDER BY version) FROM public.schema_migrations'* ]] || return 98
  if [[ \${BAD_QUERY:-} ]]; then echo "$1" >&2; return 1; fi
  echo '["0123_initial"]'
}
jq() {
  case "\${!#}" in
    */MANIFEST.json) command jq "\${@:1:$#-1}" manifest.json ;;
    */pg-r2-backup-status.json) command jq "\${@:1:$#-1}" backup.json ;;
    *) command jq "$@" ;;
  esac
}
`)
  git('init', '-q', '-b', 'feat/v5-aurora-rewrite')
  put('packages/commercial/src/db/migrations/0123_initial.sql', 'SELECT 1;')
  put('deploy/v5/release-metadata.json', JSON.stringify({ minimumRequiredMigration: '0123_initial', requiredMigrations: ['0123_initial'] }))
  put('scripts/lib/deploy-v5/11-p3-cohort-helpers.sh', "EGRESS_SURFACE_PATHSPECS=(\n 'packages/commercial/src/egress'\n)\n")
  put('packages/web-react/src/view.tsx', 'export const x = 0')
  git('add', '.')
  env.ACTIVE = git('commit-tree', git('write-tree'), '-m', 'predecessor')
  put('packages/web-react/src/view.tsx', 'export const x = 1')
  git('add', '.')
  env.TARGET = git('commit-tree', git('write-tree'), '-p', env.ACTIVE, '-m', 'target')
  git('update-ref', 'HEAD', env.TARGET)
  git('update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', env.TARGET)
  env.IMAGE = 'sha256:' + 'a'.repeat(64)
  env.DIGEST = 'c'.repeat(64)
  put('local.env', ['DATABASE_URL=secret-sentinel', 'OC_RUNTIME_IMAGE_ID=' + env.IMAGE, 'OC_RUNTIME_IMAGE=abc',
    'OC_RUNTIME_RELEASE=/var/lib/openclaude-v5/runtime-releases/rel-123456789abc',
    'OC_PLATFORM_BUNDLE=/var/lib/openclaude-v5/platform/bundles/0123456789ab'].join('\n'))
  put('manifest.json', JSON.stringify({ inputDigestAlg: 'v4-rsync-excludes-bun', inputDigest: 'b'.repeat(64),
    inputDigestProvenance: { imageId: env.IMAGE } }))
  put('backup.json', JSON.stringify({ result: 'ok', bytes: 2 ** 30, at: new Date(Date.now() - 60_000).toISOString(),
    gdriveFull: 0, r2Files: 0, r2PgCore: 0, ignored: 'secret-sentinel' }))
  const run = (extra = {}, args = []) => {
    const result = spawnSync('bash', [snapshot, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.doesNotMatch(result.stdout + result.stderr, /secret-sentinel/)
    const plan = JSON.parse(result.stdout)
    assert.equal(plan.authorizesDeployment, false)
    return [result.status, plan.blockers]
  }
  assert.deepEqual(run(), [2, ['dual-slot-proof-required']])
  assert.deepEqual(run({ BAD_QUERY: '1' }), [1, ['snapshot-observations-failed']])
  assert.deepEqual(run({}, ['--bootstrap']), [1, ['snapshot-checkout-failed']])
  put('scripts/deploy-v5.sh', 'echo should-not-be-sourced; exit 97')
  assert.deepEqual(run(), [1, ['snapshot-checkout-failed']])
  git('add', 'scripts/deploy-v5.sh')
  assert.deepEqual(run(), [1, ['snapshot-checkout-failed']])
  git('restore', '--source=HEAD', '--staged', '--worktree', '--', 'scripts/deploy-v5.sh')
  git('update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', env.ACTIVE)
  assert.deepEqual(run(), [1, ['snapshot-checkout-failed']])
})
