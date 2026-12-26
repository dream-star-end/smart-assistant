#!/usr/bin/env python3
"""OCV5-1470. Personal-host build-pool broker daemon (oc-v5-pool-broker.service).

Runs as root on the personal host and listens on /run/oc-v5-pool/guest.sock (0600).
Receives 1-line JSON job requests from scripts/v5-build-pool.py --relay, locates
matching git base/tree objects locally, verifies package-lock.json sha256, builds
and syncs deps-<lock>.sqfs on demand to the selected restricted ingress over a
dedicated forced-command SSH key, streams a minimal git packfile to RUN, verifies
the returned JSON nonce/snapshot/rc strictly, and returns UNAVAILABLE\n on any
refusal, preemption, timeout, or error to trigger seamless local fallback.
"""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time

PROFILES = frozenset({'root-ts', 'web-ts', 'web-build', 'gateway', 'protocol', 'kernel',
                      'client-core', 'channels'})
HEX32_RE = re.compile(r'^[a-f0-9]{32}$')
HEX40_RE = re.compile(r'^[a-f0-9]{40}$')
HEX64_RE = re.compile(r'^[a-f0-9]{64}$')
VERSION_RE = re.compile(r'^v?[0-9]+\.[0-9]+\.[0-9]+$')
LINE_LIMIT = 2048
STATUS_LINE_LIMIT = 16384
SQUASHFS_MAGIC = b'hsqs'
GIT_PACK_MAGIC = b'PACK'
UNAVAILABLE = b'UNAVAILABLE\n'


@dataclass
class BrokerConfig:
    guest_sock: Path = Path('/run/oc-v5-pool/guest.sock')
    dispatch_lock_path: Path = Path('/run/oc-v5-pool/broker-dispatch.lock')
    deps_build_lock_path: Path = Path('/run/oc-v5-pool/broker-deps-build.lock')
    disabled_flag: Path = Path('/etc/openclaude/oc-v5-pool-broker.disabled')
    env_file: Path = Path('/etc/openclaude/oc-v5-pool-broker.env')
    release_queue_db: Path = Path('/var/lib/openclaude-v5/development-release-queue.db')
    canonical_repo: Path = Path('/opt/openclaude/openclaude-v5-selfhost')
    worktrees_dir: Path = Path('/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace')
    deps_cache_dir: Path = Path('/var/cache/oc-v5-pool/deps')
    image_builder: Path = Path('/opt/openclaude/openclaude-v5-selfhost/scripts/lib/v5_pool_image_builder.sh')
    remote_host: str = ''
    remote_user: str = 'oc-pool-ingress'
    ssh_key: Path = Path('/etc/openclaude/oc-v5-pool-ingress.ed25519')
    known_hosts: Path = Path('/etc/openclaude/oc-v5-pool-known-hosts')
    ssh_bin: str = '/usr/bin/ssh'
    git_bin: str = '/usr/bin/git'
    allowed_uid: int = 0
    max_pack_bytes: int = 384 * 1024 * 1024
    max_deps_bytes: int = 1024 * 1024 * 1024
    max_cached_old_deps: int = 2
    status_timeout_sec: float = 10.0
    sync_timeout_sec: float = 300.0
    run_timeout_sec: float = 890.0
    skip_commercial_queue_check: bool = False
    transport: object = None
    deps_builder: object = None
    extra_remotes: tuple = ()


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


def validate_request(req):
    if not isinstance(req, dict) or set(req) != {'v', 'nonce', 'profile', 'snapshot'}:
        raise ValueError('invalid request keys')
    if type(req['v']) is not int or req['v'] != 1:
        raise ValueError('invalid request.v')
    if type(req['profile']) is not str or req['profile'] not in PROFILES:
        raise ValueError('invalid request.profile')
    if type(req['nonce']) is not str or not HEX32_RE.fullmatch(req['nonce']):
        raise ValueError('invalid request.nonce')
    validate_snapshot(req['snapshot'])
    return req


