#!/usr/bin/env python3
"""Automated refresh & safe distribution of KVM build-pool pool-root-seed.gz.

Evaluates whether the embedded root-ts compiler seed inside guest-rootfs.sqfs is
stale (missing state, package-lock.json change, changed TS/tsconfig file count
threshold, age threshold, per-node lag, or --force). When refresh is needed and
not in --dry-run mode:
  1. Acquires a non-blocking flock so overlapping systemd timers are idempotent.
  2. Exports a clean isolated tree via `git archive` (no mutations to --repo),
     materializes physical node_modules matching package-lock.json, and runs
     `build-v5-worktree-tsc-seed.mjs pool-publish` to produce pool-root-seed.gz.
  3. Verifies seed ownership (uid=0), mode (0400), single link, SHA-256 header,
     and gzip/JSON integrity.
  4. Builds guest-rootfs.sqfs (+ .sha256) via v5_pool_image_builder.sh rootfs.
  5. Distributes to configured KVM nodes only when idle/admissible (strictly
     guarding commercial nodes via release_queue_idle + remote STATUS), using
     scp-to-tmp + remote sha256sum verification + atomic mv.
  6. Atomically writes per-node seed_sha metadata to state.json.
"""
from __future__ import annotations

import argparse
from contextlib import ExitStack
from dataclasses import dataclass, replace
from datetime import datetime, timezone
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile

LIB_DIR = Path(__file__).resolve().parent / 'lib'
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from v5_pool_broker import (
    BrokerConfig,
    HEX40_RE,
    HEX64_RE,
    SQUASHFS_MAGIC,
    STATUS_LINE_LIMIT,
    SshIngressTransport,
    _load_env_file,
    _try_lock,
    _validate_endpoint_ip,
    config_from_env as broker_config_from_env,
    encode as broker_encode,
    release_queue_idle,
    unique_keys,
)

DEFAULT_REPO = Path('/opt/openclaude/openclaude-v5-selfhost')
DEFAULT_ENV_FILE = Path('/etc/openclaude/oc-v5-pool-broker.env')
DEFAULT_STATE_FILE = Path('/var/lib/oc-v5-pool-seed/state.json')
DEFAULT_LOCK_FILE = Path('/run/oc-v5-pool/seed-refresh.lock')
DEFAULT_REMOTE_IMAGES_DIR = '/var/lib/oc-v5-pool/images'
SEED_MAX_BYTES = 256 * 1024 * 1024
SAFE_ABS_PATH_RE = re.compile(r'^/[A-Za-z0-9_./-]+$')
SAFE_USER_RE = re.compile(r'^[a-z_][a-z0-9_-]{0,31}$')
SEED_HELPER_PATHS = frozenset({
    'scripts/lib/build-v5-worktree-tsc-seed.mjs',
    'scripts/lib/v5_pool_seed.mjs',
    'scripts/lib/v5_pool_image_builder.sh',
    'scripts/lib/v5_pool_peer.py',
})


@dataclass(frozen=True)
class RefreshDecision:
    should_refresh: bool
    reasons: tuple[str, ...]
    changed_ts_count: int
    age_days: float | None
    lock_changed: bool
    summary: str


@dataclass(frozen=True)
class PoolNode:
    name: str
    host: str
    commercial: bool
    ingress_user: str
    ingress_ssh_key: Path
    ingress_known_hosts: Path
    deploy_user: str
    deploy_ssh_key: Path | None
    deploy_known_hosts: Path | None
    remote_images_dir: str = DEFAULT_REMOTE_IMAGES_DIR


