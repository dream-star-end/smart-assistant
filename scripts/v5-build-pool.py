#!/usr/bin/env python3
"""Personal worktree prechecks only. Never returns deployable files or gate receipts."""
import argparse
from collections import Counter
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import signal
import socket
import stat
import struct
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent / 'lib'))
from v5_pool_peer import PROFILES
from v5_pool_health import summarize, THRESHOLD

HOST = '/home/agent/.local/bin/host'
WORK = Path('/home/agent/.openclaude/workspace')
REMOTE = Path('/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace')
# An operator-managed broker on the PERSONAL machine. No IP/endpoint/command
# supplied by the checkout. Missing, busy, unprovisioned or preempted = local.
SOCK = Path('/run/oc-v5-pool/guest.sock')
LIMIT = 2048
BROKER_UID = 0
# Cold relay covers STATUS, deps, pack, wait and the complete SSH round trip.
# Only the three large profiles need extra transit time. No VM TTL changes.
RELAY_SEC = 1800
COMPILE_RELAY_SEC = 2220
LOCAL_SEC = 3600
PAIR = ('root-ts', 'web-ts')



def require(ok, message):
    if not ok:
        raise ValueError(message)


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False)


def decode(line):
    def unique(pairs):
        data = dict(pairs)
        require(len(data) == len(pairs), 'duplicate field')
        return data
    require(0 < len(line) <= LIMIT, 'invalid message size')
    return json.loads(line, object_pairs_hook=unique)


def relay_budget(profile):
    return COMPILE_RELAY_SEC if profile in (*PAIR, 'web-build') else RELAY_SEC


def valid_snapshot(pin):
    require(isinstance(pin, dict) and
            set(pin) == {'tree', 'base', 'lock', 'node', 'npm', 'ts'}, 'missing pin')
    for name in pin:
        pattern = {'tree': '[a-f0-9]{40}', 'base': '[a-f0-9]{40}', 'lock': '[a-f0-9]{64}'}
        require(type(pin[name]) is str and re.fullmatch(
            pattern.get(name, r'v?[0-9]+\.[0-9]+\.[0-9]+'), pin[name]), 'invalid pin')
    return pin


def relay():
    """Host-side unprivileged protocol: one bounded metadata line each way."""
    for path, kind in ((SOCK.parent, stat.S_ISDIR), (SOCK, stat.S_ISSOCK)):
        s = path.lstat()
        require(kind(s.st_mode) and s.st_uid == BROKER_UID and not s.st_mode & 0o022, 'broker ownership')
    request = decode(sys.stdin.buffer.readline(LIMIT + 1))
    require(isinstance(request, dict) and set(request) == {'v', 'profile', 'nonce', 'snapshot'}
            and type(request['v']) is int and request['v'] == 1
            and request['profile'] in PROFILES and re.fullmatch('[0-9a-f]{32}', request['nonce']),
            'bad job')
    valid_snapshot(request['snapshot'])
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(2)
        conn.connect(str(SOCK))
        _, uid, _ = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        require(uid == BROKER_UID, 'untrusted broker')
        conn.sendall(encode(request).encode() + b'\n')
        conn.shutdown(socket.SHUT_WR)
        conn.settimeout(relay_budget(request['profile']))
        with conn.makefile('rb') as stream:
            line = stream.readline(LIMIT + 1)
        if not line or line == b'UNAVAILABLE\n':
            try:
                log('broker unavailable; current personal fence=' + local_fence())
            except Exception:
                pass  # Diagnostics must not suppress the normal fallback.
            return 75
        require(line.endswith(b'\n'), 'incomplete result')
        print(encode(decode(line)))
    return 0


def log(message):
    print('[build-pool] ' + message, file=sys.stderr, flush=True)


def _load_broker_cfg():
    from v5_pool_broker import BrokerConfig, config_from_env
    try:
        return config_from_env()
    except OSError:
        return BrokerConfig()


