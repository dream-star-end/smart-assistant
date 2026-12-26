#!/usr/bin/env python3
"""OCV5-1470. Commercial-host two-layer zero-sudo restricted ingress.

Layer 1 (daemon, oc-v5-pool-ingress.service):
  Runs as root, listens on /run/oc-v5-pool/ingress.sock (0660 root:oc-pool-ingress).
  Accepts ONLY 3 bounded commands: STATUS, SYNC_DEPS, RUN.
  Builds temporary job.ext4, acquires a single job permit via permit-ctl.sock,
  starts oc-v5-pool.service, relays exactly 1 JSON request and 1 JSON response
  over the job's virtio-serial Unix socket, and in finally releases the permit,
  stops oc-v5-pool.service, deletes the job directory, and runs fstrim.

Layer 2 (forced-command client, --ssh-client -> /usr/local/libexec/oc-v5-pool-ingress-ssh):
  Runs as unprivileged SSH user oc-pool-ingress (zero shell, zero sudo).
  Ignores SSH_ORIGINAL_COMMAND and blindly relays stdin/stdout to ingress.sock.
"""
from dataclasses import dataclass
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import select
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import threading
import time

PROFILES = frozenset({'root-ts', 'web-ts', 'web-build', 'gateway', 'protocol', 'kernel',
                      'client-core', 'channels'})
HEX32_RE = re.compile(r'^[a-f0-9]{32}$')
HEX40_RE = re.compile(r'^[a-f0-9]{40}$')
HEX64_RE = re.compile(r'^[a-f0-9]{64}$')
VERSION_RE = re.compile(r'^v?[0-9]+\.[0-9]+\.[0-9]+$')
HEADER_LIMIT = 4096
PEER_LINE_LIMIT = 2048
SQUASHFS_MAGIC = b'hsqs'
GIT_PACK_MAGIC = b'PACK'
UNAVAILABLE = b'UNAVAILABLE\n'


@dataclass
class IngressConfig:
    ingress_sock: Path = Path('/run/oc-v5-pool/ingress.sock')
    permit_ctl_sock: Path = Path('/run/oc-v5-pool/permit-ctl.sock')
    run_lock_path: Path = Path('/run/oc-v5-pool/ingress-run.lock')
    deps_lock_path: Path = Path('/run/oc-v5-pool/ingress-deps.lock')
    pool_root: Path = Path('/var/lib/oc-v5-pool')
    ingress_group: str = 'oc-pool-ingress'
    ingress_user: str = 'oc-pool-ingress'
    vm_user: str = 'oc-pool-vm'
    vm_group: str = 'oc-pool-vm'
    service_unit: str = 'oc-v5-pool.service'
    max_deps_bytes: int = 1024 * 1024 * 1024
    max_pack_bytes: int = 384 * 1024 * 1024
    max_old_deps: int = 2
    disk_max_pct: int = 85
    vm_connect_timeout_sec: float = 45.0
    vm_result_timeout_sec: float = 870.0
    permit_ctl_uid: int = 0
    allowed_client_uids: tuple = None
    vm_peer_uid: int = None
    vm_peer_gid: int = None
    mke2fs_bin: str = 'mke2fs'
    systemctl_bin: str = 'systemctl'
    fstrim_bin: str = 'fstrim'
    skip_chown: bool = False
    unit_controller: object = None
    ext4_builder: object = None
    fstrim_runner: object = None
    prewarm: bool = False
    ts_cpu_limit: str = ''


def unique_keys(pairs):
    doc = dict(pairs)
    if len(doc) != len(pairs):
        raise ValueError('duplicate key')
    return doc


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':'), allow_nan=False)


def validate_snapshot(pin):
    if not isinstance(pin, dict) or set(pin) != {'tree', 'base', 'lock', 'node', 'npm', 'ts'}:
        raise ValueError('invalid snapshot keys')
    for k, pat in (('tree', HEX40_RE), ('base', HEX40_RE), ('lock', HEX64_RE)):
        if type(pin[k]) is not str or not pat.fullmatch(pin[k]):
            raise ValueError(f'invalid snapshot.{k}')
    for k in ('node', 'npm', 'ts'):
        if type(pin[k]) is not str or not VERSION_RE.fullmatch(pin[k]):
            raise ValueError(f'invalid snapshot.{k}')
    return pin


