#!/usr/bin/env python3
"""Personal worktree prechecks only. Never returns deployable files or gate receipts."""
import argparse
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

HOST = '/home/agent/.local/bin/host'
WORK = Path('/home/agent/.openclaude/workspace')
REMOTE = Path('/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace')
# An operator-managed broker on the PERSONAL machine. No IP/endpoint/command
# supplied by the checkout. Missing, busy, unprovisioned or preempted = local.
SOCK = Path('/run/oc-v5-pool/guest.sock')
LIMIT = 2048
BROKER_UID = 0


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
        conn.settimeout(840)
        with conn.makefile('rb') as stream:
            line = stream.readline(LIMIT + 1)
        if not line or line == b'UNAVAILABLE\n':
            return 75
        require(line.endswith(b'\n'), 'incomplete result')
        print(encode(decode(line)))
    return 0


def log(message):
    print('[build-pool] ' + message, file=sys.stderr, flush=True)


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
                          855, data=encode(job).encode() + b'\n')
        except (OSError, subprocess.TimeoutExpired):
            return None
        if r.returncode in (75, 255) and not r.stdout:
            return None
        require(r.returncode == 0, 'broker error')
        return decode(r.stdout)

    def local(self, profile):
        log(f'local {profile} via host admission')
        return self.host(PROFILES[profile], 3600, capture=False).returncode


def run_once(wt, profile, pin, local_only):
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


def precheck(wt, profile, cache, local_only=False):
    pin = wt.snapshot()
    if not pin:
        log('unverified or dirty checkout; no sharing or offload')
        return wt.local(profile)
    key = hashlib.sha256(encode([1, pin, profile, PROFILES[profile], local_only]).encode()).hexdigest()

    def execute():
        if wt.snapshot() != pin:
            return 75
        return run_once(wt, profile, pin, local_only)

    rc = singleflight(cache, key, execute)
    if rc == 0 and wt.snapshot() != pin:
        log('inputs changed during check; result discarded')
        return 75
    return rc


def main():
    if sys.argv[1:] == ['--relay']:
        try:
            return relay()
        except OSError:
            return 75
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', choices=sorted(PROFILES))
    parser.add_argument('--local', action='store_true', help='never contact the pool')
    args = parser.parse_args()
    require(not os.getenv('CI') and not os.getenv('GITHUB_ACTIONS'), 'not for CI')
    require(Path.cwd() == Path(__file__).resolve().parents[1], 'run at the worktree root')
    def expired(*_):
        raise TimeoutError('pool deadline')
    signal.signal(signal.SIGALRM, expired)
    signal.alarm(4800)
    return precheck(Worktree(Path.cwd()), args.profile, WORK.parent / '.build-pool-v1', args.local)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError, subprocess.TimeoutExpired) as e:
        log('failed closed: ' + type(e).__name__)
        sys.exit(2)
