#!/usr/bin/env python3
"""OCV5-1470. Trusted foreground VM launcher (install as /usr/local/libexec/oc-v5-pool-vm-once).

Invoked only by v5_pool_guard.py as unprivileged user oc-pool-vm (with supplementary
group kvm), cwd='/', env={'PATH': '/usr/bin:/bin', 'OC_POOL_JOB': '<32-hex>'}.

Validates all fixed read-only image paths and the single job directory under
/var/lib/oc-v5-pool, then directly os.execv()s qemu-system-x86_64 in the foreground
(no daemonize, no network, no host shared filesystem, stays inside oc-v5-pool.service cgroup).
"""
from dataclasses import dataclass
import ctypes
import os
from pathlib import Path
import re
import stat
import sys

HEX32_RE = re.compile(r'^[a-f0-9]{32}$')
HEX64_RE = re.compile(r'^[a-f0-9]{64}$')
DEFAULT_APPEND = 'quiet panic=-1 ro root=/dev/vda transparent_hugepage=always nopti'
PR_SET_THP_DISABLE = 41


@dataclass
class LauncherConfig:
    pool_root: Path = Path('/var/lib/oc-v5-pool')
    qemu_bin: Path = Path('/usr/bin/qemu-system-x86_64')
    vcpus: int = 4
    memory_mib: int = 6144
    kernel_append: str = DEFAULT_APPEND
    virtio_port_name: str = 'oc.v5.pool.0'
    chardev_server: bool = False
    trusted_uid: int = 0
    require_non_root: bool = True


class LaunchError(Exception):
    pass


def _require(ok, why):
    if not ok:
        raise LaunchError(why)


def _check_trusted_ancestors(path, stop_at, trusted_uid):
    cur = path.parent
    while True:
        st = cur.lstat()
        _require(
            stat.S_ISDIR(st.st_mode) and st.st_uid == trusted_uid and not (st.st_mode & 0o022),
            f'untrusted dir: {cur}',
        )
        if cur == stop_at or cur == cur.parent:
            break
        cur = cur.parent


def _check_trusted_file(path, stop_at, trusted_uid, executable=False):
    _check_trusted_ancestors(path, stop_at, trusted_uid)
    st = path.lstat()
    _require(
        stat.S_ISREG(st.st_mode) and st.st_uid == trusted_uid and not (st.st_mode & 0o022),
        f'untrusted file: {path}',
    )
    if executable:
        _require(os.access(path, os.X_OK), f'not executable: {path}')
    else:
        _require(os.access(path, os.R_OK), f'not readable: {path}')
    return st


def _check_trusted_socket(path, stop_at, trusted_uid):
    _check_trusted_ancestors(path, stop_at, trusted_uid)
    st = path.lstat()
    _require(
        stat.S_ISSOCK(st.st_mode) and st.st_uid == trusted_uid and not (st.st_mode & 0o007),
        f'untrusted socket: {path}',
    )
    return st


def validate_job_id(raw_job):
    _require(type(raw_job) is str and bool(HEX32_RE.fullmatch(raw_job)), 'invalid OC_POOL_JOB')
    return raw_job


def resolve_job_inputs(job, cfg):
    validate_job_id(job)
    root = cfg.pool_root
    _require(root.is_absolute(), 'pool_root must be absolute')
    root_st = root.lstat()
    _require(
        stat.S_ISDIR(root_st.st_mode) and root_st.st_uid == cfg.trusted_uid and not (root_st.st_mode & 0o022),
        'untrusted pool root',
    )
    _check_trusted_file(cfg.qemu_bin, Path('/'), cfg.trusted_uid, executable=True)

    images_dir = root / 'images'
    kernel = images_dir / 'guest-vmlinuz'
    initrd = images_dir / 'guest-initrd.img'
    rootfs = images_dir / 'guest-rootfs.sqfs'
    for img in (kernel, initrd, rootfs):
        _check_trusted_file(img, root, cfg.trusted_uid)

    job_dir = root / 'jobs' / job
    job_img = job_dir / 'job.ext4'
    deps_ref = job_dir / 'deps.sha256'
    peer_sock = job_dir / 'peer.sock'

    _check_trusted_file(job_img, root, cfg.trusted_uid)
    deps_ref_st = _check_trusted_file(deps_ref, root, cfg.trusted_uid)
    _require(0 < deps_ref_st.st_size <= 128, 'invalid deps.sha256 size')
    deps_sha = deps_ref.read_text(encoding='ascii').strip()
    _require(bool(HEX64_RE.fullmatch(deps_sha)), 'invalid deps sha256')

    deps_img = root / 'deps' / f'deps-{deps_sha}.sqfs'
    _check_trusted_file(deps_img, root, cfg.trusted_uid)

    if cfg.chardev_server:
        _check_trusted_ancestors(peer_sock, root, cfg.trusted_uid)
        _require(not os.path.lexists(peer_sock), 'peer.sock already exists')
    else:
        _check_trusted_socket(peer_sock, root, cfg.trusted_uid)

    # Newly created by the trusted ingress, never unpacked from a source
    # tree. Absence is the legacy path; malformed markers fail closed.
    cap = cfg.vcpus
    path = job_dir / 'ts-vcpus'
    try:
        marker = _check_trusted_file(path, root, cfg.trusted_uid)
    except FileNotFoundError:
        marker = None
    if marker is not None:
        _require(marker.st_size == 2 and marker.st_nlink == 1, 'invalid TS limit')
        value = path.read_bytes()
        _require(value in (b'1\n', b'2\n'), 'invalid TS cap')
        cap = min(cap, int(value))

    return {
        'cpu_limit': cap,
        'kernel': kernel,
        'initrd': initrd,
        'rootfs': rootfs,
        'deps': deps_img,
        'job_img': job_img,
        'peer_sock': peer_sock,
    }