def validate_peer_request(req):
    if not isinstance(req, dict) or set(req) != {'v', 'nonce', 'profile', 'snapshot'}:
        raise ValueError('invalid req keys')
    if type(req['v']) is not int or req['v'] != 1:
        raise ValueError('invalid req.v')
    if type(req['profile']) is not str or req['profile'] not in PROFILES:
        raise ValueError('invalid req.profile')
    if type(req['nonce']) is not str or not HEX32_RE.fullmatch(req['nonce']):
        raise ValueError('invalid req.nonce')
    validate_snapshot(req['snapshot'])
    return req


def validate_peer_response(raw_line, expected_req):
    if not raw_line or len(raw_line) > PEER_LINE_LIMIT or not raw_line.endswith(b'\n'):
        raise ValueError('invalid peer response framing')
    doc = json.loads(raw_line.decode('ascii'), object_pairs_hook=unique_keys)
    if not isinstance(doc, dict) or 'rc' not in doc:
        raise ValueError('missing rc')
    rc = doc['rc']
    if type(rc) is not int or not (0 <= rc <= 255):
        raise ValueError('invalid rc')
    rest = {k: v for k, v in doc.items() if k != 'rc'}
    if encode(rest) != encode(expected_req):
        raise ValueError('mismatched peer response')
    return doc


