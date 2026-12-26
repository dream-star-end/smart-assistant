"""OCV5-1630: real broker locks, fake transports, no SSH, builds, or guest VMs."""
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from contextlib import ExitStack, contextmanager, redirect_stderr
import fcntl
import importlib.util
import io
import json
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('broker', Path(__file__).with_name('v5_pool_broker.py'))
broker = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = broker
spec.loader.exec_module(broker)
A, B = '192.0.2.11', '192.0.2.12'
LOCK = 'a' * 64


def request(i):
    return dict(v=1, profile='channels', nonce=str(i) * 32, snapshot=dict(
        tree=str(i) * 40, base='b' * 40, lock=LOCK, node='v22.0.0', npm='11.0.0', ts='5.9.3'))


class Endpoint:
    """STATUS deliberately remains green while RUN is held: the broker must arbitrate."""

    def __init__(self):
        self.runs = []
        self.commands = []
        self.run = lambda req: 0

    def call(self, header_line, body_path=None, **_):
        header = json.loads(header_line)
        self.commands.append(header['cmd'])
        if header['cmd'] == 'STATUS':
            result = dict(ok=True, admissible=True, busy=False, deps=[LOCK], host_mode='standalone')
        elif header['cmd'] == 'RUN':
            req = header['req']
            self.runs.append(req)
            result = dict(req, rc=self.run(req))
        else:
            raise AssertionError('unexpected command')
        return (broker.encode(result) + '\n').encode('ascii')


@contextmanager
def fakes(root):
    hosts = {A: Endpoint(), B: Endpoint()}
    with patch.object(broker, 'SshIngressTransport', side_effect=lambda cfg: hosts[cfg.remote_host]), \
            patch.object(broker, 'locate_repo_for_snapshot', return_value=root), \
            patch.object(broker, 'build_minimal_packfile', return_value=(88, 'c' * 64)), \
            patch.object(broker, '_host_pressured', return_value=False) as pressure:
        yield hosts, pressure


def server(root, hosts=(A,), wait=1.5, pressure_wait=None):
    cfg = broker.BrokerConfig(
        dispatch_lock_path=root / 'maintenance.lock', deps_build_lock_path=root / 'deps.lock',
        disabled_flag=root / 'off', release_queue_db=root / 'queue', skip_commercial_queue_check=True,
        remote_host=hosts[0], extra_remotes=hosts[1:], queue_sec=wait,
        pressure_queue_sec=wait if pressure_wait is None else pressure_wait)
    return broker.BrokerServer(cfg)


def child_hold(root):
    def hold(_):
        print('running', flush=True)
        if sys.stdin.readline() != 'release\n':
            raise RuntimeError('parent disconnected')
        return 0

    with fakes(root) as (hosts, _):
        hosts[A].run = hold
        result = server(root).dispatch_request(request(1))
        return 0 if result == dict(request(1), rc=0) else 1