def local_fence(cfg=None):
    # Diagnostics only, not authorization. Never contact the remote machine
    # or release a lease to service a build.
    from v5_pool_broker import release_queue_idle
    cfg = _load_broker_cfg() if cfg is None else cfg
    if os.path.lexists(cfg.disabled_flag):
        return 'disabled'
    if cfg.skip_commercial_queue_check:
        return 'clear-queue-check-skipped'
    if not release_queue_idle(cfg.release_queue_db):
        return 'release-queue-active-or-unverified'
    return 'clear-local-only'


def pool_stats(lines):
    counts = Counter()
    for row in lines:
        match = re.fullmatch(
            r'pool_dispatch_v1 profile=([a-z-]+) route=(guest|unavailable) '
            r'stage=([a-z_]+) reason=([a-z_]+) elapsed_ms=[0-9]+ rc=(-|[0-9]+)', row)
        if match and match[1] in (*PROFILES, 'unknown'):
            if match[2] == 'guest':
                counts['guest-ok' if match[5] == '0' else 'guest-failed'] += 1
            else:
                category = match[3] if match[3] in ('request', 'admission', 'snapshot', 'status', 'deps', 'run') else 'unknown'
                counts['declined-' + category] += 1
    return dict(counts)


def host_status():
    try:
        trusted = all(kind(s.st_mode) and s.st_uid == BROKER_UID and not s.st_mode & 0o022
                      for s, kind in [(SOCK.parent.lstat(), stat.S_ISDIR),
                                      (SOCK.lstat(), stat.S_ISSOCK)])
    except OSError:
        trusted = False
    cfg = _load_broker_cfg()
    fence = local_fence(cfg)
    remote_configured = bool(
        cfg.remote_host and os.path.isfile(cfg.ssh_key) and os.path.isfile(cfg.known_hosts)
    )
    commercial_peer = bool(cfg.skip_commercial_queue_check and cfg.commercial_host)
    commercial_peer_configured = bool(
        commercial_peer
        and os.path.isfile(cfg.commercial_ssh_key)
        and os.path.isfile(cfg.commercial_known_hosts)
    )
    stats = history = queue = compiles = None
    try:
        r = subprocess.run(['journalctl', '-u', 'oc-v5-pool-broker.service', '-o', 'cat',
                            '--no-pager', '--since', '24 hours ago', '-n', '1000'],
                           capture_output=True, timeout=5, check=True)
        lines = r.stdout.decode('utf-8', 'replace').splitlines()
        stats = pool_stats(lines)
        report = summarize((index, row) for index, row in enumerate(lines, 1)
                           if row.startswith(('pool_dispatch_v1 ', 'pool_wait_v1 ')))
        queue = report['queue']
        compiles = report['large_compiles']
        history = {k: report[k] for k in ('decisions', 'guest', 'remote_pct', 'consecutive_unavailable')}
        history['degraded'] = (report['consecutive_unavailable'] >= THRESHOLD
                               if report['decisions'] else None)
    except (OSError, subprocess.SubprocessError):
        pass
    out = dict(
        socket_trusted=trusted,
        available=bool(trusted and remote_configured and fence.startswith('clear-')),
        mode='mixed-remote' if commercial_peer else ('standalone-remote' if cfg.skip_commercial_queue_check else 'commercial-remote'),
        queue_check='per-node-commercial' if commercial_peer else ('skipped' if cfg.skip_commercial_queue_check else 'enforced'),
        remote_configured=remote_configured,
        targets_configured=((1 + len(cfg.extra_remotes)) if cfg.remote_host else 0) + (1 if commercial_peer else 0),
        queue_wait_sec=cfg.queue_sec if cfg.skip_commercial_queue_check else 0,
        pressure_queue_wait_sec=cfg.pressure_queue_sec if cfg.skip_commercial_queue_check else 0,
        queue_24h_last_1000_lines=queue,
        large_compiles_24h_last_1000_lines=compiles,
        fence=fence,
        broker_decisions_24h_last_1000_lines=stats,
        offload_history_24h_last_1000_lines=history,
        remote='not-probed',
    )
    if commercial_peer:
        from v5_pool_broker import release_queue_idle
        out['commercial_peer_configured'] = commercial_peer_configured
        out['commercial_peer_fence'] = (
            'clear-local-only' if release_queue_idle(cfg.release_queue_db)
            else 'release-queue-active-or-unverified'
        )
    print(encode(out))
    return 0


