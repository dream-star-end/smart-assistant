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
import sqlite3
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


def fields(line):
    return dict(token.split('=', 1) for token in line.split() if '=' in token)


class GateTests(unittest.TestCase):
    """Real forced command -> host-direct client -> Unix socket -> broker.
    Only the snapshot, endpoint, local npm and journal sinks are fixtures.
    """
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.log = stack.enter_context(redirect_stderr(io.StringIO()))
        hosts, _ = stack.enter_context(fakes(root))
        self.node = hosts[A]
        self.server = server(root, wait=0.15)
        cfg = self.server.cfg
        cfg.guest_sock = root / 'pool.sock'
        cfg.allowed_uid = os.getuid()
        workers = stack.enter_context(ThreadPoolExecutor(max_workers=1))
        task = workers.submit(self.server.serve_forever)
        stack.callback(task.result, timeout=3)
        stack.callback(self.server.stop)
        # bind() alone does not guarantee that listen() has completed.
        for _ in range(100):
            try:
                with socket.socket(socket.AF_UNIX) as probe:
                    probe.connect(str(cfg.guest_sock))
                break
            except (FileNotFoundError, ConnectionRefusedError):
                time.sleep(0.01)
        else:
            self.fail('private broker did not listen')
        src = Path(__file__).resolve().parents[1]
        self.wt = root / 'wt-offline'
        lib = self.wt / 'scripts/lib'
        lib.mkdir(parents=True)
        (self.wt / '.git').touch()
        for name in ['v5_pool_broker.py', 'v5_pool_health.py']:
            (lib / name).write_bytes((src / 'lib' / name).read_bytes())
        (lib / 'v5_pool_peer.py').write_text(
            "PROFILES = {'web-ts': ['npm'], 'root-ts': ['tsc']}\n"
            f"if __name__ == '__main__': print({broker.encode(request(1)['snapshot'])!r})\n")
        (lib.parent / 'v5-build-pool.py').write_text((src / 'v5-build-pool.py').read_text()
                                                     .replace('BROKER_UID = 0', 'BROKER_UID = os.getuid()'))
        (root / 'gate').write_text((src / 'host/oc-host-cmd-gate.sh').read_text()
                                   .replace('[[ -S /dev/log ]]', 'true'))
        (root / 'logger').write_text(f'#!/bin/sh\necho "$*" >> {root}/journal\n')
        (root / 'npm').write_text(f'#!/bin/sh\necho "$*" >> {root}/local\nexit 19\n')
        for name in ['logger', 'npm']:
            (root / name).chmod(0o700)
        (root / 'meminfo').write_text('MemAvailable: 8192000 kB\n')
        (root / 'deploy').touch()
        with sqlite3.connect(root / 'lease') as db:
            db.executescript('CREATE TABLE train(resource,status); CREATE TABLE lease(resource,status);')
        db.close()
        self.env = dict(PATH=f'{root}:' + os.environ['PATH'], HOME=str(root),
                        OC_HOST_GATE_SLOTS_DIR=str(root / 'slots'), OC_HOST_SYSTEMD_RUN_BIN='none',
                        OC_HOST_LEASE_DB_PATH=str(root / 'lease'), OC_HOST_DEPLOY_LOCK_PATH=str(root / 'deploy'),
                        OC_HOST_MEMINFO_FILE=str(root / 'meminfo'), OC_HOST_WAIT_TIMEOUT_SEC='1',
                        OC_HOST_POOL_SOCK=str(cfg.guest_sock), OC_HOST_POOL_WORKTREES_DIR=str(root),
                        OC_V5_POOL_FLIGHT_DIR=str(root / 'flight'), OC_V5_POOL_OP_KEY='f'*32,
                        SSH_ORIGINAL_COMMAND=f'cd {self.wt} && npm run typecheck --workspace packages/web-react')

    def invoke(self, rc):
        proc = subprocess.run(['bash', str(self.root / 'gate')], env=self.env, capture_output=True,
                              text=True, timeout=8)
        self.assertEqual(proc.returncode, rc, proc.stderr)
        rows = [fields(line) for line in (self.root / 'journal').read_text().splitlines()]
        self.assertEqual(rows[0]['action'], 'submit')
        self.assertEqual(sum(r.get('terminal') == '1' for r in rows), 1)
        self.assertEqual(rows[-1]['rc'], str(rc))
        key = rows[0]['op_key']
        self.assertRegex(key, '^[a-f0-9]{32}$')
        self.assertNotEqual(key, 'f'*32)
        self.assertEqual({r['op_key'] for r in rows}, {key})
        events = [fields(line) for line in self.log.getvalue().splitlines()
                  if line.startswith('pool_op_v1 ')]
        self.assertTrue(events)
        self.assertEqual({e['op_key'] for e in events}, {key})
        attempts = [r['attempt_key'] for r in rows if r['action'] == 'pool_send']
        for action in ('submit', 'exit'):
            self.assertCountEqual(attempts, [e['attempt_key'] for e in events if e['action'] == action])
        return rows, events

    def test_gate_verified_75_and_unconfirmed_run_never_replayed(self):
        for code in (75, 124, 2, None):
            self.log.seek(0)
            self.log.truncate()
            (self.root / 'journal').write_text('')

            def run(req):
                self.assertEqual(set(req), {'v', 'nonce', 'profile', 'snapshot'})
                if code is None:
                    raise TimeoutError('private failure')
                return code

            self.node.run = run
            before = len(self.node.runs)
            rows, events = self.invoke(code or 75)
            self.assertEqual(len(self.node.runs), before + 1)
            self.assertFalse((self.root / 'local').exists())
            self.assertNotIn('admit', [r['action'] for r in rows])
            self.assertEqual([e['action'] for e in events], ['submit', 'queued', 'start', 'exit'])
            self.assertEqual(events[-1]['outcome'], 'guest' if code else 'unknown')
            self.assertEqual(events[-1]['timed_out'], str(int(code is None)))
            self.assertNotIn(self.node.runs[-1]['nonce'], self.log.getvalue())
            self.assertNotIn('private failure', self.log.getvalue())
            route, = [fields(line) for line in self.log.getvalue().splitlines()
                      if line.startswith('pool_route_v1 ')]
            self.assertEqual(route['op_key'], rows[0]['op_key'])
            self.assertEqual(route['attempt_key'], events[0]['attempt_key'])

    def test_gate_queue_timeout_before_run_falls_back_once_and_preserves_local_rc(self):
        with broker._try_lock(self.server._node_paths[0]):
            rows, events = self.invoke(19)
        self.assertFalse(self.node.runs)
        waited, = [fields(line) for line in self.log.getvalue().splitlines()
                   if line.startswith('pool_wait_v1 ')]
        self.assertEqual(waited['attempt_key'], events[0]['attempt_key'])
        self.assertEqual(waited['op_key'], rows[0]['op_key'])
        self.assertEqual((self.root / 'local').read_text().splitlines(),
                         ['run typecheck --workspace packages/web-react'])
        self.assertEqual(events[-1]['reason'], 'queue_timeout')
        self.assertEqual(events[-1]['timed_out'], '1')
        self.assertEqual(events[-1]['outcome'], 'not_started')
        admitted, = [r for r in rows if r['action'] == 'admit']
        self.assertEqual(admitted['wait_sec'], '0')
        self.assertEqual(admitted['slot'], 'heavy-1/3')
        self.assertEqual(admitted['joint'], '3/5')
        self.assertGreaterEqual(int(admitted['pre_offload_ms']), 140)
        self.assertGreaterEqual(int(admitted['e2e_wait_ms']), int(admitted['pre_offload_ms']))

    def test_parallel_typecheck_has_two_attempts_and_no_replay_on_partial_failure(self):
        self.env['SSH_ORIGINAL_COMMAND'] = f'cd {self.wt} && npm run typecheck'
        self.node.run = lambda req: 75 if req['profile'] == 'web-ts' else 0
        rows, events = self.invoke(75)
        self.assertEqual(len({e['attempt_key'] for e in events}), 2)
        self.assertCountEqual([r['profile'] for r in self.node.runs], ['root-ts', 'web-ts'])
        self.assertFalse((self.root / 'local').exists())

    def test_partial_refusal_retries_only_missing_profile_then_runs_just_that_half(self):
        self.env['SSH_ORIGINAL_COMMAND'] = f'cd {self.wt} && npm run typecheck'
        reserve = self.server._reserve

        def deny_web(pin, event, conn, held):
            if event.profile == 'web-ts':
                event.code = 'admission.disabled'
                return None, False
            return reserve(pin, event, conn, held)

        with patch.object(self.server, '_reserve', side_effect=deny_web):
            rows, events = self.invoke(19)
        self.assertEqual([req['profile'] for req in self.node.runs], ['root-ts'])
        self.assertEqual(len({e['attempt_key'] for e in events}), 3)
        self.assertEqual((self.root / 'local').read_text().splitlines(),
                         ['run typecheck --workspace packages/web-react'])
        self.assertIn('pool_offload_fallback', [row['action'] for row in rows])

    def test_unbound_negative_receipt_never_grants_a_local_replay(self):
        def mismatched(conn):
            with conn:
                envelope = json.loads(conn.makefile('rb').readline(2049))
                reply = dict(op_key=envelope['op_key'], attempt_key='0'*32,
                             outcome='not_started', timed_out=False, start_ms=0, result=None)
                conn.sendall((broker.encode(reply) + '\n').encode())

        with patch.object(self.server, 'handle_connection', side_effect=mismatched):
            proc = subprocess.run(['bash', str(self.root / 'gate')], env=self.env, capture_output=True,
                                  text=True, timeout=8)
        self.assertEqual(proc.returncode, 75, proc.stderr)
        self.assertFalse((self.root / 'local').exists())
        self.assertIn('outcome=unknown', (self.root / 'journal').read_text())

    def test_guest_success_does_not_charge_run_time_as_wait(self):
        self.node.run = lambda req: time.sleep(0.15) or 0
        rows, events = self.invoke(0)
        self.assertEqual(len(self.node.runs), 1)
        self.assertFalse((self.root / 'local').exists())
        started, = [e for e in events if e['action'] == 'start']
        wait = int(rows[-1]['e2e_wait_ms'])
        self.assertEqual(wait, int(started['start_ms']) - int(rows[0]['submit_ms']))
        self.assertGreaterEqual(int(rows[-1]['pre_offload_ms']) - wait, 100)

    def test_bad_envelope_is_not_logged_or_sent_to_a_node(self):
        with socket.socket(socket.AF_UNIX) as conn:
            conn.settimeout(2)
            conn.connect(str(self.server.cfg.guest_sock))
            conn.sendall((broker.encode(dict(op_key='private', attempt_key='2'*32, req=request(1))) + '\n').encode())
            self.assertEqual(conn.recv(2049), broker.UNAVAILABLE)
        self.assertFalse(self.node.commands)
        self.assertNotIn('private', self.log.getvalue())

    def test_cancel_in_pool_queue_closes_reader_and_never_launches(self):
        self.server.cfg.queue_sec = 3
        with broker._try_lock(self.server._node_paths[0]), subprocess.Popen(
                ['bash', str(self.root / 'gate')], env=self.env, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE) as proc:
            for _ in range(150):
                if self.server._waiting or proc.poll() is not None:
                    break
                time.sleep(0.01)
            self.assertTrue(self.server._waiting)
            proc.terminate()
            proc.communicate(timeout=2)
            self.assertEqual(proc.returncode, 143)
            for _ in range(100):
                if 'reason=cancelled' in self.log.getvalue():
                    break
                time.sleep(0.01)
            self.assertIn('reason=cancelled', self.log.getvalue())
        rows = [fields(line) for line in (self.root / 'journal').read_text().splitlines()]
        self.assertEqual(rows[-1]['action'], 'cancel')
        self.assertIn('op_key=' + rows[-1]['op_key'], self.log.getvalue())
        self.assertIn('outcome=cancelled', self.log.getvalue())
        self.assertGreater(int(rows[-1]['pre_offload_ms']), 0)
        self.assertEqual(rows[-1]['terminal'], '1')
        self.assertFalse(self.node.runs or (self.root / 'local').exists())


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
