"""Offline integration checks: actual flock, Unix socket, git and child exit codes."""
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('pool', Path(__file__).parents[1] / 'v5-build-pool.py')
pool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pool)
PIN = dict(base='b' * 40, tree='a' * 40, lock='c' * 64, node='v20.1.0', npm='10.1.0', ts='5.8.2')


class Client(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cache = Path(tmp.name).resolve() / 'pool'
        self.wt = Mock()
        self.wt.snapshot.return_value = PIN
        self.wt.dispatch.return_value = None
        self.wt.local.return_value = 0

    def test_overlap_but_not_future_replay(self):
        for status in (0, 23):
            started, waiting = threading.Event(), threading.Event()
            def execute(profile):
                started.set()
                self.assertTrue(waiting.wait(5))
                return status
            self.wt.local.reset_mock()
            self.wt.local.side_effect = execute
            def observe(msg):
                if msg.startswith('waiting outside'):
                    waiting.set()
            with ThreadPoolExecutor(max_workers=2) as p, patch.object(pool, 'log', observe):
                first = p.submit(pool.precheck, self.wt, 'protocol', self.cache)
                self.assertTrue(started.wait(5))
                second = p.submit(pool.precheck, self.wt, 'protocol', self.cache)
                self.assertEqual([first.result(10), second.result(10)], [status, status])
            self.wt.local.assert_called_once_with('protocol')
            self.assertEqual(pool.precheck(self.wt, 'protocol', self.cache), status)
            self.assertEqual(self.wt.local.call_count, 2)

    def test_collision_or_dead_leader_cannot_supply_success(self):
        def failed():
            raise RuntimeError('interrupted')
        with self.assertRaises(RuntimeError):
            pool.singleflight(self.cache, 'ab1', failed)
        self.assertEqual(pool.singleflight(self.cache, 'ab1', lambda: 9), 9)
        self.assertEqual(pool.singleflight(self.cache, 'ab2', lambda: 0), 0)
        (self.cache / 'ab').unlink()
        (self.cache / 'ab').symlink_to('/dev/null')
        with self.assertRaises(OSError):
            pool.singleflight(self.cache, 'ab1', lambda: 0)

    def test_local_and_dirty(self):
        self.assertEqual(pool.precheck(self.wt, 'kernel', self.cache, True), 0)
        self.wt.snapshot.return_value = None
        self.wt.local.return_value = 31
        self.assertEqual(pool.precheck(self.wt, 'web-ts', self.cache), 31)
        self.wt.dispatch.assert_not_called()
        self.assertEqual(self.wt.local.call_count, 2)

    def test_transport_unavailable_vs_guest_failure(self):
        self.wt.local.return_value = 5
        self.assertEqual(pool.precheck(self.wt, 'kernel', self.cache), 5)
        for status in (0, 1, 75, 124, 255):
            self.wt.dispatch.side_effect = lambda req: {**req, 'rc': status}
            self.assertEqual(pool.precheck(self.wt, 'kernel', self.cache), status)
        self.wt.local.assert_called_once()

    def test_stale_pin_and_mismatches_fail_closed(self):
        for bad in (dict(v=True), dict(rc=False), dict(rc=-1), dict(rc=256), dict(extra=''),
                    dict(snapshot=dict(PIN, tree='c' * 40)), dict(profile='other'), dict(nonce='old')):
            self.wt.dispatch.side_effect = lambda req: {**req, 'rc': 0, **bad}
            with self.assertRaises(ValueError):
                pool.precheck(self.wt, 'kernel', self.cache)
        self.wt.dispatch.side_effect = lambda req: {**req, 'rc': 0}
        self.wt.snapshot.side_effect = [PIN, PIN, dict(PIN, ts='5.5.0')]
        self.assertEqual(pool.precheck(self.wt, 'kernel', self.cache), 75)
        self.wt.local.assert_not_called()
        with self.assertRaises(ValueError):
            pool.decode(b'{"rc":1,"rc":0}')

    def test_typecheck_pins_both_supported_profiles(self):
        def complete(req):
            return {**req, 'rc': 0}
        self.wt.dispatch.side_effect = complete
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 0)
        self.assertEqual({call.args[0]['profile'] for call in self.wt.dispatch.call_args_list},
                         {'root-ts', 'web-ts'})
        self.assertEqual(self.wt.dispatch.call_count, 2)
        self.wt.local.assert_not_called()
        self.wt.dispatch.reset_mock()
        self.wt.snapshot.side_effect = [PIN, PIN, PIN, dict(PIN, tree='e' * 40)]
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 75)
        self.assertEqual(self.wt.dispatch.call_count, 2)
        self.wt.local.assert_not_called()

    def test_composite_local_dirty_and_nonzero(self):
        self.wt.dispatch.side_effect = lambda req: {**req, 'rc': 75}
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 75)
        self.assertEqual({c.args[0]['profile'] for c in self.wt.dispatch.call_args_list},
                         {'root-ts', 'web-ts'})
        self.assertEqual(self.wt.dispatch.call_count, 2)
        self.wt.local.assert_not_called()
        self.wt.snapshot.return_value = None
        self.wt.host.return_value.returncode = 23
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 23)
        self.wt.host.assert_called_once_with(['npm', 'run', 'typecheck'], pool.LOCAL_SEC, capture=False)
        self.assertEqual(self.wt.dispatch.call_count, 2)

    def test_remote_only_cannot_start_a_local_job_or_share_a_local_success(self):
        self.wt.snapshot.return_value = None
        for profile in ('root-ts', 'typecheck'):
            self.assertEqual(pool.run_profiles(self.wt, profile, self.cache, False, remote_only=True), 75)
        self.wt.dispatch.assert_not_called()
        self.wt.snapshot.return_value = PIN
        self.assertEqual(pool.run_profiles(self.wt, 'root-ts', self.cache, False, remote_only=True), 75)
        self.wt.dispatch.side_effect = lambda req: dict(req, rc=0) if req['profile'] == 'root-ts' else None
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False, remote_only=True), 75)
        self.assertEqual(sorted(c.args[0]['profile'] for c in self.wt.dispatch.call_args_list),
                         ['root-ts', 'root-ts', 'web-ts', 'web-ts'])
        for rc in (0, 1, 75, 124):
            self.wt.dispatch.side_effect = lambda req: dict(req, rc=rc)
            self.assertEqual(pool.run_profiles(self.wt, 'root-ts', self.cache, False, remote_only=True), rc)
        self.wt.local.assert_not_called()
        self.wt.host.assert_not_called()
        with patch.object(pool, 'singleflight', return_value=0) as share:
            pool.precheck(self.wt, 'root-ts', self.cache)
            pool.precheck(self.wt, 'root-ts', self.cache, remote_only=True)
        self.assertNotEqual(share.call_args_list[0].args[1], share.call_args_list[1].args[1])

    def test_local_diagnostics_and_cold_deadline(self):
        from v5_pool_broker import BrokerConfig
        cfg = BrokerConfig(skip_commercial_queue_check=True)
        for name in pool.PROFILES:
            overhead = 2 * cfg.status_timeout_sec + 300 + cfg.sync_timeout_sec + 90 + 90
            self.assertGreater(pool.relay_budget(name), overhead + cfg.run_budget(name))
        with patch.dict(os.environ, {
            'OC_POOL_BROKER_ENV': '/nonexistent/oc-v5-pool-broker.env',
            'OC_POOL_SKIP_COMMERCIAL_QUEUE_CHECK': '',
        }, clear=False), \
                patch('v5_pool_broker.release_queue_idle', return_value=False), \
                patch('os.path.lexists', return_value=False), \
                patch.object(pool.socket, 'socket', side_effect=AssertionError('no remote probe')):
            self.assertEqual(pool.local_fence(), 'release-queue-active-or-unverified')
        self.assertEqual(pool.pool_stats([
            'pool_dispatch_v1 profile=web-ts route=guest stage=run reason=completed elapsed_ms=49 rc=0',
            'pool_dispatch_v1 profile=kernel route=guest stage=run reason=completed elapsed_ms=1 rc=75',
            'pool_dispatch_v1 profile=root-ts route=unavailable stage=admission reason=release_queue elapsed_ms=1 rc=-',
            'untrusted log text', 'pool_dispatch_v1 profile=raw route=guest stage=x reason=x elapsed_ms=1 rc=0',
        ]), {'guest-ok': 1, 'guest-failed': 1, 'declined-admission': 1})

    def test_skip_commercial_queue_check_and_host_status_redaction(self):
        env_file = self.cache.parent / 'broker.env'
        key_file = self.cache.parent / 'id_ed25519'
        kh_file = self.cache.parent / 'known_hosts'
        key_file.write_text('PRIVATE_KEY_SECRET', encoding='ascii')
        kh_file.write_text('64.90.11.24 ssh-ed25519 AAAA\n', encoding='ascii')
        env_file.write_text(
            f'OC_POOL_REMOTE_HOST=64.90.11.24\n'
            f'OC_POOL_SSH_KEY={key_file}\n'
            f'OC_POOL_KNOWN_HOSTS={kh_file}\n'
            f'OC_POOL_SKIP_COMMERCIAL_QUEUE_CHECK=1\n',
            encoding='ascii',
        )
        sock_path = self.cache.parent / 'guest.sock'
        with socket.socket(socket.AF_UNIX) as srv:
            srv.bind(str(sock_path))
            sock_path.chmod(0o600)
            with patch.dict(os.environ, {'OC_POOL_BROKER_ENV': str(env_file)}, clear=False), \
                    patch.multiple(pool, SOCK=sock_path, BROKER_UID=os.getuid()), \
                    patch('v5_pool_broker.release_queue_idle', return_value=False), \
                    patch.object(pool.subprocess, 'run', side_effect=OSError('no journalctl')), \
                    redirect_stdout(io.StringIO()) as out:
                self.assertEqual(pool.local_fence(), 'clear-queue-check-skipped')
                self.assertEqual(pool.host_status(), 0)
        raw = out.getvalue()
        doc = json.loads(raw)
        self.assertEqual(doc['mode'], 'standalone-remote')
        self.assertEqual(doc['queue_check'], 'skipped')
        self.assertEqual(doc['fence'], 'clear-queue-check-skipped')
        self.assertTrue(doc['remote_configured'])
        self.assertTrue(doc['available'])
        self.assertEqual(doc['targets_configured'], 1)
        self.assertEqual((doc['queue_wait_sec'], doc['pressure_queue_wait_sec']), (8, 60))
        self.assertIsNone(doc['queue_24h_last_1000_lines'])
        self.assertIsNone(doc['offload_history_24h_last_1000_lines'])
        self.assertNotIn('64.90.11.24', raw)
        self.assertNotIn('PRIVATE_KEY_SECRET', raw)
        self.assertNotIn(str(key_file), raw)

    def test_ready_socket_is_not_success(self):
        lines = (b'pool_dispatch_v1 profile=channels route=unavailable stage=run '
                 b'reason=unavailable elapsed_ms=54321 rc=-\n') * 3
        with patch.object(pool.subprocess, 'run', return_value=Mock(stdout=lines)), \
                patch.object(pool, 'local_fence', return_value='clear-local-only'), \
                redirect_stdout(io.StringIO()) as out:
            self.assertEqual(pool.host_status(), 0)
        doc = json.loads(out.getvalue())
        self.assertEqual(doc['remote'], 'not-probed')
        self.assertEqual(doc['offload_history_24h_last_1000_lines'],
                         dict(decisions=3, guest=0, remote_pct=0, consecutive_unavailable=3, degraded=True))

    def test_host_fallback_visible_to_gate(self):
        tree = object.__new__(pool.Worktree)
        tree.path = pool.REMOTE / 'sample'
        with patch.dict(os.environ, OC_HOST_DETACH='1', OC_HOST_CLASS='light'), \
                patch.object(pool.subprocess, 'run') as cmd:
            cmd.return_value.returncode = 18
            self.assertEqual(tree.local('web-ts'), 18)
            args, kw = cmd.call_args
            self.assertEqual(args[0][0], pool.HOST)
            self.assertTrue(args[0][1].endswith('&& npm run typecheck --workspace packages/web-react'))
            self.assertFalse(any(k.startswith('OC_HOST_') for k in kw['env']))
            # This spelling is shared with the host's cold sibling lock and
            # managed-worktree heap selection. No prefix or guest argv change.
            self.assertEqual(tree.local('root-ts'), 18)
            self.assertEqual(cmd.call_args.args[0], [
                pool.HOST, f'cd {tree.path} && node_modules/.bin/tsc -b'])

    def test_unix_socket_and_bound_metadata(self):
        req = dict(v=1, nonce='a' * 32, profile='kernel', snapshot=PIN)
        path = self.cache.parent / 'broker'
        def service():
            sock, _ = server.accept()
            with sock:
                data = sock.makefile('rb').readline(2049)
                self.assertEqual(json.loads(data), req)
                sock.sendall((pool.encode(dict(req, rc=19)) + '\n').encode())
        with socket.socket(socket.AF_UNIX) as server, patch.multiple(pool, SOCK=path, BROKER_UID=os.getuid()):
            server.settimeout(4)
            server.bind(str(path))
            path.chmod(0o600)
            server.listen()
            wire = io.TextIOWrapper(io.BytesIO((pool.encode(req) + '\n').encode()))
            with ThreadPoolExecutor(max_workers=1) as p, patch.object(pool.sys, 'stdin', wire), \
                    redirect_stdout(io.StringIO()) as output:
                result = p.submit(service)
                self.assertEqual(pool.relay(), 0)
                result.result(5)
                self.assertEqual(json.loads(output.getvalue()), dict(req, rc=19))

    def test_typecheck_parallel_dispatches_concurrently_and_rechecks_snapshot(self):
        barrier = threading.Barrier(2, timeout=5)
        seen = []
        lock = threading.Lock()

        def parallel_dispatch(req):
            barrier.wait()
            with lock:
                seen.append(req['profile'])
            return {**req, 'rc': 0}

        self.wt.dispatch.side_effect = parallel_dispatch
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 0)
        self.assertEqual(set(seen), {'root-ts', 'web-ts'})
        self.wt.local.assert_not_called()

    def test_typecheck_parallel_real_failure_waits_for_peer_and_skips_local_fallback(self):
        peer_finished = threading.Event()

        def fail_and_unavailable(req):
            if req['profile'] == 'root-ts':
                return {**req, 'rc': 2}
            time.sleep(0.05)
            peer_finished.set()
            return None

        self.wt.dispatch.side_effect = fail_and_unavailable
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 2)
        self.assertTrue(peer_finished.is_set())
        self.wt.local.assert_not_called()

        peer_finished.clear()

        def unavailable_and_fail(req):
            if req['profile'] == 'web-ts':
                return {**req, 'rc': 3}
            time.sleep(0.05)
            peer_finished.set()
            return None

        self.wt.dispatch.side_effect = unavailable_and_fail
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 3)
        self.assertTrue(peer_finished.is_set())
        self.wt.local.assert_not_called()

    def test_typecheck_parallel_75_serial_fallback_and_local_only(self):
        # Single-side 75 (unavailable): only the unavailable profile falls back locally.
        self.wt.dispatch.side_effect = lambda req: {**req, 'rc': 0} if req['profile'] == 'root-ts' else None
        self.wt.local.return_value = 0
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 0)
        self.wt.local.assert_called_once_with('web-ts')

        # Single-side 75 with failing local fallback propagates the local exit code.
        self.wt.local.reset_mock()
        self.wt.local.return_value = 4
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 4)
        self.wt.local.assert_called_once_with('web-ts')

        # Single-side 75 with remote_only=True returns 75 without any local fallback.
        self.wt.local.reset_mock()
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False, remote_only=True), 75)
        self.wt.local.assert_not_called()

        # Single-side 75 retries once remotely on the slot freed by its succeeded sibling.
        web_attempts = 0
        def freed_slot_dispatch(req):
            nonlocal web_attempts
            if req['profile'] == 'root-ts':
                return {**req, 'rc': 0}
            web_attempts += 1
            return None if web_attempts == 1 else {**req, 'rc': 0}
        self.wt.dispatch.side_effect = freed_slot_dispatch
        self.wt.local.reset_mock()
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False, remote_only=True), 0)
        self.assertEqual(web_attempts, 2)
        self.wt.local.assert_not_called()

        # Both-side 75 (unavailable): local fallbacks run strictly serially (max concurrency = 1).
        self.wt.dispatch.side_effect = lambda req: None
        active = 0
        max_active = 0
        order = []
        guard = threading.Lock()

        def serial_local(profile):
            nonlocal active, max_active
            with guard:
                active += 1
                max_active = max(max_active, active)
                order.append(profile)
            time.sleep(0.02)
            with guard:
                active -= 1
            return 0

        self.wt.local.reset_mock()
        self.wt.local.side_effect = serial_local
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 0)
        self.assertEqual(max_active, 1)
        self.assertEqual(order, ['root-ts', 'web-ts'])

        # local_only=True stays strictly serial and never dispatches remotely.
        self.wt.dispatch.reset_mock()
        order.clear()
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, True), 0)
        self.wt.dispatch.assert_not_called()
        self.assertEqual(order, ['root-ts', 'web-ts'])

    def test_host_direct_worktree_snapshot_dispatch_local_and_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            origin = base / 'origin'
            origin.mkdir()
            wt_parent = base / 'workspace'
            wt_parent.mkdir()

            def git_in(cwd, *args):
                return subprocess.check_output(
                    ['/usr/bin/git', '-c', 'user.name=fixture',
                     '-c', 'user.email=fixture@example.invalid',
                     '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
                     *args],
                    cwd=cwd, stderr=subprocess.DEVNULL,
                    env={'PATH': os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin'),
                         'HOME': str(base), 'GIT_CONFIG_NOSYSTEM': '1'},
                ).decode().strip()

            git_in(origin, 'init', '-q')
            (origin / '.gitignore').write_text('/node_modules/\n')
            (origin / 'package-lock.json').write_text('{}\n')
            (origin / 'src.ts').write_text('export const a = 1\n')
            (origin / 'scripts/lib').mkdir(parents=True)
            shutil.copy2(Path(__file__).with_name('v5_pool_peer.py'), origin / 'scripts/lib/v5_pool_peer.py')
            git_in(origin, 'add', '.')
            git_in(origin, 'commit', '-qm', 'init')

            wt_dir = wt_parent / 'wt-direct'
            git_in(origin, 'worktree', 'add', '-q', '-b', 'wt-direct-branch', str(wt_dir))
            (wt_dir / 'node_modules/typescript').mkdir(parents=True)
            (wt_dir / 'node_modules/typescript/package.json').write_text('{"version":"5.8.2"}')
            # Dirty working tree + stamp file.
            (wt_dir / 'src.ts').write_text('export const a = 2\n')
            (wt_dir / 'extra.ts').write_text('export const b = 3\n')
            (wt_dir / '.v5-worktree-cache.json').write_text('{}\n')

            # Reject canonical repo (.git is dir) and non-managed root; accept via env or REMOTE.
            with patch.dict(os.environ, {'OC_V5_POOL_HOST_DIRECT_ROOT': str(base)}, clear=False):
                with self.assertRaises(ValueError):
                    pool.Worktree(origin, host_direct=True)
            symlink_wt = wt_parent / 'wt-link'
            symlink_wt.symlink_to(wt_dir)
            with patch.object(pool, 'REMOTE', wt_parent):
                with self.assertRaises(ValueError):
                    pool.Worktree(symlink_wt, host_direct=True)
                strict_wt = pool.Worktree(wt_dir, host_direct=True, allow_dirty=False)
                self.assertEqual(strict_wt.path, wt_dir)
                self.assertIsNone(strict_wt.snapshot())

            with patch.dict(os.environ, {'OC_V5_POOL_HOST_DIRECT_ROOT': str(wt_parent)}, clear=False):
                dirty_wt = pool.Worktree(wt_dir, host_direct=True, allow_dirty=True)
                pin = dirty_wt.snapshot()
                self.assertIsNotNone(pin)
                self.assertEqual(pin['base'], git_in(wt_dir, 'rev-parse', 'HEAD'))
                self.assertNotEqual(pin['tree'], git_in(wt_dir, 'rev-parse', 'HEAD^{tree}'))
                # The extra untracked file alone also changes the tree.
                self.assertEqual(git_in(wt_dir, 'show', f"{pin['tree']}:src.ts"), 'export const a = 2')

            # Missing socket -> dispatch returns None -> remote-only returns 75.
            missing_sock = base / 'missing' / 'guest.sock'
            flight = base / 'flight-direct'
            with patch.dict(os.environ, {'OC_V5_POOL_SOCK': str(missing_sock),
                                         'OC_V5_POOL_FLIGHT_DIR': str(flight)}, clear=False):
                self.assertEqual(pool.flight_dir(True), flight)
                self.assertIsNone(dirty_wt.dispatch(dict(v=1, nonce='a' * 32, profile='web-ts', snapshot=pin)))
                self.assertEqual(pool.run_profiles(dirty_wt, 'web-ts', flight, False, remote_only=True), 75)

            # Default host-direct flight dir lives under tempdir, not /home/agent/.openclaude.
            with patch.dict(os.environ, {'OC_V5_POOL_FLIGHT_DIR': ''}, clear=False):
                default_flight = pool.flight_dir(True)
                self.assertEqual(default_flight.parent, Path(tempfile.gettempdir()).resolve())
                self.assertEqual(default_flight.name, f'oc-build-pool-host-v1-{os.getuid()}')

            # Real Unix socket server: success, UNAVAILABLE, and fail-closed permission/type checks.
            sock_dir = base / 'sockdir'
            sock_dir.mkdir(mode=0o700)
            sock_path = sock_dir / 'guest.sock'
            responses = iter([0, 'UNAVAILABLE'])

            def serve_two(server):
                for _ in range(2):
                    conn, _ = server.accept()
                    with conn:
                        req = json.loads(conn.makefile('rb').readline(2049))
                        outcome = next(responses)
                        if outcome == 'UNAVAILABLE':
                            conn.sendall(b'UNAVAILABLE\n')
                        else:
                            conn.sendall((pool.encode(dict(req, rc=outcome)) + '\n').encode())

            with socket.socket(socket.AF_UNIX) as server:
                server.settimeout(5)
                server.bind(str(sock_path))
                sock_path.chmod(0o600)
                server.listen()
                with ThreadPoolExecutor(max_workers=1) as bg, \
                        patch.dict(os.environ, {
                            'CI': '',
                            'GITHUB_ACTIONS': '',
                            'OC_V5_POOL_SOCK': str(sock_path),
                            'OC_V5_POOL_HOST_DIRECT_ROOT': str(wt_parent),
                            'OC_V5_POOL_FLIGHT_DIR': str(flight),
                        }, clear=False), \
                        patch.object(pool, 'BROKER_UID', os.getuid()):
                    fut = bg.submit(serve_two, server)
                    # End-to-end main() in --host-direct --remote-only --allow-dirty mode.
                    prev_cwd = Path.cwd()
                    try:
                        os.chdir(wt_dir)
                        with patch.object(pool, '__file__', str(wt_dir / 'scripts/v5-build-pool.py')):
                            self.assertEqual(
                                pool.main(['--host-direct', '--remote-only', '--allow-dirty', 'web-ts']), 0)
                            self.assertEqual(
                                pool.main(['--host-direct', '--remote-only', '--allow-dirty', 'web-ts']), 75)
                            with redirect_stdout(io.StringIO()) as status_out, \
                                    patch.object(pool, 'host_status', return_value=0) as hs:
                                self.assertEqual(pool.main(['--host-direct', '--status']), 0)
                                hs.assert_called_once()
                    finally:
                        os.chdir(prev_cwd)
                    fut.result(5)

                # World-writable socket fails closed with ValueError (never silently 75).
                sock_path.chmod(0o666)
                with patch.dict(os.environ, {'OC_V5_POOL_SOCK': str(sock_path)}, clear=False), \
                        patch.object(pool, 'BROKER_UID', os.getuid()):
                    with self.assertRaises(ValueError):
                        dirty_wt.dispatch(dict(v=1, nonce='b' * 32, profile='web-ts', snapshot=pin))
                # Wrong BROKER_UID fails closed with ValueError.
                sock_path.chmod(0o600)
                with patch.dict(os.environ, {'OC_V5_POOL_SOCK': str(sock_path)}, clear=False), \
                        patch.object(pool, 'BROKER_UID', os.getuid() + 1):
                    with self.assertRaises(ValueError):
                        dirty_wt.dispatch(dict(v=1, nonce='c' * 32, profile='web-ts', snapshot=pin))

            # Non-socket regular file fails closed with ValueError.
            fake_sock = sock_dir / 'not-a-sock'
            fake_sock.write_text('nope')
            fake_sock.chmod(0o600)
            with patch.dict(os.environ, {'OC_V5_POOL_SOCK': str(fake_sock)}, clear=False), \
                    patch.object(pool, 'BROKER_UID', os.getuid()):
                with self.assertRaises(ValueError):
                    dirty_wt.dispatch(dict(v=1, nonce='d' * 32, profile='web-ts', snapshot=pin))

            # local() in --host-direct executes PROFILES[profile] directly without HOST wrapper.
            with patch.dict(os.environ, {'OC_HOST_DETACH': '1'}, clear=False), \
                    patch.object(pool.subprocess, 'run') as run_cmd:
                run_cmd.return_value.returncode = 9
                self.assertEqual(dirty_wt.local('root-ts'), 9)
                args, kw = run_cmd.call_args
                self.assertEqual(args[0], pool.PROFILES['root-ts'])
                self.assertEqual(kw['cwd'], wt_dir)
                self.assertEqual(kw['env'].get('OC_V5_WORKTREE_AUTO_POOL_ACTIVE'), '1')
                self.assertFalse(any(k.startswith('OC_HOST_') for k in kw['env']))

            # Container Worktree with allow_dirty=True forwards --allow-dirty over HOST.
            container_wt = object.__new__(pool.Worktree)
            container_wt.path = pool.REMOTE / 'sample'
            container_wt.allow_dirty = True
            with patch.object(pool.subprocess, 'run') as run_cmd:
                run_cmd.return_value.returncode = 0
                run_cmd.return_value.stdout = (pool.encode(PIN) + '\n').encode()
                self.assertEqual(container_wt.snapshot(), PIN)
                self.assertIn('snapshot --allow-dirty', run_cmd.call_args.args[0][1])


if __name__ == '__main__':
    unittest.main()
