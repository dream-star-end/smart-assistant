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
import signal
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
HOST_MODES = frozenset({'commercial', 'standalone', 'site_db_shared'})


class Denied(Exception):
    pass


def require(ok, why):
    if not ok:
        raise Denied(why)


def host_mode():
    mode = os.environ.get('OC_POOL_HOST_MODE', 'commercial').strip() or 'commercial'
    require(mode in HOST_MODES, 'host mode')
    return mode


def _env_int(name, default, lo, hi):
    raw = os.environ.get(name, '').strip()
    if not raw:
        return default
    require(bool(re.fullmatch(r'[0-9]+', raw)), name)
    val = int(raw)
    require(lo <= val <= hi, name)
    return val


def _env_float(name, default, lo, hi):
    raw = os.environ.get(name, '').strip()
    if not raw:
        return default
    require(bool(re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', raw)), name)
    val = float(raw)
    require(lo < val <= hi, name)
    return val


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
    cpu_quota_max_pct = _env_int('OC_POOL_CPU_QUOTA_MAX_PCT', 400, 100, 1600)
    io_bps_max = _env_int('OC_POOL_IO_BPS_MAX', 32 * 1024 ** 2, 1024 ** 2, 512 * 1024 ** 2)
    io_iops_max = _env_int('OC_POOL_IO_IOPS_MAX', 500, 50, 10000)
    quota, period = map(int, (group / 'cpu.max').read_text().split())
    require(0 < period and 0 < quota * 100 <= cpu_quota_max_pct * period, 'CPU cap')
    for name, cap in [('cpu.weight', 10), ('memory.max', 8 * GIB),
                      ('memory.swap.max', 0), ('pids.max', 256)]:
        require(0 <= int((group / name).read_text()) <= cap, name)
    for line in (group / 'io.max').read_text().splitlines():
        dev, *fields = line.split()
        if dev == device:
            caps = dict(pair.split('=') for pair in fields)
            for key in ('rbps', 'wbps', 'riops', 'wiops'):
                require(0 < int(caps[key]) <= (io_bps_max if key.endswith('bps') else io_iops_max), 'I/O')
            return
    raise Denied('missing pool I/O limits')


def headroom(proc, starting):
    mode = host_mode()
    default_admit = 20 if mode == 'commercial' else 7
    default_run = 12 if mode == 'commercial' else 2
    mem_admit = _env_int('OC_POOL_MEM_ADMIT_GIB', default_admit, 1, 512)
    mem_run = _env_int('OC_POOL_MEM_RUN_GIB', default_run, 1, 512)
    require(mem_admit >= mem_run, 'memory bounds')
    info = (proc / 'meminfo').read_text()
    free = re.search(r'^MemAvailable:\s+([0-9]+) kB$', info, re.M)
    # Reserve production headroom (default 20/12 GiB on commercial, 7/2 GiB on non-commercial).
    require(free and int(free[1]) * 1024 >= (mem_admit if starting else mem_run) * GIB, 'memory')
    psi_caps = [
        ('cpu', _env_float('OC_POOL_PSI_CPU', 10.0, 0.0, 50.0)),
        ('memory', _env_float('OC_POOL_PSI_MEM', 1.0, 0.0, 20.0)),
        ('io', _env_float('OC_POOL_PSI_IO', 3.0, 0.0, 50.0)),
    ]
    for name, ceiling in psi_caps:
        data = (proc / 'pressure' / name).read_text()
        metric = re.search(r'^some avg10=([0-9]+\.[0-9]+) ', data, re.M)
        require(metric and 0 <= float(metric[1]) < ceiling, 'pressure: ' + name)


def disk_ok(path):
    fs = os.statvfs(path)
    used = fs.f_blocks - fs.f_bfree
    require(used >= 0 and fs.f_bavail > 0 and
            100 * used < 85 * (used + fs.f_bavail), 'disk')


def admit(starting):
    mode = host_mode()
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
    if mode == 'commercial':
        no_mutation(trusted(MUTATION), (PROC / 'locks').read_text())
    return permission(doc, boot, time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1000000)


def launch(job):
    trusted(LAUNCHER)
    uid = pwd.getpwnam('oc-pool-vm').pw_uid
    gid = grp.getgrnam('oc-pool-vm').gr_gid
    kvm = grp.getgrnam('kvm').gr_gid
    require(min(uid, gid, kvm) > 0, 'VM account')
    child_env = {'PATH': '/usr/bin:/bin', 'OC_POOL_JOB': job}
    if os.environ.get('OC_POOL_VM_VCPUS', '').strip():
        child_env['OC_POOL_VM_VCPUS'] = str(_env_int('OC_POOL_VM_VCPUS', 4, 1, 8))
    if os.environ.get('OC_POOL_VM_MEMORY_MIB', '').strip():
        child_env['OC_POOL_VM_MEMORY_MIB'] = str(_env_int('OC_POOL_VM_MEMORY_MIB', 6144, 2048, 8192))
    return subprocess.Popen([str(LAUNCHER)], cwd='/', stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            env=child_env,
                            user=uid, group=gid, extra_groups=[kvm],
                            umask=0o077, start_new_session=True)


def steal_yield_enabled():
    return host_mode() == 'site_db_shared' and os.environ.get('OC_POOL_STEAL_YIELD') == '1'


def cpu_ticks(proc=PROC):
    # The last two fields are already part of user/nice, not more ticks.
    with (proc / 'stat').open(encoding='ascii') as f:
        row = f.readline(512).split()
    require(len(row) >= 9 and row[0] == 'cpu' and all(x.isdecimal() for x in row[1:9]), 'cpu sample')
    return sum(map(int, row[1:9])), int(row[8])


def pace_job(job):
    if not steal_yield_enabled():
        return False
    try:
        marker = trusted(DISK / 'jobs' / job / 'ts-vcpus')
    except FileNotFoundError:
        return False
    require(marker.st_size == 2 and marker.st_nlink == 1, 'TS marker')
    return True


def supervise(notify):
    job = admit(True)
    deadline = time.monotonic() + TTL
    paced = pace_job(job)
    child = launch(job)
    try:
        ready = paused = False
        previous = None
        yields = 0
        while True:
            require(time.monotonic() < deadline, 'job expired')
            require(admit(False) == job, 'job changed')
            if child.poll() is not None:
                return 0 if child.returncode == 0 else 75
            notify(b'WATCHDOG=1' if ready else b'READY=1\nWATCHDOG=1')
            ready = True
            if paced:
                current = cpu_ticks()
                # Yield this foreground child only, never its supervisor or
                # the DB. Every resume follows a fresh full admit above.
                if paused:
                    child.send_signal(signal.SIGCONT)
                    paused = False
                elif previous is not None:
                    total, lost = current[0] - previous[0], current[1] - previous[1]
                    if total > 0 and lost * 100 >= total * 12:
                        child.send_signal(signal.SIGSTOP)
                        paused = True
                        yields += 1
                previous = current
            time.sleep(0.25 if paced else 1)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=2)
        if paced:
            print(f'pool_pace_v1 yields={yields}', file=sys.stderr, flush=True)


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