def is_ts_or_tsconfig_path(rel_path: str) -> bool:
    """Return True if path matches packages/**/*.ts(x) or **/tsconfig*.json."""
    norm = rel_path.strip().replace('\\', '/').lstrip('./')
    if not norm or '/node_modules/' in f'/{norm}/' or '/dist-types/' in f'/{norm}/':
        return False
    base = norm.rsplit('/', 1)[-1]
    if base.startswith('tsconfig') and base.endswith('.json'):
        return True
    if norm.startswith('packages/') and (norm.endswith('.ts') or norm.endswith('.tsx')):
        return True
    return False


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith('Z'):
        text = text[:-1] + '+00:00'
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def evaluate_refresh(
    state: dict | None,
    head_sha: str,
    lock_sha: str,
    changed_files: list[str] | tuple[str, ...] | None,
    *,
    now: datetime | None = None,
    min_changed_ts: int = 25,
    max_age_days: float = 7.0,
    force: bool = False,
    expected_nodes: list[str] | tuple[str, ...] | None = None,
) -> RefreshDecision:
    """Pure decision engine for whether pool-root-seed.gz should be refreshed."""
    if min_changed_ts < 0:
        raise ValueError('min_changed_ts must be >= 0')
    if max_age_days < 0:
        raise ValueError('max_age_days must be >= 0')

    now_dt = now if now is not None else datetime.now(timezone.utc)
    if now_dt.tzinfo is None:
        now_dt = now_dt.replace(tzinfo=timezone.utc)
    else:
        now_dt = now_dt.astimezone(timezone.utc)

    changed_ts_count = sum(1 for p in (changed_files or ()) if is_ts_or_tsconfig_path(p))

    prev_seed_sha = state.get('seed_sha') if isinstance(state, dict) else None
    prev_lock_sha = state.get('lock_sha') if isinstance(state, dict) else None
    prev_updated_at = state.get('updated_at') if isinstance(state, dict) else None

    updated_dt = _parse_iso_utc(prev_updated_at)
    age_days: float | None = None
    if updated_dt is not None:
        age_days = max(0.0, (now_dt - updated_dt).total_seconds() / 86400.0)

    has_valid_state = (
        isinstance(state, dict)
        and isinstance(prev_seed_sha, str)
        and bool(HEX40_RE.fullmatch(prev_seed_sha))
    )
    lock_changed = bool(has_valid_state and prev_lock_sha != lock_sha)

    reasons: list[str] = []
    if force:
        reasons.append('force')

    if not has_valid_state:
        reasons.append('no_state')
    else:
        if lock_changed:
            reasons.append('lock_changed')
        if changed_files is None:
            reasons.append('base_unreachable')
        else:
            if any(p.strip().replace('\\', '/').lstrip('./') in SEED_HELPER_PATHS for p in changed_files):
                reasons.append('seed_helper_changed')
            if changed_ts_count >= min_changed_ts:
                reasons.append(f'changed_ts={changed_ts_count}>={min_changed_ts}')
        if age_days is None:
            reasons.append('missing_updated_at')
        elif age_days >= max_age_days:
            reasons.append(f'age_days={age_days:.2f}>={max_age_days:g}')
        if expected_nodes:
            nodes_map = state.get('nodes') if isinstance(state.get('nodes'), dict) else {}
            for host in expected_nodes:
                entry = nodes_map.get(host)
                node_sha = entry.get('seed_sha') if isinstance(entry, dict) else None
                node_lock = entry.get('lock_sha') if isinstance(entry, dict) else None
                rootfs = state.get('rootfs_sha256')
                image_stale = rootfs is not None and (
                    not isinstance(entry, dict) or entry.get('rootfs_sha256') != rootfs)
                if node_sha != prev_seed_sha or node_lock != lock_sha or image_stale:
                    reasons.append(f'node_stale={host}')

    age_str = f'{age_days:.2f}' if age_days is not None else 'none'
    should_refresh = bool(reasons)
    if should_refresh:
        summary = (
            f"refresh: {','.join(reasons)} "
            f"(head={head_sha[:12]} changed_ts={changed_ts_count} age_days={age_str})"
        )
    else:
        summary = (
            f"skip: fresh (seed={str(prev_seed_sha)[:12]} head={head_sha[:12]} "
            f"changed_ts={changed_ts_count}/{min_changed_ts} "
            f"age_days={age_str}/{max_age_days:g} lock={lock_sha[:12]})"
        )
    return RefreshDecision(
        should_refresh=should_refresh,
        reasons=tuple(reasons),
        changed_ts_count=changed_ts_count,
        age_days=age_days,
        lock_changed=lock_changed,
        summary=summary,
    )


def _git_env() -> dict[str, str]:
    return {
        'PATH': os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin'),
        'GIT_TERMINAL_PROMPT': '0',
        'GIT_NO_LAZY_FETCH': '1',
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': '/dev/null',
    }


def _git_run(repo: Path, *args: str, timeout: float = 60.0) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            'git', '-C', str(repo),
            '-c', f'safe.directory={repo}',
            '-c', 'core.fsmonitor=false',
            '-c', 'core.hooksPath=/dev/null',
            *args,
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=_git_env(),
        timeout=timeout,
        check=False,
    )


def read_repo_head_and_lock(repo: Path) -> tuple[str, str]:
    """Read HEAD commit SHA and HEAD:package-lock.json SHA-256 from repo."""
    res_head = _git_run(repo, 'rev-parse', '--verify', 'HEAD^{commit}', timeout=15)
    if res_head.returncode != 0:
        raise RuntimeError(f'failed to resolve HEAD in {repo}: {res_head.stderr.decode("utf-8", "replace").strip()}')
    head_sha = res_head.stdout.decode('ascii', 'replace').strip()
    if not HEX40_RE.fullmatch(head_sha):
        raise ValueError(f'invalid HEAD sha: {head_sha!r}')

    res_lock = _git_run(repo, 'cat-file', '-p', f'{head_sha}:package-lock.json', timeout=30)
    if res_lock.returncode == 0 and res_lock.stdout:
        lock_sha = hashlib.sha256(res_lock.stdout).hexdigest()
    else:
        lock_path = repo / 'package-lock.json'
        if not lock_path.is_file() or lock_path.is_symlink():
            raise RuntimeError(f'package-lock.json missing in {repo}')
        lock_sha = hashlib.sha256(lock_path.read_bytes()).hexdigest()
    return head_sha, lock_sha


def read_changed_files(repo: Path, base_sha: str | None, head_sha: str) -> list[str] | None:
    """Return paths changed between base_sha and head_sha, or None if unreachable."""
    if not base_sha or not HEX40_RE.fullmatch(base_sha):
        return None
    if base_sha == head_sha:
        return []
    res = _git_run(repo, 'diff', '--name-only', f'{base_sha}..{head_sha}', timeout=30)
    if res.returncode != 0:
        return None
    return [line for line in res.stdout.decode('utf-8', 'replace').splitlines() if line.strip()]


def load_state(state_file: Path) -> dict | None:
    if not state_file.is_file():
        return None
    try:
        doc = json.loads(state_file.read_text(encoding='utf-8'))
        return doc if isinstance(doc, dict) else None
    except (OSError, ValueError):
        return None


