#!/usr/bin/env python3
"""OCV5-1740. Optional selfhost deploy web-react typecheck via personal build-pool.

Runs as root during master_job_frontend() on the personal host when GitHub CI
same-tree evidence is missing/pending and packages/web-react/tsconfig.json
(noEmit: true) would otherwise spend ~10m on local cold tsc -b.

Fail-closed contract:
  - 0:  remote KVM guest verified exact web-ts on exact (base, tree, lock, node, npm, ts)
  - 75: pool unavailable / socket untrusted / timeout / malformed -> fallback to local tsc -b
  - other non-zero (1..74, 76..255): genuine remote TS compile error -> abort deploy
"""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import stat
import struct
import subprocess
import sys
import time

DEFAULT_SOCK = Path('/run/oc-v5-pool/guest.sock')
LIMIT = 2048
HEX40_RE = re.compile(r'^[a-f0-9]{40}$')
HEX64_RE = re.compile(r'^[a-f0-9]{64}$')
VERSION_RE = re.compile(r'^v?[0-9]+\.[0-9]+\.[0-9]+$')
UNAVAILABLE = b'UNAVAILABLE\n'
DEFAULT_TIMEOUT_SEC = 900.0
MAX_TIMEOUT_SEC = 1200.0
# A warm train has about 80s of the five-minute target left after non-Web phases.
# Scheduling hint only: never a deadline on an admitted request.
WARM_WEB_BUDGET_MS = 80_000


def _encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':'), allow_nan=False)


def _decode(line):
    def unique(pairs):
        data = dict(pairs)
        if len(data) != len(pairs):
            raise ValueError('duplicate key')
        return data
    if not line or len(line) > LIMIT:
        raise ValueError('invalid message size')
    return json.loads(line.decode('ascii'), object_pairs_hook=unique)


def _git_out(repo_root, *args):
    env = {
        'PATH': os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin'),
        'GIT_TERMINAL_PROMPT': '0',
        'GIT_NO_LAZY_FETCH': '1',
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': '/dev/null',
    }
    return subprocess.check_output(
        ['/usr/bin/git', '-c', f'safe.directory={repo_root}', '-C', str(repo_root), *args],
        env=env,
        stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=15,
    )


def build_staging_snapshot(repo_root, full_sha, staging_dir):
    repo_root = Path(repo_root)
    staging_dir = Path(staging_dir)
    if not HEX40_RE.fullmatch(full_sha):
        raise ValueError('invalid sha')
    tree = _git_out(repo_root, 'rev-parse', f'{full_sha}^{{tree}}').rstrip(b'\n').decode('ascii')
    if not HEX40_RE.fullmatch(tree):
        raise ValueError('invalid tree')

    lock_path = staging_dir / 'package-lock.json'
    st_lock = lock_path.lstat()
    if not stat.S_ISREG(st_lock.st_mode):
        raise ValueError('non-regular package-lock.json')
    staging_lock_bytes = lock_path.read_bytes()
    git_lock_bytes = _git_out(repo_root, 'show', f'{full_sha}:package-lock.json')
    lock_sha = hashlib.sha256(staging_lock_bytes).hexdigest()
    if lock_sha != hashlib.sha256(git_lock_bytes).hexdigest() or not HEX64_RE.fullmatch(lock_sha):
        raise ValueError('package-lock mismatch')

    root_tsc = staging_dir / 'node_modules' / '.bin' / 'tsc'
    if not os.access(root_tsc, os.X_OK):
        raise ValueError('missing root tsc')
    nested_tsc = staging_dir / 'packages' / 'web-react' / 'node_modules' / '.bin' / 'tsc'
    if os.path.lexists(nested_tsc) and not os.path.samefile(nested_tsc, root_tsc):
        raise ValueError('shadowed nested tsc')

    ts_pkg = staging_dir / 'node_modules' / 'typescript' / 'package.json'
    ts_ver = json.loads(ts_pkg.read_bytes().decode('utf-8'))['version']

    tool_env = {
        'PATH': os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin'),
        'npm_config_offline': 'true',
        'npm_config_logs_max': '0',
    }
    node_ver = subprocess.check_output(
        ['node', '--version'], env=tool_env, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10
    ).rstrip(b'\n').decode('ascii')
    npm_ver = subprocess.check_output(
        ['npm', '--version'], env=tool_env, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10
    ).rstrip(b'\n').decode('ascii')

    for val in (node_ver, npm_ver, ts_ver):
        if type(val) is not str or not VERSION_RE.fullmatch(val):
            raise ValueError('invalid toolchain version')

    return {
        'base': full_sha,
        'tree': tree,
        'lock': lock_sha,
        'node': node_ver,
        'npm': npm_ver,
        'ts': ts_ver,
    }


