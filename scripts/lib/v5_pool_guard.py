"""OCV5-1466. Optional host-side *one job* supervisor, not a deploy hook.

Install separately, only as root's oc-v5-pool.service: Type=notify, WatchdogSec=5,
KillMode=control-group, TimeoutStopSec=3, SendSIGKILL=yes, RuntimeMaxSec=930,
Restart=no, NoNewPrivileges=yes. No shell, network listener or user-supplied argv.
The VM launcher MUST exec a foreground VMM, not delegate to a daemon. Nothing
here creates a VM, grants a permit, changes limits or takes a production lock.
"""
import fcntl
import grp
import json
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import subprocess
import sys
import time


PROC = Path('/proc')
UNIT = '/system.slice/oc-v5-pool.service'
CGROUP = Path('/sys/fs/cgroup' + UNIT)
DISK = Path('/var/lib/oc-v5-pool')
MUTATION = Path('/run/openclaude-v5/production-mutation.lock')
PERMIT = Path('/run/oc-v5-pool/permit.json')
LAUNCHER = Path('/usr/local/libexec/oc-v5-pool-vm-once')
GIB = 1024 ** 3
TTL = 900


class Denied(Exception):
    pass


def require(ok, why):
    if not ok:
        raise Denied(why)


def trusted(path):
    for p in path.parents:
        st = p.lstat()
        require(stat.S_ISDIR(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022, 'trust path')
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022, 'trust owner')
    return st


def unique_keys(pairs):
    doc = dict(pairs)
    require(len(doc) == len(pairs), 'ambiguous permit')
    return doc


def permission(doc, boot, now):
    # Local production monitor renews atomically every second from actual
    # probes, not from a cached green; unknown deploy intent is not idle.
    require(set(doc) == {'boot', 'sample_ms', 'job', 'healthy', 'latency_ok',
                         'isolated', 'deploy_pending', 'enabled'}, 'permit schema')
    require(doc['boot'] == boot and boot and type(doc['sample_ms']) is int
            and 0 <= now - doc['sample_ms'] <= 3000, 'stale permit')
    require(doc['healthy'] is True and doc['latency_ok'] is True and doc['isolated'] is True
            and doc['deploy_pending'] is False and doc['enabled'] is True, 'production priority')
    require(re.fullmatch('[a-f0-9]{32}', doc['job']), 'job')
    return doc['job']


def no_mutation(st, locks):
    # Inspect the kernel lock table; even a momentary shared flock could
    # reject a concurrent nonblocking production admission. Never do that.
    # Active non-waiting shared READ locks belong to the read-only 2-min
    # v5-monitor probe; any WRITE lock, queued waiter ('->'), or unknown mode
    # immediately preempts the pool.
    key = (os.major(st.st_dev), os.minor(st.st_dev), st.st_ino)
    for line in locks.splitlines():
        fields = line.split()
        waiting = len(fields) > 1 and fields[1] == '->'
        mode = fields[4 if waiting else 3]
        device = fields[6 if waiting else 5]
        major, minor, inode = device.split(':')
        if (int(major, 16), int(minor, 16), int(inode)) == key:
            require(not waiting and mode == 'READ', 'production mutation')


def limits(group, device):
    quota, period = map(int, (group / 'cpu.max').read_text().split())
    require(0 < period and 0 < quota <= 4 * period, 'CPU cap')
    for name, cap in [('cpu.weight', 10), ('memory.max', 8 * GIB),
                      ('memory.swap.max', 0), ('pids.max', 256)]:
        require(0 <= int((group / name).read_text()) <= cap, name)
    for line in (group / 'io.max').read_text().splitlines():
        dev, *fields = line.split()
        if dev == device:
            caps = dict(pair.split('=') for pair in fields)
            for key in ('rbps', 'wbps', 'riops', 'wiops'):
                require(0 < int(caps[key]) <= (32 * 1024 ** 2 if key.endswith('bps') else 500), 'I/O')
            return
    raise Denied('missing pool I/O limits')


