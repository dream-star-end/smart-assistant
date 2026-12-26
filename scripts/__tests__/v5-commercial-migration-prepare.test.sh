#!/usr/bin/env bash
# No network, real controllers with isolated doubles. The optional --pg16
# extension exercises the actual owner CLI, backups and catalog invariants.
set -euo pipefail
cd "$(dirname "$0")/../.."
source scripts/lib/v5-commercial-migration-prepare.sh
STUDIO_FLOW_ROLLOUT=1 MODE=deploy WITH_DIST=1 RESTART_EGRESS=1 REQUIRE_DUAL_SLOT=1
ALLOW_UNVERIFIED_CI=0 DRY=0 OC_V5_SKIP_MUTATION_LEASE=0 OC_V5_DEPLOY_LOCK_FD=''
DEPLOY_STAGE='' RESUME_BUILT_RELEASE='' RELEASE_METADATA=repo REPO_ROOT=$PWD
KL_HOST=kl-mirror V5_ENV=/etc/openclaude/commercial-v5.env RELEASES_ROOT=/opt/openclaude/openclaude-v5-releases
OC_V5_RELEASE_QUEUE_ID=test RELEASE_QUEUE_SCRIPT=fake_queue
MUTATION_LEASE_ACTIVE=1 MUTATION_LEASE_BYPASSED=0 MUTATION_LANE_INFLIGHT_ACTIVE=1
MUTATION_DEPLOY_ID=$(printf 'd%.0s' {1..24})
MUTATION_ADMISSION_NONCE=$(printf 'a%.0s' {1..32})
MUTATION_LANE_INFLIGHT_NONCE=$(printf 'b%.0s' {1..32})
BUILT_RELEASE_SOURCE_COMMIT=$(printf '1%.0s' {1..40})
BUILT_RELEASE=$RELEASES_ROOT/rel-111111111-20261225-040506
CAPTURED_RELEASE_PREDECESSOR=$RELEASES_ROOT/rel-ffb18a719-20261224-010203
ACTIVE_SLOT=A ACTIVE_STATE_LOCK_VERSION=212 ACTIVE_STATE_RELEASE=$CAPTURED_RELEASE_PREDECESSOR ACTIVE_SRC=previous
bad= trace= fixture_receipt=
worker_flag="$(mktemp)"
trap 'rm -f -- "$worker_flag"' EXIT
assert_mutation_lease_alive() { [[ "$bad" != expired ]]; }
assert_development_release_queue() { [[ "$bad" != unqueued ]]; }
fake_queue() { if [[ "$bad" == stale ]]; then echo other; else echo "$BUILT_RELEASE_SOURCE_COMMIT"; fi; }
git() { if [[ "$bad" == drift ]]; then echo other; else echo "$BUILT_RELEASE_SOURCE_COMMIT"; fi; }
assert_ci_green_process_local() { [[ "$bad" != ci ]]; }
_studio_flow_predecessor() { echo ffb18a719efbfa92304d9efeb4e0210ab286eb65; }
assert_no_rollout_in_progress() { [[ "$bad" != rolling ]]; }
bg_current_release() { echo "$CAPTURED_RELEASE_PREDECESSOR"; }
required_migrations_csv() {
  if [[ "$2" == local ]]; then echo 'previous,20261225014828_image_usage_three_inflight'
  elif [[ "$bad" == delta ]]; then echo 'other'
  else echo previous; fi
}
assert_release_required_migrations() {
  if [[ "$1" == "$BUILT_RELEASE" ]]; then trace+=,candidate; else [[ "$bad" != missing ]]; fi
}
release_marker_probe() {
  if [[ "$1" == "$BUILT_RELEASE" ]]; then
    [[ "$bad" != marker ]] || return 1
    printf 'strong\t%s\n' "$BUILT_RELEASE_SOURCE_COMMIT"
  else printf 'strong\tffb18a719efbfa92304d9efeb4e0210ab286eb65\n'; fi
}
assert_release_metadata_matches_commit() { [[ "$bad" != metadata ]]; }
assert_repo_required_migrations() { trace+=,repo; [[ "$bad" != post ]]; }
assert_0151_runtime_privileges() { trace+=,acl; }
ssh() {
  [[ "$*" != *"$MUTATION_ADMISSION_NONCE"* && "$*" != *"$MUTATION_LANE_INFLIGHT_NONCE"* ]] || return 5
  [[ "$(cat)" == "$MUTATION_DEPLOY_ID"$'\n'"$MUTATION_ADMISSION_NONCE"$'\n'"$MUTATION_LANE_INFLIGHT_NONCE" ]] || return 5
  [[ "$*" == *"$BUILT_RELEASE/scripts/lib/v5-commercial-migration-prepare.py"* ]] || return 5
  printf delegate >"$worker_flag"
  [[ "$bad" != remote ]] || return 86
  [[ "$bad" != silent ]] || return 0
  if [[ -n "${fixture_receipt:-}" ]]; then printf '%s\n' "$fixture_receipt"; return 0; fi
  printf '{"sourceCommit":"%s","slot":"A","revision":"212","version":"20261225014828_image_usage_three_inflight","verified":true,"result":"already-applied"}\n' "$BUILT_RELEASE_SOURCE_COMMIT"
}
for bad in stale drift ci expired unqueued rolling delta missing marker metadata; do
  if v5_image_migration_apply "$BUILT_RELEASE" 2>/dev/null; then echo "accepted $bad" >&2; exit 1; fi
  [[ -z "$trace" && ! -s "$worker_flag" ]]
