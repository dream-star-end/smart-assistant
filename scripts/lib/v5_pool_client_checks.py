"""Offline integration checks: actual flock, Unix socket, git and child exit codes."""
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import tempfile
import threading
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
        self.assertEqual([call.args[0]['profile'] for call in self.wt.dispatch.call_args_list],
                         ['root-ts', 'web-ts'])
        self.wt.local.assert_not_called()
        self.wt.dispatch.reset_mock()
        self.wt.snapshot.side_effect = [PIN, PIN, PIN, dict(PIN, tree='e' * 40)]
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 75)
        self.wt.dispatch.assert_called_once()
        self.wt.local.assert_not_called()

    def test_composite_local_dirty_and_nonzero(self):
        self.wt.dispatch.side_effect = lambda req: {**req, 'rc': 75}
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 75)
        self.wt.dispatch.assert_called_once()
        self.wt.local.assert_not_called()
        self.wt.snapshot.return_value = None
        self.wt.host.return_value.returncode = 23
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False), 23)
        self.wt.host.assert_called_once_with(['npm', 'run', 'typecheck'], pool.LOCAL_SEC, capture=False)
        self.wt.dispatch.assert_called_once()

    def test_remote_only_cannot_start_a_local_job_or_share_a_local_success(self):
        self.wt.snapshot.return_value = None
        for profile in ('root-ts', 'typecheck'):
            self.assertEqual(pool.run_profiles(self.wt, profile, self.cache, False, remote_only=True), 75)
        self.wt.dispatch.assert_not_called()
        self.wt.snapshot.return_value = PIN
        self.assertEqual(pool.run_profiles(self.wt, 'root-ts', self.cache, False, remote_only=True), 75)
        self.wt.dispatch.side_effect = lambda req: dict(req, rc=0) if req['profile'] == 'root-ts' else None
        self.assertEqual(pool.run_profiles(self.wt, 'typecheck', self.cache, False, remote_only=True), 75)
        self.assertEqual([c.args[0]['profile'] for c in self.wt.dispatch.call_args_list],
                         ['root-ts', 'root-ts', 'web-ts'])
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


if __name__ == '__main__':
    unittest.main()
