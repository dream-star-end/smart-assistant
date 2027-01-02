"""OCV5-1625. Multi-node broker checks: no real hosts, credentials, or VM."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('broker', Path(__file__).with_name('v5_pool_broker.py'))
broker = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = broker
spec.loader.exec_module(broker)
LOCK = 'a' * 64
REQ = dict(v=1, profile='client-core', nonce='b' * 32, snapshot=dict(
    tree='c' * 40, base='d' * 40, lock=LOCK, node='v22.0.0', npm='11.0.0', ts='5.9.3'))
PRIMARY, ALT = '192.0.2.1', '192.0.2.2'


class SshChecks(unittest.TestCase):
    def test_ssh_nonzero_without_reply_is_not_a_guest_rc(self):
        transport = broker.SshIngressTransport(broker.BrokerConfig())
        # Local stand-in for ssh, no remote connection. A complete line still
        # goes through the existing validator, independent of process status.
        with patch.object(transport, '_ssh_argv', return_value=['/bin/sh', '-c', 'cat >/dev/null; exit 75']):
            with self.assertRaises(subprocess.CalledProcessError) as err:
                transport.call(b'private\n')
            self.assertEqual(err.exception.returncode, 75)
            self.assertNotIn('private', str(err.exception))
        with patch.object(transport, '_ssh_argv', return_value=['/bin/sh', '-c', 'cat; exit 75']):
            self.assertEqual(transport.call(broker.UNAVAILABLE), broker.UNAVAILABLE)


class FakeIngress:
    def __init__(self):
        self.status = dict(ok=True, admissible=True, busy=False, deps=[LOCK], host_mode='site_db_shared')
        self.answer = 0
        self.commands = []
        self.barrier = None

    def call(self, header_line, body_path=None, timeout=0, max_reply=0):
        header = json.loads(header_line)
        cmd = header['cmd']
        self.commands.append(cmd)
        if cmd == 'STATUS':
            if self.barrier:
                self.barrier.wait(timeout=2)
            if not (0 < timeout <= 10) or body_path is not None:
                raise AssertionError('unbounded or non-empty STATUS')
            result = self.status
        elif cmd == 'SYNC_DEPS':
            result = dict(ok=True, lock=header['lock'], sha256=header['sha256'])
        else:
            result = self.answer
            if type(result) is int:
                result = dict(header['req'], rc=result)
        if isinstance(result, Exception):
            raise result
        if isinstance(result, bytes):
            return result
        return (broker.encode(result) + '\n').encode('ascii')


class RouterChecks(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.journal = stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self.a, self.b = FakeIngress(), FakeIngress()
        self.cfg = broker.BrokerConfig(
            remote_host=PRIMARY, extra_remotes=(ALT,), skip_commercial_queue_check=True,
            dispatch_lock_path=root / 'lock', disabled_flag=root / 'off',
            release_queue_db=root / 'queue')
        hosts = {PRIMARY: self.a, ALT: self.b}
        stack.enter_context(patch.object(broker, 'SshIngressTransport',
                                         side_effect=lambda cfg: hosts[cfg.remote_host]))
        stack.enter_context(patch.object(broker, 'locate_repo_for_snapshot', return_value=root))
        self.pack = stack.enter_context(patch.object(broker, 'build_minimal_packfile',
                                                      return_value=(100, 'e'*64)))
        self.server = broker.BrokerServer(self.cfg)

    def test_large_precheck_budget_is_not_the_vm_ttl(self):
        for profile in ('root-ts', 'web-ts', 'web-build', 'client-core'):
            req = dict(REQ, profile=profile)
            with patch.object(self.a, 'call', wraps=self.a.call) as a, \
                    patch.object(self.b, 'call', wraps=self.b.call) as b:
                self.assertEqual(self.server.dispatch_request(req), dict(req, rc=0))
                runs = [c for c in a.call_args_list + b.call_args_list
                        if json.loads(c.args[0])['cmd'] == 'RUN']
                self.assertEqual(len(runs), 1)
                limit = runs[0].kwargs['timeout']
                if profile == 'client-core':
                    self.assertEqual(limit, 890)
                else:
                    # Upload, ext4, warmup, acquire/start, connect/result, release/stop/trim.
                    self.assertGreater(limit, 150 + 60 + 60 + 3 + 15 + 45 + 870 + 2 + 15 + 30)
        self.cfg.extra_remotes = ()
        self.cfg.skip_commercial_queue_check = False
        self.cfg.transport = self.a
        self.a.status['host_mode'] = 'commercial'
        with patch.object(broker, 'release_queue_idle', return_value=True), \
                patch.object(self.a, 'call', wraps=self.a.call) as call:
            req = dict(REQ, profile='root-ts')
            self.assertEqual(broker.BrokerServer(self.cfg).dispatch_request(req), dict(req, rc=0))
            self.assertEqual(call.call_args.kwargs['timeout'], 890)

    def test_bounded_parallel_status_warm_preferred_and_redacted(self):
        self.a.barrier = self.b.barrier = threading.Barrier(2)
        self.a.status['deps'] = []
        self.assertEqual(self.server.dispatch_request(REQ), dict(REQ, rc=0))
        self.assertEqual(self.a.commands, ['STATUS'])
        self.assertEqual(self.b.commands, ['STATUS', 'RUN'])
        lines = self.journal.getvalue()
        self.assertIn('pool_route_v1 selected=1', lines)
        self.assertEqual(lines.count('pool_dispatch_v1 '), 1)
        for value in (PRIMARY, ALT, LOCK, REQ['nonce']):
            self.assertNotIn(value, lines)

    def test_cold_sync_and_run_stay_on_chosen_node(self):
        self.a.status.update(busy=True)
        self.b.status.update(deps=[], host_mode='standalone')
        with patch.object(self.server, '_ensure_local_deps_image', return_value=('path', LOCK, 10)):
            self.assertEqual(self.server.dispatch_request(REQ), dict(REQ, rc=0))
        self.assertEqual(self.a.commands, ['STATUS'])
        self.assertEqual(self.b.commands, ['STATUS', 'SYNC_DEPS', 'RUN'])

    def test_disabled_while_packing_or_building_aborts_before_transfer(self):
        self.a.status.update(admissible=False)
        self.b.status.update(deps=[])

        def build(_):
            self.cfg.disabled_flag.touch()
            return 'path', LOCK, 10

        with patch.object(self.server, '_ensure_local_deps_image', side_effect=build):
            self.assertIsNone(self.server.dispatch_request(REQ))
        self.cfg.disabled_flag.unlink()
        self.b.status.update(deps=[LOCK])
        self.pack.side_effect = lambda *a: (self.cfg.disabled_flag.touch() or (100, 'e'*64))
        self.assertIsNone(self.server.dispatch_request(REQ))
        self.assertEqual(self.b.commands, ['STATUS', 'STATUS'])

    def test_run_diagnostics_are_keyed_bounded_and_never_replayed(self):
        self.b.status.update(busy=True)
        for answer, detail, legacy, timed_out in (
            (broker.UNAVAILABLE, 'ingress_unavailable', 'unavailable', 0),
            (b'', 'eof', 'transport', 0),
            (ConnectionResetError('private'), 'disconnected', 'transport', 0),
            (TimeoutError('private'), 'timeout', 'transport', 1),
            (subprocess.TimeoutExpired('private', 5), 'timeout', 'transport', 1),
            (subprocess.CalledProcessError(255, 'private'), 'ssh_nonzero', 'transport', 0),
            (subprocess.CalledProcessError(-9, 'private'), 'ssh_signal', 'transport', 0),
            (RuntimeError('private'), 'transport', 'transport', 0),
            (b'private\n', 'invalid_reply', 'invalid_reply', 0),
            (b'{"rc":0}\n', 'invalid_reply', 'invalid_reply', 0),
        ):
            with self.subTest(detail=detail):
                self.a.answer = answer
                self.a.commands.clear()
                self.journal.seek(0)
                self.journal.truncate()
                server = broker.BrokerServer(self.cfg)
                self.assertIsNone(server.dispatch_request(REQ))
                self.assertEqual(self.a.commands, ['STATUS', 'RUN'])
                self.assertNotIn('RUN', self.b.commands)
                self.assertEqual(server.nodes[0].failures, 1)
                log = self.journal.getvalue()
                self.assertNotIn('private', log)
                self.assertEqual(log.count('action=start '), 1)
                self.assertEqual(log.count('action=exit '), 1)
                self.assertIn(f'outcome=unknown stage=run reason={detail} rc=- timed_out={timed_out}', log)
                self.assertIn(f'route=unavailable stage=run reason={legacy} elapsed_ms=', log)

    def test_unavailable_no_double_run_backoff_and_recovery(self):
        self.a.answer = broker.UNAVAILABLE
        self.b.status.update(deps=[])
        self.assertIsNone(self.server.dispatch_request(REQ))
        self.assertEqual(self.b.commands, ['STATUS'])
        self.b.status.update(deps=[LOCK])
        self.b.answer = 75
        second = dict(REQ, nonce='e'*32, profile='channels')
        self.assertEqual(self.server.dispatch_request(second), dict(second, rc=75))
        self.assertEqual(self.a.commands, ['STATUS', 'RUN'])
        self.assertEqual(self.b.commands, ['STATUS', 'STATUS', 'RUN'])
        self.assertEqual(self.server.nodes[1].failures, 0)
        self.assertIn('backoff', self.journal.getvalue())
        self.a.answer = 0
        self.server.nodes[0].retry_after = 0
        self.b.status.update(busy=True)
        self.assertEqual(self.server.dispatch_request(dict(REQ, nonce='f'*32))['rc'], 0)
        self.assertEqual(self.server.nodes[0].failures, 0)

    def test_bad_run_cannot_win_with_fast_status_and_backoff_is_bounded(self):
        a, b = self.server.nodes
        self.a.answer = broker.UNAVAILABLE
        with patch.object(broker.time, 'monotonic', return_value=100):
            self.assertIsNone(self.server.dispatch_request(REQ))
            self.assertEqual(self.a.commands, ['STATUS', 'RUN'])
            self.assertEqual(a.retry_after, 115)
        with patch.object(self.server, '_probe', side_effect=lambda n, _: ('warm', 900 if n is b else 1)):
            self.assertEqual(self.server.dispatch_request(REQ), dict(REQ, rc=0))
        self.assertEqual(self.b.commands, ['STATUS', 'RUN'])
        # Only a valid guest response (even rc!=0), not a fresh STATUS, closes the circuit.
        self.b.status['admissible'] = False
        for start, delay in ((200, 120), (400, 600), (1200, 900), (2200, 900)):
            with patch.object(broker.time, 'monotonic', return_value=start):
                self.assertIsNone(self.server.dispatch_request(REQ))
                self.assertEqual(a.retry_after, start + delay)
                count = len(self.a.commands)
                self.assertIsNone(self.server.dispatch_request(REQ))
                self.assertEqual(len(self.a.commands), count)
        with patch.object(broker.time, 'monotonic', return_value=3200):
            self.a.answer = 2
            self.assertEqual(self.server.dispatch_request(REQ), dict(REQ, rc=2))
            self.assertEqual((a.failures, a.retry_after), (0, 0))

    def test_deploy_outage_guard_uses_only_recent_run_results_before_any_snapshot(self):
        spec = importlib.util.spec_from_file_location('web', Path(__file__).with_name('v5-selfhost-pool-web-ts.py'))
        web = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(web)
        event = 'pool_dispatch_v1 profile=web-ts route='
        bad = event + 'unavailable stage=run reason=unavailable elapsed_ms=30210 rc=-'
        ok = event + 'guest stage=run reason=completed elapsed_ms=323121 rc=2'
        busy = event + 'unavailable stage=admission reason=busy elapsed_ms=5 rc=-'
        with patch.object(web.subprocess, 'run') as call, \
                patch.object(web, 'verify_web_ts_via_pool', return_value=(0, 50)) as verify:
            for lines in ([bad, bad, busy], [bad, bad, bad, ok], [bad, ok, bad], [bad, bad, ok + ' corrupt']):
                call.return_value.stdout = '\n'.join(lines).encode()
                self.assertEqual(web.main(['repo', 'sha', 'staging']), 0)
            verify.reset_mock()
            call.return_value.stdout = '\n'.join([bad, busy, bad, ok + ' junk', bad]).encode()
            self.assertEqual(web.main(['repo', 'sha', 'staging']), 75)
            verify.assert_not_called()
            self.assertLessEqual(call.call_args.kwargs['timeout'], 2)
            self.assertIn('1 hour ago', call.call_args.args[0])

    def test_deploy_warm_local_never_waits_for_an_unproven_cold_guest(self):
        spec = importlib.util.spec_from_file_location('web', Path(__file__).with_name('v5-selfhost-pool-web-ts.py'))
        web = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(web)
        fast = 'pool_dispatch_v1 profile=web-ts route=guest stage=run reason=completed elapsed_ms=80000 rc=0'
        slow = fast.replace('80000', '474127')
        lost = 'pool_dispatch_v1 profile=web-ts route=unavailable stage=run reason=unavailable elapsed_ms=164547 rc=-'
        other = fast.replace('web-ts', 'protocol')
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {'OC_V5_SELFHOST_POOL_WEB_TS': '1'}), \
                patch.object(web.subprocess, 'run') as journal, \
                patch.object(web, 'verify_web_ts_via_pool', return_value=(2, 11)) as verify:
            seed = Path(folder) / 'packages/web-react/tsconfig.tsbuildinfo'
            seed.parent.mkdir(parents=True)
            seed.write_text('warm')
            def run(*rows):
                journal.return_value.stdout = '\n'.join(rows).encode()
                return web.main(['repo', 'sha', folder])
            for rows in ([], [other], [slow], [fast, lost, other], [fast.replace('rc=0', 'rc=124')],
                         [fast + ' junk'], [fast.replace('80000', '80001')]):
                self.assertEqual(run(*rows), 75)
            verify.assert_not_called()
            # A fast history entry is never typecheck credit: the actual error blocks the train.
            self.assertEqual(run(slow, fast, other), 2)
            os.environ['OC_V5_SELFHOST_POOL_WEB_TS'] = 'force'
            self.assertEqual(run(slow), 2)
            self.assertEqual(run(lost, lost, lost), 75)
            del os.environ['OC_V5_SELFHOST_POOL_WEB_TS']
            seed.write_bytes(b'')
            self.assertEqual(run(slow), 2)
            seed.unlink()
            self.assertEqual(run(slow), 2)
            self.assertEqual(verify.call_count, 4)

    def test_ambiguous_result_never_replayed_or_accepted(self):
        self.b.status.update(deps=[])
        for malformed in (TimeoutError('private'), b'', b'not-json\n', dict(REQ, nonce='9'*32, rc=0)):
            self.a.answer = malformed
            self.assertIsNone(broker.BrokerServer(self.cfg).dispatch_request(REQ))
        self.assertEqual(self.b.commands, ['STATUS'] * 4)
        self.assertNotIn('private', self.journal.getvalue())

    def test_invalid_topology_commercial_and_untrusted_scope(self):
        for extras in ((PRIMARY,), (ALT, ALT), ('0.0.0.0',), ('127.0.0.1',), ('::ffff:7f00:1',),
                       ('-oProxyCommand=invalid',), ('host',), (ALT,) * 4, ('',)):
            self.cfg.extra_remotes = extras
            self.assertIsNone(broker.BrokerServer(self.cfg).dispatch_request(REQ))
        self.cfg.extra_remotes = (ALT,)
        self.cfg.skip_commercial_queue_check = False
        self.assertIsNone(broker.BrokerServer(self.cfg).dispatch_request(REQ))
        self.assertFalse(self.a.commands or self.b.commands)
        self.cfg.skip_commercial_queue_check = True
        self.a.status['host_mode'] = 'commercial'
        self.b.status.pop('host_mode')
        self.assertIsNone(self.server.dispatch_request(REQ))
        self.a.status.pop('host_mode')
        self.assertIsNone(self.server.dispatch_request(REQ))
        self.a.status['host_mode'] = 'commercial'
        self.cfg.extra_remotes = ()
        self.assertIsNone(broker.BrokerServer(self.cfg).dispatch_request(REQ))
        self.assertEqual(self.a.commands, ['STATUS'] * 3)
        self.assertEqual(self.b.commands, ['STATUS'] * 2)
        self.pack.assert_not_called()

    def test_rtt_buckets_and_lru_tie_break(self):
        def probe(node, lock_sha):
            return 'warm', latency[node.index]

        latency = [300, 10]
        with patch.object(self.server, '_probe', side_effect=probe):
            self.assertEqual(self.server.dispatch_request(REQ), dict(REQ, rc=0))
            self.assertEqual(self.b.commands, ['RUN'])
            latency[:] = [70, 10]
            self.assertEqual(self.server.dispatch_request(dict(REQ, nonce='9'*32))['rc'], 0)
            self.assertEqual(self.a.commands, ['RUN'])

    def test_bad_status_does_not_block_peer_or_expose_exception(self):
        self.a.status = TimeoutError('do not log')
        self.assertEqual(self.server.dispatch_request(REQ), dict(REQ, rc=0))
        self.assertEqual(self.a.commands, ['STATUS'])
        self.assertNotIn('do not log', self.journal.getvalue())
        self.b.status.update(busy='false')
        self.assertIsNone(self.server.dispatch_request(dict(REQ, nonce='e'*32)))
        self.assertEqual(self.b.commands, ['STATUS', 'RUN', 'STATUS'])

    def test_only_operator_can_select_nodes_and_singleflight_still_held(self):
        with patch.dict(os.environ, {'OC_POOL_BROKER_ENV': str(self.cfg.disabled_flag),
                                     'OC_POOL_REMOTE_HOST': PRIMARY,
                                     'OC_POOL_SKIP_COMMERCIAL_QUEUE_CHECK': '1',
                                     'OC_POOL_EXTRA_REMOTES': ALT}, clear=True):
            self.assertEqual(broker.config_from_env().extra_remotes, (ALT,))
        with self.assertRaises(ValueError):
            self.server.dispatch_request(dict(REQ, extra_remotes=[ALT]))
        with self.cfg.dispatch_lock_path.open('w') as lock:
            broker.fcntl.flock(lock, broker.fcntl.LOCK_EX)
            self.assertIsNone(self.server.dispatch_request(REQ))
        self.assertFalse(self.a.commands or self.b.commands)

    def test_commercial_release_fence_rechecked_after_pack(self):
        self.cfg.extra_remotes = ()
        self.cfg.skip_commercial_queue_check = False
        self.a.status.update(host_mode='commercial')
        with patch.object(broker, 'release_queue_idle', side_effect=[True, True, False]):
            self.assertIsNone(broker.BrokerServer(self.cfg).dispatch_request(REQ))
        self.assertEqual(self.a.commands, ['STATUS'])
        self.assertIn('reason=release_queue', self.journal.getvalue())

    def test_mixed_commercial_peer_parallel_credentials_and_budget(self):
        comm_ip = '192.0.2.9'
        comm_ingress = FakeIngress()
        comm_ingress.status = dict(ok=True, admissible=True, busy=False, deps=[LOCK], host_mode='commercial')
        seen_cfgs = {}

        def make_transport(cfg):
            seen_cfgs[cfg.remote_host] = cfg
            return {PRIMARY: self.a, comm_ip: comm_ingress}[cfg.remote_host]

        cfg = broker.BrokerConfig(
            remote_host=PRIMARY,
            skip_commercial_queue_check=True,
            commercial_host=comm_ip,
            commercial_user='oc-pool-comm',
            commercial_ssh_key=Path('/etc/openclaude/comm.ed25519'),
            commercial_known_hosts=Path('/etc/openclaude/comm-known-hosts'),
            dispatch_lock_path=self.cfg.dispatch_lock_path,
            disabled_flag=self.cfg.disabled_flag,
            release_queue_db=self.cfg.release_queue_db,
        )
        with patch.object(broker, 'SshIngressTransport', side_effect=make_transport), \
                patch.object(broker, 'release_queue_idle', return_value=True):
            srv = broker.BrokerServer(cfg)
            self.assertEqual(len(srv.nodes), 2)
            self.assertEqual(seen_cfgs[comm_ip].remote_user, 'oc-pool-comm')
            self.assertEqual(seen_cfgs[comm_ip].ssh_key, Path('/etc/openclaude/comm.ed25519'))
            self.assertEqual(seen_cfgs[comm_ip].known_hosts, Path('/etc/openclaude/comm-known-hosts'))
            # Both nodes execute in parallel when two requests overlap.
            self.a.status['deps'] = []
            req1 = dict(REQ, profile='root-ts', nonce='1' * 32)
            with patch.object(comm_ingress, 'call', wraps=comm_ingress.call) as comm_call:
                self.assertEqual(srv.dispatch_request(req1), dict(req1, rc=0))
                runs = [c for c in comm_call.call_args_list if json.loads(c.args[0])['cmd'] == 'RUN']
                self.assertEqual(len(runs), 1)
                self.assertEqual(runs[0].kwargs['timeout'], cfg.run_timeout_sec)

    def test_mixed_commercial_peer_queue_guard_and_scope_isolation(self):
        comm_ip = '192.0.2.9'
        comm_ingress = FakeIngress()
        comm_ingress.status = dict(ok=True, admissible=True, busy=False, deps=[LOCK], host_mode='commercial')
        cfg = broker.BrokerConfig(
            remote_host=PRIMARY,
            skip_commercial_queue_check=True,
            commercial_host=comm_ip,
            dispatch_lock_path=self.cfg.dispatch_lock_path,
            disabled_flag=self.cfg.disabled_flag,
            release_queue_db=self.cfg.release_queue_db,
        )
        hosts = {PRIMARY: self.a, comm_ip: comm_ingress}
        with patch.object(broker, 'SshIngressTransport', side_effect=lambda c: hosts[c.remote_host]):
            srv = broker.BrokerServer(cfg)
            # 1) Commercial queue busy: only commercial node is skipped (no SSH); primary still runs.
            with patch.object(broker, 'release_queue_idle', return_value=False):
                self.assertEqual(srv.dispatch_request(REQ), dict(REQ, rc=0))
            self.assertEqual(comm_ingress.commands, [])
            self.assertEqual(self.a.commands, ['STATUS', 'RUN'])

            # 2) Commercial node returns wrong host_mode -> scope rejected; primary handles request.
            comm_ingress.status['host_mode'] = 'site_db_shared'
            with patch.object(broker, 'release_queue_idle', return_value=True):
                self.assertEqual(srv.dispatch_request(dict(REQ, nonce='2' * 32))['rc'], 0)
            self.assertEqual(comm_ingress.commands, ['STATUS'])

            # 3) Commercial queue becomes active after pack -> refuse RUN on commercial node.
            comm_ingress.status['host_mode'] = 'commercial'
            self.a.status['admissible'] = False
            with patch.object(broker, 'release_queue_idle', side_effect=[True, False]):
                self.assertIsNone(srv.dispatch_request(dict(REQ, nonce='3' * 32)))
            self.assertEqual(comm_ingress.commands, ['STATUS', 'STATUS'])
            self.assertIn('reason=release_queue', self.journal.getvalue())

    def test_mixed_commercial_peer_invalid_topologies_fail_closed(self):
        for bad_host, extras, skip in (
            (PRIMARY, (), True),
            (ALT, (ALT,), True),
            ('127.0.0.1', (), True),
            ('bad-host', (), True),
            ('192.0.2.9', ('192.0.2.2', '192.0.2.3', '192.0.2.4'), True),
            ('192.0.2.9', (), False),
        ):
            cfg = broker.BrokerConfig(
                remote_host=PRIMARY,
                extra_remotes=extras,
                commercial_host=bad_host,
                skip_commercial_queue_check=skip,
                dispatch_lock_path=self.cfg.dispatch_lock_path,
                disabled_flag=self.cfg.disabled_flag,
                release_queue_db=self.cfg.release_queue_db,
            )
            self.assertEqual(broker.BrokerServer(cfg).nodes, [])

        with patch.dict(os.environ, {
            'OC_POOL_BROKER_ENV': str(self.cfg.disabled_flag),
            'OC_POOL_REMOTE_HOST': PRIMARY,
            'OC_POOL_SKIP_COMMERCIAL_QUEUE_CHECK': '1',
            'OC_POOL_COMMERCIAL_HOST': '192.0.2.9',
            'OC_POOL_COMMERCIAL_USER': 'oc-pool-ingress',
            'OC_POOL_COMMERCIAL_SSH_KEY': '/etc/openclaude/kl.key',
            'OC_POOL_COMMERCIAL_KNOWN_HOSTS': '/etc/openclaude/kl.kh',
        }, clear=True):
            parsed = broker.config_from_env()
            self.assertEqual(parsed.commercial_host, '192.0.2.9')
            self.assertEqual(parsed.commercial_ssh_key, Path('/etc/openclaude/kl.key'))
            self.assertEqual(parsed.commercial_known_hosts, Path('/etc/openclaude/kl.kh'))


if __name__ == '__main__':
    unittest.main()