def validate_response(raw_line, expected_req):
    if not raw_line or len(raw_line) > LINE_LIMIT or not raw_line.endswith(b'\n'):
        raise ValueError('invalid response framing')
    if raw_line == UNAVAILABLE:
        return None
    doc = json.loads(raw_line.decode('ascii'), object_pairs_hook=unique_keys)
    if not isinstance(doc, dict) or 'rc' not in doc:
        raise ValueError('missing rc')
    rc = doc['rc']
    if type(rc) is not int or not (0 <= rc <= 255):
        raise ValueError('invalid rc')
    rest = {k: v for k, v in doc.items() if k != 'rc'}
    if encode(rest) != encode(expected_req):
        raise ValueError('response mismatch')
    return doc


def release_queue_idle(db_path):
    if not os.path.lexists(db_path):
        return True
    try:
        st = db_path.lstat()
        if not stat.S_ISREG(st.st_mode):
            return False
        conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True, timeout=0.5)
        try:
            row = conn.execute(
                "SELECT COUNT(*) FROM release_queue_jobs WHERE status IN ('active', 'queued')"
            ).fetchone()
            return bool(row and int(row[0]) == 0)
        finally:
            conn.close()
    except Exception:
        return False


def _git_env():
    return {
        'PATH': '/usr/local/bin:/usr/bin:/bin',
        'GIT_TERMINAL_PROMPT': '0',
        'GIT_NO_LAZY_FETCH': '1',
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': '/dev/null',
    }


def _git_cmd(cfg, repo, *args):
    return [
        cfg.git_bin,
        '-C', str(repo),
        '-c', f'safe.directory={repo}',
        '-c', 'core.fsmonitor=false',
        '-c', 'core.hooksPath=/dev/null',
        *args,
    ]


def candidate_repos(cfg):
    repos = []
    if cfg.canonical_repo.is_dir() and not cfg.canonical_repo.is_symlink():
        if (cfg.canonical_repo / '.git').exists():
            repos.append(cfg.canonical_repo)
    if cfg.worktrees_dir.is_dir() and not cfg.worktrees_dir.is_symlink():
        for child in sorted(cfg.worktrees_dir.iterdir()):
            try:
                st = child.lstat()
            except OSError:
                continue
            if not stat.S_ISDIR(st.st_mode):
                continue
            if (child / '.git').exists():
                repos.append(child)
    return repos


def locate_repo_for_snapshot(cfg, pin):
    """Find a local git repo containing base commit, tree object, and matching tree:package-lock.json."""
    base = pin['base']
    tree = pin['tree']
    want_lock = pin['lock']
    env = _git_env()
    for repo in candidate_repos(cfg):
        try:
            t_base = subprocess.run(
                _git_cmd(cfg, repo, 'cat-file', '-t', base),
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                env=env, timeout=5, check=False,
            )
            if t_base.returncode != 0 or t_base.stdout.strip() != b'commit':
                continue
            t_tree = subprocess.run(
                _git_cmd(cfg, repo, 'cat-file', '-t', tree),
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                env=env, timeout=5, check=False,
            )
            if t_tree.returncode != 0 or t_tree.stdout.strip() != b'tree':
                continue
            lock_blob = subprocess.run(
                _git_cmd(cfg, repo, 'cat-file', '-p', f'{tree}:package-lock.json'),
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                env=env, timeout=10, check=False,
            )
            if lock_blob.returncode != 0:
                continue
            if hashlib.sha256(lock_blob.stdout).hexdigest() != want_lock:
                continue
            return repo
        except (OSError, subprocess.TimeoutExpired):
            continue
    return None


def locate_deps_source_checkout(cfg, want_lock):
    """Find a local checkout whose working package-lock.json matches want_lock and has node_modules."""
    for repo in candidate_repos(cfg):
        lock_file = repo / 'package-lock.json'
        nm_lock = repo / 'node_modules' / '.package-lock.json'
        try:
            if not lock_file.is_file() or lock_file.is_symlink() or not nm_lock.is_file():
                continue
            if hashlib.sha256(lock_file.read_bytes()).hexdigest() == want_lock:
                return repo
        except OSError:
            continue
    return None


