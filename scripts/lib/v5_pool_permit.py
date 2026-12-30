#!/usr/bin/env python3
"""OCV5-1470 / OCV5-1563. Host-side 1-second real-probe permit daemon (oc-v5-pool-permit.service).

Runs as root on the build-pool host. Supports three host modes via OC_POOL_HOST_MODE:
- commercial (default): probes commercial deploy state, active-slot and egress health/latency,
  monitor state, production mutation lock (/proc/locks only -- NEVER flock), release queue DB,
  disk usage, memory headroom (20/12 GiB), PSI pressure, mount isolation, and kill switch.
- standalone: skips commercial probes; enforces /dev/kvm, dedicated mount, kill switch,
  disk <85%, PSI, and configurable memory headroom (default 7/2 GiB).
- site_db_shared: standalone probes plus live Site DB escort probes (local PostgreSQL
  SELECT 1 health/latency <= OC_POOL_PG_MAX_MS, openclaude-site-db-agent active, and
  oc-site-db-backup / pg_dump admission pause).

Exposes a root-only control socket (/run/oc-v5-pool/permit-ctl.sock) so the
restricted ingress daemon can acquire/release a single 32-hex job permit, and
atomically rewrites /run/oc-v5-pool/permit.json every second. Any probe failure
immediately revokes the permit so v5_pool_guard.py kills the VM within <=1s.
"""
from dataclasses import dataclass, field, replace
import json
import os
from pathlib import Path
import pwd
import re
import select
import signal
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

GIB = 1024 ** 3
HEX32_RE = re.compile(r'^[a-f0-9]{32}$')
CTL_LIMIT = 512
HTTP_BODY_LIMIT = 65536
MONITOR_SIZE_LIMIT = 1024 * 1024
HOST_MODES = frozenset({'commercial', 'standalone', 'site_db_shared'})
BACKUP_PROC_NAMES = frozenset({
    'oc-site-db-backup',
    'oc-site-db-backup.sh',
    'pg_dump',
    'pg_dumpall',
    'pg_basebackup',
})
# Non-host repo/process warning checks allowed to be bad without blocking the build pool.
NON_HOST_MONITOR_CHECKS = frozenset({'ci_base_red', 'gate_waivers', 'friction_pipeline'})
DEFAULT_DEPLOY_MARKERS = (
    Path('/run/openclaude-v5/planned-maintenance.json'),
    Path('/opt/openclaude/openclaude-v5-releases/.mutation-lane-inflight'),
    Path('/opt/openclaude/openclaude-v5-releases/.manual-recovery-required'),
)


@dataclass
class PermitConfig:
    host_mode: str = 'commercial'
    proc: Path = Path('/proc')
    disk: Path = Path('/var/lib/oc-v5-pool')
    disk_paths: tuple = (Path('/'), Path('/var'), Path('/var/lib/oc-v5-pool'))
    kvm_dev: Path = Path('/dev/kvm')
    mutation_lock: Path = Path('/run/openclaude-v5/production-mutation.lock')
    monitor_state: Path = Path('/var/lib/openclaude-v5/monitor-state.json')
    release_queue_db: Path = Path('/var/lib/openclaude-v5/development-release-queue.db')
    require_release_queue_db: bool = False
    disabled_flag: Path = Path('/etc/openclaude/oc-v5-pool.disabled')
    env_file: Path = Path('/etc/openclaude/commercial-v5.env')
    database_url: str = ''
    deploy_markers: tuple = DEFAULT_DEPLOY_MARKERS
    slot_urls: dict = field(default_factory=lambda: {
        'A': 'http://127.0.0.1:18790/healthz',
        'B': 'http://127.0.0.1:18795/healthz',
    })
    egress_url: str = 'http://172.31.0.1:18892/internal/v5/egress-health'
    permit_path: Path = Path('/run/oc-v5-pool/permit.json')
    ctl_sock: Path = Path('/run/oc-v5-pool/permit-ctl.sock')
    allowed_uid: int = 0
    health_latency_max_ms: int = 1000
    http_timeout_sec: float = 1.0
    monitor_max_age_sec: int = 300
    disk_max_pct: int = 85
    mem_admit_gib: int = None
    mem_run_gib: int = None
    psi_cpu_max: float = 10.0
    psi_mem_max: float = 1.0
    psi_io_max: float = 3.0
    site_db_pg_max_ms: int = 150
    site_db_pg_user: str = 'postgres'
    site_db_agent_unit: str = 'openclaude-site-db-agent.service'
    systemctl_bin: str = 'systemctl'
    job_ttl_sec: int = 930
    tick_sec: float = 1.0
    psql_bin: str = 'psql'
    pg_timeout_sec: float = 1.5
    deploy_state_probe: object = None
    http_probe: object = None
    site_db_pg_probe: object = None
    site_db_agent_probe: object = None
    site_db_backup_probe: object = None

    def __post_init__(self):
        if self.host_mode not in HOST_MODES:
            raise ValueError(f'invalid host_mode: {self.host_mode}')
        if self.mem_admit_gib is None:
            self.mem_admit_gib = 20 if self.host_mode == 'commercial' else 7
        if self.mem_run_gib is None:
            self.mem_run_gib = 12 if self.host_mode == 'commercial' else 2