def write_state_atomic(state_file: Path, state: dict) -> None:
    state_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp_path = state_file.parent / f'.{state_file.name}.tmp.{os.getpid()}.{secrets.token_hex(6)}'
    payload = json.dumps(state, indent=2, sort_keys=True) + '\n'
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, state_file)
    except BaseException:
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise


def load_broker_config_and_env(env_file: Path) -> tuple[BrokerConfig, dict[str, str]]:
    prev_env = os.environ.get('OC_POOL_BROKER_ENV')
    os.environ['OC_POOL_BROKER_ENV'] = str(env_file)
    try:
        cfg = broker_config_from_env()
    finally:
        if prev_env is None:
            os.environ.pop('OC_POOL_BROKER_ENV', None)
        else:
            os.environ['OC_POOL_BROKER_ENV'] = prev_env
    merged = _load_env_file(env_file)
    merged.update(os.environ)
    if merged.get('OC_POOL_RELEASE_QUEUE_DB'):
        cfg.release_queue_db = Path(merged['OC_POOL_RELEASE_QUEUE_DB'])
    return cfg, merged


def _validate_remote_dir(path_str: str) -> str:
    cleaned = path_str.rstrip('/') or '/'
    if not SAFE_ABS_PATH_RE.fullmatch(cleaned) or '/..' in cleaned or cleaned.endswith('/..'):
        raise ValueError(f'unsafe remote images dir: {path_str!r}')
    return cleaned


def _validate_ssh_user(user: str) -> str:
    if not SAFE_USER_RE.fullmatch(user):
        raise ValueError(f'invalid SSH user: {user!r}')
    return user


def discover_pool_nodes(cfg: BrokerConfig, env_map: dict[str, str]) -> list[PoolNode]:
    """Build validated list of KVM pool nodes from broker config + deploy env."""
    remote_dir = _validate_remote_dir(
        env_map.get('OC_POOL_SEED_REMOTE_IMAGES_DIR', DEFAULT_REMOTE_IMAGES_DIR)
    )
    default_deploy_user = _validate_ssh_user(env_map.get('OC_POOL_SEED_DEPLOY_USER', 'root'))
    comm_deploy_user = _validate_ssh_user(
        env_map.get('OC_POOL_SEED_COMMERCIAL_DEPLOY_USER', default_deploy_user)
    )
    default_deploy_key = (
        Path(env_map['OC_POOL_SEED_DEPLOY_SSH_KEY'])
        if env_map.get('OC_POOL_SEED_DEPLOY_SSH_KEY') else None
    )
    comm_deploy_key = (
        Path(env_map['OC_POOL_SEED_COMMERCIAL_DEPLOY_SSH_KEY'])
        if env_map.get('OC_POOL_SEED_COMMERCIAL_DEPLOY_SSH_KEY') else default_deploy_key
    )
    default_deploy_kh = (
        Path(env_map['OC_POOL_SEED_DEPLOY_KNOWN_HOSTS'])
        if env_map.get('OC_POOL_SEED_DEPLOY_KNOWN_HOSTS') else None
    )
    comm_deploy_kh = (
        Path(env_map['OC_POOL_SEED_COMMERCIAL_DEPLOY_KNOWN_HOSTS'])
        if env_map.get('OC_POOL_SEED_COMMERCIAL_DEPLOY_KNOWN_HOSTS') else default_deploy_kh
    )

    nodes: list[PoolNode] = []
    seen = set()

    def add_node(
        name: str,
        host: str,
        commercial: bool,
        ingress_user: str,
        ingress_key: Path,
        ingress_kh: Path,
    ) -> None:
        _validate_endpoint_ip(host, seen)
        nodes.append(
            PoolNode(
                name=name,
                host=host,
                commercial=commercial,
                ingress_user=ingress_user,
                ingress_ssh_key=ingress_key,
                ingress_known_hosts=ingress_kh,
                deploy_user=comm_deploy_user if commercial else default_deploy_user,
                deploy_ssh_key=comm_deploy_key if commercial else default_deploy_key,
                deploy_known_hosts=(
                    (comm_deploy_kh if commercial else default_deploy_kh)
                    or (ingress_kh if ingress_kh.is_file() else None)
                ),
                remote_images_dir=remote_dir,
            )
        )

    if cfg.remote_host:
        add_node(
            name='primary',
            host=cfg.remote_host,
            commercial=not cfg.skip_commercial_queue_check,
            ingress_user=cfg.remote_user,
            ingress_key=cfg.ssh_key,
            ingress_kh=cfg.known_hosts,
        )
    for idx, extra_host in enumerate(cfg.extra_remotes, 1):
        add_node(
            name=f'extra-{idx}',
            host=extra_host,
            commercial=False,
            ingress_user=cfg.remote_user,
            ingress_key=cfg.ssh_key,
            ingress_kh=cfg.known_hosts,
        )
    if cfg.commercial_host:
        add_node(
            name='commercial',
            host=cfg.commercial_host,
            commercial=True,
            ingress_user=cfg.commercial_user or cfg.remote_user,
            ingress_key=cfg.commercial_ssh_key,
            ingress_kh=cfg.commercial_known_hosts,
        )
    return nodes


