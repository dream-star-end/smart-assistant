#!/usr/bin/env python3
"""Personal KVM pool only: repair one node from a verified, already enrolled image.
Default is read-only. No build, daemon restart, VM start, or release operation.
"""
import argparse
from contextlib import ExitStack
from datetime import datetime, timezone
import importlib.util
import inspect
import os
from pathlib import Path
import secrets
import shlex
import sqlite3
import stat
import subprocess
import sys

spec = importlib.util.spec_from_file_location('seed_refresh', Path(__file__).with_name('v5-pool-seed-refresh.py'))
seed = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = seed
spec.loader.exec_module(seed)
from v5_pool_guard import no_mutation


def remote(action, old, new, token, commercial, rollback):
    """Sent as fixed Python source via the managed pool's pinned maintenance transport."""
    import fcntl, hashlib, json, os, shutil, subprocess, sys, time
    from contextlib import ExitStack
    from pathlib import Path
    sys.path.insert(0, '/usr/local/libexec')
    import v5_pool_guard as g

    def check(ok):
        if not ok:
            raise RuntimeError('not ready')

    disk = g.DISK
    images = disk / 'images'
    live = images / 'guest-rootfs.sqfs'
    side = live.with_suffix('.sqfs.sha256')
    backup = images / ('guest-rootfs.sqfs.bak.' + old)
    tmp = images / ('.repair.' + token)
    prev, meta = images / (tmp.name + '.prev'), images / (tmp.name + '.sha')
    check(disk.is_mount() and images.resolve(strict=True) == images and images.stat().st_uid == 0
          and not images.stat().st_mode & 0o022 and disk.stat().st_dev == images.stat().st_dev)
    if action == 'discard':
        tmp.unlink(missing_ok=True)
        return 'discarded'

    def digest(path):
        s = g.trusted(path)
        check(s.st_nlink == 1 and s.st_size <= 256 * 1024**2)
        with path.open('rb') as f:
            return hashlib.file_digest(f, 'sha256').hexdigest()

    def idle():
        check(not os.path.lexists('/etc/openclaude/oc-v5-pool.disabled'))
        check(not any((disk / 'jobs').iterdir()))
        check(subprocess.check_output(['/usr/bin/systemctl', 'show', '-p', 'ActiveState', '--value',
                                       'oc-v5-pool.service'], timeout=4).strip() == b'inactive')
        if commercial:
            g.no_mutation(g.trusted(g.MUTATION), Path('/proc/locks').read_text())
        g.disk_ok(disk)
        check(g.trusted(g.PERMIT).st_size <= 1024)
        p = json.loads(g.PERMIT.read_bytes(), object_pairs_hook=g.unique_keys)
        age = time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1000000 - p['sample_ms']
        check(p['boot'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip()
              and 0 <= age <= 3000 and p['job'] == '' and p['deploy_pending'] is False
              and all(p[k] is True for k in ('healthy', 'latency_ok', 'isolated', 'enabled')))

    with ExitStack() as locks:
        for name in ('ingress-run.lock', 'ingress-deps.lock'):
            path = g.PERMIT.parent / name
            g.trusted(path)
            lock = locks.enter_context(path.open('rb'))
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        idle()
        current = digest(live)
        g.trusted(side)
        check(side.read_text().strip() == current + '  ' + live.name)
        if current == new:  # Lost acknowledgement: reconcile only with exact rollback evidence.
            check(digest(backup) == old)
            return 'installed'
        check(current == old)
        source = images / ('guest-rootfs.sqfs.bak.' + new)
        if rollback:
            check(digest(source) == new)
        if action == 'inspect':
            return 'ready'
        check(action == 'apply')
        os.umask(0o077)

        def save_meta(sha):
            meta.write_text(sha + '  ' + live.name + '\n')
            meta.chmod(0o444)
            os.replace(meta, side)

        try:
            if rollback:
                shutil.copyfile(source, tmp)
            check(digest(tmp) == new)
            tmp.chmod(0o444)
            if not backup.exists():
                shutil.copyfile(live, prev)
                prev.chmod(0o444)
                check(digest(prev) == old)
                os.replace(prev, backup)
            check(digest(backup) == old and digest(live) == old)
            idle()
            os.replace(tmp, live)
            try:
                save_meta(new)
                check(digest(live) == new and side.read_text().strip() == new + '  ' + live.name)
            except Exception:
                shutil.copyfile(backup, prev)
                prev.chmod(0o444)
                check(digest(prev) == old)
                os.replace(prev, live)
                save_meta(old)
                raise
            return 'installed'
        finally:
            for p in (prev, meta, tmp):
                p.unlink(missing_ok=True)


def require(ok, why):
    if not ok:
        raise RuntimeError(why)


def trusted(path):
    s = path.lstat()
    require(path.is_absolute() and path.resolve(strict=True) == path and stat.S_ISREG(s.st_mode)
            and s.st_nlink == 1 and s.st_uid == 0 and not s.st_mode & 0o022
            and all(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022 for p in path.parents),
            'untrusted local input')


def release_idle(cfg):
    require(not os.path.lexists(cfg.disabled_flag), 'disabled')
    deploy = Path('/run/openclaude-v5-selfhost/deploy.lock')
    trusted(deploy)
    no_mutation(deploy.stat(), Path('/proc/locks').read_text())
    with sqlite3.connect('file:/var/lib/openclaude-v5-selfhost/lease.db?mode=ro', uri=True, timeout=.5) as db:
        require(not db.execute('SELECT 1 FROM train WHERE finished_at IS NULL LIMIT 1').fetchone(), 'active train')
    require(cfg.release_queue_db.is_file() and seed.release_queue_idle(cfg.release_queue_db), 'release queue')


def preflight(cfg, node):
    release_idle(cfg)
    ok, reason = seed.check_node_eligible(node, cfg.release_queue_db, lambda n: seed.probe_node_status(n, cfg))
    require(ok, reason)


def maintain(args, cfg, nodes):
    require(0 <= args.node < len(nodes), 'invalid node')
    node = nodes[args.node]
    require(node.remote_images_dir == seed.DEFAULT_REMOTE_IMAGES_DIR and node.deploy_known_hosts
            and node.deploy_ssh_key, 'unmanaged node')
    trusted(node.deploy_known_hosts)
    trusted(node.deploy_ssh_key)
    target = node.deploy_user + '@' + node.host
    opts = seed._ssh_base_opts(node)
    token = secrets.token_hex(16)

    def call(action):
        code = inspect.getsource(remote) + '\nprint(remote(*' + repr((action, args.old, args.new, token,
                                                                      node.commercial, args.rollback)) + '))'
        cmd = 'python3 -I -B -c ' + shlex.quote(code)
        return subprocess.check_output(['ssh', '-T', '-n', *opts, target, cmd], timeout=60,
                                       stderr=subprocess.DEVNULL, text=True).strip()

    def lock(held, path, mode=seed.fcntl.LOCK_EX):
        trusted(path)
        handle = seed._try_lock(path, mode)
        require(handle is not None, 'busy')
        return held.enter_context(handle)

    old, new = args.old, args.new
    require(old != new and seed.HEX64_RE.fullmatch(old) and seed.HEX64_RE.fullmatch(new), 'invalid digests')
    with ExitStack() as held:
        lock(held, seed.DEFAULT_LOCK_FILE)
        fence = lock(held, cfg.dispatch_lock_path, seed.fcntl.LOCK_SH)
        tag = seed.hashlib.sha256(node.host.encode()).hexdigest()
        lock(held, cfg.dispatch_lock_path.with_suffix('.node-' + tag))
        trusted(seed.DEFAULT_STATE_FILE)
        state = seed.load_state(seed.DEFAULT_STATE_FILE)
        entry = state['nodes'][node.host]
        require(entry['rootfs_sha256'] == old and entry['commercial'] is node.commercial
                and entry['seed_sha'] == state['seed_sha'] and entry['lock_sha'] == state['lock_sha'],
                'target state changed')
        if args.rollback:
            require(entry.get('previous_rootfs_sha256') == new, 'rollback not recorded')
        else:
            require(any(x.get('status') == 'updated' and x.get('rootfs_sha256') == new
                        and x.get('seed_sha') == entry['seed_sha'] and x.get('lock_sha') == entry['lock_sha']
                        for h, x in state['nodes'].items() if h in {n.host for n in nodes} and h != node.host),
                    'image not enrolled on a peer with the same seed and lock')
            trusted(args.image)
            require(args.image.is_relative_to(seed.DEFAULT_STATE_FILE.parent) and args.image.name == 'guest-rootfs.sqfs'
                    and stat.S_IMODE(args.image.stat().st_mode) == 0o444
                    and seed.verify_rootfs_image(args.image)[0] == new, 'unverified image')
            embedded = subprocess.check_output(
                ['/usr/bin/unsquashfs', '-processors', '1', '-cat', str(args.image),
                 'usr/local/libexec/pool-root-seed.gz'], timeout=30, stderr=subprocess.DEVNULL)
            require(seed.hashlib.sha256(embedded).hexdigest() == state['seed_file_sha256'], 'wrong seed')
        preflight(cfg, node)
        result = call('inspect')
        require(result in ('ready', 'installed'), 'unexpected response')
        if not args.apply:
            return 'dry-run: ' + result
        staged = result == 'ready' and not args.rollback
        try:
            if staged:
                subprocess.run(['scp', '-B', *opts, str(args.image),
                                target + ':' + node.remote_images_dir + '/.repair.' + token],
                               check=True, timeout=300, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            preflight(cfg, node)
            # Take the exclusive maintenance fence only for promotion. If a
            # second node is working, abandon staging rather than waiting.
            seed.fcntl.flock(fence, seed.fcntl.LOCK_EX | seed.fcntl.LOCK_NB)
            release_idle(cfg)
            require(seed.load_state(seed.DEFAULT_STATE_FILE) == state, 'ledger changed')
            require(call('apply') == 'installed', 'promotion uncertain')
            staged = False
        finally:
            if staged:
                call('discard')
        entry.update(rootfs_sha256=new, previous_rootfs_sha256=old,
                     updated_at=datetime.now(timezone.utc).isoformat(), status='updated')
        if all(state['nodes'][n.host]['rootfs_sha256'] == new for n in nodes):
            state['rootfs_sha256'] = new
        seed.write_state_atomic(seed.DEFAULT_STATE_FILE, state)
        require(seed.load_state(seed.DEFAULT_STATE_FILE) == state, 'ledger not confirmed')
        return 'installed; guest result still required'


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--node', required=True, type=int)
    parser.add_argument('--old', required=True)
    parser.add_argument('--new', required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--image', type=Path)
    source.add_argument('--rollback', action='store_true')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        require(os.geteuid() == 0 and not any(k.startswith('OC_POOL_') for k in os.environ),
                'run as host root with clean pool environment')
        extra = Path('/etc/openclaude/oc-v5-pool-seed-refresh.env')
        trusted(seed.DEFAULT_ENV_FILE)
        trusted(extra)
        cfg, env = seed.load_broker_config_and_env(seed.DEFAULT_ENV_FILE)
        env.update(seed._load_env_file(extra))
        print(maintain(args, cfg, seed.discover_pool_nodes(cfg, env)))
    except Exception as exc:
        why = str(exc) if type(exc) is RuntimeError else type(exc).__name__
        print('maintenance not confirmed; inspect prior to retry: ' + why, file=sys.stderr)
        return 75
    return 0


if __name__ == '__main__':
    sys.exit(main())