class Worktree:
    def __init__(self, root):
        require(root.parent == WORK and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,95}', root.name)
                and (root / '.git').is_file() and not (root / '.git').is_symlink(), 'not a personal worktree')
        self.path = REMOTE / root.name

    def host(self, argv, timeout, capture=True, data=None):
        # Local fallback is a NEW normal host request with the actual npm/tsc
        # command visible to admission. Never hold a heavy slot for fan-in.
        prefix = f'cd {self.path} && '
        env = {k: v for k, v in os.environ.items() if not k.startswith('OC_HOST_')}
        env['HOME'] = '/home/agent'
        return subprocess.run([HOST, prefix + shlex.join(argv)], env=env, timeout=timeout,
                              input=data, stdin=None if data else subprocess.DEVNULL,
                              stdout=subprocess.PIPE if capture else None)

    def snapshot(self):
        try:
            r = self.host(['python3', '-I', '-B', 'scripts/lib/v5_pool_peer.py', 'snapshot'], 30)
            if not r.returncode:
                return valid_snapshot(decode(r.stdout))
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass
        return None

    def dispatch(self, job):
        try:
            r = self.host(['python3', '-I', '-B', 'scripts/v5-build-pool.py', '--relay'],
                          relay_budget(job['profile']) + 15, data=encode(job).encode() + b'\n')
        except (OSError, subprocess.TimeoutExpired):
            return None
        if r.returncode in (75, 255) and not r.stdout:
            return None
        require(r.returncode == 0, 'broker error')
        return decode(r.stdout)

    def local(self, profile):
        log(f'local {profile} via host admission')
        return self.host(PROFILES[profile], LOCAL_SEC, capture=False).returncode


def run_once(wt, profile, pin, local_only, remote_only=False):
    if not local_only:
        job = dict(v=1, nonce=secrets.token_hex(16), profile=profile, snapshot=pin)
        result = wt.dispatch(job)
        if result is not None:
            require(isinstance(result, dict), 'invalid response')
            rc = result.pop('rc', None)
            require(encode(result) == encode(job) and type(rc) is int and 0 <= rc <= 255,
                    'mismatched guest result')
            log(f'guest {profile} tree={pin["tree"][:12]} rc={rc}')
            return rc  # Includes guest rc=75, never retry a completed failure.
        if remote_only:
            log('no verified guest result; remote-only, no local build')
            return 75
        log('no isolated slot; using personal host')
    return wt.local(profile)


def singleflight(directory, key, execute):
    # Bounded set of slots. Sharing only while a matching request overlaps;
    # this is NOT a success cache. Kernel lock release covers abrupt exits.
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    s = directory.lstat()
    require(directory.resolve() == directory and s.st_uid == os.getuid() and
            stat.S_ISDIR(s.st_mode) and not s.st_mode & 0o077, 'unsafe flight directory')
    path = directory / key[:2]
    arrival = time.monotonic_ns()
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, 'r+b', buffering=0) as f:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and
                not s.st_mode & 0o077 and s.st_nlink == 1, 'unsafe lock')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log('waiting outside host slots for overlapping precheck')
            fcntl.flock(fd, fcntl.LOCK_EX)
            try:
                prior = decode(f.read(LIMIT + 1))
            except ValueError:
                prior = None
            if (isinstance(prior, dict) and prior.get('key') == key
                    and type(prior.get('end')) is int and arrival <= prior['end'] <= time.monotonic_ns()
                    and type(prior.get('rc')) is int and 0 <= prior['rc'] <= 255):
                log('shared completed precheck; no artifact or release credit')
                return prior['rc']
        f.seek(0)
        f.truncate(0)
        rc = execute()
        f.write(encode(dict(key=key, end=time.monotonic_ns(), rc=rc)).encode())
        return rc


