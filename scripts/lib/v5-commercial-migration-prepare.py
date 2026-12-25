#!/usr/bin/env python3
"""OCV5-1596: remote worker for exactly one reviewed online image migration.

Only deploy-v5's supervised joint lane invokes this file from a strong release.
The only DDL executor is that artifact's commercial owner-role CLI. No operator
DSN, arbitrary file, extra SQL, test path override or destructive rollback.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request


ROOT = Path('/opt/openclaude/openclaude-v5-releases')
LOCK = Path('/run/openclaude-v5/production-mutation.lock')
BACKUPS = Path('/var/backups/openclaude-v5-migrations')
DB = 'openclaude_commercial'
VERSION = '20261225014828_image_usage_three_inflight'
SQL = f'packages/commercial/src/db/migrations/{VERSION}.sql'
CLI = 'scripts/v5-commercial-apply-migration.ts'
DIGESTS = {
    SQL: 'd58d975c2b6480d41851f77b99a4311b92d23ee88243f6bbd213b2cddfc507fc',
    CLI: 'ac9932aa60bc5a4c8467e68207660df04ffded86e7c83f83f93e095f0440d215',
    'packages/commercial/src/db/migrate.ts': 'e41baa6c5e082da223d67a4d5185f9a5450ad396fde9b9c0ebac6acd86d1092f',
}
BASE_ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'}
SOCKET = '/var/run/postgresql'
# Never forward gateway secrets to the owner process. REDIS_URL is a required
# config field but not used by the migration CLI; no Redis clients are started.
OWNER_ENV = dict(BASE_ENV, NODE_ENV='production', REDIS_URL='redis://localhost',
                 DATABASE_URL=f'postgresql://postgres@localhost:5432/{DB}?host={SOCKET}',
                 TSX_DISABLE_CACHE='1')
PG = ['runuser', '-u', 'postgres', '--']
CONN = ['-h', SOCKET, '-p', '5432', '-d', DB, '-w']


class Blocked(Exception):
    pass


class LostFence(Blocked):
    pass


def require(ok, reason):
    if not ok:
        raise Blocked(reason)


def read_json(path):
    return json.loads(path.read_bytes())


def sha256(path):
    h = hashlib.sha256()
    with path.open('rb') as fp:
        for block in iter(lambda: fp.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def trusted(path):
    st = path.lstat()
    require(path.resolve(strict=True) == path and stat.S_ISREG(st.st_mode)
            and st.st_uid == 0 and not st.st_mode & 0o022, 'untrusted file')


def sql_read(sql):
    # The owner CLI uses the same fixed peer-authenticated local socket.
    result = subprocess.run(PG + ['psql', *CONN, '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', sql],
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=12, check=True,
                            env=dict(BASE_ENV, PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=6000'))
    return result.stdout.decode().strip()


def validate_artifact(candidate, source):
    require(candidate.parent == ROOT and candidate.resolve(strict=True) == candidate
            and re.fullmatch(r'rel-[a-f0-9]+-[0-9]{8}-[0-9]{6}', candidate.name)
            and re.fullmatch('[a-f0-9]{40}', source), 'untrusted release location')
    for name in ('.complete', 'flavor.manifest.json', *DIGESTS):
        trusted(candidate / name)
    require(read_json(candidate / '.complete')['sourceCommit'] == source, 'release drift')
    manifest = read_json(candidate / 'flavor.manifest.json')
    require(manifest['sourceCommit'] == source and manifest['flavor'] == 'commercial'
            and manifest['deployEnv'] == 'prod' and manifest['builder'] == 'deploy-v5.sh'
            and manifest['expectedDbNames'] == [DB] and socket.gethostname() in manifest['expectedHosts'],
            'commercial identity mismatch')
    for name, digest in DIGESTS.items():
        require(sha256(candidate / name) == digest, 'unauthorized migration or executor')


def check_database(admission, predecessor, slot, lock_version):
    identity = json.loads(sql_read("""
        SELECT json_build_object(
          'clusterId', system_identifier::text, 'database',current_database(),
          'databaseOid',(SELECT oid::text FROM pg_database WHERE datname=current_database()),
          'postmasterEpoch',extract(epoch FROM pg_postmaster_start_time())::text,
          'inRecovery',pg_is_in_recovery(), 'slot',active_slot, 'release',active_release,
          'revision',lock_version::text)
        FROM pg_control_system(), public.deploy_state
        WHERE singleton AND phase='stable' AND candidate_slot IS NULL AND candidate_release IS NULL
    """))
    for key in ('clusterId', 'database', 'databaseOid', 'postmasterEpoch', 'inRecovery'):
        require(identity[key] == admission[key], 'peer connection differs from mutation primary')
    require(identity['database'] == DB and identity['inRecovery'] is False
            and (identity['slot'], identity['release'], identity['revision']) == (slot, predecessor, lock_version),
            'not the expected stable serving state')
    link, port = {'A': ('openclaude-v5', 18790), 'B': ('openclaude-v5-b', 18795)}[slot]
    require(str((ROOT.parent / link).resolve(strict=True)) == predecessor, 'serving link drift')
    http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    url = f'http://127.0.0.1:{port}/healthz'
    with http.open(url, timeout=5) as response:
        state = json.load(response)
        require(response.geturl() == url and state.get('ok') is True and state.get('slot') == slot,
                'old slot unhealthy')


def backup(source):
    # Both tables are copied in ONE snapshot, including their data, constraints,
    # indexes and ownership. No use of a previous scheduled backup as a proxy.
    BACKUPS.mkdir(mode=0o700, exist_ok=True)
    st = BACKUPS.lstat()
    require(BACKUPS.resolve(strict=True) == BACKUPS and stat.S_ISDIR(st.st_mode)
            and st.st_uid == 0 and not st.st_mode & 0o077, 'unsafe backup directory')
    size = int(sql_read("""SELECT pg_total_relation_size('public.image_generation_usage_records')
                     + pg_total_relation_size('public.schema_migrations')"""))
    require(size > 0 and shutil.disk_usage(BACKUPS).free > 2 * size + (2 << 30), 'backup free space')
    with tempfile.NamedTemporaryFile(dir=BACKUPS, prefix=f'.image-{source}-', delete=False) as tmp:
        path = Path(tmp.name)
        subprocess.run(PG + ['pg_dump', *CONN, '-Fc', '--lock-wait-timeout=3s',
                              '-t', 'public.image_generation_usage_records', '-t', 'public.schema_migrations'],
                       stdin=subprocess.DEVNULL, stdout=tmp, stderr=subprocess.PIPE,
                       timeout=600, check=True, env=BASE_ENV)
        tmp.flush()
        os.fsync(tmp.fileno())
    listing = subprocess.run(['pg_restore', '-l', path], capture_output=True,
                             timeout=30, check=True, env=BASE_ENV).stdout.decode()
    for table in ('image_generation_usage_records', 'schema_migrations'):
        for kind in ('TABLE', 'TABLE DATA'):
            require(f' {kind} public {table} ' in listing, 'backup table missing')
    # Decode all payloads to /dev/null. Never execute a restore against the live database.
    subprocess.run(['pg_restore', '--file=/dev/null', path], capture_output=True, check=True,
                   timeout=600, env=BASE_ENV)
    digest = sha256(path)
    final = BACKUPS / (path.name[1:] + '.dump')
    os.link(path, final)
    path.unlink()
    with final.with_suffix('.sha256').open('x') as fp:
        fp.write(f'{digest}  {final.name}\n')
        fp.flush()
        os.fsync(fp.fileno())
    fd = os.open(BACKUPS, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    require(sha256(final) == digest, 'backup checksum mismatch')
    print(f'[image-migration] backed up {final} sha256={digest}', file=sys.stderr, flush=True)
    return digest


def run_cli(candidate, check_fence, dry):
    args = [*PG, '/usr/bin/node', '--import', 'tsx', str(candidate / CLI), '--file', str(candidate / SQL),
            '--manifest', str(candidate / 'flavor.manifest.json'), '--owner-role', 'openclaude', '--json']
    args.append('--dry-run' if dry else '--fail-if-applied')
    check_fence()
    # Keep the official CLI in the foreground of this worker, independently
    # fenced even if the SSH session disconnects during a concurrent build.
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          cwd=candidate, env=OWNER_ENV, start_new_session=True) as proc:
        deadline = time.monotonic() + 720
        try:
            while True:
                try:
                    output, _ = proc.communicate(timeout=2)
                    break
                except subprocess.TimeoutExpired:
                    check_fence()
                    require(time.monotonic() < deadline, 'CLI deadline')
        finally:
            if proc.poll() is None:
                # Stop *only* our owned CLI on loss. Do not retry an ambiguous
                # outcome or perform an unapproved reverse migration.
                os.killpg(proc.pid, signal.SIGTERM)
        require(proc.returncode == 0, 'CLI dry-run failed' if dry else 'CLI apply failed; reconcile before retry')
    receipt = json.loads(output)
    require(receipt.get('version') == VERSION and receipt.get('ownerRole') == 'openclaude'
            and receipt.get('needsBootstrap') is False and receipt['directives']['noTransaction'] is True
            and receipt.get('grantedTables') == [] and receipt.get('grantedSequences') == [],
            'unexpected owner CLI receipt')
    return receipt['status']


def verify_guard(candidate):
    data = json.loads(sql_read(f"""
        SELECT json_build_object(
          'applied',(SELECT count(*) FROM public.schema_migrations WHERE version='{VERSION}'),
          'replaced',to_regclass('public.uq_image_usage_one_inflight') IS NULL,
          'index',EXISTS(SELECT 1 FROM pg_index WHERE indrelid='public.image_generation_usage_records'::regclass
             AND indexrelid='public.idx_image_usage_reserved_by_user'::regclass
             AND indisvalid AND indisready AND indislive AND NOT indisunique
             AND pg_get_indexdef(indexrelid,1,true)='user_id' AND indnkeyatts=1
             AND pg_get_expr(indpred,indrelid) LIKE '%status%reserved%'),
          'enabled',t.tgenabled IN ('O','A') AND NOT t.tgisinternal AND t.tgtype=21,
          'owner',pg_get_userbyid(p.proowner), 'body',p.prosrc,
          'access',has_table_privilege('openclaude_app',t.tgrelid,'SELECT')
               AND has_table_privilege('openclaude_app',t.tgrelid,'INSERT')
               AND has_table_privilege('openclaude_app',t.tgrelid,'UPDATE'))
        FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE t.tgrelid='public.image_generation_usage_records'::regclass
          AND t.tgname='trg_image_usage_capacity' AND p.oid='public.enforce_image_usage_capacity()'::regprocedure
    """))
    expected = (candidate / SQL).read_text().split('AS $$', 1)[1].split('$$;', 1)[0]
    require(data['applied'] == 1 and data['owner'] == 'openclaude' and data['body'] == expected
            and all(data[key] is True for key in ('replaced', 'index', 'enabled', 'access')),
            'unexpected capacity guard; do not activate')


def execute(candidate, source, predecessor, slot, revision, deploy_id, nonce, lane):
    marker = ROOT / '.mutation-lane-inflight'
    admission = Path(str(LOCK) + '.admission-nonce.db')

    def fence():
        env = dict(BASE_ENV, CP_LOCK=str(LOCK), CP_DEPLOY_ID=deploy_id, CP_ADMISSION=nonce,
                   CP_LANE_MARKER=str(marker), CP_LANE_NONCE=lane)
        try:
            subprocess.run(['python3', '-I', '-B', candidate / 'scripts/lib/v5-commercial-release-policy.py',
                            'owner'], env=env, capture_output=True, timeout=5, check=True)
            current = read_json(marker)
            proof = read_json(admission)
            if (current['mode'] != 'deploy' or current['source_commit'] != source or proof['nonce'] != nonce
                    or proof['expiresAt'] <= time.time()):
                raise LostFence('mutation identity changed')
        except (OSError, subprocess.SubprocessError, KeyError, ValueError, TypeError) as exc:
            raise LostFence('official mutation lease lost') from exc

    def ready():
        fence()
        validate_artifact(candidate, source)
        check_database(read_json(admission), predecessor, slot, revision)
        fence()

    ready()
    status = run_cli(candidate, fence, dry=True)
    require(status in ('dry-run', 'already-applied'), 'unexpected preflight status')
    # OCV5-1607 is verification-only. Only the original rollout commit
    # was approved for an apply, even if the pre-lease check went stale.
    if source != '88944170f91a597829c5fe20492fb9f1f2de37e7':
        require(status == 'already-applied'
                and sql_read('SELECT count(*) FROM public.schema_migrations') == '395',
                'expected the existing migration and 395 entries; cannot apply')
    digest = None
    if status == 'dry-run':
        ready()
        digest = backup(source)
        ready()
        status = run_cli(candidate, fence, dry=False)
        require(status == 'applied', 'missing apply result')
    ready()
    verify_guard(candidate)
    fence()
    print(json.dumps(dict(sourceCommit=source, slot=slot, revision=revision,
                          version=VERSION, verified=True, result=status, backup=digest)))


def read_fence(stream):
    payload = stream.read(128)
    require(re.fullmatch(r'[0-9a-f]{24}\n[0-9a-f]{32}\n[0-9a-f]{32}\n', payload),
            'missing or invalid fence')
    return payload.splitlines()


if __name__ == '__main__':
    try:
        os.umask(0o077)
        require(os.geteuid() == 0 and socket.gethostname() in ('kl-mirror', 'ser135234097086')
                and not Path('/.dockerenv').exists(), 'not the commercial host')
        require(len(sys.argv) == 5, 'invalid invocation')
        execute(Path(__file__).resolve(strict=True).parents[2], *sys.argv[1:], *read_fence(sys.stdin))
    except LostFence as exc:
        print(f'[image-migration] {exc}', file=sys.stderr)
        sys.exit(86)
    except (Blocked, OSError, ValueError, TypeError, KeyError, IndexError, subprocess.SubprocessError) as exc:
        # Never report subprocess arguments, diagnostics, SQL, or connection details.
        print('[image-migration] stopped: ' + (str(exc) if isinstance(exc, Blocked)
                                               else type(exc).__name__), file=sys.stderr)
        sys.exit(1)
