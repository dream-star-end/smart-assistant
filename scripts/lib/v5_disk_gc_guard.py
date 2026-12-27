"""Fail-closed release fence for the personal daily collector (Linux only)."""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import stat
import subprocess
import sys
import time


PERSONAL_DEPLOY = Path('/run/openclaude-v5-selfhost/deploy.lock')
SLOTS = Path('/run/oc-host-cmd/slots')
PRESSURE = Path('/proc/pressure')


class Skip(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Skip(reason)


def identity(p):
    st = p.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, f'unsafe control file: {p.name}')
    return [st.st_dev, st.st_ino]


def try_lock(stack, path):
    key = identity(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    file = stack.enter_context(os.fdopen(fd, 'rb'))
    try:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise Skip(f'busy: {path.name}') from None
    st = os.fstat(file.fileno())
    require([st.st_dev, st.st_ino] == key == identity(path), 'lock replaced')


def compute_idle():
    """Probe occupied slots only. A queue ticket is not a running job."""
    root = SLOTS.lstat()
    require(stat.S_ISDIR(root.st_mode) and root.st_uid == os.geteuid()
            and not root.st_mode & 0o022, 'unsafe compute slots')
    for path in SLOTS.iterdir():
        if not path.name.startswith(('heavy-', 'medium-')):
            continue
        # After detach or gate exit metadata may outlive the flock. Never
        # reclaim it here; the selector is responsible for resolving it.
        require(path.suffix != '.meta', 'compute job or detached holder')
        if path.suffix == '.lock':
            with contextlib.ExitStack() as probe:
                try_lock(probe, path)
                # Publication may have raced readdir before the lock dropped.
                require(not os.path.lexists(path.with_suffix('.meta')), 'compute holder appeared')
    for resource in ('io', 'memory'):
        full = [s for s in (PRESSURE / resource).read_text().splitlines() if s.startswith('full ')]
        # Match the personal pressure check: full avg10 must be below 1%.
        require(len(full) == 1 and re.match(r'full +avg10=0\.[0-9]{2}(?: |$)', full[0]),
                f'busy or unknown {resource} pressure')


def evidence(locks, database, state):
    ids = [identity(p) for p in (*locks, database)]
    # A cutover may have completed *between* the two lock windows. Refuse
    # that plan even when its new phase also reads "committed".
    for p in (state, Path(__file__), Path(__file__).with_name('v5_disk_gc_tsx.py'),
              Path(__file__).parents[1] / 'v5-host-disk-gc.sh'):
        if p == state and not os.path.lexists(p):
            ids.append(None)
        else:
            ids.append([*identity(p), p.lstat().st_ctime_ns])
    return ids


def idle(database, state):
    # A split prepare or a reserved drive can own the release even with
    # deploy.lock open. Missing/malformed evidence is never an idle result.
    if os.path.lexists(state):
        identity(state)
        phases = [line for line in state.read_text().splitlines() if line.startswith('phase=')]
        require(phases == ['phase=committed'], 'cutover not committed')
    identity(database)
    uri = database.absolute().as_uri() + '?mode=ro'
    with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=0.1)) as db:
        active, = db.execute("""
          SELECT EXISTS(SELECT 1 FROM train WHERE resource='deploy:selfhost'
                        AND (status IS NULL OR status NOT IN ('committed','failed')))
              OR EXISTS(SELECT 1 FROM lease WHERE resource='deploy:selfhost'
                        AND status IN ('granted','registered'))
        """).fetchone()
        require(not active, 'release active or granted')