def probe_node_status(node: PoolNode, cfg: BrokerConfig) -> dict | None:
    """Query remote restricted ingress STATUS (never invokes a remote shell)."""
    node_cfg = replace(
        cfg,
        remote_host=node.host,
        remote_user=node.ingress_user,
        ssh_key=node.ingress_ssh_key,
        known_hosts=node.ingress_known_hosts,
    )
    transport = SshIngressTransport(node_cfg)
    header = (broker_encode({'cmd': 'STATUS'}) + '\n').encode('ascii')
    try:
        raw = transport.call(header, timeout=cfg.status_timeout_sec, max_reply=STATUS_LINE_LIMIT)
        if not raw or len(raw) > STATUS_LINE_LIMIT or not raw.endswith(b'\n'):
            return None
        doc = json.loads(raw.decode('ascii'), object_pairs_hook=unique_keys)
        return doc if isinstance(doc, dict) else None
    except Exception:
        return None


def check_node_eligible(
    node: PoolNode,
    release_queue_db: Path,
    status_probe_fn,
    release_queue_idle_fn=release_queue_idle,
) -> tuple[bool, str]:
    """Fail-closed eligibility check before replacing guest-rootfs.sqfs on a node."""
    if node.commercial and not release_queue_idle_fn(release_queue_db):
        return False, 'release_queue_active'

    status = status_probe_fn(node)
    if not isinstance(status, dict) or status.get('ok') is not True:
        return False, 'status_unavailable'
    if status.get('busy') is not False:
        return False, 'node_busy'

    host_mode = status.get('host_mode')
    if node.commercial:
        if host_mode != 'commercial':
            return False, 'host_mode_mismatch'
        if status.get('admissible') is not True:
            return False, 'commercial_not_admissible'
    else:
        if host_mode not in ('standalone', 'site_db_shared'):
            return False, 'host_mode_mismatch'
        if status.get('admissible') is not True:
            return False, 'node_not_admissible'

    return True, 'eligible'


def verify_seed_file(seed_path: Path, *, require_root_uid: bool = True) -> tuple[str, int]:
    """Strictly verify pool-root-seed.gz permissions, uid, SHA-256 header, and gzip JSON."""
    if not seed_path.is_absolute():
        raise ValueError('seed_path must be absolute')
    st = seed_path.lstat()
    if not stat.S_ISREG(st.st_mode):
        raise ValueError('seed is not a regular file')
    if st.st_nlink != 1:
        raise ValueError(f'seed hardlink count must be 1, got {st.st_nlink}')
    if stat.S_IMODE(st.st_mode) != 0o400:
        raise ValueError(f'seed mode must be 0400, got {oct(stat.S_IMODE(st.st_mode))}')
    if require_root_uid and st.st_uid != 0:
        raise ValueError(f'seed uid must be 0, got {st.st_uid}')
    if not (64 < st.st_size <= SEED_MAX_BYTES):
        raise ValueError(f'seed size out of bounds: {st.st_size}')

    raw = seed_path.read_bytes()
    header_hex = raw[:64].decode('ascii')
    if not HEX64_RE.fullmatch(header_hex):
        raise ValueError('invalid seed sha256 header')
    payload = raw[64:]
    if hashlib.sha256(payload).hexdigest() != header_hex:
        raise ValueError('seed payload sha256 mismatch')

    decompressed = gzip.decompress(payload)
    if len(decompressed) > SEED_MAX_BYTES:
        raise ValueError('decompressed seed exceeds size limit')
    doc = json.loads(decompressed.decode('utf-8'))
    if not isinstance(doc, dict) or not {'identity', 'probes', 'files'}.issubset(doc):
        raise ValueError('seed JSON missing required keys')
    return hashlib.sha256(raw).hexdigest(), st.st_size


def verify_rootfs_image(rootfs_path: Path) -> tuple[str, int]:
    """Verify guest-rootfs.sqfs is a regular SquashFS image and return (sha256, size)."""
    st = rootfs_path.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_size < 4:
        raise ValueError('invalid guest-rootfs.sqfs')
    h = hashlib.sha256()
    with rootfs_path.open('rb') as f:
        first = f.read(65536)
        if not first.startswith(SQUASHFS_MAGIC):
            raise ValueError('guest-rootfs.sqfs missing SquashFS magic')
        h.update(first)
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    # Inspect *packed* metadata independently of the builder's unprivileged
    # chroot probe. A stale builder under UMask=0077 used to ship 0700
    # directories and a perfectly valid SHA, breaking both nodes at once.
    tools = ('usr/bin/git', 'usr/bin/node', 'usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2',
             'usr/local/libexec/v5_pool_peer.py')
    listing = subprocess.run(
        ['/usr/bin/unsquashfs', '-ll', str(rootfs_path), *tools],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        check=True, timeout=30, text=True, env={'LC_ALL': 'C', 'PATH': '/usr/bin:/bin'})
    required = {Path('squashfs-root') / tool for tool in tools}
    required.update(parent for tool in tuple(required) for parent in tool.parents if parent != Path('.'))
    for line in listing.stdout.splitlines():
        fields = line.split()
        if len(fields) < 2 or Path(fields[-1]) not in required:
            continue
        if not re.fullmatch(r'[-d]r[w-]xr-xr-x', fields[0]) or fields[1] != 'root/root':
            raise ValueError('guest tools inaccessible or unsafe')
        required.remove(Path(fields[-1]))
    if required:
        raise ValueError('guest tool metadata incomplete')
    return h.hexdigest(), st.st_size