@dataclass
class ProbeResult:
    boot: str
    sample_ms: int
    healthy: bool
    latency_ok: bool
    isolated: bool
    deploy_pending: bool
    enabled: bool
    reasons: list = field(default_factory=list)

    @property
    def admissible(self):
        return (self.enabled is True and self.isolated is True
                and self.healthy is True and self.latency_ok is True
                and self.deploy_pending is False)


def unique_keys(pairs):
    doc = dict(pairs)
    if len(doc) != len(pairs):
        raise ValueError('duplicate key')
    return doc


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':'), allow_nan=False)


def trusted_file(path, required_uid=0):
    for parent in path.parents:
        st = parent.lstat()
        if not (stat.S_ISDIR(st.st_mode) and st.st_uid == required_uid and not st.st_mode & 0o022):
            raise PermissionError('untrusted parent: ' + str(parent))
    st = path.lstat()
    if not (stat.S_ISREG(st.st_mode) and st.st_uid == required_uid and not st.st_mode & 0o022):
        raise PermissionError('untrusted file: ' + str(path))
    return st


def boot_id(proc):
    val = (proc / 'sys/kernel/random/boot_id').read_text(encoding='ascii').strip()
    if not val:
        raise ValueError('empty boot_id')
    return val


def boottime_ms():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000


def read_database_url(cfg):
    if cfg.database_url:
        return cfg.database_url
    raw = cfg.env_file.read_text(encoding='utf-8')
    for line in raw.splitlines():
        line = line.strip()
        if line.startswith('export '):
            line = line[7:].strip()
        if line.startswith('DATABASE_URL='):
            val = line.split('=', 1)[1].strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            return val
    return ''


def probe_deploy_state(cfg):
    """Query PG deploy_state directly (no caching). Requires phase='stable' and empty candidate_slot."""
    if cfg.deploy_state_probe is not None:
        return cfg.deploy_state_probe(cfg)
    try:
        dburl = read_database_url(cfg)
        if not dburl:
            return False, None, 'missing DATABASE_URL'
        env = {
            'PATH': '/usr/local/bin:/usr/bin:/bin',
            'PGCONNECT_TIMEOUT': '1',
            'PGOPTIONS': '-c statement_timeout=800',
        }
        sql = (
            "SELECT phase || '|' || active_slot || '|' || "
            "coalesce(candidate_slot,'') || '|' || coalesce(candidate_release,'') "
            "FROM deploy_state WHERE singleton = true LIMIT 1;"
        )
        proc = subprocess.run(
            [cfg.psql_bin, dburl, '-X', '-v', 'ON_ERROR_STOP=1', '-tAq', '-c', sql],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            timeout=cfg.pg_timeout_sec,
            check=False,
        )
        if proc.returncode != 0:
            return False, None, f'psql rc={proc.returncode}'
        lines = [ln.strip() for ln in proc.stdout.decode('utf-8', 'strict').splitlines() if ln.strip()]
        if len(lines) != 1:
            return False, None, 'deploy_state missing row'
        parts = lines[0].split('|')
        if len(parts) != 4:
            return False, None, 'deploy_state malformed'
        phase, active_slot, cand_slot, cand_rel = parts
        if active_slot not in cfg.slot_urls:
            return False, None, 'invalid active_slot'
        if phase != 'stable' or cand_slot or cand_rel:
            return False, active_slot, f'deploy phase={phase} candidate={cand_slot or cand_rel}'
        return True, active_slot, 'ok'
    except Exception as exc:
        return False, None, f'deploy_state error: {type(exc).__name__}'