done
bad=remote
rc=0; v5_image_migration_apply "$BUILT_RELEASE" || rc=$?
[[ "$rc" == 86 && -s "$worker_flag" && -z "$trace" ]]
bad=silent
if v5_image_migration_apply "$BUILT_RELEASE"; then exit 1; fi
bad=post trace=
if v5_image_migration_apply "$BUILT_RELEASE"; then exit 1; fi
[[ "$trace" == ,repo ]]
bad= trace=
v5_image_migration_apply "$BUILT_RELEASE"
[[ "$trace" == ,repo,candidate,acl ]]
for invalid in 'STUDIO_FLOW_ROLLOUT=0' 'DRY=1' 'REQUIRE_DUAL_SLOT=0' 'RESTART_EGRESS=0' 'WITH_DIST=0' 'MODE=rollback' 'ALLOW_UNVERIFIED_CI=1' 'OC_V5_SKIP_MUTATION_LEASE=1'; do
  if (export "$invalid"; v5_image_migration_preflight 2>/dev/null); then echo "accepted $invalid" >&2; exit 1; fi
done
echo 'PASS: queue, locks, scope, verified candidate, no early activation and refencing'

# OCV5-1612: no migration delta, and a verification-only receipt even under lease.
(
  CAPTURED_RELEASE_PREDECESSOR=$RELEASES_ROOT/rel-39bec9f09-20261225-220228
  ACTIVE_SLOT=B ACTIVE_STATE_RELEASE=$CAPTURED_RELEASE_PREDECESSOR
  prior=39bec9f0916edf1cec6478b2508f9301fa9dab86
  version=20261225014828_image_usage_three_inflight
  _studio_flow_predecessor() { [[ "$bad" != scope ]] || return 1; echo "$prior"; }
  required_migrations_csv() {
    case "$bad:$2" in
      plus:remote) echo previous ;;
      minus:remote) echo "previous,extra,$version" ;;
      reordered:local) echo "second,previous,$version" ;;
      reordered:remote) echo "previous,second,$version" ;;
      wrong-tail:*) echo "previous,$version,later" ;;
      *) echo "previous,$version" ;;
    esac
  }
  release_marker_probe() {
    if [[ "$1" == "$BUILT_RELEASE" ]]; then printf 'strong\t%s\n' "$BUILT_RELEASE_SOURCE_COMMIT"
    elif [[ "$bad" == weak ]]; then printf 'legacy\t%s\n' "$prior"
    elif [[ "$bad" == wrong-source ]]; then printf 'strong\t%s\n' "$BUILT_RELEASE_SOURCE_COMMIT"
    else printf 'strong\t%s\n' "$prior"; fi
  }
  good=$(printf '{"sourceCommit":"%s","slot":"B","revision":"212","version":"%s","verified":true,"result":"already-applied","backup":null}' "$BUILT_RELEASE_SOURCE_COMMIT" "$version")
  fixture_receipt=$good
  for bad in scope slot weak wrong-source plus minus reordered wrong-tail missing; do
    ACTIVE_SLOT=B; if [[ "$bad" == slot ]]; then ACTIVE_SLOT=A; fi
    trace=; : >"$worker_flag"
    if v5_image_migration_preflight 2>/dev/null || v5_image_migration_apply "$BUILT_RELEASE" 2>/dev/null; then
      echo "1612 accepted invalid preflight: $bad" >&2; exit 1
    fi
    [[ ! -s "$worker_flag" && -z "$trace" ]]
  done
  for bad in missing-backup missing-result applied applied-null backup duplicate; do
    case "$bad" in
      missing-backup) fixture_receipt=$(jq -c 'del(.backup)' <<<"$good") ;;
      missing-result) fixture_receipt=$(jq -c 'del(.result)' <<<"$good") ;;
      applied) fixture_receipt=$(jq -c '.result="applied" | .backup=("a"*64)' <<<"$good") ;;
      applied-null) fixture_receipt=$(jq -c '.result="applied"' <<<"$good") ;;
      backup) fixture_receipt=$(jq -c '.backup=("a"*64)' <<<"$good") ;;
      duplicate) fixture_receipt="$good $good" ;;
    esac
    trace=; : >"$worker_flag"
    if v5_image_migration_apply "$BUILT_RELEASE" 2>/dev/null; then echo "1612 accepted $bad receipt" >&2; exit 1; fi
    [[ -s "$worker_flag" && -z "$trace" ]]
  done
  bad= trace= fixture_receipt=$good
  v5_image_migration_preflight
  v5_image_migration_apply "$BUILT_RELEASE"
  [[ "$trace" == ,repo,candidate,acl ]]
)
echo 'PASS: 1612 requires a sealed B predecessor, identical migrations and a no-write receipt'

