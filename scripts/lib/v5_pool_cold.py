"""OCV5-1625: persist only the measured v3-dev-sg cold CAS envelope.

Run python3 -I -B scripts/lib/v5_pool_cold.py [--apply|--verify|--rollback].
Default is read-only. Never restart a unit, remove a runtime property or read
service arguments. Rollback requires the original live cap to prevent pushing
a busy 6 GiB group down to the base unit's 1 GiB limit after a reboot.
"""
import argparse
import fcntl
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import tempfile

UNIT = 'openclaude-commercial-cold-cas-s3.service'
BASE = Path('/etc/systemd/system') / UNIT
RUNTIME = Path('/run/systemd/system.control') / (UNIT + '.d') / '50-MemoryMax.conf'
DROP = BASE.with_name(UNIT + '.d') / '40-ocv5-1625-cold.conf'
GROUP = Path('/sys/fs/cgroup/system.slice') / UNIT
# OCV5-1626 supersedes the original 4.5 GiB envelope. Never downsize it.
CAP = str(6 * 1024 ** 3)
# Relative, not absolute bandwidth or IOPS limits. Effect depends on scheduler.
WEIGHT = '80'
POLICY = f'# Managed by OCV5-1625\n[Service]\nMemoryMax={CAP}\nIOWeight={WEIGHT}\n'.encode()
PROPS = ('Id', 'FragmentPath', 'DropInPaths', 'NeedDaemonReload', 'ControlGroup',
         'ActiveState', 'SubState', 'MainPID', 'NRestarts', 'InvocationID', 'IOWeight', 'MemoryMax')


def require(ok, why):
    if not ok:
        raise RuntimeError(why)


def trusted(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(kind(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022
            and path.resolve(strict=True) == path, 'unexpected file type/ownership: ' + path.name)


def installed():
    if os.path.lexists(DROP.parent):
        trusted(DROP.parent, directory=True)
    if not os.path.lexists(DROP):
        return False
    trusted(DROP)
    require(DROP.read_bytes() == POLICY, 'foreign or edited policy: refusing to overwrite')
    return True


def runtime_cap():
    if not os.path.lexists(RUNTIME):
        return False
    trusted(RUNTIME)
    settings = [s.strip() for s in RUNTIME.read_text().splitlines()
                if s.strip() and not s.lstrip().startswith(('#', ';'))]
    require(settings == ['[Service]', 'MemoryMax=' + CAP], 'runtime property changed')
    return True


def ctl(*args):
    return subprocess.check_output(['/usr/bin/systemctl', *args], text=True, timeout=40,
                                   env={'PATH': '/usr/sbin:/usr/bin', 'LC_ALL': 'C'})


def verify(managed):
    require(installed() == managed, 'persistent policy mismatch')
    paths = {str(DROP)} if managed else set()
    if runtime_cap():
        paths.add(str(RUNTIME))
    require(paths, 'expected a previously validated 6 GiB cap')
    info = dict(line.split('=', 1) for line in
                ctl('show', '--property=' + ','.join(PROPS), UNIT).splitlines())
    require(info['Id'] == UNIT and info['FragmentPath'] == str(BASE)
            and info['ControlGroup'] == '/system.slice/' + UNIT
            and set(info['DropInPaths'].split()) == paths and info['NeedDaemonReload'] == 'no',
            'unit definition drift; not changing configuration')
    require(info['ActiveState'] == 'active' and info['SubState'] == 'running'
            and int(info['MainPID']) > 1 and info['InvocationID'], 'not running')
    require(info['MemoryMax'] == CAP == (GROUP / 'memory.max').read_text().strip(),
            'unverified memory cap')
    require(info['IOWeight'] == (WEIGHT if managed else '[not set]')
            and (GROUP / 'io.weight').read_text().strip() == 'default ' + (WEIGHT if managed else '100'),
            'unexpected systemd or cgroup I/O weight')
    events = dict(line.split() for line in (GROUP / 'memory.events').read_text().splitlines())
    return (info['MainPID'], info['NRestarts'], info['InvocationID'], events['oom'], events['oom_kill'])


def change(enable):
    if not enable:
        require(installed() and runtime_cap(), 'rollback requires the original runtime cap')
        DROP.unlink()
        return
    DROP.parent.mkdir(mode=0o755, exist_ok=True)
    trusted(DROP.parent, directory=True)
    # Publish a fully-written file without replacing a concurrently installed one.
    with tempfile.NamedTemporaryFile(dir=DROP.parent, prefix='.cold-') as tmp:
        tmp.write(POLICY)
        tmp.flush()
        os.fchmod(tmp.fileno(), 0o644)
        os.fsync(tmp.fileno())
        os.link(tmp.name, DROP)


def execute(action):
    require(socket.gethostname() == 'v3-dev-sg' and os.geteuid() == 0,
            'only root on v3-dev-sg may inspect/apply this policy')
    trusted(BASE.parent, directory=True)
    trusted(BASE)
    lock = os.open(BASE.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if action in ('apply', 'rollback'):
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        before = installed()
        identity = verify(before)
        require(action in ('dry-run', 'apply', 'rollback', 'verify'), 'invalid action')
        require(action != 'verify' or before, 'policy not installed')
        after = action == 'apply' if action in ('apply', 'rollback') else before
        if after != before:
            change(after)
            try:
                ctl('daemon-reload')
                require(verify(after) == identity, 'process identity or OOM counters changed')
            except (Exception, KeyboardInterrupt):
                change(before)
                ctl('daemon-reload')
                verify(before)
                raise
        print(f'{action}: persistent={after} pid={identity[0]} restarts={identity[1]} '
              f'oom_kill={identity[4]} MemoryMax={CAP} IOWeight={WEIGHT if after else "100"}')
    finally:
        os.close(lock)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    for name in ('apply', 'rollback', 'verify', 'dry-run'):
        modes.add_argument('--' + name, dest='action', action='store_const', const=name)
    try:
        execute(parser.parse_args().action or 'dry-run')
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        print('cold policy refused:', exc, file=sys.stderr)
        sys.exit(1)