class BudgetTests(unittest.TestCase):
    def test_operator_limits_and_pressure_are_not_request_options(self):
        with patch.dict(os.environ, {'OC_POOL_BROKER_ENV': '/nonexistent',
                                     'OC_POOL_QUEUE_SEC': '3', 'OC_POOL_PRESSURE_QUEUE_SEC': '45'},
                        clear=True):
            cfg = broker.config_from_env()
            self.assertEqual((cfg.queue_sec, cfg.pressure_queue_sec), (3, 45))
            for bad in ['2', '91', '-1', '1.5', ' 45', 'nan']:
                os.environ['OC_POOL_PRESSURE_QUEUE_SEC'] = bad
                with self.assertRaises(ValueError):
                    broker.config_from_env()
        with self.assertRaises(ValueError):
            broker.validate_request(dict(request(1), queue_sec=300))

    def test_local_signals_change_wait_not_admission(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            (proc / 'pressure').mkdir()
            self.assertTrue(broker._host_pressured(proc))
            for available, swap_free, mem, io, expected in (
                (6144, 16, 0.99, 2.99, False), (6143, 99, 0, 0, True),
                (9000, 15, 0, 0, True), (9000, 99, 1, 0, True), (9000, 99, 0, 3, True)
            ):
                (proc / 'meminfo').write_text(
                    f'MemAvailable: {available * 1024} kB\nSwapTotal: 100 kB\nSwapFree: {swap_free} kB\n')
                for kind, value in [('memory', mem), ('io', io)]:
                    (proc / 'pressure' / kind).write_text(
                        f'some avg10=10.00 avg60=2.00\nfull avg10={value:.2f} avg60=0.00\n')
                self.assertEqual(broker._host_pressured(proc), expected)


class SlotTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.log = stack.enter_context(redirect_stderr(io.StringIO()))
        self.hosts, self.pressure = stack.enter_context(fakes(self.root))
        self.workers = stack.enter_context(ThreadPoolExecutor(max_workers=3))
        self.entered, self.release = threading.Event(), threading.Event()
        stack.callback(self.release.set)

    def hold_first(self, instance):
        def run(req):
            if req == request(1):
                self.entered.set()
                if not self.release.wait(8):
                    raise RuntimeError('test never released RUN')
            return 0

        for endpoint in self.hosts.values():
            endpoint.run = run
        first = self.workers.submit(instance.dispatch_request, request(1))
        self.assertTrue(self.entered.wait(3))
        return first

    def pending(self, instance, index=2, conn=None):
        started = threading.Event()

        def attempt():
            started.set()
            return instance.dispatch_request(request(index), conn)

        waiter = self.workers.submit(attempt)
        self.assertTrue(started.wait(2))
        # Neither a duplicate RUN nor an instant local fallback is allowed.
        with self.assertRaises(TimeoutError):
            waiter.result(timeout=0.06)
        self.assertEqual(self.hosts[A].runs, [request(1)])
        return waiter

    def test_two_nodes_can_run_together_in_one_broker(self):
        instance = server(self.root, (A, B))
        first = self.hold_first(instance)
        other = self.workers.submit(instance.dispatch_request, request(2))
        self.assertEqual(other.result(timeout=3), dict(request(2), rc=0))
        self.assertFalse(first.done())
        self.assertCountEqual([e.runs for e in self.hosts.values()], [[request(1)], [request(2)]])
        self.release.set()
        self.assertEqual(first.result(timeout=3), dict(request(1), rc=0))

    def test_reported_busy_can_recover_before_upload_not_after_run(self):
        endpoint = self.hosts[A]
        original = endpoint.call
        replies = []

        def once(header_line, **kw):
            if json.loads(header_line)['cmd'] == 'STATUS':
                replies.append(1)
                if len(replies) == 1:
                    return b'{"ok":true,"busy":true,"admissible":false,"host_mode":"standalone"}\n'
            return original(header_line, **kw)

        endpoint.call = once
        result = server(self.root, wait=0.75).dispatch_request(request(1))
        self.assertEqual(result, dict(request(1), rc=0))
        self.assertEqual(len(replies), 2)
        self.assertEqual(endpoint.runs, [request(1)])
        self.assertIn('acquired=1', self.log.getvalue())

    def test_local_pack_guard_released_before_remote_run(self):
        instance = server(self.root, wait=0.2)
        with instance.cfg.dispatch_lock_path.with_suffix('.pack').open('w') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertIsNone(instance.dispatch_request(request(1)))
            self.assertFalse(self.hosts[A].runs)
            self.assertIn('reason=pack_busy', self.log.getvalue())
        first = self.hold_first(instance)
        with instance.cfg.dispatch_lock_path.with_suffix('.pack').open('r+') as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.release.set()
        self.assertEqual(first.result(timeout=2), dict(request(1), rc=0))

    def test_shared_slot_waits_and_releases_across_instances(self):
        first = self.hold_first(server(self.root))
        waiter = self.pending(server(self.root))
        self.release.set()
        self.assertEqual(first.result(timeout=3), dict(request(1), rc=0))
        self.assertEqual(waiter.result(timeout=3), dict(request(2), rc=0))
        self.assertEqual(self.hosts[A].runs, [request(1), request(2)])

    def test_fifo_waiters_do_not_reprobe_the_occupied_endpoint(self):
        instance = server(self.root)
        first = self.hold_first(instance)
        second = self.pending(instance)
        third = self.pending(instance, index=3)
        self.assertEqual(self.hosts[A].commands, ['STATUS', 'RUN'])
        self.release.set()
        for i, result in enumerate((first, second, third), 1):
            self.assertEqual(result.result(timeout=3), dict(request(i), rc=0))
        self.assertEqual(self.hosts[A].runs, [request(i) for i in (1, 2, 3)])

    def test_cancelled_head_yields_to_half_closed_response_reader(self):
        instance = server(self.root, wait=4)
        first = self.hold_first(instance)
        gone, dead = socket.socketpair()
        reader, live = socket.socketpair()
        with gone, dead, reader, live:
            cancelled = self.pending(instance, conn=dead)
            reader.shutdown(socket.SHUT_WR)  # the actual relay still reads its response
            queued = self.pending(instance, index=3, conn=live)
            gone.close()
            self.assertIsNone(cancelled.result(timeout=2))
            self.assertIn('reason=cancelled', self.log.getvalue())
            self.assertFalse(queued.done())
            self.release.set()
            self.assertEqual(first.result(timeout=3), dict(request(1), rc=0))
            self.assertEqual(queued.result(timeout=3), dict(request(3), rc=0))
            self.assertEqual(self.hosts[A].runs, [request(1), request(3)])

    def test_pressure_extends_only_the_busy_wait(self):
        first = self.hold_first(server(self.root))
        self.pressure.return_value = True
        waiter = self.pending(server(self.root, wait=0.01, pressure_wait=1.5))
        self.release.set()
        self.assertEqual(first.result(timeout=3), dict(request(1), rc=0))
        self.assertEqual(waiter.result(timeout=3), dict(request(2), rc=0))

    def test_disable_during_wait_prevents_dispatch(self):
        first = self.hold_first(server(self.root))
        waiter = self.pending(server(self.root))
        (self.root / 'off').touch()
        self.release.set()
        first.result(timeout=3)
        self.assertIsNone(waiter.result(timeout=3))
        self.assertIn('reason=disabled', self.log.getvalue())
        self.assertEqual(self.hosts[A].runs, [request(1)])

    def test_wait_budget_expires_without_late_dispatch(self):
        first = self.hold_first(server(self.root))
        started = time.monotonic()
        timed = self.workers.submit(
            server(self.root, wait=0.25, pressure_wait=5).dispatch_request, request(2))
        self.assertIsNone(timed.result(timeout=3))
        self.assertGreaterEqual(time.monotonic() - started, 0.20)
        self.assertFalse(first.done())
        self.release.set()
        self.assertEqual(first.result(timeout=3), dict(request(1), rc=0))
        self.assertEqual(self.hosts[A].runs, [request(1)])

    def test_maintenance_lock_excludes_dispatch_both_directions(self):
        instance = server(self.root)
        path = self.root / 'maintenance.lock'
        path.touch(mode=0o600)
        with path.open('r+') as admin:
            fcntl.flock(admin, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertIsNone(instance.dispatch_request(request(2)))
            self.assertFalse(self.hosts[A].commands)
            fcntl.flock(admin, fcntl.LOCK_UN)
            first = self.hold_first(instance)
            with self.assertRaises(BlockingIOError):
                fcntl.flock(admin, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.release.set()
            self.assertEqual(first.result(timeout=3), dict(request(1), rc=0))
            fcntl.flock(admin, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_different_process_and_reordered_hosts_use_endpoint_identity(self):
        with subprocess.Popen([sys.executable, '-I', '-B', __file__, '--hold', str(self.root)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              text=True) as child:
            try:
                self.assertTrue(select.select([child.stdout], [], [], 5)[0])
                self.assertEqual(child.stdout.readline(), 'running\n')
                other = server(self.root, (B, A), wait=0.25)
                self.assertEqual(other.dispatch_request(request(2)), dict(request(2), rc=0))
                self.assertEqual(self.hosts[B].runs, [request(2)])
                self.assertIsNone(server(self.root, wait=0.25).dispatch_request(request(3)))
                self.assertFalse(self.hosts[A].runs)
                _, err = child.communicate('release\n', timeout=5)
                self.assertEqual(child.returncode, 0, err)
            finally:
                if child.poll() is None:
                    child.kill()

    def test_failed_run_releases_slot_but_never_replays(self):
        def disconnected(_):
            raise TimeoutError('private transport detail')

        for endpoint in self.hosts.values():
            endpoint.run = disconnected
        self.assertIsNone(server(self.root, (A, B)).dispatch_request(request(1)))
        self.assertEqual(sum(len(e.runs) for e in self.hosts.values()), 1)
        for host, endpoint in self.hosts.items():
            endpoint.run = lambda _: 75
            result = server(self.root, (host,)).dispatch_request(request(2))
            self.assertEqual(result, dict(request(2), rc=75))
        self.assertEqual(sum(len(e.runs) for e in self.hosts.values()), 3)
        self.assertNotIn('private transport detail', self.log.getvalue())


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--hold':
        sys.exit(child_hold(Path(sys.argv[2])))
    unittest.main()