python3 -I -B - <<'PY'
import importlib.util
from io import StringIO
from pathlib import Path
from unittest.mock import patch
import json, subprocess, tempfile
spec = importlib.util.spec_from_file_location('guard', 'scripts/lib/v5-commercial-migration-prepare.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
for name, digest in m.DIGESTS.items():
    assert m.sha256(Path(name)) == digest
for payload in ('', 'f'*24+'\n', 'a'*24+'\n'+'b'*32+'\n'+'c'*32+'\nextra'):
    try: m.read_fence(StringIO(payload))
    except m.Blocked: pass
    else: raise AssertionError('accepted truncated or extra fence')
nonce, lane = 'a'*32, 'b'*32
assert m.read_fence(StringIO('f'*24+'\n'+nonce+'\n'+lane+'\n')) == ['f'*24, nonce, lane]
original_source = '88944170f91a597829c5fe20492fb9f1f2de37e7'
def exercise(fail, source=original_source):
    steps = []
    def artifact(*args):
        if fail == 'manifest': raise m.Blocked('wrong manifest')
    def db(*args):
        if fail == 'primary': raise m.Blocked('database drift')
    def backup(*args):
        steps.append('backup')
        if fail == 'backup': raise m.Blocked('backup error')
        return 'b'*64
    def cli(*args, dry):
        if dry:
            steps.append('dry-run')
            if fail == 'dry': raise m.Blocked('dry refused')
            return 'already-applied' if fail in ('already', 'wrong-count') else 'dry-run'
        steps.append('apply')
        if fail == 'ambiguous': raise m.Blocked('apply uncertain')
        return 'applied'
    def guard(*args):
        steps.append('guard')
        if fail == 'verify': raise m.Blocked('invalid guard')
    def state(path):
        return dict(mode='deploy', source_commit=source, nonce=nonce, expiresAt=9999999999)
    def owner(*a, **kw):
        if fail == 'lost' and 'backup' in steps:
            raise subprocess.CalledProcessError(86, [])
        return subprocess.CompletedProcess([], 0)
    def inventory(statement):
        assert statement == 'SELECT count(*) FROM public.schema_migrations'
        steps.append('inventory')
        return '394' if fail == 'wrong-count' else '395'
    with patch.multiple(m, validate_artifact=artifact, check_database=db, run_cli=cli, sql_read=inventory,
                        backup=backup, verify_guard=guard, read_json=state), patch.object(m.subprocess,'run',owner):
        try: m.execute(Path('.'), source, 'old', 'A', '212', 'd'*24, nonce, lane)
        except m.Blocked: assert fail not in ('ok','already')
        else: assert fail in ('ok','already')
        return steps
for failure in ('manifest','primary'):
    assert exercise(failure) == []
assert exercise('dry') == ['dry-run']
for failure in ('backup','lost'):
    assert exercise(failure) == ['dry-run','backup']
assert exercise('ambiguous') == ['dry-run','backup','apply']
for case in ('ok','verify'):
    assert exercise(case) == ['dry-run','backup','apply','guard']
assert exercise('already') == ['dry-run','guard']
# A later deployment cannot take the backup/apply branch, even if the
# migration disappeared between controller preflight and the held lease.
assert exercise('missing', 'e'*40) == ['dry-run']
assert exercise('wrong-count', 'e'*40) == ['dry-run','inventory']
assert exercise('already', 'e'*40) == ['dry-run','inventory','guard']
print('PASS: owner validation, backup errors, lease loss, apply ambiguity and idempotency')
PY
if [[ "${1:-}" == --pg16 ]]; then
  # Optional developer fixture. It never accepts a caller-supplied DSN or
  # port, and refuses to create anything without proving a disposable server.
  unset -f git ssh
  test "$EUID" = 0
  test "$(hostname)" = v3-dev-sg
  TMPDIR=/dev/shm pg_virtualenv -t -v 16 -o fsync=on -o full_page_writes=on -o synchronous_commit=on python3 -I -B - <<'PGTEST'
import hashlib, importlib.util, json, os, shutil, socket, subprocess, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('guard', 'scripts/lib/v5-commercial-migration-prepare.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
port = os.environ['PGPORT']
assert int(port)>5432 and '/pg_virtualenv.' in os.environ['PG_CLUSTER_CONF_ROOT']
directory = subprocess.check_output(['psql','-XAt','-c','SHOW data_directory'],text=True).strip()
assert Path(directory).is_relative_to(Path(os.environ['PG_CLUSTER_CONF_ROOT']).parent)
assert directory.endswith('/data/16/regress')
db = 'ocv51596_test'
subprocess.run(['createdb',db],check=True)
sockdir = subprocess.check_output(['psql','-XAt','-c','SHOW unix_socket_directories'],text=True).split(',')[0].strip()
m.CONN = ['-h',sockdir,'-p',port,'-d',db,'-w']
m.OWNER_ENV['DATABASE_URL'] = f'postgresql://postgres@localhost:{port}/{db}?host={sockdir}'
assert m.sql_read('SELECT current_database()') == db
with tempfile.TemporaryDirectory(dir='/dev/shm') as work:
    root = Path(work)
    root.chmod(0o755)
    m.BACKUPS = root / 'backup'
    for name in ['scripts/migration-legacy-freeze.json',m.CLI,'package.json','packages/commercial/package.json',
                 'packages/commercial/src/config.ts','packages/commercial/src/platformDefaults.ts']:
        (root/name).parent.mkdir(exist_ok=True,parents=True)
        shutil.copyfile(name, root/name)
    for name in ('db','flavor','configRegistry'):
        path = Path('packages/commercial/src') / name
        shutil.copytree(path,root/path)
    (root/'node_modules').symlink_to(Path('node_modules/.bin/tsx').resolve().parents[2])
    def node(*args):
        subprocess.run([*m.PG, '/usr/bin/node', '--import', 'tsx', *args],
                       env=m.OWNER_ENV,cwd=root,check=True,stdin=subprocess.DEVNULL)
    def psql(statement):
        return subprocess.check_output(['psql','-XAtq','-v','ON_ERROR_STOP=1','-d',db,
                                        '-c',statement],text=True).strip()
    (root/m.SQL).unlink()
    node('--input-type=module','-e',"""
      import {runMigrations} from './packages/commercial/src/db/migrate.ts'
      import {closePool} from './packages/commercial/src/db/index.ts'
      const r=await runMigrations({allowUnmanagedForTest:true});
      console.log('Prior migrations:', r.applied.length);
      await closePool()
    """)
    psql('''CREATE ROLE openclaude NOLOGIN; CREATE ROLE openclaude_app NOLOGIN;
            GRANT CREATE ON SCHEMA public TO openclaude;
            ALTER TABLE image_generation_usage_records OWNER TO openclaude;
            ALTER TABLE schema_migrations OWNER TO openclaude;
            GRANT SELECT,INSERT,UPDATE ON image_generation_usage_records TO openclaude_app;''')
    shutil.copyfile(m.SQL, root/m.SQL)
    # Synthetic identity binds only this test root, host and *_test database.
    manifest = subprocess.check_output([*m.PG, '/usr/bin/node','--import','tsx','--input-type=module','-e',"""
      import {buildFlavorManifest} from './packages/commercial/src/flavor/assertFlavor.ts';
      import os from 'node:os';
      console.log(JSON.stringify(buildFlavorManifest({flavor:'commercial',sourceCommit:'a'.repeat(40),
        expectedHosts:[os.hostname()],expectedRoots:[process.cwd()],expectedDbNames:['ocv51596_test']})))
    """],env=m.OWNER_ENV,cwd=root,stdin=subprocess.DEVNULL)
    (root/'flavor.manifest.json').write_bytes(manifest)
    assert m.run_cli(root, lambda: None, dry=True) == 'dry-run'
    assert psql("SELECT to_regclass('uq_image_usage_one_inflight') IS NOT NULL") == 't'
    m.backup('a'*40)
    assert len(list(m.BACKUPS.glob('*.dump'))) == 1
    assert m.run_cli(root, lambda: None, dry=False) == 'applied'
    m.verify_guard(root)
    assert m.run_cli(root, lambda: None, dry=True) == 'already-applied'
    print('PASS: isolated PG16, real owner CLI dry-run/apply/replay, backup decode and full guard')
PGTEST
fi