def verify_web_ts_via_pool(
    repo_root,
    full_sha,
    staging_dir,
    *,
    sock_path=DEFAULT_SOCK,
    expected_uid=0,
    timeout_sec=DEFAULT_TIMEOUT_SEC,
):
    sock_path = Path(sock_path)
    for path, kind in ((sock_path.parent, stat.S_ISDIR), (sock_path, stat.S_ISSOCK)):
        st = path.lstat()
        if not kind(st.st_mode) or st.st_uid != expected_uid or (st.st_mode & 0o022):
            raise PermissionError('untrusted broker socket')

    pin = build_staging_snapshot(repo_root, full_sha, staging_dir)
    req = {
        'v': 1,
        'profile': 'web-ts',
        'nonce': secrets.token_hex(16),
        'snapshot': pin,
    }

    started = time.monotonic()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(2.0)
        conn.connect(str(sock_path))
        _, uid, _ = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != expected_uid:
            raise PermissionError('untrusted broker peer')
        conn.sendall(_encode(req).encode('ascii') + b'\n')
        conn.shutdown(socket.SHUT_WR)
        conn.settimeout(timeout_sec)
        with conn.makefile('rb') as stream:
            line = stream.readline(LIMIT + 1)

    if not line or line == UNAVAILABLE or not line.endswith(b'\n') or len(line) > LIMIT:
        return 75, time.monotonic() - started
    doc = _decode(line)
    if not isinstance(doc, dict) or 'rc' not in doc:
        raise ValueError('missing rc')
    rc = doc['rc']
    if type(rc) is not int or not (0 <= rc <= 255):
        raise ValueError('invalid rc')
    rest = {k: v for k, v in doc.items() if k != 'rc'}
    if _encode(rest) != _encode(req):
        raise ValueError('response mismatch')

    elapsed = time.monotonic() - started
    if rc == 0:
        return 0, elapsed
    # Never conflate a genuine guest exit code 75 with broker UNAVAILABLE (75).
    return (2 if rc == 75 else rc), elapsed


def local_preference(staging_dir):
    """Advisory *negative* signal only: never grant typecheck credit.

    A deploy must not be the recovery probe during a run of broken VMs.
    Ordinary preflights still probe after the per-node cooldown. No cancel
    is ever sent to a guest that has already been dispatched.
    """
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        from v5_pool_health import DECISION, THRESHOLD
    finally:
        sys.path.pop(0)
    log = subprocess.run(
        ['/usr/bin/journalctl', '-u', 'oc-v5-pool-broker.service', '--no-pager',
         '--since', '1 hour ago', '--lines=128', '-o', 'cat'],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        check=True, timeout=2)
    # The guest has a root-ts seed but cold-compiles web-ts. A staging
    # buildinfo is only a cost hint. Never read it as validation evidence.
    seed = Path(staging_dir) / 'packages/web-react/tsconfig.tsbuildinfo'
    try:
        info = seed.lstat()
        warm = stat.S_ISREG(info.st_mode) and info.st_size > 0
    except FileNotFoundError:
        warm = False
    prefer_local = warm and os.environ.get('OC_V5_SELFHOST_POOL_WEB_TS') != 'force'
    failed = 0
    check_streak = True
    for line in reversed(log.stdout.decode('ascii', errors='replace').splitlines()):
        record = DECISION.fullmatch(line)
        if not record or record[1] == 'unknown' or record[3] != 'run':
            continue
        completed = (record[2] == 'guest' and record[4] == 'completed'
                     and record[5] != '-' and int(record[5]) <= 255)
        if completed:
            check_streak = False
        elif check_streak and record[2] == 'unavailable' and record[5] == '-':
            failed += 1
            if failed >= THRESHOLD:
                return 'recent guest failures'
        # Only the most recent web-ts RUN can justify preferring the
        # remote cold path. A healthy unrelated profile cannot do so.
        if prefer_local and record[1] == 'web-ts':
            elapsed = int(line.rsplit('elapsed_ms=', 1)[1].split()[0])
            if not completed or record[5] != '0' or not 0 < elapsed <= WARM_WEB_BUDGET_MS:
                return 'warm local seed, previous web-ts slow or unavailable'
            return None
        if not check_streak and not prefer_local:
            return None
    return 'warm local seed, no recent web-ts timing' if prefer_local else None


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 3:
        print('usage: v5-selfhost-pool-web-ts.py <repo_root> <full_sha> <staging_dir>', file=sys.stderr)
        return 75
    repo_root, full_sha, staging_dir = argv
    raw_timeout = os.environ.get('OC_V5_SELFHOST_POOL_WEB_TS_TIMEOUT', '').strip()
    timeout_sec = DEFAULT_TIMEOUT_SEC
    if raw_timeout:
        try:
            parsed = float(raw_timeout)
            if 1.0 <= parsed <= MAX_TIMEOUT_SEC:
                timeout_sec = parsed
        except ValueError:
            pass
    try:
        reason = local_preference(staging_dir)
        if reason:
            print(f'web-typecheck-pool: {reason}; use local typecheck', file=sys.stderr)
            return 75
        rc, elapsed = verify_web_ts_via_pool(
            repo_root,
            full_sha,
            staging_dir,
            sock_path=DEFAULT_SOCK,
            expected_uid=0,
            timeout_sec=timeout_sec,
        )
    except Exception as exc:
        print(f'web-typecheck-pool: unavailable ({type(exc).__name__})', file=sys.stderr)
        return 75

    if rc == 0:
        print(f'web-typecheck: verified via build-pool guest web-ts target={full_sha[:12]} elapsed={elapsed:.1f}s')
        return 0
    if rc == 75:
        print(f'web-typecheck-pool: unavailable after {elapsed:.1f}s', file=sys.stderr)
        return 75
    print(f'web-typecheck: build-pool guest web-ts FAILED rc={rc} target={full_sha[:12]} elapsed={elapsed:.1f}s', file=sys.stderr)
    return rc


if __name__ == '__main__':
    sys.exit(main())