def config_from_env(base=None):
    cfg = base if base is not None else LauncherConfig()
    raw_vcpus = os.environ.get('OC_POOL_VM_VCPUS', '').strip()
    if raw_vcpus:
        _require(bool(re.fullmatch(r'[0-9]+', raw_vcpus)), 'invalid OC_POOL_VM_VCPUS')
        vcpus = int(raw_vcpus)
        _require(1 <= vcpus <= 8, 'vcpus out of bounds')
        cfg.vcpus = vcpus
    raw_mem = os.environ.get('OC_POOL_VM_MEMORY_MIB', '').strip()
    if raw_mem:
        _require(bool(re.fullmatch(r'[0-9]+', raw_mem)), 'invalid OC_POOL_VM_MEMORY_MIB')
        mem_mib = int(raw_mem)
        _require(2048 <= mem_mib <= 8192, 'memory_mib out of bounds')
        cfg.memory_mib = mem_mib
    return cfg


def build_qemu_argv(inputs, cfg):
    _require(1 <= cfg.vcpus <= 8, 'vcpus out of bounds')
    _require(2048 <= cfg.memory_mib <= 8192, 'memory_mib out of bounds')
    cpus = inputs.get('cpu_limit', cfg.vcpus)
    _require(type(cpus) is int and 1 <= cpus <= cfg.vcpus, 'invalid CPU limit')
    chardev_mode = 'server=on,wait=off' if cfg.chardev_server else 'server=off'
    return [
        str(cfg.qemu_bin),
        '-enable-kvm',
        '-machine', 'q35,accel=kvm,usb=off,vmport=off',
        '-cpu', 'host,-vmx,-pmu',
        '-smp', str(cpus),
        '-m', str(cfg.memory_mib),
        '-nodefaults',
        '-no-user-config',
        '-no-reboot',
        '-display', 'none',
        '-nic', 'none',
        '-kernel', str(inputs['kernel']),
        '-initrd', str(inputs['initrd']),
        '-append', cfg.kernel_append,
        '-drive', f"if=none,id=d0,file={inputs['rootfs']},format=raw,readonly=on",
        '-device', 'virtio-blk-pci,drive=d0,serial=oc-rootfs',
        '-drive', f"if=none,id=d1,file={inputs['deps']},format=raw,readonly=on",
        '-device', 'virtio-blk-pci,drive=d1,serial=oc-deps',
        '-drive', f"if=none,id=d2,file={inputs['job_img']},format=raw,readonly=on",
        '-device', 'virtio-blk-pci,drive=d2,serial=oc-job',
        '-device', 'virtio-rng-pci',
        '-device', 'virtio-serial-pci,id=virtio-serial0',
        '-chardev', f"socket,id=poolchan,path={inputs['peer_sock']},{chardev_mode}",
        '-device', f"virtserialport,bus=virtio-serial0.0,nr=1,chardev=poolchan,name={cfg.virtio_port_name}",
        '-serial', 'none',
        '-monitor', 'none',
    ]


def disable_host_thp():
    """Disable host Transparent Huge Pages across execv() for this VM process.

    Prevents QEMU's MADV_HUGEPAGE guest RAM faults from triggering synchronous host
    direct memory compaction (compact_stall -> memory PSI >= 1%) when the host has
    ample reclaimable page cache (>20 GiB MemAvailable) but fragmented free order-9 blocks.
    """
    if not sys.platform.startswith('linux'):
        return False
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        prctl = libc.prctl
        prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
        prctl.restype = ctypes.c_int
        return prctl(PR_SET_THP_DISABLE, 1, 0, 0, 0) == 0
    except (AttributeError, OSError):
        return False


def main(cfg=None):
    try:
        cfg = cfg if cfg is not None else config_from_env()
        _require(len(sys.argv) == 1, 'no CLI arguments allowed')
        if cfg.require_non_root:
            _require(min(os.getuid(), os.geteuid(), os.getgid(), os.getegid()) > 0, 'must run unprivileged')
        job = validate_job_id(os.environ.get('OC_POOL_JOB'))
        inputs = resolve_job_inputs(job, cfg)
        argv = build_qemu_argv(inputs, cfg)
        disable_host_thp()
        os.execv(argv[0], argv)
    except Exception as exc:
        msg = str(exc) if isinstance(exc, LaunchError) else type(exc).__name__
        print('pool-vm-once:', msg, file=sys.stderr)
        return 75
    return 75


if __name__ == '__main__':
    sys.exit(main())
