"""OCV5-1657. Two real composite TS projects, offline; no broker, VM or network."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile
import unittest

LIB = Path(__file__).resolve().parent
CLI = LIB / 'build-v5-worktree-tsc-seed.mjs'
TSC = Path(os.environ.get('OC_POOL_FIXTURE_TYPESCRIPT', LIB.parents[1] / 'node_modules/typescript'))


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data if isinstance(data, str) else json.dumps(data))


class Seed(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.base = Path(tmp.name)
        cls.template = cls.base / 'personal' / 'clean' / 'source'
        cls.seed = cls.base / 'seed.gz'
        for name in ['package.json', 'package-lock.json', 'node_modules/.package-lock.json']:
            write(cls.template / name, {})
        shutil.copytree(TSC.resolve(strict=True), cls.template / 'node_modules/typescript')
        write(cls.template / 'tsconfig.json', {
            'files': [], 'references': [{'path': 'packages/a'}, {'path': 'packages/b'}],
        })
        for name in ['a', 'b']:
            d = cls.template / 'packages' / name
            write(d / 'tsconfig.json', {
                'compilerOptions': {
                    'outDir': 'dist-types', 'rootDir': 'src', 'composite': True,
                    'strict': True, 'declaration': True, 'emitDeclarationOnly': True,
                    'skipLibCheck': True, 'tsBuildInfoFile': 'dist-types/.tsbuildinfo',
                },
                'include': ['src'],
                'references': [{'path': '../a'}] if name == 'b' else [],
            })
        write(cls.template / 'packages/a/src/x.ts', 'export const x = 1')
        write(cls.template / 'packages/b/src/y.ts',
              'import { x } from "../../a/src/x"; export const y: number = x')
        subprocess.run(['node', str(CLI), 'pool-publish', str(cls.seed)], cwd=cls.template, check=True)
        assert not list(cls.template.glob('packages/*/dist-types'))

    def setUp(self):
        self.dest = self.base / 'guest'
        shutil.copytree(self.template, self.dest)
        self.addCleanup(shutil.rmtree, self.dest)
        self.x = self.dest / 'packages/a/src/x.ts'
        self.out = self.dest / 'packages/a/dist-types'

    def restore(self, status, seed=None):
        rc = subprocess.run(['node', str(CLI), 'pool-restore', str(seed or self.seed)], cwd=self.dest)
        self.assertEqual(rc.returncode, status)
        if status == 75:
            self.assertFalse(list(self.dest.glob('packages/*/dist-types')))

    def build(self, valid):
        result = subprocess.run(['node', 'node_modules/typescript/bin/tsc', '-b'],
                                cwd=self.dest, capture_output=True)
        self.assertEqual(result.returncode == 0, valid, result.stdout)
        if not valid:
            self.assertIn(b'error TS', result.stdout)

    def test_exact_transported(self):
        self.restore(0)
        self.assertTrue((self.out / '.tsbuildinfo').is_file())
        self.build(True)

    def test_valid_increment(self):
        write(self.x, 'export const x = 42')
        self.restore(0)
        self.assertIn('42', (self.out / 'x.d.ts').read_text())
        self.build(True)

    def test_cross_project_breakage(self):
        write(self.x, 'export const x = "oops"')
        self.restore(75)
        self.build(False)

    def test_new_import(self):
        write(self.x, 'import { n } from "./missing"; export const x = n')
        self.restore(75)
        self.build(False)

    def test_new_modules_are_actually_emitted(self):
        write(self.x.with_name('new.ts'), 'export const z = 3')
        write(self.x.with_name('more.ts'), 'export { z } from "./new"')
        write(self.x, 'export { z as x } from "./more"')
        self.restore(0)
        self.assertIn('3', (self.out / 'new.d.ts').read_text())
        self.assertIn('./more', (self.out / 'x.d.ts').read_text())
        self.build(True)

    def test_new_modules_with_errors_or_ambient_changes(self):
        y = self.x.with_name('new.ts')
        write(y, 'export const x: number = "oops"')
        self.restore(75)
        write(y, 'declare const globalName: number')
        self.restore(75)
        write(y, 'export {}; declare global { const globalName: number }')
        self.restore(75)
        write(y, 'export const z = "oops"')
        write(self.x, 'export { z as x } from "./new"')
        self.restore(75)
        self.build(False)

    def test_removed_or_renamed_shape_rejected(self):
        y = self.x.with_name('new.ts')
        self.x.rename(y)
        self.restore(75)
        y.unlink()
        self.restore(75)

    def test_changed_lock_compiler_config_or_dependencies(self):
        for f in ['package-lock.json', 'node_modules/typescript/lib/typescript.js',
                  'packages/a/tsconfig.json', 'node_modules/.package-lock.json']:
            with self.subTest(path=f):
                p = self.dest / f
                previous = p.read_bytes()
                p.write_bytes(previous + b' ')
                self.restore(75)
                p.write_bytes(previous)

    def test_damaged_seed_and_dirty_output(self):
        damaged = self.base / 'bad.gz'
        damaged.write_bytes(self.seed.read_bytes()[:-1])
        self.restore(75, damaged)
        self.out.mkdir()
        self.restore(1)
        self.assertEqual(list(self.out.iterdir()), [])


def _load_seed_refresh_module():
    import importlib.util
    import sys

    script = LIB.parent / 'v5-pool-seed-refresh.py'
    spec = importlib.util.spec_from_file_location('v5_pool_seed_refresh', script)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class SeedRefreshChecks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = _load_seed_refresh_module()
        cls.script = LIB.parent / 'v5-pool-seed-refresh.py'

    def test_is_ts_or_tsconfig_path(self):
        is_match = self.mod.is_ts_or_tsconfig_path
        for p in (
            'packages/gateway/src/index.ts',
            'packages/web-react/src/App.tsx',
            'packages/channels/wechat/src/bot.ts',
            'tsconfig.json',
            'tsconfig.base.json',
            'packages/protocol/tsconfig.json',
            'packages/web-react/tsconfig.browser-tests.json',
        ):
            self.assertTrue(is_match(p), p)
        for p in (
            'README.md',
            'docs/V5_BUILD_POOL.md',
            'scripts/check-schedulers.ts',
            'packages/web-react/src/styles.css',
            'packages/gateway/node_modules/pkg/index.ts',
            'packages/protocol/dist-types/index.d.ts',
            'package.json',
        ):
            self.assertFalse(is_match(p), p)

    def test_evaluate_refresh_thresholds_lock_age_force_and_lag(self):
        from datetime import datetime, timedelta, timezone

        ev = self.mod.evaluate_refresh
        now = datetime(2026, 12, 29, 12, 0, 0, tzinfo=timezone.utc)
        old_sha = 'a' * 40
        new_sha = 'b' * 40
        lock_a = '1' * 64
        lock_b = '2' * 64
        fresh_state = {
            'seed_sha': old_sha,
            'lock_sha': lock_a,
            'updated_at': (now - timedelta(days=3)).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'nodes': {
                '198.51.100.10': {'seed_sha': old_sha, 'lock_sha': lock_a},
                '198.51.100.20': {'seed_sha': old_sha, 'lock_sha': lock_a},
            },
        }

        # 1. No prior state -> refresh
        d_none = ev(None, new_sha, lock_a, [], now=now)
        self.assertTrue(d_none.should_refresh)
        self.assertIn('no_state', d_none.reasons)

        # 2. Fresh: 24 TS files + unrelated docs/css + 3 days old -> skip
        files_24 = [f'packages/gateway/src/f{i}.ts' for i in range(23)] + [
            'packages/web-react/src/App.tsx',
            'README.md',
            'scripts/other.ts',
            'packages/web-react/src/styles.css',
        ]
        d_fresh = ev(
            fresh_state, new_sha, lock_a, files_24,
            now=now, min_changed_ts=25, max_age_days=7,
            expected_nodes=['198.51.100.10', '198.51.100.20'],
        )
        self.assertFalse(d_fresh.should_refresh)
        self.assertEqual(d_fresh.changed_ts_count, 24)
        self.assertFalse(d_fresh.lock_changed)
        self.assertTrue(d_fresh.summary.startswith('skip: fresh ('), d_fresh.summary)

        # 3. Exact TS/tsconfig threshold (25) -> refresh
        files_25 = files_24 + ['packages/protocol/tsconfig.json']
        d_ts = ev(fresh_state, new_sha, lock_a, files_25, now=now, min_changed_ts=25, max_age_days=7)
        self.assertTrue(d_ts.should_refresh)
        self.assertEqual(d_ts.changed_ts_count, 25)
        self.assertTrue(any(r.startswith('changed_ts=25>=25') for r in d_ts.reasons), d_ts.reasons)

        # 4. package-lock.json change -> refresh even with 0 TS changes and age 0
        d_lock = ev(fresh_state, new_sha, lock_b, [], now=now, min_changed_ts=25, max_age_days=7)
        self.assertTrue(d_lock.should_refresh)
        self.assertTrue(d_lock.lock_changed)
        self.assertIn('lock_changed', d_lock.reasons)

        # 5. Age >= max_age_days -> refresh even with 0 TS changes and same lock
        stale_age_state = {
            **fresh_state,
            'updated_at': (now - timedelta(days=7, minutes=1)).strftime('%Y-%m-%dT%H:%M:%SZ'),
        }
        d_age = ev(stale_age_state, old_sha, lock_a, [], now=now, min_changed_ts=25, max_age_days=7)
        self.assertTrue(d_age.should_refresh)
        self.assertTrue(any(r.startswith('age_days=') for r in d_age.reasons), d_age.reasons)

        # 6. --force overrides fresh state
        d_force = ev(fresh_state, old_sha, lock_a, [], now=now, force=True)
        self.assertTrue(d_force.should_refresh)
        self.assertIn('force', d_force.reasons)

        # 7. Unreachable base commit -> refresh
        d_unreach = ev(fresh_state, new_sha, lock_a, None, now=now)
        self.assertTrue(d_unreach.should_refresh)
        self.assertIn('base_unreachable', d_unreach.reasons)

        # 7b. Seed helper script change invalidates identity -> immediate refresh even with 0 TS changes
        d_helper = ev(
            fresh_state, new_sha, lock_a, ['scripts/lib/build-v5-worktree-tsc-seed.mjs'],
            now=now, min_changed_ts=25, max_age_days=7,
        )
        self.assertTrue(d_helper.should_refresh)
        self.assertIn('seed_helper_changed', d_helper.reasons)

        # 8. One lagging commercial node triggers catch-up refresh
        lagging_state = {
            **fresh_state,
            'nodes': {
                '198.51.100.10': {'seed_sha': old_sha, 'lock_sha': lock_a},
                '198.51.100.20': {'seed_sha': 'c' * 40, 'lock_sha': lock_a},
            },
        }
        d_lag = ev(
            lagging_state, old_sha, lock_a, [],
            now=now, expected_nodes=['198.51.100.10', '198.51.100.20'],
        )
        self.assertTrue(d_lag.should_refresh)
        self.assertIn('node_stale=198.51.100.20', d_lag.reasons)

    def test_guest_identity_and_partial_rollout_invalidate_even_same_seed(self):
        from datetime import datetime, timezone
        state = dict(seed_sha='a'*40, lock_sha='b'*64, rootfs_sha256='c'*64,
                     updated_at=datetime.now(timezone.utc).isoformat())
        entry = dict(state)
        state['nodes'] = {'a': entry}
        def plan(*files):
            return self.mod.evaluate_refresh(state, 'a'*40, 'b'*64, files, expected_nodes=['a'])
        self.assertFalse(plan().should_refresh)
        for helper in ('v5_pool_image_builder.sh', 'v5_pool_peer.py'):
            self.assertIn('seed_helper_changed', plan('scripts/lib/' + helper).reasons)
        entry['rootfs_sha256'] = 'd'*64
        self.assertIn('node_stale=a', plan().reasons)

    def test_packed_image_requires_traversable_tool_directories_even_with_valid_digest(self):
        from unittest.mock import patch
        import hashlib
        files = ('usr/bin/git', 'usr/bin/node', 'usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2',
                 'usr/local/libexec/v5_pool_peer.py')
        dirs = ('', '/usr', '/usr/bin', '/usr/lib', '/usr/lib/x86_64-linux-gnu',
                '/usr/local', '/usr/local/libexec')
        good = '\n'.join([f'drwxr-xr-x root/root 1 squashfs-root{d}' for d in dirs]
                         + [f'-rwxr-xr-x root/root 1 squashfs-root/{name}' for name in files])
        with tempfile.TemporaryDirectory() as tmp, patch.object(subprocess, 'run') as read:
            image = Path(tmp) / 'image'
            image.write_bytes(b'hsqs' + bytes(16))
            read.return_value.stdout = good
            digest, _ = self.mod.verify_rootfs_image(image)
            self.assertEqual(digest, hashlib.sha256(image.read_bytes()).hexdigest())
            for broken in (good.replace('drwxr-xr-x root/root 1 squashfs-root/usr/bin',
                                        'drwx------ root/root 1 squashfs-root/usr/bin'),
                           good.replace('drwxr-xr-x', 'drwxrwxrwx'), good.rsplit('\n', 1)[0]):
                read.return_value.stdout = broken
                with self.assertRaises(ValueError):
                    self.mod.verify_rootfs_image(image)

    def test_refresh_defers_locked_endpoints_and_rechecks_after_upload(self):
        from unittest.mock import patch
        import hashlib
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = self.mod.BrokerConfig(remote_host='198.51.100.10', skip_commercial_queue_check=True,
                                        dispatch_lock_path=root/'broker.lock', disabled_flag=root/'off')
            node = self.mod.discover_pool_nodes(cfg, {})[0]
            tag = hashlib.sha256(node.host.encode()).hexdigest()
            endpoint = root / ('broker.node-' + tag)
            def refresh():
                self.mod.sync_idle_node(node, root/'image', 'a'*64, cfg, root/'queue')
            for path in (endpoint, cfg.dispatch_lock_path):
                with self.mod._try_lock(path), patch.object(subprocess, 'run') as send:
                    with self.assertRaisesRegex(self.mod.RefreshDeferred, 'dispatch_busy'):
                        refresh()
                    send.assert_not_called()
            busy = dict(ok=True, busy=True, admissible=True, host_mode='standalone')
            with patch.object(self.mod, 'probe_node_status', return_value=busy), \
                    patch.object(subprocess, 'run') as send:
                send.return_value.returncode = 75
                with self.assertRaisesRegex(self.mod.RefreshDeferred, 'node_busy'):
                    refresh()
                self.assertEqual([c.args[0][0] for c in send.call_args_list], ['scp', 'ssh'])
                script = send.call_args.args[0][-1]
                self.assertIn('[ 0 = 1 ] || exit 75;', script)
                for guard in ('ingress-run.lock', 'ingress-deps.lock', 'systemctl show', 'find /var/lib'):
                    self.assertLess(script.index(guard), script.index('mv -f'))
            # Parse the exact generated remote shell locally, without executing it.
            subprocess.run(['/bin/sh', '-n', '-c', script], check=True)

    def test_commercial_node_skipped_during_release_or_not_admissible(self):
        from datetime import datetime, timezone
        import sqlite3

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            db = base / 'release-queue.db'
            conn = sqlite3.connect(db)
            try:
                conn.execute('CREATE TABLE release_queue_jobs (id INTEGER PRIMARY KEY, status TEXT)')
                conn.execute("INSERT INTO release_queue_jobs (status) VALUES ('active')")
                conn.commit()
            finally:
                conn.close()

            env_file = base / 'broker.env'
            env_file.write_text(
                'OC_POOL_SKIP_COMMERCIAL_QUEUE_CHECK=1\n'
                'OC_POOL_REMOTE_HOST=198.51.100.10\n'
                'OC_POOL_COMMERCIAL_HOST=198.51.100.20\n',
                encoding='utf-8',
            )
            cfg, env_map = self.mod.load_broker_config_and_env(env_file)
            nodes = self.mod.discover_pool_nodes(cfg, env_map)
            self.assertEqual([(n.host, n.commercial) for n in nodes], [
                ('198.51.100.10', False),
                ('198.51.100.20', True),
            ])

            old_sha = 'a' * 40
            new_sha = 'b' * 40
            lock_sha = '1' * 64
            rootfs_sha = '9' * 64
            fake_rootfs = base / 'guest-rootfs.sqfs'
            fake_rootfs.write_bytes(b'hsqs' + b'\x00' * 16)
            now = datetime(2026, 12, 29, 13, 0, 0, tzinfo=timezone.utc)
            prev_nodes = {
                '198.51.100.10': {'seed_sha': old_sha, 'lock_sha': lock_sha},
                '198.51.100.20': {'seed_sha': old_sha, 'lock_sha': lock_sha},
            }

            synced = []
            probed = []

            def probe_ok(node):
                probed.append(node.host)
                return {
                    'ok': True,
                    'busy': False,
                    'admissible': True,
                    'host_mode': 'commercial' if node.commercial else 'site_db_shared',
                }

            # Case A: active commercial release queue -> commercial node skipped without even probing/syncing
            states_a, updated_a, skipped_a, failed_a = self.mod.distribute_rootfs_to_nodes(
                nodes, fake_rootfs, rootfs_sha, new_sha, lock_sha, db, prev_nodes,
                now=now, status_probe_fn=probe_ok, sync_node_fn=lambda n, p, s: synced.append(n.host),
            )
            self.assertEqual(updated_a, ['198.51.100.10'])
            self.assertEqual(skipped_a, [('198.51.100.20', 'release_queue_active')])
            self.assertEqual(failed_a, [])
            self.assertEqual(synced, ['198.51.100.10'])
            self.assertEqual(probed, ['198.51.100.10'])
            self.assertEqual(states_a['198.51.100.10']['seed_sha'], new_sha)
            self.assertEqual(states_a['198.51.100.20']['seed_sha'], old_sha)
            self.assertEqual(states_a['198.51.100.20']['last_skip_reason'], 'release_queue_active')

            # Case B: release queue idle, but commercial remote STATUS admissible=False -> skipped
            conn = sqlite3.connect(db)
            try:
                conn.execute("UPDATE release_queue_jobs SET status='done'")
                conn.commit()
            finally:
                conn.close()

            synced.clear()

            def probe_comm_denied(node):
                return {
                    'ok': True,
                    'busy': False,
                    'admissible': not node.commercial,
                    'host_mode': 'commercial' if node.commercial else 'site_db_shared',
                }

            states_b, updated_b, skipped_b, failed_b = self.mod.distribute_rootfs_to_nodes(
                nodes, fake_rootfs, rootfs_sha, new_sha, lock_sha, db, states_a,
                now=now, status_probe_fn=probe_comm_denied, sync_node_fn=lambda n, p, s: synced.append(n.host),
            )
            # Pool node already at new_sha + rootfs_sha -> idempotent (no re-sync); commercial skipped
            self.assertEqual(updated_b, ['198.51.100.10'])
            self.assertEqual(skipped_b, [('198.51.100.20', 'commercial_not_admissible')])
            self.assertEqual(failed_b, [])
            self.assertEqual(synced, [])
            self.assertEqual(states_b['198.51.100.20']['seed_sha'], old_sha)

            # Case C: commercial becomes idle + admissible -> catches up while pool node stays idempotent
            states_c, updated_c, skipped_c, failed_c = self.mod.distribute_rootfs_to_nodes(
                nodes, fake_rootfs, rootfs_sha, new_sha, lock_sha, db, states_b,
                now=now, status_probe_fn=probe_ok, sync_node_fn=lambda n, p, s: synced.append(n.host),
            )
            self.assertEqual(updated_c, ['198.51.100.10', '198.51.100.20'])
            self.assertEqual(skipped_c, [])
            self.assertEqual(failed_c, [])
            self.assertEqual(synced, ['198.51.100.20'])
            self.assertEqual(states_c['198.51.100.20']['seed_sha'], new_sha)

    def test_verify_seed_file_guards(self):
        import gzip
        import hashlib

        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / 'pool-root-seed.gz'
            payload = gzip.compress(json.dumps({'identity': 'id', 'probes': [], 'files': []}).encode('utf-8'))
            header = hashlib.sha256(payload).hexdigest().encode('ascii')
            p.write_bytes(header + payload)
            os.chmod(p, 0o400)

            sha, size = self.mod.verify_seed_file(p, require_root_uid=False)
            self.assertEqual(len(sha), 64)
            self.assertEqual(size, len(header) + len(payload))

            if os.geteuid() != 0:
                with self.assertRaisesRegex(ValueError, 'uid must be 0'):
                    self.mod.verify_seed_file(p, require_root_uid=True)

            os.chmod(p, 0o644)
            with self.assertRaisesRegex(ValueError, '0400'):
                self.mod.verify_seed_file(p, require_root_uid=False)

            os.chmod(p, 0o400)
            bad = Path(tmp) / 'bad-seed.gz'
            bad.write_bytes(header + payload[:-1])
            os.chmod(bad, 0o400)
            with self.assertRaisesRegex(ValueError, 'sha256 mismatch'):
                self.mod.verify_seed_file(bad, require_root_uid=False)

    def test_cli_dry_run_fresh_skip_and_print_systemd(self):
        from datetime import datetime, timezone
        import hashlib
        import sys

        # 1. --print-systemd produces valid .service + .timer templates
        res_sysd = subprocess.run(
            [sys.executable, '-I', '-B', str(self.script), '--print-systemd'],
            capture_output=True, text=True, check=False, timeout=15,
        )
        self.assertEqual(res_sysd.returncode, 0, res_sysd.stderr)
        out_sysd = res_sysd.stdout
        for token in (
            'oc-v5-pool-seed-refresh.service',
            '[Unit]',
            '[Service]',
            'Type=oneshot',
            'User=root',
            'EnvironmentFile=-/etc/openclaude/oc-v5-pool-seed-refresh.env',
            'ExecStart=/usr/bin/python3 -I -B /opt/openclaude/openclaude-v5-selfhost-live/scripts/v5-pool-seed-refresh.py',
            'TimeoutStartSec=2700',
            'v5-pool-seed-refresh.py',
            'oc-v5-pool-seed-refresh.timer',
            '[Timer]',
            'OnCalendar=',
            'Persistent=true',
            'Unit=oc-v5-pool-seed-refresh.service',
            '[Install]',
            'WantedBy=timers.target',
        ):
            self.assertIn(token, out_sysd)

        # 2. --dry-run and fresh skip against an isolated temporary git repository
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = base / 'repo'
            repo.mkdir()
            git = lambda *a: subprocess.run(
                ['git', '-C', str(repo), *a], check=True, capture_output=True, text=True,
            )
            git('init', '-b', 'main')
            git('config', 'user.email', 'seed-test@example.test')
            git('config', 'user.name', 'seed-test')
            lock_bytes = b'{"name":"fixture","lockfileVersion":3,"packages":{}}\n'
            (repo / 'package-lock.json').write_bytes(lock_bytes)
            (repo / 'packages/a/src').mkdir(parents=True)
            (repo / 'packages/a/src/index.ts').write_text('export const a = 1\n', encoding='utf-8')
            git('add', '.')
            git('commit', '-m', 'init')
            head_sha = git('rev-parse', 'HEAD').stdout.strip()
            lock_sha = hashlib.sha256(lock_bytes).hexdigest()

            env_file = base / 'broker.env'
            env_file.write_text(
                'OC_POOL_SKIP_COMMERCIAL_QUEUE_CHECK=1\n'
                'OC_POOL_REMOTE_HOST=198.51.100.10\n'
                'OC_POOL_COMMERCIAL_HOST=198.51.100.20\n',
                encoding='utf-8',
            )
            state_file = base / 'state.json'

            # Dry-run with no state: reports planned refresh, writes nothing
            r_dry = subprocess.run(
                [
                    sys.executable, '-I', '-B', str(self.script),
                    '--repo', str(repo), '--env-file', str(env_file),
                    '--state-file', str(state_file), '--dry-run',
                ],
                capture_output=True, text=True, check=False, timeout=15,
            )
            self.assertEqual(r_dry.returncode, 0, r_dry.stderr)
            self.assertIn('dry-run: would refresh: no_state', r_dry.stdout)
            self.assertIn('198.51.100.10(pool)', r_dry.stdout)
            self.assertIn('198.51.100.20(commercial)', r_dry.stdout)
            self.assertFalse(state_file.exists())

            # Fresh state -> skip: fresh (...)
            state_file.write_text(json.dumps({
                'seed_sha': head_sha,
                'lock_sha': lock_sha,
                'updated_at': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
                'nodes': {
                    '198.51.100.10': {'seed_sha': head_sha, 'lock_sha': lock_sha},
                    '198.51.100.20': {'seed_sha': head_sha, 'lock_sha': lock_sha},
                },
            }), encoding='utf-8')
            r_fresh = subprocess.run(
                [
                    sys.executable, '-I', '-B', str(self.script),
                    '--repo', str(repo), '--env-file', str(env_file),
                    '--state-file', str(state_file),
                ],
                capture_output=True, text=True, check=False, timeout=15,
            )
            self.assertEqual(r_fresh.returncode, 0, r_fresh.stderr)
            self.assertTrue(r_fresh.stdout.startswith('skip: fresh ('), r_fresh.stdout)

            # --force --dry-run on fresh state -> plans forced refresh
            r_force = subprocess.run(
                [
                    sys.executable, '-I', '-B', str(self.script),
                    '--repo', str(repo), '--env-file', str(env_file),
                    '--state-file', str(state_file), '--force', '--dry-run',
                ],
                capture_output=True, text=True, check=False, timeout=15,
            )
            self.assertEqual(r_force.returncode, 0, r_force.stderr)
            self.assertIn('dry-run: would refresh: force', r_force.stdout)


if __name__ == '__main__':
    unittest.main()