def probe_http_json(url, timeout_sec, max_latency_ms, validator):
    """Fresh unproxied HTTP GET with strict 200, JSON validation, and latency ceiling."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(url, method='GET')
    start = time.monotonic()
    try:
        with opener.open(req, timeout=timeout_sec) as resp:
            status = getattr(resp, 'status', resp.getcode())
            body = resp.read(HTTP_BODY_LIMIT + 1)
        elapsed_ms = int((time.monotonic() - start) * 1000)
        if status != 200 or len(body) > HTTP_BODY_LIMIT:
            return False, False, f'http status={status}'
        doc = json.loads(body.decode('utf-8', 'strict'), object_pairs_hook=unique_keys)
        if not validator(doc):
            return False, elapsed_ms <= max_latency_ms, 'invalid health payload'
        if elapsed_ms > max_latency_ms:
            return True, False, f'latency {elapsed_ms}ms>{max_latency_ms}ms'
        return True, True, 'ok'
    except (urllib.error.URLError, TimeoutError, socket.timeout, OSError, ValueError) as exc:
        return False, False, f'http error: {type(exc).__name__}'


def probe_slot_and_egress(cfg, active_slot):
    if not active_slot or active_slot not in cfg.slot_urls:
        return False, False, ['active slot unknown']
    reasons = []
    fn = cfg.http_probe or probe_http_json
    slot_ok, slot_lat, slot_why = fn(
        cfg.slot_urls[active_slot],
        cfg.http_timeout_sec,
        cfg.health_latency_max_ms,
        lambda d: isinstance(d, dict) and d.get('ok') is True and d.get('channel') == 'v5',
    )
    if not slot_ok:
        reasons.append(f'slot {active_slot} unhealthy: {slot_why}')
    elif not slot_lat:
        reasons.append(f'slot {active_slot} slow: {slot_why}')

    eg_ok, eg_lat, eg_why = fn(
        cfg.egress_url,
        cfg.http_timeout_sec,
        cfg.health_latency_max_ms,
        lambda d: isinstance(d, dict) and d.get('ok') is True and d.get('role') == 'egress',
    )
    if not eg_ok:
        reasons.append(f'egress unhealthy: {eg_why}')
    elif not eg_lat:
        reasons.append(f'egress slow: {eg_why}')

    return (slot_ok and eg_ok), (slot_lat and eg_lat), reasons


def probe_monitor_state(cfg, now_wall=None):
    """Verify monitor-state.json is regular, fresh (<=300s), non-empty, and has zero bad items."""
    try:
        st = cfg.monitor_state.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > MONITOR_SIZE_LIMIT:
            return False, False, 'monitor state invalid file'
        now = time.time() if now_wall is None else now_wall
        age = now - st.st_mtime
        if age < -5 or age > cfg.monitor_max_age_sec:
            return False, False, f'monitor state stale ({int(age)}s)'
        doc = json.loads(cfg.monitor_state.read_bytes().decode('utf-8', 'strict'), object_pairs_hook=unique_keys)
        checks = doc.get('checks') if isinstance(doc, dict) else None
        if not isinstance(checks, dict) or not checks:
            return False, False, 'monitor state empty checks'
        bad = []
        planned = []
        host_ok_count = 0
        for name, entry in checks.items():
            if not isinstance(entry, dict):
                return False, False, f'monitor check malformed: {name}'
            status = entry.get('status')
            if status == 'bad':
                if name not in NON_HOST_MONITOR_CHECKS:
                    bad.append(name)
            elif status == 'planned':
                planned.append(name)
            elif status == 'ok':
                if name not in NON_HOST_MONITOR_CHECKS:
                    host_ok_count += 1
            else:
                return False, False, f'monitor unknown status: {name}={status}'
        if bad:
            return False, bool(planned), 'monitor bad: ' + ','.join(sorted(bad))
        if planned:
            return True, True, 'monitor planned: ' + ','.join(sorted(planned))
        if host_ok_count == 0:
            return False, False, 'monitor state missing host checks'
        return True, False, 'ok'
    except Exception as exc:
        return False, False, f'monitor state error: {type(exc).__name__}'


def probe_no_mutation_lock(cfg):
    """Inspect /proc/locks for production-mutation.lock exclusive/waiting holders; NEVER call flock().

    Active non-waiting shared READ locks belong to the read-only 2-min v5-monitor probe;
    any WRITE lock, queued waiter ('->'), or unrecognized mode is treated as a mutation.
    """
    try:
        st = trusted_file(cfg.mutation_lock, required_uid=cfg.allowed_uid)
        key = (os.major(st.st_dev), os.minor(st.st_dev), st.st_ino)
        locks = (cfg.proc / 'locks').read_text(encoding='ascii')
        for line in locks.splitlines():
            fields = line.split()
            if len(fields) < 6:
                continue
            waiting = fields[1] == '->'
            dev_idx = 6 if waiting else 5
            mode_idx = 4 if waiting else 3
            if len(fields) <= dev_idx:
                continue
            parts = fields[dev_idx].split(':')
            if len(parts) != 3:
                continue
            major, minor, inode = parts
            if (int(major, 16), int(minor, 16), int(inode)) == key:
                if waiting or fields[mode_idx] != 'READ':
                    return False, 'production mutation lock held'
        return True, 'ok'
    except Exception as exc:
        return False, f'mutation lock error: {type(exc).__name__}'


def probe_release_queue(cfg):
    """Check development-release-queue.db read-only for active/queued releases."""
    if not os.path.lexists(cfg.release_queue_db):
        if cfg.require_release_queue_db:
            return False, 'release queue db missing'
        return True, 'ok'
    try:
        st = cfg.release_queue_db.lstat()
        if not stat.S_ISREG(st.st_mode):
            return False, 'release queue db not regular file'
        uri = f'file:{cfg.release_queue_db}?mode=ro'
        conn = sqlite3.connect(uri, uri=True, timeout=0.5)
        try:
            row = conn.execute(
                "SELECT COUNT(*) FROM release_queue_jobs WHERE status IN ('active', 'queued')"
            ).fetchone()
            count = int(row[0]) if row else 1
            if count != 0:
                return False, f'release queue has {count} active/queued item(s)'
            return True, 'ok'
        finally:
            conn.close()
    except Exception as exc:
        return False, f'release queue error: {type(exc).__name__}'


def probe_deploy_markers(cfg):
    for marker in cfg.deploy_markers:
        if os.path.lexists(marker):
            return False, f'deploy marker present: {marker.name}'
    return True, 'ok'


def probe_isolated(cfg):
    try:
        disk = cfg.disk
        if disk.resolve(strict=True) != disk or not disk.is_mount():
            return False, 'pool disk not dedicated mount'
        dev = disk.stat().st_dev
        if dev == Path('/').stat().st_dev or dev == Path('/var').stat().st_dev:
            return False, 'pool disk shares system device'
        kvm_st = cfg.kvm_dev.stat()
        if not stat.S_ISCHR(kvm_st.st_mode):
            return False, 'missing /dev/kvm char device'
        return True, 'ok'
    except Exception as exc:
        return False, f'isolation error: {type(exc).__name__}'


def probe_disks(cfg):
    try:
        for path in cfg.disk_paths:
            fs = os.statvfs(path)
            used = fs.f_blocks - fs.f_bfree
            total_avail = used + fs.f_bavail
            if used < 0 or fs.f_bavail <= 0 or total_avail <= 0:
                return False, f'disk full: {path}'
            if 100 * used >= cfg.disk_max_pct * total_avail:
                return False, f'disk >= {cfg.disk_max_pct}%: {path}'
        return True, 'ok'
    except Exception as exc:
        return False, f'disk error: {type(exc).__name__}'


def _resolve_psql_bin(psql_bin):
    if psql_bin != 'psql':
        return psql_bin
    pg_base = Path('/usr/lib/postgresql')
    if pg_base.is_dir():
        for cand in sorted(pg_base.glob('*/bin/psql'), reverse=True):
            if cand.is_file() and os.access(cand, os.X_OK):
                return str(cand)
    return psql_bin


class LocalPgProbe:
    r"""Keep only the CLI warm. A fresh backend + SELECT 1 for every sample.

    The permit daemon serializes probes. stdin accepts only these constant
    commands, psql has no startup files/prompt, and a failed \connect in a
    non-interactive script with ON_ERROR_STOP cannot use the old connection.
    No retry, grace window or last-known-good result on timeout.
    """
    def __init__(self):
        self.client = None
        self._retiring = None

    def _retire(self):
        # The permit loop must publish a denial immediately, even if the
        # kernel cannot finish killing psql yet. Both pipes are unbuffered.
        child, self.client = self.client, None
        if child is not None:
            self._retiring = child
            try:
                child.kill()
            except OSError:
                pass
            for pipe in (child.stdin, child.stdout):
                try:
                    pipe.close()
                except OSError:
                    pass

    def _reap(self, *, shutdown=False):
        child = self._retiring
        if child is not None:
            try:
                if shutdown:
                    child.wait(timeout=0.5)
                elif child.poll() is None:
                    return False
            except (OSError, subprocess.TimeoutExpired):
                return False
            self._retiring = None
        return True

    def close(self):
        # Called after the daemon's shutdown revocation, not on the hot path.
        self._retire()
        self._reap(shutdown=True)

    def __call__(self, cfg):
        if (cfg.host_mode != 'site_db_shared' or cfg.database_url or not cfg.site_db_pg_user
                or os.geteuid() != 0 or not 10 <= cfg.site_db_pg_max_ms <= 5000):
            return False, False, 'site_db pg local configuration'
        start = time.monotonic()
        deadline = start + min(cfg.pg_timeout_sec, cfg.site_db_pg_max_ms / 1000)
        # Serialize retirement with the next sample: at most one child,
        # including a still-exiting client, and no stale result or retry.
        if not self._reap():
            return False, False, 'site_db pg cleanup pending'
        try:
            if self.client is None:
                pw = pwd.getpwnam(cfg.site_db_pg_user)
                if pw.pw_uid == 0 or pw.pw_gid == 0:
                    raise ValueError('expected non-root PG user')
                self.client = subprocess.Popen(
                    [_resolve_psql_bin(cfg.psql_bin), '-X', '-w', '-v', 'ON_ERROR_STOP=1', '-tAq'],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    bufsize=0, user=pw.pw_uid, group=pw.pw_gid, extra_groups=[],
                    env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'PGCONNECT_TIMEOUT': '1',
                         'PGOPTIONS': f'-c statement_timeout={max(500, cfg.site_db_pg_max_ms * 2)}'})
                command = b'SELECT 1;\n'
            else:
                command = b'\\connect\nSELECT 1;\n'
            child = self.client
            if child.poll() is not None or select.select([child.stdout], [], [], 0)[0]:
                raise RuntimeError('invalid probe state')
            if child.stdin.write(command) != len(command):
                raise RuntimeError('short write')
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([child.stdout], [], [], remaining)[0]:
                raise TimeoutError()
            if os.read(child.stdout.fileno(), 16) != b'1\n' or child.poll() is not None:
                raise RuntimeError('invalid answer')
            if time.monotonic() > deadline:
                raise TimeoutError()
            return True, True, 'ok'
        except Exception as exc:
            self._retire()
            return False, False, ('site_db pg slow' if isinstance(exc, TimeoutError)
                                  else 'site_db pg probe failed')


def probe_site_db_pg(cfg):
    """Non-blocking local PostgreSQL SELECT 1 liveness and latency probe for site_db_shared hosts."""
    if cfg.site_db_pg_probe is not None:
        return cfg.site_db_pg_probe(cfg)
    try:
        if type(cfg.site_db_pg_max_ms) is not int or cfg.site_db_pg_max_ms <= 0:
            return False, False, 'invalid site_db_pg_max_ms'
        psql_bin = _resolve_psql_bin(cfg.psql_bin)
        stmt_timeout_ms = max(500, cfg.site_db_pg_max_ms * 2)
        env = {
            'PATH': '/usr/local/bin:/usr/bin:/bin',
            'PGCONNECT_TIMEOUT': '1',
            'PGOPTIONS': f'-c statement_timeout={stmt_timeout_ms}',
        }
        cmd = [psql_bin]
        popen_kwargs = {}
        if cfg.database_url:
            cmd.append(cfg.database_url)
        elif os.geteuid() == 0 and cfg.site_db_pg_user:
            pw = pwd.getpwnam(cfg.site_db_pg_user)
            popen_kwargs['user'] = pw.pw_uid
            popen_kwargs['group'] = pw.pw_gid
            popen_kwargs['extra_groups'] = []
        cmd.extend(['-X', '-v', 'ON_ERROR_STOP=1', '-tAq', '-c', 'SELECT 1;'])
        timeout = min(cfg.pg_timeout_sec, max(0.5, cfg.site_db_pg_max_ms / 1000.0 + 0.35))
        start = time.monotonic()
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            timeout=timeout,
            check=False,
            **popen_kwargs,
        )
        elapsed_ms = int((time.monotonic() - start) * 1000)
        if proc.returncode != 0:
            return False, False, f'site_db pg rc={proc.returncode}'
        out = proc.stdout.decode('utf-8', 'strict').strip()
        if out != '1':
            return False, False, 'site_db pg unexpected result'
        if elapsed_ms > cfg.site_db_pg_max_ms:
            return True, False, f'site_db pg slow: {elapsed_ms}ms>{cfg.site_db_pg_max_ms}ms'
        return True, True, 'ok'
    except subprocess.TimeoutExpired:
        return False, False, 'site_db pg timeout'
    except Exception as exc:
        return False, False, f'site_db pg error: {type(exc).__name__}'


def probe_site_db_agent(cfg):
    """Verify openclaude-site-db-agent.service is active on site_db_shared hosts."""
    if cfg.site_db_agent_probe is not None:
        return cfg.site_db_agent_probe(cfg)
    try:
        proc = subprocess.run(
            [cfg.systemctl_bin, 'is-active', '--quiet', cfg.site_db_agent_unit],
            # systemctl is not the watchdog owner. Do not pass it NOTIFY_SOCKET.
            env={'PATH': '/usr/local/bin:/usr/bin:/bin'},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=1.0,
            check=False,
        )
        if proc.returncode != 0:
            return False, f'site_db agent inactive: {cfg.site_db_agent_unit}'
        return True, 'ok'
    except Exception as exc:
        return False, f'site_db agent error: {type(exc).__name__}'


def probe_site_db_backup_idle(cfg):
    """Scan /proc for active oc-site-db-backup or pg_dump processes to pause new admission."""
    if cfg.site_db_backup_probe is not None:
        return cfg.site_db_backup_probe(cfg)
    try:
        self_pid = str(os.getpid())
        for entry in cfg.proc.iterdir():
            name = entry.name
            if not name.isdigit() or name == self_pid:
                continue
            try:
                raw = (entry / 'cmdline').read_bytes()
            except OSError:
                continue
            if not raw:
                continue
            for token in raw.split(b'\x00'):
                if not token:
                    continue
                base = os.path.basename(token.decode('utf-8', 'replace'))
                if base in BACKUP_PROC_NAMES:
                    return False, f'site_db backup active: {base}'
        return True, 'ok'
    except Exception as exc:
        return False, f'site_db backup probe error: {type(exc).__name__}'


def probe_headroom(cfg, starting):
    try:
        if (type(cfg.mem_admit_gib) is not int or type(cfg.mem_run_gib) is not int
                or cfg.mem_run_gib < 1 or cfg.mem_admit_gib < cfg.mem_run_gib):
            return False, 'invalid memory threshold'
        info = (cfg.proc / 'meminfo').read_text(encoding='ascii')
        free = re.search(r'^MemAvailable:\s+([0-9]+) kB$', info, re.M)
        min_gib = cfg.mem_admit_gib if starting else cfg.mem_run_gib
        if not free or int(free[1]) * 1024 < min_gib * GIB:
            return False, f'MemAvailable < {min_gib} GiB'
        for name, ceiling in (
            ('cpu', cfg.psi_cpu_max),
            ('memory', cfg.psi_mem_max),
            ('io', cfg.psi_io_max),
        ):
            if ceiling <= 0:
                return False, f'invalid psi {name} ceiling'
            data = (cfg.proc / 'pressure' / name).read_text(encoding='ascii')
            metric = re.search(r'^some avg10=([0-9]+\.[0-9]+) ', data, re.M)
            if not metric or not (0 <= float(metric[1]) < ceiling):
                return False, f'psi {name} >= {ceiling}'
        return True, 'ok'
    except Exception as exc:
        return False, f'headroom error: {type(exc).__name__}'


def run_probes(cfg, starting=True, now_wall=None):
    reasons = []
    if cfg.host_mode not in HOST_MODES:
        return ProbeResult(
            boot='',
            sample_ms=boottime_ms(),
            healthy=False,
            latency_ok=False,
            isolated=False,
            deploy_pending=True,
            enabled=False,
            reasons=[f'invalid host_mode: {cfg.host_mode}'],
        )
    try:
        host_boot = boot_id(cfg.proc)
    except Exception as exc:
        host_boot = ''
        reasons.append(f'boot_id error: {type(exc).__name__}')

    enabled = not os.path.lexists(cfg.disabled_flag)
    if not enabled:
        reasons.append('kill-switch present')

    isolated, iso_why = probe_isolated(cfg)
    if not isolated:
        reasons.append(iso_why)

    disks_ok, disk_why = probe_disks(cfg)
    if not disks_ok:
        reasons.append(disk_why)

    headroom_ok, hr_why = probe_headroom(cfg, starting=starting)
    if not headroom_ok:
        reasons.append(hr_why)

    if cfg.host_mode == 'commercial':
        ds_ok, active_slot, ds_why = probe_deploy_state(cfg)
        if not ds_ok:
            reasons.append(ds_why)

        mut_ok, mut_why = probe_no_mutation_lock(cfg)
        if not mut_ok:
            reasons.append(mut_why)

        rq_ok, rq_why = probe_release_queue(cfg)
        if not rq_ok:
            reasons.append(rq_why)

        mk_ok, mk_why = probe_deploy_markers(cfg)
        if not mk_ok:
            reasons.append(mk_why)

        mon_ok, mon_planned, mon_why = probe_monitor_state(cfg, now_wall=now_wall)
        if not mon_ok or mon_planned:
            reasons.append(mon_why)

        http_ok, lat_ok, http_reasons = probe_slot_and_egress(cfg, active_slot)
        reasons.extend(http_reasons)

        deploy_pending = not (ds_ok and mut_ok and rq_ok and mk_ok and not mon_planned)
        healthy = bool(host_boot) and mon_ok and http_ok and disks_ok and headroom_ok
    elif cfg.host_mode == 'standalone':
        deploy_pending = False
        lat_ok = True
        healthy = bool(host_boot) and disks_ok and headroom_ok
    else:  # site_db_shared
        pg_ok, pg_lat_ok, pg_why = probe_site_db_pg(cfg)
        if not pg_ok or not pg_lat_ok:
            reasons.append(pg_why)

        agent_ok, agent_why = probe_site_db_agent(cfg)
        if not agent_ok:
            reasons.append(agent_why)

        backup_idle, backup_why = probe_site_db_backup_idle(cfg)
        if starting and not backup_idle:
            reasons.append(backup_why)

        deploy_pending = (not backup_idle) if starting else False
        lat_ok = pg_lat_ok
        healthy = bool(host_boot) and pg_ok and agent_ok and disks_ok and headroom_ok

    return ProbeResult(
        boot=host_boot,
        sample_ms=boottime_ms(),
        healthy=healthy,
        latency_ok=lat_ok,
        isolated=isolated,
        deploy_pending=deploy_pending,
        enabled=enabled,
        reasons=reasons,
    )


def build_permit_doc(probe, job=''):
    return {
        'boot': probe.boot,
        'sample_ms': probe.sample_ms,
        'job': job,
        'healthy': probe.healthy,
        'latency_ok': probe.latency_ok,
        'isolated': probe.isolated,
        'deploy_pending': probe.deploy_pending,
        'enabled': probe.enabled,
    }


def write_permit_atomic(permit_path, doc):
    permit_path.parent.mkdir(parents=True, exist_ok=True)
    payload = (encode(doc) + '\n').encode('ascii')
    if len(payload) > 1024:
        raise ValueError('permit exceeds 1024 bytes')
    tmp = permit_path.parent / f'.{permit_path.name}.tmp.{os.getpid()}.{threading.get_ident()}'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, payload)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, permit_path)


def sd_notify(msg):
    addr = os.environ.get('NOTIFY_SOCKET')
    if not addr:
        return
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sd:
            sd.settimeout(0.5)
            sd.connect('\0' + addr[1:] if addr.startswith('@') else addr)
            sd.send(msg)
    except OSError:
        pass


class PermitDaemon:
    def __init__(self, cfg, probe_fn=None):
        self.cfg = cfg
        self.probe_fn = probe_fn or run_probes
        self._lock = threading.RLock()
        self.active_job = None
        self.job_deadline = 0.0
        self.last_probe = None
        self._pg_slow_until = 0.0
        self._stop = threading.Event()

    def _probe(self, starting):
        # Probe on every tick, even during cooldown. A single lucky green
        # sample after a slow reconnect is not enough to start prewarming.
        # Running jobs retain the exact same instantaneous revocation rule.
        res = self.probe_fn(self.cfg, starting=starting)
        if self.cfg.host_mode == 'site_db_shared':
            if not res.latency_ok:
                self._pg_slow_until = time.monotonic() + 120
            elif starting and res.admissible and time.monotonic() < self._pg_slow_until:
                return replace(res, latency_ok=False, reasons=[*res.reasons, 'site_db pg recovering'])
        return res

    def tick(self):
        with self._lock:
            starting = self.active_job is None
            res = self._probe(starting)
            self.last_probe = res
            if self.active_job is not None:
                if not res.admissible or time.monotonic() >= self.job_deadline:
                    # The guard may be reaped before it can log a revoked
                    # permit. Report only bounded categories, never probe text.
                    names = ('psi io ', 'psi cpu ', 'psi memory ', 'site_db pg slow',
                             'site_db pg ', 'site_db agent', 'MemAvailable', 'kill-switch')
                    code = next((p.strip().replace(' ', '_') for p in names
                                 if any(r.startswith(p) for r in res.reasons)), 'other')
                    if res.admissible:
                        code = 'expired'
                    self.active_job = None
                    self.job_deadline = 0.0
                    try:
                        print('pool_revoke_v1 reason=' + code, flush=True)
                    except OSError:
                        pass
            doc = build_permit_doc(res, job=self.active_job or '')
            write_permit_atomic(self.cfg.permit_path, doc)
            return res, doc

    def handle_ctl(self, req):
        if not isinstance(req, dict):
            return {'ok': False, 'reason': 'invalid request'}
        op = req.get('op')
        if op == 'status' and set(req) == {'op'}:
            res, doc = self.tick()
            with self._lock:
                admissible = bool(res.admissible and self.active_job is None)
                busy = self.active_job is not None
            return {
                'ok': True,
                'admissible': admissible,
                'busy': busy,
                'host_mode': self.cfg.host_mode,
                'permit': doc,
                'reasons': res.reasons,
            }
        if op == 'acquire' and set(req) == {'op', 'job'}:
            job = req.get('job')
            if type(job) is not str or not HEX32_RE.fullmatch(job):
                return {'ok': False, 'reason': 'invalid job id'}
            with self._lock:
                if self.active_job is not None:
                    return {'ok': False, 'reason': 'busy'}
                res = self._probe(starting=True)
                self.last_probe = res
                if not res.admissible:
                    doc = build_permit_doc(res, job='')
                    write_permit_atomic(self.cfg.permit_path, doc)
                    return {'ok': False, 'reason': '; '.join(res.reasons) or 'denied'}
                self.active_job = job
                self.job_deadline = time.monotonic() + self.cfg.job_ttl_sec
                doc = build_permit_doc(res, job=job)
                write_permit_atomic(self.cfg.permit_path, doc)
                return {'ok': True, 'job': job, 'sample_ms': doc['sample_ms']}
        if op == 'release' and set(req) == {'op', 'job'}:
            job = req.get('job')
            if type(job) is not str or not HEX32_RE.fullmatch(job):
                return {'ok': False, 'reason': 'invalid job id'}
            with self._lock:
                was_active = self.active_job == job
                if was_active:
                    self.active_job = None
                    self.job_deadline = 0.0
                    probe = self.last_probe or self.probe_fn(self.cfg, starting=True)
                    doc = build_permit_doc(probe, job='')
                    write_permit_atomic(self.cfg.permit_path, doc)
                return {'ok': True, 'was_active': was_active}
        return {'ok': False, 'reason': 'unknown op'}

    def revoke_on_shutdown(self):
        with self._lock:
            self.active_job = None
            self.job_deadline = 0.0
            try:
                host_boot = boot_id(self.cfg.proc)
            except Exception:
                host_boot = ''
            doc = {
                'boot': host_boot,
                'sample_ms': boottime_ms(),
                'job': '',
                'healthy': False,
                'latency_ok': False,
                'isolated': False,
                'deploy_pending': True,
                'enabled': False,
            }
            try:
                write_permit_atomic(self.cfg.permit_path, doc)
            except OSError:
                pass

    def _serve_conn(self, conn):
        with conn:
            conn.settimeout(2.0)
            try:
                _, uid, _ = struct.unpack(
                    '3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
                )
                if uid != self.cfg.allowed_uid:
                    return
                raw = conn.makefile('rb').readline(CTL_LIMIT + 1)
                if not raw or len(raw) > CTL_LIMIT or not raw.endswith(b'\n'):
                    resp = {'ok': False, 'reason': 'invalid message'}
                else:
                    req = json.loads(raw.decode('ascii'), object_pairs_hook=unique_keys)
                    resp = self.handle_ctl(req)
            except Exception as exc:
                resp = {'ok': False, 'reason': type(exc).__name__}
            try:
                conn.sendall((encode(resp) + '\n').encode('ascii'))
            except OSError:
                pass

    def serve_forever(self):
        sock_path = self.cfg.ctl_sock
        sock_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(sock_path.parent, 0o755)
        except OSError:
            pass
        if os.path.lexists(sock_path):
            os.unlink(sock_path)

        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            old_umask = os.umask(0o177)
            try:
                server.bind(str(sock_path))
            finally:
                os.umask(old_umask)
            os.chmod(sock_path, 0o600)
            server.listen(16)
            server.setblocking(False)

            self.tick()
            sd_notify(b'READY=1\nWATCHDOG=1')
            next_tick = time.monotonic() + self.cfg.tick_sec

            while not self._stop.is_set():
                now = time.monotonic()
                wait = max(0.05, min(0.25, next_tick - now))
                readable, _, _ = select.select([server], [], [], wait)
                if readable:
                    try:
                        conn, _ = server.accept()
                    except BlockingIOError:
                        pass
                    else:
                        self._serve_conn(conn)
                if time.monotonic() >= next_tick:
                    self.tick()
                    sd_notify(b'WATCHDOG=1')
                    next_tick = time.monotonic() + self.cfg.tick_sec
        finally:
            self.revoke_on_shutdown()
            server.close()
            try:
                os.unlink(sock_path)
            except OSError:
                pass

    def stop(self):
        self._stop.set()


def _parse_env_int(name, lo, hi):
    raw = os.environ.get(name, '').strip()
    if not raw:
        return None
    if not re.fullmatch(r'[0-9]+', raw):
        raise ValueError(f'invalid {name}')
    val = int(raw)
    if not (lo <= val <= hi):
        raise ValueError(f'{name} out of bounds [{lo}, {hi}]')
    return val


def _parse_env_float(name, lo, hi):
    raw = os.environ.get(name, '').strip()
    if not raw:
        return None
    if not re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', raw):
        raise ValueError(f'invalid {name}')
    val = float(raw)
    if not (lo < val <= hi):
        raise ValueError(f'{name} out of bounds ({lo}, {hi}]')
    return val


def config_from_env():
    host_mode = os.environ.get('OC_POOL_HOST_MODE', 'commercial').strip() or 'commercial'
    if host_mode not in HOST_MODES:
        raise ValueError(f'invalid OC_POOL_HOST_MODE: {host_mode}')
    mem_admit = _parse_env_int('OC_POOL_MEM_ADMIT_GIB', 1, 512)
    mem_run = _parse_env_int('OC_POOL_MEM_RUN_GIB', 1, 512)
    cfg = PermitConfig(
        host_mode=host_mode,
        mem_admit_gib=mem_admit,
        mem_run_gib=mem_run,
    )
    if cfg.mem_admit_gib < cfg.mem_run_gib:
        raise ValueError('OC_POOL_MEM_ADMIT_GIB must be >= OC_POOL_MEM_RUN_GIB')
    if os.environ.get('OC_POOL_DATABASE_URL'):
        cfg.database_url = os.environ['OC_POOL_DATABASE_URL']
    if os.environ.get('OC_POOL_ENV_FILE'):
        cfg.env_file = Path(os.environ['OC_POOL_ENV_FILE'])
    if os.environ.get('OC_POOL_EGRESS_URL'):
        cfg.egress_url = os.environ['OC_POOL_EGRESS_URL']
    if os.environ.get('OC_POOL_SLOT_A_URL'):
        cfg.slot_urls['A'] = os.environ['OC_POOL_SLOT_A_URL']
    if os.environ.get('OC_POOL_SLOT_B_URL'):
        cfg.slot_urls['B'] = os.environ['OC_POOL_SLOT_B_URL']
    if os.environ.get('OC_POOL_RELEASE_QUEUE_DB'):
        cfg.release_queue_db = Path(os.environ['OC_POOL_RELEASE_QUEUE_DB'])
    if os.environ.get('OC_POOL_REQUIRE_RELEASE_QUEUE_DB') == '1':
        cfg.require_release_queue_db = True
    disk_max = _parse_env_int('OC_POOL_DISK_MAX_PCT', 1, 95)
    if disk_max is not None:
        cfg.disk_max_pct = disk_max
    psi_cpu = _parse_env_float('OC_POOL_PSI_CPU', 0.0, 50.0)
    if psi_cpu is not None:
        cfg.psi_cpu_max = psi_cpu
    psi_mem = _parse_env_float('OC_POOL_PSI_MEM', 0.0, 20.0)
    if psi_mem is not None:
        cfg.psi_mem_max = psi_mem
    psi_io = _parse_env_float('OC_POOL_PSI_IO', 0.0, 50.0)
    if psi_io is not None:
        cfg.psi_io_max = psi_io
    pg_max_ms = _parse_env_int('OC_POOL_PG_MAX_MS', 10, 5000)
    if pg_max_ms is not None:
        cfg.site_db_pg_max_ms = pg_max_ms
    if os.environ.get('OC_POOL_PSQL_BIN'):
        cfg.psql_bin = os.environ['OC_POOL_PSQL_BIN']
    if os.environ.get('OC_POOL_SITE_DB_PG_USER'):
        cfg.site_db_pg_user = os.environ['OC_POOL_SITE_DB_PG_USER']
    if os.environ.get('OC_POOL_SITE_DB_AGENT_UNIT'):
        cfg.site_db_agent_unit = os.environ['OC_POOL_SITE_DB_AGENT_UNIT']
    return cfg


def main():
    if os.getuid() != 0 or os.geteuid() != 0:
        print('v5_pool_permit must run as root', file=sys.stderr)
        return 2
    cfg = config_from_env()
    local = LocalPgProbe()
    if os.environ.get('OC_POOL_PG_REUSE_CLIENT') == '1':
        if cfg.host_mode != 'site_db_shared' or cfg.database_url or not cfg.site_db_pg_user:
            raise ValueError('requires local site DB')
        cfg.site_db_pg_probe = local
    daemon = PermitDaemon(cfg)

    def handle_sig(*_):
        daemon.stop()

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)
    try:
        daemon.serve_forever()
    finally:
        local.close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