def build_minimal_packfile(cfg, repo, base, tree, dest_path):
    """Create a self-contained git packfile containing base commit + all objects reachable from tree."""
    env = _git_env()
    rev = subprocess.run(
        _git_cmd(cfg, repo, 'rev-list', '--objects', tree),
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=env, timeout=60, check=False,
    )
    if rev.returncode != 0:
        raise RuntimeError('git rev-list failed')
    shas = [base]
    seen = {base}
    for line in rev.stdout.decode('ascii', 'ignore').splitlines():
        if not line:
            continue
        oid = line.split(' ', 1)[0]
        if HEX40_RE.fullmatch(oid) and oid not in seen:
            seen.add(oid)
            shas.append(oid)
    oid_input = ('\n'.join(shas) + '\n').encode('ascii')

    proc = subprocess.Popen(
        _git_cmd(cfg, repo, 'pack-objects', '--stdout', '--quiet', '--window=0', '--compression=1'),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=env,
    )
    hasher = hashlib.sha256()
    total = 0
    try:
        def feed():
            try:
                proc.stdin.write(oid_input)
            except BrokenPipeError:
                pass
            finally:
                try:
                    proc.stdin.close()
                except OSError:
                    pass

        feeder = threading.Thread(target=feed, daemon=True)
        feeder.start()

        with open(dest_path, 'wb') as out:
            first = True
            while True:
                chunk = proc.stdout.read(65536)
                if not chunk:
                    break
                if first:
                    first = False
                    if not chunk.startswith(GIT_PACK_MAGIC):
                        raise ValueError('invalid git pack header')
                total += len(chunk)
                if total > cfg.max_pack_bytes:
                    raise ValueError('packfile exceeds limit')
                hasher.update(chunk)
                out.write(chunk)
        feeder.join(timeout=5)
        rc = proc.wait(timeout=30)
        if rc != 0 or total < 12:
            raise RuntimeError(f'git pack-objects failed rc={rc}')
    except Exception:
        try:
            proc.kill()
            proc.wait(timeout=3)
        except Exception:
            pass
        raise
    finally:
        for pipe in (proc.stdin, proc.stdout):
            if pipe is not None:
                try:
                    pipe.close()
                except OSError:
                    pass
    return total, hasher.hexdigest()


def prune_cached_deps(cache_dir, keep_lock, max_old=2):
    keep_name = f'deps-{keep_lock}.sqfs'
    others = []
    for entry in cache_dir.iterdir():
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
    for _, old_path in others[max_old:]:
        try:
            old_path.unlink()
        except OSError:
            pass


def file_sha256_and_size(path):
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_size < 4:
        raise ValueError('invalid file')
    h = hashlib.sha256()
    with path.open('rb') as f:
        first = f.read(65536)
        if not first.startswith(SQUASHFS_MAGIC):
            raise ValueError('not squashfs')
        h.update(first)
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest(), st.st_size