def _lock_deps_roots(lock_path: Path) -> list[str]:
    lock = json.loads(lock_path.read_text(encoding='utf-8'))
    roots = {'node_modules'}
    for key in (lock.get('packages') or {}):
        if key.startswith('packages/') and '/node_modules/' in key:
            idx = key.index('/node_modules/')
            roots.add(key[: idx + len('/node_modules')])
    return sorted(roots)


def _valid_physical_deps_source(cand: Path, lock_sha: str, roots: list[str]) -> bool:
    lock_file = cand / 'package-lock.json'
    nm = cand / 'node_modules'
    try:
        if not lock_file.is_file() or lock_file.is_symlink():
            return False
        if nm.is_symlink() or not nm.is_dir():
            return False
        if hashlib.sha256(lock_file.read_bytes()).hexdigest() != lock_sha:
            return False
        if not (nm / '.package-lock.json').is_file():
            return False
        if not (nm / 'typescript/lib/typescript.js').is_file():
            return False
        for rel in roots:
            sub = cand / rel
            if sub.is_symlink() or not sub.is_dir():
                return False
        scope = nm / '@openclaude'
        if scope.is_dir():
            for child in scope.iterdir():
                if child.is_symlink() and os.path.isabs(os.readlink(child)):
                    return False
        return True
    except OSError:
        return False