def precheck(wt, profile, cache, local_only=False, expected=None, remote_only=False):
    require(not (local_only and remote_only), 'incompatible execution modes')
    pin = wt.snapshot() if expected is None else expected
    if not pin:
        log('unverified or dirty checkout; no sharing or offload')
        return 75 if remote_only else wt.local(profile)
    # A fallback or local success cannot satisfy a strict remote caller.
    mode = 'remote-only' if remote_only else local_only
    key = hashlib.sha256(encode([1, pin, profile, PROFILES[profile], mode]).encode()).hexdigest()

    def execute():
        if wt.snapshot() != pin:
            return 75
        return run_once(wt, profile, pin, local_only, remote_only)

    rc = singleflight(cache, key, execute)
    if rc == 0 and wt.snapshot() != pin:
        log('inputs changed during check; result discarded')
        return 75
    return rc


def run_profiles(wt, selection, cache, local_only, remote_only=False):
    # Composite typecheck is a client-side plan, never a new guest opcode.
    # Bind both halves to the same snapshot. For dirty trees keep the
    # original local, unshared command instead of checking a stale index.
    pin = None
    if selection == 'typecheck':
        pin = wt.snapshot()
        if not pin:
            if remote_only:
                log('unverified or dirty checkout; remote-only, no local build')
                return 75
            log('unverified or dirty checkout; local npm run typecheck via host admission')
            return wt.host(['npm', 'run', 'typecheck'], LOCAL_SEC, capture=False).returncode
    for profile in (PAIR if pin else (selection,)):
        # precheck revalidates the pinned tree before dispatch and after
        # each success (including a shared result). Do not snapshot twice.
        started = time.monotonic()
        rc = precheck(wt, profile, cache, local_only, pin, remote_only)
        log(f'profile={profile} rc={rc} seconds={time.monotonic() - started:.1f}')
        if rc:
            return rc
    return 0


def main():
    if sys.argv[1:] == ['--host-status']:
        return host_status()
    if sys.argv[1:] == ['--relay']:
        try:
            return relay()
        except OSError:
            return 75
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', nargs='?', choices=sorted([*PROFILES, 'typecheck']))
    parser.add_argument('--status', action='store_true', help='personal broker only; no remote probe')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--local', action='store_true', help='never contact the pool')
    modes.add_argument('--remote-only', action='store_true', help='do not fall back to a local build')
    args = parser.parse_args()
    if args.status == bool(args.profile) or (args.status and (args.local or args.remote_only)):
        parser.error('choose a precheck profile or --status')
    require(not os.getenv('CI') and not os.getenv('GITHUB_ACTIONS'), 'not for CI')
    require(Path.cwd() == Path(__file__).resolve().parents[1], 'run at the worktree root')
    def expired(*_):
        raise TimeoutError('pool deadline')
    signal.signal(signal.SIGALRM, expired)
    wt = Worktree(Path.cwd())
    if args.status:
        return wt.host(['python3', '-I', '-B', 'scripts/v5-build-pool.py', '--host-status'],
                       15, capture=False).returncode
    profiles = PAIR if args.profile == 'typecheck' else (args.profile,)
    signal.alarm(sum(relay_budget(p) + LOCAL_SEC + 240 for p in profiles))
    return run_profiles(wt, args.profile, WORK.parent / '.build-pool-v1', args.local, args.remote_only)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError, subprocess.TimeoutExpired) as e:
        log('failed closed: ' + type(e).__name__)
        sys.exit(2)