class SshIngressTransport:
    """Dedicated restricted SSH transport to commercial oc-pool-ingress forced command."""

    def __init__(self, cfg):
        self.cfg = cfg

    def _ssh_argv(self):
        if not self.cfg.remote_host or not self.cfg.ssh_key.is_file() or not self.cfg.known_hosts.is_file():
            raise RuntimeError('remote ingress SSH not configured')
        return [
            self.cfg.ssh_bin,
            '-T',
            '-F', '/dev/null',
            '-o', 'BatchMode=yes',
            '-o', 'IdentitiesOnly=yes',
            '-o', 'StrictHostKeyChecking=yes',
            '-o', 'GlobalKnownHostsFile=/dev/null',
            '-o', f'UserKnownHostsFile={self.cfg.known_hosts}',
            '-o', 'ConnectTimeout=5',
            '-o', 'ServerAliveInterval=15',
            '-o', 'ServerAliveCountMax=2',
            '-i', str(self.cfg.ssh_key),
            f'{self.cfg.remote_user}@{self.cfg.remote_host}',
        ]

    def call(self, header_line, body_path=None, timeout=60.0, max_reply=LINE_LIMIT):
        proc = subprocess.Popen(
            self._ssh_argv(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env={'PATH': '/usr/bin:/bin'},
        )
        try:
            def writer():
                try:
                    proc.stdin.write(header_line)
                    if body_path is not None:
                        with open(body_path, 'rb') as f:
                            while True:
                                chunk = f.read(65536)
                                if not chunk:
                                    break
                                proc.stdin.write(chunk)
                    proc.stdin.flush()
                except OSError:
                    pass
                finally:
                    try:
                        proc.stdin.close()
                    except OSError:
                        pass

            t = threading.Thread(target=writer, daemon=True)
            t.start()
            timer = threading.Timer(timeout, proc.kill)
            timer.daemon = True
            timer.start()
            try:
                reply = proc.stdout.readline(max_reply + 1)
                proc.wait(timeout=5)
            finally:
                timer.cancel()
            t.join(timeout=2)
            return reply
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=3)
            except Exception:
                pass
            raise
        finally:
            proc.stdout.close()


class _DispatchLog:
    """One broker decision, not proof of client delivery or local execution."""
    def __init__(self):
        self.start = time.monotonic_ns()
        self.profile = 'unknown'
        self.code = 'request.invalid'

    def emit(self, result=None):
        # Never serialize a request, remote status, exception or path. The only
        # external values are the validated profile and validated guest rc.
        try:
            ms = (time.monotonic_ns() - self.start) // 1_000_000
            profile = self.profile if self.profile in PROFILES else 'unknown'
            rc = result['rc'] if result is not None else None
            guest = type(rc) is int and 0 <= rc <= 255
            stage, reason = ('run.completed' if guest else self.code).split('.')
            print(f'pool_dispatch_v1 profile={profile} route={"guest" if guest else "unavailable"} '
                  f'stage={stage} reason={reason} elapsed_ms={ms} rc={rc if guest else "-"}',
                  file=sys.stderr, flush=True)
        except Exception:
            pass  # A closed journal must not change dispatch or fallback.


@dataclass
class _Node:
    index: int
    transport: object
    failures: int = 0
    retry_after: float = 0
    last_used: float = 0

    def backoff(self):
        self.failures = min(4, self.failures + 1)
        self.retry_after = time.monotonic() + 15 * 2 ** (self.failures - 1)


def _extra_nodes(cfg):
    # Only administrator-configured, pinned, non-commercial pool endpoints.
    # Never trust a checkout, request, discovery service or SSH config for them.
    if not cfg.extra_remotes:
        return []
    if not cfg.skip_commercial_queue_check or len(cfg.extra_remotes) > 3:
        raise ValueError('invalid pool topology')
    seen = set()
    for host in (cfg.remote_host, *cfg.extra_remotes):
        ip = ipaddress.ip_address(host)
        if (str(ip) != host or ip in seen or ip.is_unspecified or ip.is_multicast
                or ip.is_loopback or ip.is_link_local or '%' in host
                or getattr(ip, 'ipv4_mapped', None) is not None):
            raise ValueError('invalid pool endpoint')
        seen.add(ip)
    return [_Node(i, SshIngressTransport(replace(cfg, remote_host=host)))
            for i, host in enumerate(cfg.extra_remotes, 1)]