def headroom(proc, starting):
    info = (proc / 'meminfo').read_text()
    free = re.search(r'^MemAvailable:\s+([0-9]+) kB$', info, re.M)
    # Reserve 12 GiB for production even with a fully populated guest.
    require(free and int(free[1]) * 1024 >= (20 if starting else 12) * GIB, 'memory')
    for name, ceiling in [('cpu', 10), ('memory', 1), ('io', 3)]:
        data = (proc / 'pressure' / name).read_text()
        metric = re.search(r'^some avg10=([0-9]+\.[0-9]+) ', data, re.M)
        require(metric and 0 <= float(metric[1]) < ceiling, 'pressure: ' + name)


def disk_ok(path):
    fs = os.statvfs(path)
    used = fs.f_blocks - fs.f_bfree
    require(used >= 0 and fs.f_bavail > 0 and
            100 * used < 85 * (used + fs.f_bavail), 'disk')


def admit(starting):
    require((PROC / 'self/cgroup').read_text().strip() == '0::' + UNIT
            and (PROC / '1/comm').read_text().strip() == 'systemd', 'host service')
    require(DISK.resolve(strict=True) == DISK and DISK.is_mount(), 'dedicated volume')
    dev = DISK.stat().st_dev
    require(dev != Path('/').stat().st_dev and dev != Path('/var').stat().st_dev, 'shared volume')
    limits(CGROUP, f'{os.major(dev)}:{os.minor(dev)}')
    for path in ('/', '/var', DISK):
        disk_ok(path)
    headroom(PROC, starting)
    require(trusted(PERMIT).st_size <= 1024, 'permit too large')
    doc = json.loads(PERMIT.read_bytes(), object_pairs_hook=unique_keys)
    boot = (PROC / 'sys/kernel/random/boot_id').read_text().strip()
    no_mutation(trusted(MUTATION), (PROC / 'locks').read_text())
    return permission(doc, boot, time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1000000)


def launch(job):
    trusted(LAUNCHER)
    uid = pwd.getpwnam('oc-pool-vm').pw_uid
    gid = grp.getgrnam('oc-pool-vm').gr_gid
    kvm = grp.getgrnam('kvm').gr_gid
    require(min(uid, gid, kvm) > 0, 'VM account')
    return subprocess.Popen([str(LAUNCHER)], cwd='/', stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            env={'PATH': '/usr/bin:/bin', 'OC_POOL_JOB': job},
                            user=uid, group=gid, extra_groups=[kvm],
                            umask=0o077, start_new_session=True)


def supervise(notify):
    job = admit(True)
    deadline = time.monotonic() + TTL
    child = launch(job)
    try:
        ready = False
        while True:
            require(time.monotonic() < deadline, 'job expired')
            require(admit(False) == job, 'job changed')
            if child.poll() is not None:
                return 0 if child.returncode == 0 else 75
            notify(b'WATCHDOG=1' if ready else b'READY=1\nWATCHDOG=1')
            ready = True
            time.sleep(1)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=2)


def main():
    try:
        require(len(sys.argv) == 1 and os.getuid() == os.geteuid() == 0, 'service only')
        require(os.environ.get('WATCHDOG_USEC') == '5000000', 'watchdog')
        require(re.search(r'^NoNewPrivs:\s+1$', (PROC / 'self/status').read_text(), re.M), 'privileges')
        addr = os.environ['NOTIFY_SOCKET']
        trusted(PERMIT)
        # Private, stable directory, not the periodically replaced permit inode.
        fd = os.open(PERMIT.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sd:
                sd.settimeout(0.5)
                sd.connect('\0' + addr[1:] if addr.startswith('@') else addr)
                return supervise(sd.send)
        finally:
            os.close(fd)
    except Exception as exc:
        print('pool unavailable:', exc if isinstance(exc, Denied) else type(exc).__name__, file=sys.stderr)
        return 75  # infrastructure backoff, never an accepted test result


if __name__ == '__main__':
    sys.exit(main())