def verify_candidates(plan, protected, skipped_out=None):
    # GNU find emits the identity *at selection*, before du or any later
    # stage. Skip individual candidates that disappeared, changed metadata, or
    # became a symlink/unsafe type between selection and commit so one refreshed
    # log/cache file does not cancel the whole sweep. Structural errors or
    # protected paths still fail closed with Skip.
    records = plan.read_bytes().split(b'\0')
    require(records.pop() == b'' and len(records) % 2 == 0, 'malformed candidate list')
    roots = {os.path.realpath(p) for p in protected.read_bytes().split(b'\0') if p}
    protected_parents = set(roots)
    for p in roots:
        while p != b'/':
            p = os.path.dirname(p)
            protected_parents.add(p)

    def ns(value):
        seconds, fraction = value.split(b'.')
        return int(seconds) * 10**9 + int(fraction[:9].ljust(9, b'0'))

    skipped = []
    for stamp, path in zip(records[::2], records[1::2]):
        require(path.startswith(b'/') and path not in protected_parents,
                'unsafe candidate or protected child')
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            skipped.append((path, 'disappeared'))
            continue
        if not (stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode)):
            skipped.append((path, 'unsafe candidate type'))
            continue
        if os.path.realpath(path) != path:
            skipped.append((path, 'symlink or redirected path'))
            continue
        dev, ino, mtime, ctime, size = stamp.split(b':')
        if (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size) != (
                int(dev), int(ino), ns(mtime), ns(ctime), int(size)):
            skipped.append((path, 'candidate changed'))
            continue
    if skipped_out is not None:
        skipped_out.write_bytes(b''.join(path + b'\0' for path, _ in skipped))
    for path, reason in skipped:
        print(f'[disk-gc] skipped candidate ({reason}): {os.fsdecode(path)}', file=sys.stderr)
    return [path for path, _ in skipped]


def guard(mode, deploy, database, state, private):
    snapshot = private / 'release.json'
    locks = [deploy, deploy.with_name('prepare.lock'), deploy.with_name('deploy.lock.prewarm')]
    if mode == 'validate':
        verify_candidates(
            private / 'candidates.nul',
            private / 'protected.nul',
            private / 'skipped-candidates.nul',
        )
        idle(database, state)
        require(evidence(locks, database, state) == json.loads(snapshot.read_text()), 'plan drift')
        return
    require(mode in ('probe', 'commit'), 'bad operation')
    # Read the complete, shell-quoted closure BEFORE taking a release lock.
    program = None
    if mode == 'commit':
        program = sys.stdin.buffer.read()
        require(program.endswith(b'\ncommit_gc </dev/null\n'), 'incomplete commit')
    # OCV5-1657. No drain under an admission lock. The real SSH gate
    # acquires its slot BEFORE the shared deploy.lock probe. Work admitted
    # in this gap must therefore be visible on the second pass; later
    # arrivals cannot start until the existing bounded commit finishes.
    personal_commit = mode == 'commit' and deploy == PERSONAL_DEPLOY
    if personal_commit:
        compute_idle()
    with contextlib.ExitStack() as stack:
        started = time.monotonic()
        # Bound even the SQLite probe before handing off to the command timer.
        signal.alarm(3)
        for path in locks:
            try_lock(stack, path)
        if personal_commit:
            compute_idle()
        idle(database, state)
        ids = evidence(locks, database, state)
        if mode == 'probe':
            snapshot.write_text(json.dumps(ids))
            return
        require(ids == json.loads(snapshot.read_text()), 'control files replaced')
        signal.alarm(0)
        # The parent alone owns release locks. No subprocess (including
        # Docker helpers or a detached grandchild) can pin a descriptor.
        # Group timeout is a failure, NOT a zero-write SAFE_SKIP.
        result = subprocess.run(['timeout', '--kill-after=2s', '25s',
                                 'bash', '-Eeuo', 'pipefail', '-s'], input=program,
                                close_fds=True)
        elapsed = time.monotonic() - started
        print(f'[disk-gc] commit_seconds={elapsed:.3f} rc={result.returncode}', file=sys.stderr)
        if result.returncode:
            raise SystemExit(result.returncode if result.returncode > 0 else 1)


if __name__ == '__main__':
    try:
        guard(sys.argv[1], *map(Path, sys.argv[2:]))
    except (OSError, ValueError, Skip, sqlite3.Error) as exc:
        print(f'SAFE-SKIP: v5-host-disk-gc: {exc}', file=sys.stderr)
        sys.exit(75)