class BrokerServer:
    def __init__(self, cfg):
        self.cfg = cfg
        self.transport = cfg.transport or SshIngressTransport(cfg)
        try:
            self.nodes = [_Node(0, self.transport), *_extra_nodes(cfg)]
        except ValueError:
            self.nodes = []  # Fail closed without crashing the socket service.
        self._stop = False

    def _ensure_local_deps_image(self, lock_sha):
        cache_dir = self.cfg.deps_cache_dir
        cache_dir.mkdir(parents=True, exist_ok=True)
        target = cache_dir / f'deps-{lock_sha}.sqfs'
        if target.is_file() and not target.is_symlink():
            try:
                return target, *file_sha256_and_size(target)
            except ValueError:
                pass

        checkout = locate_deps_source_checkout(self.cfg, lock_sha)
        if checkout is None:
            raise RuntimeError('no matching local checkout for deps')

        self.cfg.deps_build_lock_path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(self.cfg.deps_build_lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        tmp_out = cache_dir / f'.deps-{lock_sha}.sqfs.tmp.{secrets.token_hex(8)}'
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            if target.is_file() and not target.is_symlink():
                try:
                    return target, *file_sha256_and_size(target)
                except ValueError:
                    pass
            if self.cfg.deps_builder is not None:
                self.cfg.deps_builder(checkout, tmp_out, lock_sha)
            else:
                with tempfile.TemporaryDirectory(dir=cache_dir, prefix='.deps-build-') as build_dir:
                    proc = subprocess.run(
                        [
                            '/bin/bash', str(self.cfg.image_builder), 'deps',
                            '--repo', str(checkout),
                            '--deps-source', str(checkout),
                            '--out', build_dir,
                        ],
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE,
                        timeout=300,
                        check=False,
                    )
                    built = Path(build_dir) / f'deps-{lock_sha}.sqfs'
                    if proc.returncode != 0 or not built.is_file():
                        raise RuntimeError(f'deps builder failed rc={proc.returncode}')
                    os.replace(built, tmp_out)
            sha, size = file_sha256_and_size(tmp_out)
            if size > self.cfg.max_deps_bytes:
                raise ValueError('deps image too large')
            os.chmod(tmp_out, 0o444)
            os.replace(tmp_out, target)
            tmp_out = None
            prune_cached_deps(cache_dir, lock_sha, self.cfg.max_cached_old_deps)
            return target, sha, size
        finally:
            if tmp_out is not None and os.path.lexists(tmp_out):
                try:
                    tmp_out.unlink()
                except OSError:
                    pass
            os.close(fd)

    def _remote_status(self, transport):
        raw = transport.call(
            (encode({'cmd': 'STATUS'}) + '\n').encode('ascii'),
            timeout=self.cfg.status_timeout_sec,
            max_reply=STATUS_LINE_LIMIT,
        )
        if not raw or len(raw) > STATUS_LINE_LIMIT or not raw.endswith(b'\n'):
            return None
        doc = json.loads(raw.decode('ascii'), object_pairs_hook=unique_keys)
        if (not isinstance(doc, dict) or doc.get('ok') is not True
                or type(doc.get('busy')) is not bool or type(doc.get('admissible')) is not bool):
            return None
        return doc

    def _probe(self, node, lock_sha):
        started = time.monotonic()
        if len(self.nodes) > 1 and node.retry_after > started:
            return 'backoff', 0
        try:
            status = self._remote_status(node.transport)
        except Exception:
            status = None
        if not status:
            node.backoff()
            return 'transport', 0
        # Only a legacy single-node installation may lack host_mode. Never
        # send deps/source to an unclassified endpoint in a multi-node pool.
        if len(self.nodes) > 1 or 'host_mode' in status:
            modes = ('standalone', 'site_db_shared') if self.cfg.skip_commercial_queue_check else ('commercial',)
            if status.get('host_mode') not in modes:
                return 'scope', 0
        if status.get('busy') is True:
            return 'busy', 0
        if status.get('admissible') is not True:
            return 'permit', 0
        deps = status.get('deps')
        if not isinstance(deps, list) or not all(type(v) is str and HEX64_RE.fullmatch(v) for v in deps):
            return 'deps', 0
        return ('warm' if lock_sha in deps else 'cold'), int((time.monotonic() - started) * 1000)

    def _select(self, lock_sha, event):
        # STATUS only. Keep one bounded timeout window and the original global
        # dispatch lock; no competing uploads, guest races or speculative RUN.
        if len(self.nodes) == 1:
            probes = [self._probe(self.nodes[0], lock_sha)]
        else:
            with ThreadPoolExecutor(max_workers=len(self.nodes)) as pool:
                probes = list(pool.map(lambda node: self._probe(node, lock_sha), self.nodes))
        ranked = [(state != 'warm', ms // 100, node.last_used, node.index)
                  for node, (state, ms) in zip(self.nodes, probes) if state in ('warm', 'cold')]
        selected = min(ranked)[-1] if ranked else None
        if len(self.nodes) > 1:
            try:
                summary = ','.join(f'{state}:{ms}' for state, ms in probes)
                print(f'pool_route_v1 selected={selected if ranked else "-"} probes={summary}',
                      file=sys.stderr, flush=True)
            except Exception:
                pass
        if selected is None:
            event.code = 'status.' + probes[0][0]
            return None, False
        node = self.nodes[selected]
        node.last_used = time.monotonic()
        return node, probes[selected][0] == 'warm'

    def _remote_sync_deps(self, lock_sha, event, transport):
        event.code = 'deps.build'
        path, sha, size = self._ensure_local_deps_image(lock_sha)
        if not self._admit(event):
            raise RuntimeError('admission revoked')
        event.code = 'deps.sync'
        header = (encode({'cmd': 'SYNC_DEPS', 'lock': lock_sha, 'sha256': sha, 'size': size}) + '\n').encode('ascii')
        raw = transport.call(header, body_path=path, timeout=self.cfg.sync_timeout_sec, max_reply=LINE_LIMIT)
        if not raw or not raw.endswith(b'\n'):
            raise RuntimeError('incomplete SYNC_DEPS reply')
        doc = json.loads(raw.decode('ascii'), object_pairs_hook=unique_keys)
        if not (isinstance(doc, dict) and doc.get('ok') is True
                and doc.get('lock') == lock_sha and doc.get('sha256') == sha):
            raise RuntimeError('SYNC_DEPS rejected')

    def dispatch_request(self, req):
        event = _DispatchLog()
        result = None
        try:
            result = self._dispatch(req, event)
            return result
        finally:
            event.emit(result)  # after releasing the dispatch lock

    def _admit(self, event):
        if not self.nodes:
            event.code = 'admission.route_config'
            return False
        if os.path.lexists(self.cfg.disabled_flag):
            event.code = 'admission.disabled'
            return False
        if not self.cfg.skip_commercial_queue_check and not release_queue_idle(self.cfg.release_queue_db):
            event.code = 'admission.release_queue'
            return False
        return True

    def _dispatch(self, req, event):
        validate_request(req)
        event.profile = req['profile']
        if not self._admit(event):
            return None

        event.code = 'admission.lock'
        node = None
        self.cfg.dispatch_lock_path.parent.mkdir(parents=True, exist_ok=True)
        lock_fd = os.open(self.cfg.dispatch_lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                event.code = 'admission.busy'
                return None

            event.code = 'snapshot.unverified'
            pin = req['snapshot']
            repo = locate_repo_for_snapshot(self.cfg, pin)
            if repo is None:
                return None

            event.code = 'status.transport'
            node, warm = self._select(pin['lock'], event)
            if node is None or not self._admit(event):
                return None
            if not warm:
                self._remote_sync_deps(pin['lock'], event, node.transport)

            event.code = 'snapshot.pack'
            with tempfile.TemporaryDirectory(prefix='oc-pool-pack-') as tmpdir:
                pack_path = Path(tmpdir) / 'source.pack'
                pack_size, pack_sha = build_minimal_packfile(
                    self.cfg, repo, pin['base'], pin['tree'], pack_path
                )
                header = (encode({
                    'cmd': 'RUN',
                    'req': req,
                    'pack_size': pack_size,
                    'pack_sha256': pack_sha,
                }) + '\n').encode('ascii')
                if not self._admit(event):
                    return None
                event.code = 'run.transport'
                raw = node.transport.call(
                    header,
                    body_path=pack_path,
                    timeout=self.cfg.run_timeout_sec,
                    max_reply=LINE_LIMIT,
                )
                if raw:
                    event.code = 'run.unavailable' if raw == UNAVAILABLE else 'run.invalid_reply'
                # No replay on any other remote, even on ambiguous transport
                # failure. A validated non-zero (including 75) is terminal.
                result = validate_response(raw, req)
                if result is None:
                    node.backoff()
                else:
                    node.failures = 0
                    node.retry_after = 0
                return result
        except Exception:
            if node is not None and (event.code.startswith('run.') or event.code == 'deps.sync'):
                node.backoff()
            return None
        finally:
            os.close(lock_fd)

    def handle_connection(self, conn):
        with conn:
            conn.settimeout(5.0)
            try:
                _, uid, _ = struct.unpack(
                    '3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
                )
                if uid != self.cfg.allowed_uid:
                    return
                raw = conn.makefile('rb').readline(LINE_LIMIT + 1)
                if not raw or len(raw) > LINE_LIMIT or not raw.endswith(b'\n'):
                    conn.sendall(UNAVAILABLE)
                    return
                req = json.loads(raw.decode('ascii'), object_pairs_hook=unique_keys)
                result = self.dispatch_request(req)
                if result is None:
                    conn.sendall(UNAVAILABLE)
                else:
                    conn.sendall((encode(result) + '\n').encode('ascii'))
            except Exception:
                try:
                    conn.sendall(UNAVAILABLE)
                except OSError:
                    pass

    def serve_forever(self):
        sock_path = self.cfg.guest_sock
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
                    event = _DispatchLog()
                    event.code = 'admission.listener_busy'
                    event.emit()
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


def _load_env_file(path):
    vals = {}
    if not path.is_file():
        return vals
    for line in path.read_text(encoding='utf-8').splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        if line.startswith('export '):
            line = line[7:].strip()
        if '=' not in line:
            continue
        k, v = line.split('=', 1)
        k, v = k.strip(), v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
            v = v[1:-1]
        vals[k] = v
    return vals


def config_from_env():
    cfg = BrokerConfig()
    env_file = Path(os.environ.get('OC_POOL_BROKER_ENV', str(cfg.env_file)))
    cfg.env_file = env_file
    merged = _load_env_file(env_file)
    merged.update(os.environ)
    if merged.get('OC_POOL_REMOTE_HOST'):
        cfg.remote_host = merged['OC_POOL_REMOTE_HOST']
    if merged.get('OC_POOL_REMOTE_USER'):
        cfg.remote_user = merged['OC_POOL_REMOTE_USER']
    if merged.get('OC_POOL_SSH_KEY'):
        cfg.ssh_key = Path(merged['OC_POOL_SSH_KEY'])
    if merged.get('OC_POOL_KNOWN_HOSTS'):
        cfg.known_hosts = Path(merged['OC_POOL_KNOWN_HOSTS'])
    if merged.get('OC_POOL_DEPS_CACHE_DIR'):
        cfg.deps_cache_dir = Path(merged['OC_POOL_DEPS_CACHE_DIR'])
    if merged.get('OC_POOL_IMAGE_BUILDER'):
        cfg.image_builder = Path(merged['OC_POOL_IMAGE_BUILDER'])
    if merged.get('OC_POOL_SKIP_COMMERCIAL_QUEUE_CHECK') == '1':
        cfg.skip_commercial_queue_check = True
    if merged.get('OC_POOL_EXTRA_REMOTES'):
        cfg.extra_remotes = tuple(host.strip() for host in merged['OC_POOL_EXTRA_REMOTES'].split(','))
    return cfg


def main():
    if len(sys.argv) != 1 or os.getuid() != 0 or os.geteuid() != 0:
        print('v5_pool_broker must run as root with no args', file=sys.stderr)
        return 2
    server = BrokerServer(config_from_env())

    def handle_sig(*_):
        server.stop()

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)
    server.serve_forever()
    return 0


if __name__ == '__main__':
    sys.exit(main())