def permit_ctl_call(cfg, payload, timeout=3.0):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(timeout)
        conn.connect(str(cfg.permit_ctl_sock))
        _, uid, _ = struct.unpack(
            '3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        )
        if uid != cfg.permit_ctl_uid:
            raise PermissionError('untrusted permit-ctl peer')
        conn.sendall((encode(payload) + '\n').encode('ascii'))
        conn.shutdown(socket.SHUT_WR)
        raw = conn.makefile('rb').readline(4096)
        if not raw or not raw.endswith(b'\n'):
            raise ValueError('incomplete permit-ctl reply')
        return json.loads(raw.decode('ascii'), object_pairs_hook=unique_keys)


def list_deps_locks(pool_root):
    deps_dir = pool_root / 'deps'
    if not deps_dir.is_dir():
        return []
    found = []
    for entry in deps_dir.iterdir():
        m = re.fullmatch(r'deps-([a-f0-9]{64})\.sqfs', entry.name)
        if not m:
            continue
        try:
            st = entry.lstat()
        except OSError:
            continue
        if stat.S_ISREG(st.st_mode) and st.st_size > 0:
            found.append(m.group(1))
    return sorted(found)


def prune_old_deps(deps_dir, keep_lock, max_old_deps=2):
    """Keep deps-<keep_lock>.sqfs plus at most max_old_deps newest older images."""
    keep_name = f'deps-{keep_lock}.sqfs'
    others = []
    for entry in deps_dir.iterdir():
        if entry.name == keep_name:
            continue
        if not re.fullmatch(r'deps-[a-f0-9]{64}\.sqfs', entry.name):
            continue
        try:
            st = entry.lstat()
        except OSError:
            continue
        if stat.S_ISREG(st.st_mode):
            others.append((st.st_mtime_ns, entry))
    others.sort(key=lambda item: item[0], reverse=True)
    removed = []
    for _, old_path in others[max_old_deps:]:
        try:
            old_path.unlink()
            removed.append(old_path.name)
        except OSError:
            pass
    return removed


def disk_can_fit(path, extra_bytes, max_pct=85):
    fs = os.statvfs(path)
    used = (fs.f_blocks - fs.f_bfree) * fs.f_frsize
    avail = fs.f_bavail * fs.f_frsize
    if used < 0 or avail <= extra_bytes:
        return False
    projected_used = used + extra_bytes
    total_avail = used + avail
    return 100 * projected_used < max_pct * total_avail


def read_exact_to_file(stream, dest_path, expected_size, expected_sha256, expected_magic):
    hasher = hashlib.sha256()
    remaining = expected_size
    first_chunk = True
    fd = os.open(dest_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        while remaining > 0:
            chunk = stream.read(min(65536, remaining))
            if not chunk:
                raise EOFError('truncated stream')
            if first_chunk:
                first_chunk = False
                if expected_magic and not chunk.startswith(expected_magic):
                    raise ValueError('invalid stream magic')
            hasher.update(chunk)
            mv = memoryview(chunk)
            while mv:
                written = os.write(fd, mv)
                mv = mv[written:]
            remaining -= len(chunk)
        os.fsync(fd)
    finally:
        os.close(fd)
    if hasher.hexdigest() != expected_sha256:
        raise ValueError('sha256 mismatch')


def default_build_ext4(staging_dir, img_path, pack_size, mke2fs_bin):
    # Reserve pack_size + metadata headroom; at least 8 MiB to keep ext4 inodes healthy.
    size_mib = max(8, ((pack_size + 8 * 1024 * 1024) // (1024 * 1024)) * 5 // 4)
    proc = subprocess.run(
        [mke2fs_bin, '-t', 'ext4', '-d', str(staging_dir), '-m', '0', '-O', '^has_journal',
         '-q', str(img_path), f'{size_mib}M'],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        timeout=60,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f'mke2fs failed rc={proc.returncode}')


def _log_denial(phase, reasons):
    # No raw probe strings, job IDs, paths, SQL or request bytes in journald.
    labels = (('psi io ', 'io'), ('psi cpu ', 'cpu'), ('psi memory ', 'memory'),
              ('MemAvailable', 'ram'), ('site_db pg slow', 'pg_latency'),
              ('site_db pg ', 'pg'), ('site_db backup', 'backup'), ('site_db agent', 'agent'),
              ('kill-switch', 'disabled'))
    code = next((label for prefix, label in labels if isinstance(reasons, list) and
                 any(isinstance(r, str) and r.startswith(prefix) for r in reasons)), 'denied')
    print(f'pool_run_v1 phase={phase} reason={code}', flush=True)


def _ready_for_read(cfg, deadline):
    """No lease yet. Pause on I/O alone; any other failed escort aborts."""
    while time.monotonic() < deadline:
        state = permit_ctl_call(cfg, {'op': 'status'})
        if (state.get('ok') is not True or state.get('busy') is not False or
                state.get('host_mode') not in ('site_db_shared', 'standalone')):
            raise RuntimeError('prewarm unavailable')
        if state.get('admissible') is True:
            # Leave margin for the first guest faults. This is strictly
            # additional to BOTH normal PSI checks (permit + VM guard).
            io = Path('/proc/pressure/io').read_text(encoding='ascii')
            metric = re.search(r'^some avg10=([0-9]+\.[0-9]+) ', io, re.M)
            if metric and 0 <= float(metric[1]) < 1:
                return
        else:
            reasons = state.get('reasons')
            if not (isinstance(reasons, list) and len(reasons) == 1
                    and re.fullmatch(r'psi io >= [0-9.]+', reasons[0])):
                _log_denial('prewarm', reasons)
                raise PermissionError('prewarm denied')
        time.sleep(1)
    raise TimeoutError('prewarm deadline')


def _cached(fd, view, offset):
    # NOWAIT may be unsupported or give a short read: treat either as cold.
    try:
        return os.preadv(fd, [view], offset, os.RWF_NOWAIT) == len(view)
    except (OSError, AttributeError):
        return False


def prewarm_images(cfg, deps_img, job_img):
    """Pace cold reads on opt-in non-commercial nodes before acquiring a VM.

    The 32 MiB/s limit on the VM used to turn bursty faults on the loop
    device into host-wide I/O stalls. Warm only this request's bounded set
    of read-only files. No cache pinning, VM authority or caller paths.
    """
    start = time.monotonic()
    deadline = start + 60
    next_check = start
    block = 1024 * 1024
    view = memoryview(bytearray(block))
    total = cold = 0
    images = cfg.pool_root / 'images'
    for path in (images / 'guest-vmlinuz', images / 'guest-initrd.img',
                 images / 'guest-rootfs.sqfs', deps_img, job_img):
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            st = os.fstat(fd)
            total += st.st_size
            if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022
                    or not 0 < st.st_size or total > 768 * block):
                raise ValueError('prewarm image')
            for offset in range(0, st.st_size, block):
                now = time.monotonic()
                if now >= deadline:
                    raise TimeoutError('prewarm deadline')
                if now >= next_check:
                    _ready_for_read(cfg, deadline)
                    next_check = time.monotonic() + 0.8
                size = min(block, st.st_size - offset)
                if _cached(fd, view[:size], offset):
                    continue
                # At most twelve 1 MiB cold chunks per second, no catch-up bursts.
                os.posix_fadvise(fd, offset, size, os.POSIX_FADV_WILLNEED)
                time.sleep(1 / 12)
                if os.preadv(fd, [view[:size]], offset) != size:
                    raise OSError('short image')
                cold += size
        finally:
            os.close(fd)
    # PSI averages update asynchronously; observe a sample after staging.
    time.sleep(2.1)
    _ready_for_read(cfg, deadline)
    print(f'pool_warm_v1 bytes={total} cold_bytes={cold} elapsed_ms={int((time.monotonic()-start)*1000)}',
          flush=True)


def stage_ts_limit(cfg, job_dir, profile):
    # Only after non-commercial prewarming. The trusted ingress creates
    # this marker OUTSIDE the guest image. It cannot raise a limit.
    # The web checker exhausted its guest deadline on a single CPU. Keep
    # both Web profiles at the existing operator allocation.
    if cfg.prewarm and cfg.ts_cpu_limit and profile == 'root-ts':
        if cfg.ts_cpu_limit not in ('1', '2'):
            raise ValueError('invalid TS cap')
        marker = job_dir / 'ts-vcpus'
        with marker.open('x', encoding='ascii') as f:
            f.write(cfg.ts_cpu_limit + '\n')
        marker.chmod(0o444)  # Readable to the launcher even under a strict umask.


def default_unit_control(action, unit, systemctl_bin):
    cmd = [systemctl_bin, action]
    if action == 'start':
        cmd.append('--no-block')
    cmd.append(unit)
    proc = subprocess.run(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        timeout=15,
        check=False,
    )
    if action == 'start' and proc.returncode != 0:
        raise RuntimeError(f'systemctl start failed rc={proc.returncode}')


def default_fstrim(pool_root, fstrim_bin):
    try:
        subprocess.run(
            [fstrim_bin, str(pool_root)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=30,
            check=False,
        )
    except OSError:
        pass


class IngressServer:
    def __init__(self, cfg):
        self.cfg = cfg
        self._stop = False
        self._resolve_identities()

    def _resolve_identities(self):
        if self.cfg.allowed_client_uids is None:
            uids = [0]
            try:
                uids.append(pwd.getpwnam(self.cfg.ingress_user).pw_uid)
            except KeyError:
                pass
            self.allowed_client_uids = tuple(sorted(set(uids)))
        else:
            self.allowed_client_uids = tuple(self.cfg.allowed_client_uids)

        if self.cfg.vm_peer_uid is None:
            try:
                self.vm_uid = pwd.getpwnam(self.cfg.vm_user).pw_uid
            except KeyError:
                self.vm_uid = -1
        else:
            self.vm_uid = self.cfg.vm_peer_uid

        if self.cfg.vm_peer_gid is None:
            try:
                self.vm_gid = grp.getgrnam(self.cfg.vm_group).gr_gid
            except KeyError:
                self.vm_gid = -1
        else:
            self.vm_gid = self.cfg.vm_peer_gid

    def _unit_action(self, action):
        if self.cfg.unit_controller is not None:
            return self.cfg.unit_controller(action, self.cfg.service_unit)
        return default_unit_control(action, self.cfg.service_unit, self.cfg.systemctl_bin)

    def _build_ext4(self, staging_dir, img_path, pack_size):
        if self.cfg.ext4_builder is not None:
            return self.cfg.ext4_builder(staging_dir, img_path, pack_size)
        return default_build_ext4(staging_dir, img_path, pack_size, self.cfg.mke2fs_bin)

    def _run_fstrim(self):
        if self.cfg.fstrim_runner is not None:
            return self.cfg.fstrim_runner(self.cfg.pool_root)
        return default_fstrim(self.cfg.pool_root, self.cfg.fstrim_bin)

    def _handle_status(self, conn):
        try:
            st = permit_ctl_call(self.cfg, {'op': 'status'})
            if not st.get('ok'):
                raise RuntimeError('permit-ctl unhealthy')
            resp = {
                'ok': True,
                'admissible': bool(st.get('admissible')),
                'busy': bool(st.get('busy')),
                'host_mode': st.get('host_mode', 'commercial'),
                'deps': list_deps_locks(self.cfg.pool_root),
                'permit': st.get('permit', {}),
            }
        except Exception as exc:
            resp = {'ok': False, 'admissible': False, 'deps': [], 'reason': type(exc).__name__}
        conn.sendall((encode(resp) + '\n').encode('ascii'))

    def _handle_sync_deps(self, header, stream, conn):
        if set(header) != {'cmd', 'lock', 'sha256', 'size'}:
            conn.sendall((encode({'ok': False, 'reason': 'invalid SYNC_DEPS schema'}) + '\n').encode('ascii'))
            return
        lock = header['lock']
        expected_sha = header['sha256']
        size = header['size']
        if (type(lock) is not str or not HEX64_RE.fullmatch(lock)
                or type(expected_sha) is not str or not HEX64_RE.fullmatch(expected_sha)
                or type(size) is not int or not (4 <= size <= self.cfg.max_deps_bytes)):
            conn.sendall((encode({'ok': False, 'reason': 'invalid SYNC_DEPS params'}) + '\n').encode('ascii'))
            return

        deps_dir = self.cfg.pool_root / 'deps'
        deps_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(deps_dir, 0o755)
        self.cfg.deps_lock_path.parent.mkdir(parents=True, exist_ok=True)

        lock_fd = os.open(self.cfg.deps_lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        tmp_path = None
        try:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                conn.sendall((encode({'ok': False, 'reason': 'sync busy'}) + '\n').encode('ascii'))
                return
            st = permit_ctl_call(self.cfg, {'op': 'status'})
            if not st.get('ok') or not st.get('permit', {}).get('enabled'):
                conn.sendall((encode({'ok': False, 'reason': 'pool disabled'}) + '\n').encode('ascii'))
                return
            if not disk_can_fit(deps_dir, size, self.cfg.disk_max_pct):
                conn.sendall((encode({'ok': False, 'reason': 'insufficient pool disk'}) + '\n').encode('ascii'))
                return
            tmp_path = deps_dir / f'.deps-{lock}.sqfs.tmp.{secrets.token_hex(8)}'
            read_exact_to_file(stream, tmp_path, size, expected_sha, SQUASHFS_MAGIC)
            os.chmod(tmp_path, 0o444)
            target = deps_dir / f'deps-{lock}.sqfs'
            os.replace(tmp_path, target)
            tmp_path = None
            prune_old_deps(deps_dir, lock, self.cfg.max_old_deps)
            resp = {'ok': True, 'lock': lock, 'sha256': expected_sha, 'size': size}
            conn.sendall((encode(resp) + '\n').encode('ascii'))
        except Exception as exc:
            if tmp_path is not None:
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            conn.sendall((encode({'ok': False, 'reason': type(exc).__name__}) + '\n').encode('ascii'))
        finally:
            os.close(lock_fd)

    def _relay_with_vm(self, listen_sock, req, client_conn):
        deadline = time.monotonic() + self.cfg.vm_connect_timeout_sec
        listen_sock.setblocking(False)
        poller = select.poll()
        poller.register(listen_sock.fileno(), select.POLLIN)
        poller.register(client_conn.fileno(), select.POLLERR | select.POLLHUP)
        peer_conn = None
        while time.monotonic() < deadline:
            wait_ms = int(min(0.5, max(0.05, deadline - time.monotonic())) * 1000)
            events = dict(poller.poll(wait_ms))
            if events.get(client_conn.fileno(), 0) & (select.POLLERR | select.POLLHUP):
                raise ConnectionResetError('client disconnected during boot')
            if events.get(listen_sock.fileno(), 0) & select.POLLIN:
                peer_conn, _ = listen_sock.accept()
                break
        if peer_conn is None:
            raise TimeoutError('vm connect timeout')

        with peer_conn:
            _, uid, _ = struct.unpack(
                '3i', peer_conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
            )
            if self.vm_uid >= 0 and uid != self.vm_uid:
                raise PermissionError('untrusted vm peer uid')
            peer_conn.settimeout(5.0)
            peer_conn.sendall((encode(req) + '\n').encode('ascii'))
            peer_conn.setblocking(False)

            res_poller = select.poll()
            res_poller.register(peer_conn.fileno(), select.POLLIN | select.POLLERR | select.POLLHUP)
            res_poller.register(client_conn.fileno(), select.POLLERR | select.POLLHUP)
            buf = bytearray()
            result_deadline = time.monotonic() + self.cfg.vm_result_timeout_sec
            while time.monotonic() < result_deadline:
                wait_ms = int(min(0.5, max(0.05, result_deadline - time.monotonic())) * 1000)
                events = dict(res_poller.poll(wait_ms))
                if events.get(client_conn.fileno(), 0) & (select.POLLERR | select.POLLHUP):
                    raise ConnectionResetError('client disconnected during run')
                peer_ev = events.get(peer_conn.fileno(), 0)
                if peer_ev & select.POLLIN:
                    chunk = peer_conn.recv(PEER_LINE_LIMIT + 1 - len(buf))
                    if not chunk:
                        break
                    buf.extend(chunk)
                    if b'\n' in buf or len(buf) > PEER_LINE_LIMIT:
                        break
                elif peer_ev & (select.POLLERR | select.POLLHUP):
                    break
            nl = buf.find(b'\n')
            if nl < 0:
                print('pool_run_v1 phase=relay reason=peer_closed', flush=True)
                raise ValueError('incomplete peer response')
            line = bytes(buf[:nl + 1])
            if line in (b'GUEST_DENIED PIN\n', b'GUEST_DENIED CHECK\n', b'GUEST_DENIED TIME\n',
                        b'GUEST_DENIED TOOL\n'):
                print('pool_run_v1 phase=guest reason=' + line.decode('ascii').split()[1], flush=True)
                raise ValueError('guest refused')
            return validate_peer_response(line, req)

    def _handle_run(self, header, stream, conn):
        if set(header) != {'cmd', 'req', 'pack_size', 'pack_sha256'}:
            conn.sendall(UNAVAILABLE)
            return
        try:
            req = validate_peer_request(header['req'])
            pack_size = header['pack_size']
            pack_sha = header['pack_sha256']
            if (type(pack_size) is not int or not (12 <= pack_size <= self.cfg.max_pack_bytes)
                    or type(pack_sha) is not str or not HEX64_RE.fullmatch(pack_sha)):
                raise ValueError('invalid pack params')
        except ValueError:
            conn.sendall(UNAVAILABLE)
            return

        lock_sha = req['snapshot']['lock']
        deps_img = self.cfg.pool_root / 'deps' / f'deps-{lock_sha}.sqfs'
        if not deps_img.is_file() or deps_img.is_symlink():
            conn.sendall(UNAVAILABLE)
            return
        for img_name in ('guest-vmlinuz', 'guest-initrd.img', 'guest-rootfs.sqfs'):
            img_path = self.cfg.pool_root / 'images' / img_name
            if not img_path.is_file() or img_path.is_symlink():
                conn.sendall(UNAVAILABLE)
                return

        self.cfg.run_lock_path.parent.mkdir(parents=True, exist_ok=True)
        run_lock_fd = os.open(self.cfg.run_lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        job = secrets.token_hex(16)
        job_dir = self.cfg.pool_root / 'jobs' / job
        listen_sock = None
        permit_acquired = False
        service_started = False
        had_job_dir = False
        reply_bytes = UNAVAILABLE
        phase = 'prepare'
        try:
            try:
                fcntl.flock(run_lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return

            if not disk_can_fit(self.cfg.pool_root, pack_size * 3 + 16 * 1024 * 1024, self.cfg.disk_max_pct):
                return

            jobs_parent = self.cfg.pool_root / 'jobs'
            jobs_parent.mkdir(parents=True, exist_ok=True)
            os.chmod(jobs_parent, 0o755)
            os.mkdir(job_dir, 0o750)
            os.chmod(job_dir, 0o750)
            had_job_dir = True
            if not self.cfg.skip_chown and self.vm_gid >= 0:
                os.chown(job_dir, 0, self.vm_gid)

            staging = job_dir / 'staging'
            os.mkdir(staging, 0o700)
            pack_path = staging / 'source.pack'
            read_exact_to_file(stream, pack_path, pack_size, pack_sha, GIT_PACK_MAGIC)

            job_meta = {
                'v': 1,
                'job': job,
                'profile': req['profile'],
                'snapshot': req['snapshot'],
            }
            (staging / 'job.json').write_text(encode(job_meta) + '\n', encoding='ascii')

            job_img = job_dir / 'job.ext4'
            self._build_ext4(staging, job_img, pack_size)
            shutil.rmtree(staging)
            os.chmod(job_img, 0o440)
            if not self.cfg.skip_chown and self.vm_gid >= 0:
                os.chown(job_img, 0, self.vm_gid)

            deps_ref = job_dir / 'deps.sha256'
            deps_ref.write_text(lock_sha + '\n', encoding='ascii')
            os.chmod(deps_ref, 0o444)

            peer_sock_path = job_dir / 'peer.sock'
            listen_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            old_umask = os.umask(0o117)
            try:
                listen_sock.bind(str(peer_sock_path))
            finally:
                os.umask(old_umask)
            os.chmod(peer_sock_path, 0o660)
            if not self.cfg.skip_chown and self.vm_gid >= 0:
                os.chown(peer_sock_path, 0, self.vm_gid)
            listen_sock.listen(1)

            if self.cfg.prewarm:
                phase = 'prewarm'
                prewarm_images(self.cfg, deps_img, job_img)
                stage_ts_limit(self.cfg, job_dir, req['profile'])

            phase = 'acquire'
            acq = permit_ctl_call(self.cfg, {'op': 'acquire', 'job': job})
            if not acq.get('ok'):
                _log_denial('acquire', [acq.get('reason')])
                return
            permit_acquired = True

            phase = 'start'
            self._unit_action('start')
            service_started = True

            phase = 'relay'
            result = self._relay_with_vm(listen_sock, req, conn)
            reply_bytes = (encode(result) + '\n').encode('ascii')
        except Exception as exc:
            print(f'pool_run_v1 phase={phase} reason={type(exc).__name__}', flush=True)
            reply_bytes = UNAVAILABLE
        finally:
            if listen_sock is not None:
                try:
                    listen_sock.close()
                except OSError:
                    pass
            if permit_acquired:
                try:
                    permit_ctl_call(self.cfg, {'op': 'release', 'job': job}, timeout=2.0)
                except Exception:
                    pass
            if service_started:
                try:
                    self._unit_action('stop')
                except Exception:
                    pass
            if job_dir.exists():
                shutil.rmtree(job_dir, ignore_errors=True)
            if had_job_dir:
                self._run_fstrim()
            os.close(run_lock_fd)
            try:
                conn.sendall(reply_bytes)
            except OSError:
                pass

    def handle_connection(self, conn):
        with conn:
            conn.settimeout(30.0)
            _, uid, _ = struct.unpack(
                '3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
            )
            if uid not in self.allowed_client_uids:
                return
            stream = conn.makefile('rb', buffering=0)
            try:
                raw_header = stream.readline(HEADER_LIMIT + 1)
                if not raw_header or len(raw_header) > HEADER_LIMIT or not raw_header.endswith(b'\n'):
                    conn.sendall(UNAVAILABLE)
                    return
                header = json.loads(raw_header.decode('ascii'), object_pairs_hook=unique_keys)
                if not isinstance(header, dict) or type(header.get('cmd')) is not str:
                    conn.sendall(UNAVAILABLE)
                    return
                cmd = header['cmd']
                if cmd == 'STATUS' and set(header) == {'cmd'}:
                    self._handle_status(conn)
                elif cmd == 'SYNC_DEPS':
                    self._handle_sync_deps(header, stream, conn)
                elif cmd == 'RUN':
                    self._handle_run(header, stream, conn)
                else:
                    conn.sendall(UNAVAILABLE)
            except Exception:
                try:
                    conn.sendall(UNAVAILABLE)
                except OSError:
                    pass
            finally:
                stream.close()

    def serve_forever(self):
        sock_path = self.cfg.ingress_sock
        sock_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(sock_path.parent, 0o755)
        except OSError:
            pass
        if os.path.lexists(sock_path):
            os.unlink(sock_path)

        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            old_umask = os.umask(0o117)
            try:
                server.bind(str(sock_path))
            finally:
                os.umask(old_umask)
            if not self.cfg.skip_chown:
                try:
                    igid = grp.getgrnam(self.cfg.ingress_group).gr_gid
                    os.chown(sock_path, 0, igid)
                except KeyError:
                    pass
            os.chmod(sock_path, 0o660)
            server.listen(8)
            server.settimeout(0.5)
            slots = threading.Semaphore(4)

            def worker(client_conn):
                try:
                    self.handle_connection(client_conn)
                finally:
                    slots.release()

            while not self._stop:
                try:
                    conn, _ = server.accept()
                except socket.timeout:
                    continue
                if not slots.acquire(blocking=False):
                    try:
                        conn.sendall(UNAVAILABLE)
                    except OSError:
                        pass
                    conn.close()
                    continue
                t = threading.Thread(target=worker, args=(conn,), daemon=True)
                t.start()
        finally:
            server.close()
            try:
                os.unlink(sock_path)
            except OSError:
                pass

    def stop(self):
        self._stop = True


def ssh_client_relay(sock_path=Path('/run/oc-v5-pool/ingress.sock'), expected_server_uid=0):
    """Unprivileged SSH forced-command relay: stdin <-> ingress.sock <-> stdout. Zero shell/sudo."""
    parent_st = sock_path.parent.lstat()
    if not (stat.S_ISDIR(parent_st.st_mode) and parent_st.st_uid == expected_server_uid
            and not (parent_st.st_mode & 0o022)):
        return 75
    st = sock_path.lstat()
    if not (stat.S_ISSOCK(st.st_mode) and st.st_uid == expected_server_uid
            and not (st.st_mode & 0o007)):
        return 75

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(5.0)
        conn.connect(str(sock_path))
        _, uid, _ = struct.unpack(
            '3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        )
        if uid != expected_server_uid:
            return 75
        conn.setblocking(False)
        stdin_open = True
        sock_open = True
        while sock_open:
            rlist = [conn] + ([stdin_fd] if stdin_open else [])
            readable, _, _ = select.select(rlist, [], [], 1.0)
            if stdin_fd in readable:
                data = os.read(stdin_fd, 65536)
                if not data:
                    stdin_open = False
                    try:
                        conn.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                else:
                    conn.setblocking(True)
                    try:
                        conn.sendall(data)
                    finally:
                        conn.setblocking(False)
            if conn in readable:
                data = conn.recv(65536)
                if not data:
                    sock_open = False
                else:
                    mv = memoryview(data)
                    while mv:
                        written = os.write(stdout_fd, mv)
                        mv = mv[written:]
    return 0


def main():
    if sys.argv[1:] == ['--ssh-client']:
        try:
            return ssh_client_relay()
        except OSError:
            return 75
    if len(sys.argv) != 1 or os.getuid() != 0 or os.geteuid() != 0:
        print('v5_pool_ingress daemon must run as root with no args (or --ssh-client)', file=sys.stderr)
        return 2
    server = IngressServer(IngressConfig(
        prewarm=os.environ.get('OC_POOL_PREWARM') == '1',
        ts_cpu_limit=os.environ.get('OC_POOL_TS_VCPUS', '')))

    def handle_sig(*_):
        server.stop()

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)
    server.serve_forever()
    return 0


if __name__ == '__main__':
    sys.exit(main())