def _materialize_physical_deps(src_dir: Path, lock_sha: str, candidates: list[Path]) -> None:
    roots = _lock_deps_roots(src_dir / 'package-lock.json')
    chosen = next((c for c in candidates if _valid_physical_deps_source(c, lock_sha, roots)), None)
    if chosen is not None:
        for rel in roots:
            dst = src_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            # Never hardlink (`cp -al`) against live/donor during potential release windows.
            res = subprocess.run(
                ['cp', '-a', '--reflink=auto', str(chosen / rel), str(dst)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
            if res.returncode != 0:
                shutil.rmtree(dst, ignore_errors=True)
                subprocess.run(['cp', '-a', str(chosen / rel), str(dst)], check=True)
            for stray in ('.vite', '.vite-temp', '.cache'):
                shutil.rmtree(dst / stray, ignore_errors=True)
            if rel != 'node_modules':
                shutil.rmtree(dst / '@openclaude', ignore_errors=True)
        return

    subprocess.run(
        ['npm', 'ci', '--no-audit', '--no-fund', '--prefer-offline'],
        cwd=src_dir,
        stdin=subprocess.DEVNULL,
        check=True,
    )


def _export_clean_tree(repo: Path, head_sha: str, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen(
        [
            'git', '-C', str(repo),
            '-c', f'safe.directory={repo}',
            '-c', 'core.fsmonitor=false',
            '-c', 'core.hooksPath=/dev/null',
            'archive', '--format=tar', head_sha,
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=_git_env(),
    )
    assert proc.stdout is not None
    try:
        with tarfile.open(fileobj=proc.stdout, mode='r|') as tar:
            if hasattr(tarfile, 'data_filter'):
                tar.extractall(path=dest, filter='data')
            else:
                tar.extractall(path=dest)
    finally:
        proc.stdout.close()
        stderr = proc.stderr.read().decode('utf-8', 'replace') if proc.stderr else ''
        rc = proc.wait(timeout=60)
    if rc != 0:
        raise RuntimeError(f'git archive failed rc={rc}: {stderr.strip()}')


def build_seed_and_rootfs(
    repo: Path,
    head_sha: str,
    lock_sha: str,
    image_builder: Path,
    work_dir: Path,
    *,
    deps_source: Path | None = None,
    require_root_uid: bool = True,
    publish_timeout_sec: int = 1800,
) -> tuple[Path, str, Path, str]:
    """Build pool-root-seed.gz and guest-rootfs.sqfs (+ .sha256) inside work_dir."""
    src_dir = work_dir / 'src'
    out_dir = work_dir / 'out'
    seed_path = work_dir / 'pool-root-seed.gz'
    out_dir.mkdir(parents=True, exist_ok=True)

    _export_clean_tree(repo, head_sha, src_dir)

    candidates: list[Path] = []
    if deps_source is not None:
        candidates.append(deps_source)
    candidates.extend([repo, Path('/opt/openclaude/openclaude-v5-selfhost-live')])
    _materialize_physical_deps(src_dir, lock_sha, candidates)

    seed_env = {
        'PATH': os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin'),
        'HOME': str(work_dir / 'home'),
        'TMPDIR': str(work_dir),
    }
    (work_dir / 'home').mkdir(mode=0o700, exist_ok=True)
    subprocess.run(
        [
            'node', '--max-old-space-size=4608',
            'scripts/lib/build-v5-worktree-tsc-seed.mjs',
            'pool-publish', str(seed_path),
        ],
        cwd=src_dir,
        env=seed_env,
        stdin=subprocess.DEVNULL,
        check=True,
        timeout=publish_timeout_sec,
    )
    os.chmod(seed_path, 0o400)
    seed_file_sha, _ = verify_seed_file(seed_path, require_root_uid=require_root_uid)

    subprocess.run(
        [
            'bash', str(image_builder), 'rootfs',
            '--repo', str(repo),
            '--peer', str(src_dir / 'scripts/lib/v5_pool_peer.py'),
            '--root-seed', str(seed_path),
            '--out', str(out_dir),
        ],
        stdin=subprocess.DEVNULL,
        check=True,
        timeout=900,
    )
    rootfs_path = out_dir / 'guest-rootfs.sqfs'
    rootfs_sha, _ = verify_rootfs_image(rootfs_path)
    sha_file = out_dir / 'guest-rootfs.sqfs.sha256'
    sha_file.write_text(f'{rootfs_sha}  guest-rootfs.sqfs\n', encoding='ascii')
    os.chmod(sha_file, 0o444)
    return seed_path, seed_file_sha, rootfs_path, rootfs_sha


def _ssh_base_opts(node: PoolNode) -> list[str]:
    opts = [
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=2',
    ]
    if node.deploy_known_hosts is not None:
        opts.extend([
            '-o', 'GlobalKnownHostsFile=/dev/null',
            '-o', f'UserKnownHostsFile={node.deploy_known_hosts}',
        ])
    if node.deploy_ssh_key is not None:
        opts.extend(['-o', 'IdentitiesOnly=yes', '-i', str(node.deploy_ssh_key)])
    return opts


class RefreshDeferred(Exception):
    """An occupied node must retain both its current image and its state."""


def sync_idle_node(node, rootfs_path, rootfs_sha256, cfg, queue_db):
    """Follow broker lock order; never block a running job, or reserve its peers."""
    with ExitStack() as held:
        fence = fcntl.LOCK_SH if cfg.skip_commercial_queue_check else fcntl.LOCK_EX
        tag = hashlib.sha256(node.host.encode('utf-8')).hexdigest()
        for path, mode in ((cfg.dispatch_lock_path, fence),
                           (cfg.dispatch_lock_path.with_suffix('.node-' + tag), fcntl.LOCK_EX)):
            lock = _try_lock(path, mode)
            if lock is None:
                raise RefreshDeferred('dispatch_busy')
            held.enter_context(lock)
        def eligible():
            if os.path.lexists(cfg.disabled_flag):
                return False, 'disabled'
            return check_node_eligible(node, queue_db, lambda n: probe_node_status(n, cfg))
        if os.path.lexists(cfg.disabled_flag):
            raise RefreshDeferred('disabled')
        sync_rootfs_to_node(node, rootfs_path, rootfs_sha256, recheck=eligible)


def sync_rootfs_to_node(node: PoolNode, rootfs_path: Path, rootfs_sha256: str, *, recheck) -> None:
    """Copy guest-rootfs.sqfs to .tmp via scp, verify remote sha256, and atomic mv."""
    if not HEX64_RE.fullmatch(rootfs_sha256):
        raise ValueError('invalid rootfs sha256')
    nonce = secrets.token_hex(8)
    remote_dir = _validate_remote_dir(node.remote_images_dir)
    tmp_img = f'{remote_dir}/guest-rootfs.sqfs.tmp.{nonce}'
    final_img = f'{remote_dir}/guest-rootfs.sqfs'
    tmp_sha = f'{remote_dir}/guest-rootfs.sqfs.sha256.tmp.{nonce}'
    final_sha = f'{remote_dir}/guest-rootfs.sqfs.sha256'
    target = f'{node.deploy_user}@{node.host}'
    opts = _ssh_base_opts(node)

    subprocess.run(
        ['scp', '-B', *opts, str(rootfs_path), f'{target}:{tmp_img}'],
        stdin=subprocess.DEVNULL,
        check=True,
        timeout=300,
    )

    # An upload can take minutes. Recheck production release intent, current
    # permit and peer scope before promotion; the remote trap discards a
    # staged image on refusal. Never stop a service or touch a job directory.
    ok, reason = recheck()
    remote_script = (
        'set -eu; '
        f'tmp={shlex.quote(tmp_img)}; '
        f'dst={shlex.quote(final_img)}; '
        f'tsha={shlex.quote(tmp_sha)}; '
        f'dsha={shlex.quote(final_sha)}; '
        f'want={shlex.quote(rootfs_sha256)}; '
        'trap \'rm -f -- "$tmp" "$tsha"\' EXIT; '
        f'[ {int(ok is True)} = 1 ] || exit 75; '
        'got=$(sha256sum -- "$tmp" | awk \'{print $1}\'); '
        '[ "$got" = "$want" ] || { echo "sha256 mismatch: $got != $want" >&2; exit 1; }; '
        'chmod 0444 -- "$tmp"; '
        'chown 0:0 -- "$tmp" 2>/dev/null || true; '
        'printf \'%s  guest-rootfs.sqfs\\n\' "$want" > "$tsha"; '
        'chmod 0444 -- "$tsha"; '
        'chown 0:0 -- "$tsha" 2>/dev/null || true; '
        'umask 077; '
        'exec 8>>/run/oc-v5-pool/ingress-run.lock; flock -n 8 || exit 75; '
        'exec 9>>/run/oc-v5-pool/ingress-deps.lock; flock -n 9 || exit 75; '
        'active=$(systemctl show -p ActiveState --value oc-v5-pool.service); '
        '[ "$active" = inactive ] || exit 75; '
        'jobs=$(find /var/lib/oc-v5-pool/jobs -mindepth 1 -maxdepth 1 -print -quit); '
        '[ -z "$jobs" ] || exit 75; '
        'mv -f -- "$tmp" "$dst"; '
        'mv -f -- "$tsha" "$dsha"; '
        'trap - EXIT'
    )
    result = subprocess.run(
        ['ssh', '-T', '-n', *opts, target, remote_script],
        stdin=subprocess.DEVNULL,
        check=False,
        timeout=60,
    )
    if result.returncode == 75:
        raise RefreshDeferred('ingress_busy' if ok else reason)
    if result.returncode or not ok:
        raise RuntimeError('guest image promotion not confirmed')


def distribute_rootfs_to_nodes(
    nodes: list[PoolNode],
    rootfs_path: Path,
    rootfs_sha256: str,
    head_sha: str,
    lock_sha: str,
    release_queue_db: Path,
    prev_nodes_state: dict | None,
    *,
    now: datetime | None = None,
    force: bool = False,
    status_probe_fn,
    release_queue_idle_fn=release_queue_idle,
    sync_node_fn,
) -> tuple[dict[str, dict], list[str], list[tuple[str, str]], list[tuple[str, str]]]:
    """Distribute rootfs to eligible nodes while protecting active commercial nodes.

    Returns (updated_node_states, updated_hosts, skipped[(host, reason)], failed[(host, err)]).
    """
    now_dt = now if now is not None else datetime.now(timezone.utc)
    now_iso = now_dt.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    node_states: dict[str, dict] = {}
    if isinstance(prev_nodes_state, dict):
        for host, entry in prev_nodes_state.items():
            if isinstance(entry, dict):
                node_states[host] = dict(entry)

    updated: list[str] = []
    skipped: list[tuple[str, str]] = []
    failed: list[tuple[str, str]] = []

    for node in nodes:
        prev = node_states.get(node.host, {})
        if (
            not force
            and prev.get('seed_sha') == head_sha
            and prev.get('lock_sha') == lock_sha
            and prev.get('rootfs_sha256') == rootfs_sha256
        ):
            updated.append(node.host)
            continue

        ok, reason = check_node_eligible(
            node, release_queue_db, status_probe_fn, release_queue_idle_fn
        )
        if not ok:
            preserved = dict(prev)
            preserved['commercial'] = node.commercial
            preserved['last_skip_reason'] = reason
            preserved['last_skip_at'] = now_iso
            node_states[node.host] = preserved
            skipped.append((node.host, reason))
            continue

        try:
            sync_node_fn(node, rootfs_path, rootfs_sha256)
        except RefreshDeferred as exc:
            node_states[node.host] = dict(prev, commercial=node.commercial,
                                          last_skip_reason=str(exc), last_skip_at=now_iso)
            skipped.append((node.host, str(exc)))
            continue
        except Exception as exc:
            preserved = dict(prev)
            preserved['commercial'] = node.commercial
            preserved['last_error'] = f'{type(exc).__name__}: {exc}'
            preserved['last_error_at'] = now_iso
            node_states[node.host] = preserved
            failed.append((node.host, f'{type(exc).__name__}: {exc}'))
            continue

        node_states[node.host] = {
            'seed_sha': head_sha,
            'lock_sha': lock_sha,
            'rootfs_sha256': rootfs_sha256,
            'updated_at': now_iso,
            'commercial': node.commercial,
            'status': 'updated',
        }
        updated.append(node.host)

    return node_states, updated, skipped, failed


def render_systemd_units(
    *,
    repo: Path = DEFAULT_REPO,
    env_file: Path = DEFAULT_ENV_FILE,
    state_file: Path = DEFAULT_STATE_FILE,
    min_changed_ts: int = 25,
    max_age_days: float = 7.0,
) -> str:
    """Render operator-ready systemd .service and .timer unit definitions."""
    script_path = (
        Path('/opt/openclaude/openclaude-v5-selfhost-live/scripts/v5-pool-seed-refresh.py')
        if repo == DEFAULT_REPO
        else repo / 'scripts/v5-pool-seed-refresh.py'
    )
    return (
        '# /etc/systemd/system/oc-v5-pool-seed-refresh.service\n'
        '[Unit]\n'
        'Description=Refresh KVM build-pool root-ts compiler seed (pool-root-seed.gz)\n'
        'After=network-online.target oc-v5-pool-broker.service\n'
        'Wants=network-online.target\n'
        '\n'
        '[Service]\n'
        'Type=oneshot\n'
        'User=root\n'
        'EnvironmentFile=-/etc/openclaude/oc-v5-pool-seed-refresh.env\n'
        f'ExecStart=/usr/bin/python3 -I -B {script_path} '
        f'--repo {repo} --env-file {env_file} --state-file {state_file} '
        f'--min-changed-ts {min_changed_ts} --max-age-days {max_age_days:g}\n'
        'Nice=10\n'
        'IOSchedulingClass=best-effort\n'
        'IOSchedulingPriority=7\n'
        'TimeoutStartSec=2700\n'
        'UMask=0077\n'
        '\n'
        '# /etc/systemd/system/oc-v5-pool-seed-refresh.timer\n'
        '[Unit]\n'
        'Description=Daily check & refresh for KVM build-pool root-ts compiler seed\n'
        '\n'
        '[Timer]\n'
        'OnCalendar=*-*-* 04:30:00\n'
        'RandomizedDelaySec=15m\n'
        'Persistent=true\n'
        'Unit=oc-v5-pool-seed-refresh.service\n'
        '\n'
        '[Install]\n'
        'WantedBy=timers.target\n'
    )


def _acquire_refresh_lock(lock_path: Path):
    lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return os.fdopen(fd, 'r+b', buffering=0)
    except BlockingIOError:
        os.close(fd)
        return None
    except BaseException:
        os.close(fd)
        raise


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description='Refresh & distribute KVM build-pool root-ts seed.')
    parser.add_argument('--repo', type=Path, default=DEFAULT_REPO, help='Canonical git repo path')
    parser.add_argument('--env-file', type=Path, default=DEFAULT_ENV_FILE, help='Broker env file path')
    parser.add_argument('--state-file', type=Path, default=DEFAULT_STATE_FILE, help='JSON state file path')
    parser.add_argument('--min-changed-ts', type=int, default=25, help='Changed TS/tsconfig file threshold')
    parser.add_argument('--max-age-days', type=float, default=7.0, help='Maximum seed age in days')
    parser.add_argument('--force', action='store_true', help='Force refresh regardless of freshness')
    parser.add_argument('--dry-run', action='store_true', help='Evaluate and print plan without building or syncing')
    parser.add_argument('--print-systemd', action='store_true', help='Print systemd .service and .timer templates')
    parser.add_argument('--lock-file', type=Path, default=None, help='Override flock file path')
    parser.add_argument('--deps-source', type=Path, default=None, help='Optional preinstalled node_modules tree')
    parser.add_argument('--image-builder', type=Path, default=None, help='Override v5_pool_image_builder.sh path')
    parser.add_argument('--release-queue-db', type=Path, default=None, help='Override release queue SQLite path')
    parser.add_argument('--publish-timeout', type=int, default=1800, help='pool-publish timeout in seconds')
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if args.print_systemd:
        print(
            render_systemd_units(
                repo=args.repo,
                env_file=args.env_file,
                state_file=args.state_file,
                min_changed_ts=args.min_changed_ts,
                max_age_days=args.max_age_days,
            ),
            end='',
        )
        return 0

    cfg, env_map = load_broker_config_and_env(args.env_file)
    nodes = discover_pool_nodes(cfg, env_map)
    state = load_state(args.state_file)
    head_sha, lock_sha = read_repo_head_and_lock(args.repo)
    prev_seed_sha = state.get('seed_sha') if isinstance(state, dict) else None
    changed_files = read_changed_files(args.repo, prev_seed_sha, head_sha)

    decision = evaluate_refresh(
        state,
        head_sha,
        lock_sha,
        changed_files,
        min_changed_ts=args.min_changed_ts,
        max_age_days=args.max_age_days,
        force=args.force,
        expected_nodes=[n.host for n in nodes] if nodes else None,
    )

    if not decision.should_refresh:
        print(decision.summary)
        return 0

    if args.dry_run:
        node_desc = ', '.join(
            f'{n.host}({"commercial" if n.commercial else "pool"})' for n in nodes
        ) or 'none'
        print(f'dry-run: would {decision.summary}; nodes=[{node_desc}]')
        return 0

    lock_file = args.lock_file
    if lock_file is None:
        lock_file = (
            DEFAULT_LOCK_FILE
            if args.state_file == DEFAULT_STATE_FILE
            else args.state_file.with_suffix('.lock')
        )
    lock_handle = _acquire_refresh_lock(lock_file)
    if lock_handle is None:
        print(f'skip: locked ({lock_file})')
        return 0

    try:
        image_builder = args.image_builder or (
            cfg.image_builder
            if cfg.image_builder.is_file()
            else args.repo / 'scripts/lib/v5_pool_image_builder.sh'
        )
        release_queue_db = args.release_queue_db or cfg.release_queue_db
        with tempfile.TemporaryDirectory(prefix='oc-pool-seed-refresh-') as tmp:
            work_dir = Path(tmp)
            _, seed_file_sha, rootfs_path, rootfs_sha = build_seed_and_rootfs(
                args.repo,
                head_sha,
                lock_sha,
                image_builder,
                work_dir,
                deps_source=args.deps_source,
                require_root_uid=True,
                publish_timeout_sec=max(60, args.publish_timeout),
            )
            now_dt = datetime.now(timezone.utc)
            now_iso = now_dt.strftime('%Y-%m-%dT%H:%M:%SZ')
            prev_nodes = state.get('nodes') if isinstance(state, dict) else {}
            node_states, updated, skipped, failed = distribute_rootfs_to_nodes(
                nodes,
                rootfs_path,
                rootfs_sha,
                head_sha,
                lock_sha,
                release_queue_db,
                prev_nodes,
                now=now_dt,
                force=args.force,
                status_probe_fn=lambda n: probe_node_status(n, cfg),
                release_queue_idle_fn=release_queue_idle,
                sync_node_fn=lambda n, p, digest: sync_idle_node(n, p, digest, cfg, release_queue_db),
            )

            next_state = dict(state) if isinstance(state, dict) else {}
            next_state['nodes'] = node_states
            if updated or not nodes:
                next_state['seed_sha'] = head_sha
                next_state['lock_sha'] = lock_sha
                next_state['seed_file_sha256'] = seed_file_sha
                next_state['rootfs_sha256'] = rootfs_sha
                next_state['updated_at'] = now_iso
            write_state_atomic(args.state_file, next_state)

            print(
                f'done: head={head_sha[:12]} rootfs={rootfs_sha[:12]} '
                f'updated={len(updated)} skipped={len(skipped)} failed={len(failed)}'
            )
            for host, reason in skipped:
                print(f'  skipped node={host} reason={reason}')
            for host, err in failed:
                print(f'  failed node={host} error={err}', file=sys.stderr)
            return 1 if failed else 0
    finally:
        lock_handle.close()


if __name__ == '__main__':
    sys.exit(main())
