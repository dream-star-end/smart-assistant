"""Offline runtime integration checks for OCV5-1470.

Exercises v5_pool_permit, v5_pool_vm_once, v5_pool_ingress, and v5_pool_broker
end-to-end using real Unix sockets, real git repositories, real SQLite release
queue DBs, and real /proc/locks parsing -- never touches commercial hosts or KVM.
"""
from concurrent.futures import Future, ThreadPoolExecutor
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


guard = _load('v5_pool_guard', 'v5_pool_guard.py')
permit_mod = _load('v5_pool_permit', 'v5_pool_permit.py')
vm_once = _load('v5_pool_vm_once', 'v5_pool_vm_once.py')
ingress_mod = _load('v5_pool_ingress', 'v5_pool_ingress.py')
broker_mod = _load('v5_pool_broker', 'v5_pool_broker.py')

JOB_A = 'a' * 32
JOB_B = 'b' * 32
LOCK_1 = '1' * 64
LOCK_2 = '2' * 64
LOCK_3 = '3' * 64
LOCK_4 = '4' * 64


def _start_listener(test, module, server, path):
    """Wait for the real fixture listener, not the pathname created by bind()."""
    ready = Future()

    class Listener(socket.socket):
        def listen(self, backlog):
            super().listen(backlog)
            if self.getsockname() == str(path):
                ready.set_result(self)

    def serve():
        try:
            server.serve_forever()
        except BaseException as exc:
            if ready.done():
                raise
            ready.set_exception(exc)

    # Scope observation to this fixture module. Never patch client connects
    # or consume a worker with a synthetic readiness request.
    sockets = SimpleNamespace(**vars(socket))
    sockets.socket = Listener
    thread = threading.Thread(target=serve, daemon=True)
    with patch.object(module, 'socket', sockets):
        thread.start()
        test.addCleanup(lambda: (server.stop(), thread.join(timeout=3)))
        listener = ready.result(timeout=2.5)
        test.assertTrue(listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN))


def _make_proc(root, mem_kb=24 * 1024 * 1024, cpu_psi='0.50', mem_psi='0.10', io_psi='0.20', locks=''):
    proc = root / 'proc'
    (proc / 'sys/kernel/random').mkdir(parents=True, exist_ok=True)
    (proc / 'pressure').mkdir(parents=True, exist_ok=True)
    (proc / 'sys/kernel/random/boot_id').write_text('boot-test-1470\n', encoding='ascii')
    (proc / 'meminfo').write_text(f'MemTotal:       32000000 kB\nMemAvailable:   {mem_kb} kB\n', encoding='ascii')
    (proc / 'pressure/cpu').write_text(f'some avg10={cpu_psi} avg60=0.00 avg300=0.00 total=0\n', encoding='ascii')
    (proc / 'pressure/memory').write_text(f'some avg10={mem_psi} avg60=0.00 avg300=0.00 total=0\n', encoding='ascii')
    (proc / 'pressure/io').write_text(f'some avg10={io_psi} avg60=0.00 avg300=0.00 total=0\n', encoding='ascii')
    (proc / 'locks').write_text(locks, encoding='ascii')
    return proc


def _make_release_queue_db(path, statuses=()):
    conn = sqlite3.connect(str(path))
    try:
        conn.execute(
            'CREATE TABLE release_queue_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL)'
        )
        for idx, st in enumerate(statuses):
            conn.execute('INSERT INTO release_queue_jobs VALUES (?, ?)', (f'rq-{idx}', st))
        conn.commit()
    finally:
        conn.close()


def _fake_sqfs(tag):
    return b'hsqs' + tag.encode('ascii') + (b'\x00' * 128)


class PermitDaemonTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.proc = _make_proc(self.root)
        self.mut = self.root / 'production-mutation.lock'
        self.mut.write_text('', encoding='ascii')
        self.mon = self.root / 'monitor-state.json'
        self.mon.write_text(json.dumps({'checks': {'svc_v5': {'status': 'ok'}, 'http_v5': {'status': 'ok'}}}),
                            encoding='utf-8')
        self.rq = self.root / 'development-release-queue.db'
        _make_release_queue_db(self.rq, statuses=('completed',))
        self.disk = self.root / 'pool-disk'
        self.disk.mkdir()
        self.disabled = self.root / 'oc-v5-pool.disabled'
        self.marker = self.root / 'planned-maintenance.json'
        self.run_dir = self.root / 'run'
        self.run_dir.mkdir()

    def _cfg(self, deploy_probe=None, http_probe=None):
        return permit_mod.PermitConfig(
            proc=self.proc,
            disk=self.disk,
            disk_paths=(self.disk,),
            mutation_lock=self.mut,
            monitor_state=self.mon,
            release_queue_db=self.rq,
            require_release_queue_db=True,
            disabled_flag=self.disabled,
            deploy_markers=(self.marker,),
            permit_path=self.run_dir / 'permit.json',
            ctl_sock=self.run_dir / 'permit-ctl.sock',
            allowed_uid=os.getuid(),
            deploy_state_probe=deploy_probe or (lambda _cfg: (True, 'A', 'ok')),
            http_probe=http_probe or (lambda _u, _t, _m, _v: (True, True, 'ok')),
            tick_sec=0.1,
        )

    def _run_probes_isolated(self, cfg, starting=True, now_wall=None):
        with patch.object(permit_mod, 'probe_isolated', return_value=(True, 'ok')), \
                patch.object(permit_mod, 'trusted_file', side_effect=lambda p, required_uid=0: p.lstat()), \
                patch.object(permit_mod.os, 'statvfs', return_value=SimpleNamespace(f_blocks=100, f_bfree=50, f_bavail=50)):
            return permit_mod.run_probes(cfg, starting=starting, now_wall=now_wall)

    def test_probes_green_and_fail_closed_matrix(self):
        cfg = self._cfg()
        green = self._run_probes_isolated(cfg, starting=True)
        self.assertTrue(green.admissible, green.reasons)
        doc = permit_mod.build_permit_doc(green, job=JOB_A)
        # Must pass original v5_pool_guard.permission() unchanged.
        self.assertEqual(guard.permission(doc, 'boot-test-1470', doc['sample_ms'] + 500), JOB_A)

        # 1. Kill switch
        self.disabled.touch()
        self.assertFalse(self._run_probes_isolated(cfg).enabled)
        self.assertFalse(self._run_probes_isolated(cfg).admissible)
        self.disabled.unlink()

        # 2. Deploy state not stable / candidate_slot present
        cfg_deploy = self._cfg(deploy_probe=lambda _c: (False, 'A', 'deploy phase=canary candidate=B'))
        res = self._run_probes_isolated(cfg_deploy)
        self.assertTrue(res.deploy_pending)
        self.assertFalse(res.admissible)

        # 3. Active slot latency > 1000ms
        cfg_slow = self._cfg(http_probe=lambda _u, _t, _m, _v: (True, False, 'latency 1200ms>1000ms'))
        res = self._run_probes_isolated(cfg_slow)
        self.assertFalse(res.latency_ok)
        self.assertFalse(res.admissible)

        # 4. Egress / slot unhealthy
        cfg_bad_http = self._cfg(http_probe=lambda _u, _t, _m, _v: (False, False, 'http status=503'))
        self.assertFalse(self._run_probes_isolated(cfg_bad_http).healthy)

        # 5. Monitor state bad / planned / stale (>300s) vs non-host info warning allowlist
        self.mon.write_text(json.dumps({'checks': {'svc_v5': {'status': 'bad'}}}), encoding='utf-8')
        self.assertFalse(self._run_probes_isolated(cfg).healthy)
        self.mon.write_text(json.dumps({
            'checks': {
                'svc_v5': {'status': 'ok'},
                'ci_base_red': {'status': 'bad'},
                'gate_waivers': {'status': 'bad'},
                'friction_pipeline': {'status': 'bad'},
            },
        }), encoding='utf-8')
        self.assertTrue(self._run_probes_isolated(cfg).healthy)
        # Only non-host checks without any ok host check must fail closed
        self.mon.write_text(json.dumps({'checks': {'ci_base_red': {'status': 'bad'}}}), encoding='utf-8')
        self.assertFalse(self._run_probes_isolated(cfg).healthy)
        self.mon.write_text(json.dumps({'checks': {'svc_v5': {'status': 'planned'}}}), encoding='utf-8')
        self.assertTrue(self._run_probes_isolated(cfg).deploy_pending)
        self.mon.write_text(json.dumps({'checks': {'svc_v5': {'status': 'ok'}}}), encoding='utf-8')
        stale_now = self.mon.stat().st_mtime + 305
        self.assertFalse(self._run_probes_isolated(cfg, now_wall=stale_now).healthy)

        # 6. /proc/locks shows production-mutation.lock held (never flock!)
        # Active shared READ lock (2-min v5-monitor probe) is allowed; WRITE or queued waiter ('->') denies.
        st = self.mut.lstat()
        dev_str = f'{os.major(st.st_dev):02x}:{os.minor(st.st_dev):02x}:{st.st_ino}'
        (self.proc / 'locks').write_text(f'1: FLOCK ADVISORY READ 998 {dev_str} 0 EOF\n', encoding='ascii')
        self.assertFalse(self._run_probes_isolated(cfg).deploy_pending)
        for lock_line in (
            f'1: FLOCK ADVISORY WRITE 999 {dev_str} 0 EOF\n',
            f'1: -> FLOCK ADVISORY WRITE 999 {dev_str} 0 EOF\n',
            f'1: -> FLOCK ADVISORY READ 999 {dev_str} 0 EOF\n',
        ):
            (self.proc / 'locks').write_text(lock_line, encoding='ascii')
            self.assertTrue(self._run_probes_isolated(cfg).deploy_pending)
        (self.proc / 'locks').write_text('', encoding='ascii')

        # 7. Release queue has active or queued item
        _make_release_queue_db(self.root / 'rq-active.db', statuses=('active',))
        cfg_rq = self._cfg()
        cfg_rq.release_queue_db = self.root / 'rq-active.db'
        self.assertTrue(self._run_probes_isolated(cfg_rq).deploy_pending)

        # 8. Deploy marker present
        self.marker.write_text('{}', encoding='ascii')
        self.assertTrue(self._run_probes_isolated(cfg).deploy_pending)
        self.marker.unlink()

        # 9. Memory headroom: 15 GiB fails starting (>=20 GiB) but passes running (>=12 GiB)
        (self.proc / 'meminfo').write_text('MemAvailable:   15728640 kB\n', encoding='ascii')
        self.assertFalse(self._run_probes_isolated(cfg, starting=True).healthy)
        self.assertTrue(self._run_probes_isolated(cfg, starting=False).healthy)
        (self.proc / 'meminfo').write_text('MemAvailable:   24000000 kB\n', encoding='ascii')

        # 10. PSI exceeded
        (self.proc / 'pressure/io').write_text('some avg10=3.50 avg60=0.00\n', encoding='ascii')
        self.assertFalse(self._run_probes_isolated(cfg).healthy)
        (self.proc / 'pressure/io').write_text('some avg10=0.20 avg60=0.00\n', encoding='ascii')

        # 11. Disk >= 85%
        with patch.object(permit_mod, 'probe_isolated', return_value=(True, 'ok')), \
                patch.object(permit_mod, 'trusted_file', side_effect=lambda p, required_uid=0: p.lstat()), \
                patch.object(permit_mod.os, 'statvfs', return_value=SimpleNamespace(f_blocks=100, f_bfree=15, f_bavail=15)):
            self.assertFalse(permit_mod.run_probes(cfg).healthy)

    def test_ctl_socket_acquire_revoke_and_release(self):
        cfg = self._cfg()
        healthy_flag = {'ok': True}

        def dynamic_probe(_cfg, starting=True):
            return permit_mod.ProbeResult(
                boot='boot-test-1470',
                sample_ms=permit_mod.boottime_ms(),
                healthy=healthy_flag['ok'],
                latency_ok=True,
                isolated=True,
                deploy_pending=False,
                enabled=True,
                reasons=[] if healthy_flag['ok'] else ['injected fault'],
            )

        daemon = permit_mod.PermitDaemon(cfg, probe_fn=dynamic_probe)
        _start_listener(self, permit_mod, daemon, cfg.ctl_sock)

        def ctl(payload):
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.settimeout(2)
                s.connect(str(cfg.ctl_sock))
                s.sendall((permit_mod.encode(payload) + '\n').encode('ascii'))
                s.shutdown(socket.SHUT_WR)
                return json.loads(s.makefile('rb').readline(4096).decode('ascii'))

        st = ctl({'op': 'status'})
        self.assertEqual(st['host_mode'], cfg.host_mode)
        self.assertTrue(st['ok'] and st['admissible'] and not st['busy'])

        # Acquire job A; second job B rejected while busy
        self.assertTrue(ctl({'op': 'acquire', 'job': JOB_A})['ok'])
        self.assertFalse(ctl({'op': 'acquire', 'job': JOB_B})['ok'])
        written = json.loads(cfg.permit_path.read_text(encoding='ascii'))
        self.assertEqual(guard.permission(written, 'boot-test-1470', written['sample_ms'] + 100), JOB_A)

        # Probe fails -> permit immediately revoked within <=1s tick
        healthy_flag['ok'] = False
        time.sleep(0.3)
        revoked = json.loads(cfg.permit_path.read_text(encoding='ascii'))
        self.assertEqual(revoked['job'], '')
        self.assertFalse(revoked['healthy'])
        with self.assertRaises(guard.Denied):
            guard.permission(revoked, 'boot-test-1470', revoked['sample_ms'] + 100)

        # Recover -> re-acquire -> explicit release clears job immediately
        healthy_flag['ok'] = True
        self.assertTrue(ctl({'op': 'acquire', 'job': JOB_B})['ok'])
        self.assertTrue(ctl({'op': 'release', 'job': JOB_B})['was_active'])
        released = json.loads(cfg.permit_path.read_text(encoding='ascii'))
        self.assertEqual(released['job'], '')

    def test_shared_pg_latency_requires_stable_window_before_new_admission(self):
        cfg = self._cfg()
        cfg.host_mode = 'site_db_shared'
        def sample(_cfg, starting=True):
            return permit_mod.ProbeResult('boot', 22, True, True, True, False, True)
        daemon = permit_mod.PermitDaemon(cfg, probe_fn=sample)
        self.assertTrue(daemon.handle_ctl({'op': 'acquire', 'job': JOB_A})['ok'])
        slow = sample(cfg)
        slow.latency_ok = False
        slow.reasons = ['site_db pg slow']
        with patch.object(permit_mod.time, 'monotonic', return_value=10), \
                patch.object(daemon, 'probe_fn', return_value=slow):
            self.assertFalse(daemon.tick()[0].admissible)
            self.assertIsNone(daemon.active_job)
        # A lucky next SELECT must not advertise the unstable host or admit a direct claim.
        with patch.object(permit_mod.time, 'monotonic', return_value=129):
            self.assertFalse(daemon.handle_ctl({'op': 'status'})['admissible'])
            self.assertFalse(daemon.handle_ctl({'op': 'acquire', 'job': JOB_B})['ok'])
        with patch.object(permit_mod.time, 'monotonic', return_value=131):
            self.assertTrue(daemon.handle_ctl({'op': 'status'})['admissible'])
            self.assertTrue(daemon.handle_ctl({'op': 'acquire', 'job': JOB_B})['ok'])

    def test_standalone_and_site_db_shared_modes(self):
        # Missing all commercial files/probes must still pass in standalone and site_db_shared
        missing = self.root / 'does-not-exist'
        proc16 = _make_proc(self.root / 'host16', mem_kb=9 * 1024 * 1024)

        def make_non_commercial(mode, pg_probe=None, agent_probe=None, backup_probe=None):
            return permit_mod.PermitConfig(
                host_mode=mode,
                proc=proc16,
                disk=self.disk,
                disk_paths=(self.disk,),
                mutation_lock=missing,
                monitor_state=missing,
                release_queue_db=missing,
                require_release_queue_db=True,
                disabled_flag=self.disabled,
                env_file=missing,
                deploy_markers=(missing,),
                permit_path=self.run_dir / 'permit-shared.json',
                ctl_sock=self.run_dir / 'permit-shared-ctl.sock',
                allowed_uid=os.getuid(),
                deploy_state_probe=lambda _c: (_ for _ in ()).throw(AssertionError('commercial probe called')),
                http_probe=lambda *_a: (_ for _ in ()).throw(AssertionError('commercial http probe called')),
                site_db_pg_probe=pg_probe or (lambda _c: (True, True, 'ok')),
                site_db_agent_probe=agent_probe or (lambda _c: (True, 'ok')),
                site_db_backup_probe=backup_probe,
                tick_sec=0.1,
            )

        # Standalone passes on 16G host with 9 GiB available (default 7/2 GiB)
        cfg_sa = make_non_commercial('standalone')
        self.assertEqual((cfg_sa.mem_admit_gib, cfg_sa.mem_run_gib), (7, 2))
        res_sa = self._run_probes_isolated(cfg_sa, starting=True)
        self.assertTrue(res_sa.admissible, res_sa.reasons)
        doc_sa = permit_mod.build_permit_doc(res_sa, job=JOB_A)
        self.assertEqual(guard.permission(doc_sa, 'boot-test-1470', doc_sa['sample_ms'] + 100), JOB_A)

        # 16G memory threshold: 5 GiB fails starting (>=7 GiB) but passes running (>=2 GiB); 1 GiB fails running
        (proc16 / 'meminfo').write_text(f'MemAvailable:   {5 * 1024 * 1024} kB\n', encoding='ascii')
        self.assertFalse(self._run_probes_isolated(cfg_sa, starting=True).healthy)
        self.assertTrue(self._run_probes_isolated(cfg_sa, starting=False).healthy)
        (proc16 / 'meminfo').write_text(f'MemAvailable:   {1 * 1024 * 1024} kB\n', encoding='ascii')
        self.assertFalse(self._run_probes_isolated(cfg_sa, starting=False).healthy)
        (proc16 / 'meminfo').write_text(f'MemAvailable:   {9 * 1024 * 1024} kB\n', encoding='ascii')

        # site_db_shared green path
        cfg_sd = make_non_commercial('site_db_shared')
        res_sd = self._run_probes_isolated(cfg_sd, starting=True)
        self.assertTrue(res_sd.admissible, res_sd.reasons)

        # PG latency over OC_POOL_PG_MAX_MS revokes permit via latency_ok=False
        cfg_slow_pg = make_non_commercial(
            'site_db_shared',
            pg_probe=lambda _c: (True, False, 'site_db pg slow: 210ms>150ms'),
        )
        res_slow = self._run_probes_isolated(cfg_slow_pg, starting=False)
        self.assertTrue(res_slow.healthy)
        self.assertFalse(res_slow.latency_ok)
        self.assertFalse(res_slow.admissible)

        # PG unhealthy or agent inactive fails closed
        cfg_dead_pg = make_non_commercial('site_db_shared', pg_probe=lambda _c: (False, False, 'site_db pg rc=2'))
        self.assertFalse(self._run_probes_isolated(cfg_dead_pg).healthy)
        cfg_dead_agent = make_non_commercial('site_db_shared', agent_probe=lambda _c: (False, 'site_db agent inactive'))
        self.assertFalse(self._run_probes_isolated(cfg_dead_agent).healthy)

        # Backup process present in /proc/<pid>/cmdline pauses new admission (starting=True)
        for cmdline in (b'/bin/bash\x00/usr/local/bin/oc-site-db-backup.sh\x00', b'/usr/bin/pg_dump\x00-Fc\x00site_1\x00'):
            pid_dir = proc16 / '424242'
            pid_dir.mkdir(exist_ok=True)
            (pid_dir / 'cmdline').write_bytes(cmdline)
            res_bk_start = self._run_probes_isolated(cfg_sd, starting=True)
            self.assertTrue(res_bk_start.deploy_pending)
            self.assertFalse(res_bk_start.admissible)
            # Already-running job is not aborted solely by backup start unless PG/PSI/mem degrades
            res_bk_run = self._run_probes_isolated(cfg_sd, starting=False)
            self.assertFalse(res_bk_run.deploy_pending)
            self.assertTrue(res_bk_run.admissible)
            (pid_dir / 'cmdline').unlink()
            pid_dir.rmdir()

        # config_from_env defaults and overrides
        with patch.dict(os.environ, {}, clear=True):
            c_def = permit_mod.config_from_env()
            self.assertEqual(c_def.host_mode, 'commercial')
            self.assertEqual((c_def.mem_admit_gib, c_def.mem_run_gib), (20, 12))
        with patch.dict(os.environ, {
            'OC_POOL_HOST_MODE': 'site_db_shared',
            'OC_POOL_PG_MAX_MS': '120',
            'OC_POOL_MEM_ADMIT_GIB': '6',
            'OC_POOL_MEM_RUN_GIB': '2',
        }, clear=True):
            c_sd = permit_mod.config_from_env()
            self.assertEqual(c_sd.host_mode, 'site_db_shared')
            self.assertEqual(c_sd.site_db_pg_max_ms, 120)
            self.assertEqual((c_sd.mem_admit_gib, c_sd.mem_run_gib), (6, 2))
        with patch.dict(os.environ, {'OC_POOL_HOST_MODE': 'bogus'}, clear=True), self.assertRaises(ValueError):
            permit_mod.config_from_env()
        with patch.dict(os.environ, {'OC_POOL_MEM_ADMIT_GIB': '2', 'OC_POOL_MEM_RUN_GIB': '4'}, clear=True), \
                self.assertRaises(ValueError):
            permit_mod.config_from_env()


class PgProbeTests(unittest.TestCase):
    def test_slow_reap_revokes_now_and_blocks_respawn_until_exit(self):
        probe = permit_mod.LocalPgProbe()
        old = Mock(stdin=io.BytesIO(), stdout=io.BytesIO())
        old.poll.return_value = None
        old.wait.side_effect = subprocess.TimeoutExpired('psql', 0.5)
        probe.client = old
        with tempfile.TemporaryDirectory() as tmp, patch.object(os, 'geteuid', return_value=0), \
                patch.object(permit_mod, 'probe_isolated', return_value=(True, 'ok')), \
                patch.object(permit_mod, 'probe_disks', return_value=(True, 'ok')), \
                patch.object(permit_mod.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=42, pw_gid=42)), \
                patch.object(subprocess, 'Popen') as spawn, \
                patch.object(permit_mod.select, 'select', return_value=([], [], [])):
            cfg = permit_mod.PermitConfig(
                host_mode='site_db_shared', proc=_make_proc(Path(tmp)),
                disabled_flag=Path(tmp, 'disabled'), permit_path=Path(tmp, 'permit.json'),
                site_db_pg_probe=probe, site_db_agent_probe=lambda _: (True, 'ok'),
                site_db_backup_probe=lambda _: (True, 'ok'))
            daemon = permit_mod.PermitDaemon(cfg)
            daemon.active_job = JOB_A
            daemon.job_deadline = time.monotonic() + 300
            result, doc = daemon.tick()
            self.assertFalse(result.admissible)
            self.assertIn('site_db pg slow', result.reasons)
            self.assertEqual(doc, json.loads(cfg.permit_path.read_bytes()))
            self.assertEqual(doc['job'], '')
            self.assertFalse(doc['latency_ok'])
            self.assertIsNone(daemon.active_job)
            self.assertIsNone(probe.client)
            self.assertTrue(old.stdin.closed and old.stdout.closed)
            old.kill.assert_called_once()
            for _ in range(3):
                self.assertFalse(daemon.handle_ctl({'op': 'acquire', 'job': JOB_B})['ok'])
            old.wait.assert_not_called()
            spawn.assert_not_called()
            # A later tick may start a fresh sample, never reuse the old answer.
            old.poll.return_value = -9
            spawn.side_effect = OSError('cannot launch')
            self.assertFalse(daemon.tick()[0].admissible)
            spawn.assert_called_once()

    def test_shutdown_reaps_or_retains_single_child_despite_wait_timeout(self):
        probe = permit_mod.LocalPgProbe()
        child = Mock()
        probe.client = child
        child.poll.return_value = None
        child.wait.side_effect = [subprocess.TimeoutExpired('psql', 0.5), -9]
        probe.close()
        self.assertIsNone(probe.client)
        child.wait.assert_called_once_with(timeout=0.5)
        probe.close()
        self.assertEqual(child.wait.call_count, 2)
        probe.close()
        self.assertEqual(child.wait.call_count, 2)

    def test_real_pipe_reconnects_each_tick_and_never_replays(self):
        cfg = permit_mod.PermitConfig(host_mode='site_db_shared', site_db_pg_max_ms=1500)
        self.assertIsNone(cfg.site_db_pg_probe)
        cfg.site_db_pg_probe = probe = permit_mod.LocalPgProbe()
        self.addCleanup(probe.close)
        popen = subprocess.Popen
        program = """import sys
for expected in [b'SELECT 1;', b'\\\\connect', b'SELECT 1;', b'\\\\connect', b'SELECT 1;']:
    assert sys.stdin.buffer.readline().rstrip() == expected
    if expected.startswith(b'SELECT'):
        print(1, flush=True)
assert sys.stdin.buffer.readline() == b'\\\\connect\\n'
print('bad', flush=True)
"""

        def spawn(cmd, **kwargs):
            self.assertIn('ON_ERROR_STOP=1', cmd)
            self.assertEqual(kwargs.pop('user'), 42)
            self.assertEqual(kwargs.pop('group'), 42)
            self.assertEqual(kwargs.pop('extra_groups'), [])
            return popen([sys.executable, '-I', '-c', program], **kwargs)

        with patch.object(os, 'geteuid', return_value=0), \
                patch.object(permit_mod.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=42, pw_gid=42)), \
                patch.object(subprocess, 'Popen', side_effect=spawn) as launcher:
            for _ in range(3):
                self.assertEqual(permit_mod.probe_site_db_pg(cfg), (True, True, 'ok'))
            self.assertFalse(permit_mod.probe_site_db_pg(cfg)[0])
            self.assertIsNone(probe.client)
            self.assertEqual(launcher.call_count, 1)
            # Drain the bad-answer fixture before injecting a separate timeout.
            probe.close()
            with patch.object(permit_mod.select, 'select', return_value=([], [], [])):
                self.assertEqual(permit_mod.probe_site_db_pg(cfg), (False, False, 'site_db pg slow'))
            self.assertIsNone(probe.client)
            self.assertEqual(launcher.call_count, 2)
            cfg.host_mode = 'commercial'
            self.assertFalse(permit_mod.probe_site_db_pg(cfg)[0])
            self.assertEqual(launcher.call_count, 2)


class WarmStartTests(unittest.TestCase):
    def test_shared_only_and_wait_never_issues_lease(self):
        ok = dict(ok=True, busy=False, admissible=True, host_mode='site_db_shared')
        cfg = ingress_mod.IngressConfig()
        self.assertFalse(cfg.prewarm)
        with patch.object(ingress_mod, 'permit_ctl_call') as probe, \
                patch.object(Path, 'read_text', return_value='some avg10=0.52 avg60=0.01\n'), \
                patch.object(time, 'sleep') as sleep:
            probe.side_effect = [dict(ok, admissible=False, reasons=['psi io >= 3.0']), ok]
            ingress_mod._ready_for_read(cfg, time.monotonic() + 5)
            sleep.assert_called_once_with(1)
            for args in probe.call_args_list:
                self.assertEqual(args.args, (cfg, {'op': 'status'}))
            probe.side_effect = None
            for bad in (dict(busy=True), dict(host_mode='commercial'), dict(ok=False),
                        dict(admissible=False, reasons=['psi io >= 3.0', 'site_db pg timeout']),
                        dict(admissible=False, reasons=['kill-switch present'])):
                probe.return_value = {**ok, **bad}
                with self.assertRaises((PermissionError, RuntimeError)):
                    ingress_mod._ready_for_read(cfg, time.monotonic() + 5)
            with self.assertRaises(TimeoutError):
                ingress_mod._ready_for_read(cfg, time.monotonic() - 1)

    def test_cold_io_paced_cached_io_skipped_and_images_bounded(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            cfg = ingress_mod.IngressConfig(pool_root=root, prewarm=True)
            (root / 'images').mkdir()
            for name in ('images/guest-vmlinuz', 'images/guest-initrd.img',
                         'images/guest-rootfs.sqfs', 'deps', 'job'):
                (root / name).write_bytes(b'abc')
                (root / name).chmod(0o444)
            real_stat = os.fstat

            def trusted_fixture(fd):
                st = real_stat(fd)
                return SimpleNamespace(st_size=st.st_size, st_mode=st.st_mode, st_uid=0)

            with patch.object(os, 'fstat', side_effect=trusted_fixture), \
                    patch.object(ingress_mod, '_ready_for_read') as ready, \
                    patch.object(ingress_mod, '_cached', side_effect=[False, True, True, True, False]), \
                    patch.object(time, 'sleep') as sleep, patch.object(os, 'posix_fadvise') as advise:
                ingress_mod.prewarm_images(cfg, root / 'deps', root / 'job')
                self.assertEqual(advise.call_count, 2)
                self.assertEqual([args.args[0] for args in sleep.call_args_list], [1/12, 1/12, 2.1])
                self.assertGreaterEqual(ready.call_count, 2)
                (root / 'images/guest-vmlinuz').unlink()
                (root / 'images/guest-vmlinuz').symlink_to(root / 'job')
                with self.assertRaises(OSError):
                    ingress_mod.prewarm_images(cfg, root / 'deps', root / 'job')
                (root / 'images/guest-vmlinuz').unlink()
                with (root / 'images/guest-vmlinuz').open('wb') as f:
                    f.truncate(769 * 1024 ** 2)
                with self.assertRaises(ValueError):
                    ingress_mod.prewarm_images(cfg, root / 'deps', root / 'job')

    def test_new_profiles_are_fixed_and_consistent(self):
        peer = _load('v5_pool_peer', 'v5_pool_peer.py')
        self.assertEqual(set(peer.PROFILES), ingress_mod.PROFILES)
        self.assertEqual(set(peer.PROFILES), broker_mod.PROFILES)
        for profile in ('client-core', 'channels'):
            self.assertEqual(peer.PROFILES[profile], ['npm', 'run', 'test:' + profile])
            req = dict(v=1, nonce='f' * 32, profile=profile, snapshot={})
            self.assertEqual(peer.parse((json.dumps(req) + '\n').encode()), req)
            with self.assertRaises(ValueError):
                peer.parse((json.dumps(dict(req, profile=profile + ' --help')) + '\n').encode())


class VmLauncherTests(unittest.TestCase):
    def test_validates_inputs_and_builds_foreground_offline_qemu_argv(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pool_root = root / 'pool'
            for sub in ('images', 'deps', f'jobs/{JOB_A}'):
                (pool_root / sub).mkdir(parents=True)
            for img in ('guest-vmlinuz', 'guest-initrd.img', 'guest-rootfs.sqfs'):
                p = pool_root / 'images' / img
                p.write_bytes(b'img')
                p.chmod(0o444)
            deps_file = pool_root / 'deps' / f'deps-{LOCK_1}.sqfs'
            deps_file.write_bytes(_fake_sqfs('d1'))
            deps_file.chmod(0o444)
            job_dir = pool_root / 'jobs' / JOB_A
            (job_dir / 'job.ext4').write_bytes(b'ext4')
            (job_dir / 'job.ext4').chmod(0o444)
            (job_dir / 'deps.sha256').write_text(LOCK_1 + '\n', encoding='ascii')
            (job_dir / 'deps.sha256').chmod(0o444)
            fake_qemu = root / 'qemu-system-x86_64'
            fake_qemu.write_text('#!/bin/sh\n', encoding='ascii')
            fake_qemu.chmod(0o755)
            peer_sock_path = job_dir / 'peer.sock'
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.addCleanup(srv.close)
            srv.bind(str(peer_sock_path))
            peer_sock_path.chmod(0o660)

            cfg = vm_once.LauncherConfig(
                pool_root=pool_root,
                qemu_bin=fake_qemu,
                trusted_uid=os.getuid(),
                require_non_root=False,
            )
            with patch.object(vm_once, '_check_trusted_ancestors'):
                inputs = vm_once.resolve_job_inputs(JOB_A, cfg)
                argv = vm_once.build_qemu_argv(inputs, cfg)
                self.assertEqual(argv[0], str(fake_qemu))
                self.assertIn('-enable-kvm', argv)
                self.assertIn('-no-reboot', argv)
                self.assertIn('q35,accel=kvm,usb=off,vmport=off', argv)
                self.assertIn('host,-vmx,-pmu', argv)
                self.assertIn('none', argv)
                self.assertNotIn('-daemonize', argv)
                self.assertNotIn('-virtfs', argv)
                self.assertEqual(sum(1 for a in argv if 'readonly=on' in a), 3)
                self.assertTrue(any('name=oc.v5.pool.0' in a for a in argv))
                self.assertTrue(any('serial=oc-rootfs' in a for a in argv))
                self.assertTrue(any('serial=oc-deps' in a for a in argv))
                self.assertTrue(any('serial=oc-job' in a for a in argv))

                # Only the trusted ingress can request less parallelism, for
                # pure TS jobs on opt-in prewarmed nodes, never from the pack.
                cap = job_dir / 'ts-vcpus'
                icfg = ingress_mod.IngressConfig()
                ingress_mod.stage_ts_limit(icfg, job_dir, 'root-ts')
                self.assertFalse(cap.exists())
                icfg.ts_cpu_limit = '1'
                ingress_mod.stage_ts_limit(icfg, job_dir, 'root-ts')
                self.assertFalse(cap.exists())
                icfg.prewarm = True
                for profile in ('web-ts', 'web-build', 'gateway', 'kernel'):
                    ingress_mod.stage_ts_limit(icfg, job_dir, profile)
                    self.assertFalse(cap.exists())
                for limit in ('1', '2'):
                    icfg.ts_cpu_limit = limit
                    ingress_mod.stage_ts_limit(icfg, job_dir, 'root-ts')
                    self.assertEqual(cap.stat().st_mode & 0o777, 0o444)
                    limited = vm_once.build_qemu_argv(vm_once.resolve_job_inputs(JOB_A, cfg), cfg)
                    self.assertEqual(limited[limited.index('-smp') + 1], limit)
                    with patch.object(cfg, 'vcpus', 1):
                        reduced = vm_once.build_qemu_argv(vm_once.resolve_job_inputs(JOB_A, cfg), cfg)
                        self.assertEqual(reduced[reduced.index('-smp') + 1], '1')
                    self.assertEqual(limited[limited.index('-m') + 1], str(cfg.memory_mib))
                    self.assertEqual(argv[argv.index('-smp') + 1], str(cfg.vcpus))
                    cap.unlink()
                icfg.ts_cpu_limit = '8'
                with self.assertRaises(ValueError):
                    ingress_mod.stage_ts_limit(icfg, job_dir, 'root-ts')
                cap.symlink_to(deps_file)
                with self.assertRaises(vm_once.LaunchError):
                    vm_once.resolve_job_inputs(JOB_A, cfg)
                cap.unlink()
                cap.write_bytes(b'8\n')
                with self.assertRaises(vm_once.LaunchError):
                    vm_once.resolve_job_inputs(JOB_A, cfg)
                cap.unlink()

                # Reject bad job id
                with self.assertRaises(vm_once.LaunchError):
                    vm_once.resolve_job_inputs('../escape', cfg)

                # Reject symlinked deps image
                deps_file.unlink()
                deps_file.symlink_to(pool_root / 'images/guest-vmlinuz')
                with self.assertRaises(vm_once.LaunchError):
                    vm_once.resolve_job_inputs(JOB_A, cfg)

                # Main rejects CLI arguments
                with patch.object(sys, 'argv', ['oc-v5-pool-vm-once', '--extra']):
                    self.assertEqual(vm_once.main(cfg), 75)

                # Main disables host THP before execv to avoid synchronous host compaction stalls
                deps_file.unlink()
                deps_file.write_bytes(_fake_sqfs('d1'))
                deps_file.chmod(0o444)
                call_order = []
                with patch.object(sys, 'argv', ['oc-v5-pool-vm-once']), \
                        patch.dict(os.environ, {'OC_POOL_JOB': JOB_A}, clear=False), \
                        patch.object(vm_once, 'disable_host_thp', side_effect=lambda: (call_order.append('thp'), True)[1]), \
                        patch.object(vm_once.os, 'execv', side_effect=lambda *_a: call_order.append('execv')):
                    vm_once.main(cfg)
                self.assertEqual(call_order, ['thp', 'execv'])

                # Verify real Linux PR_SET_THP_DISABLE preserves THP_enabled=0 across execv
                if sys.platform.startswith('linux') and Path('/proc/self/status').is_file():
                    probe = subprocess.check_output(
                        [
                            sys.executable, '-I', '-B', '-c',
                            (
                                'import importlib.util, os, pathlib; '
                                f'spec = importlib.util.spec_from_file_location("m", {str(Path(__file__).with_name("v5_pool_vm_once.py"))!r}); '
                                'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); '
                                'assert m.disable_host_thp() is True; '
                                'os.execv("/bin/grep", ["/bin/grep", "THP_enabled", "/proc/self/status"])'
                            ),
                        ],
                        text=True,
                    )
                    self.assertIn('THP_enabled:\t0', probe)

    def test_configurable_vcpus_and_memory_bounds(self):
        with patch.dict(os.environ, {}, clear=True):
            cfg_def = vm_once.config_from_env()
            self.assertEqual((cfg_def.vcpus, cfg_def.memory_mib), (4, 6144))
        with patch.dict(os.environ, {'OC_POOL_VM_VCPUS': '6', 'OC_POOL_VM_MEMORY_MIB': '8192'}, clear=True):
            cfg_hi = vm_once.config_from_env()
            self.assertEqual((cfg_hi.vcpus, cfg_hi.memory_mib), (6, 8192))
            inputs = {k: Path('/tmp/x') for k in ('kernel', 'initrd', 'rootfs', 'deps', 'job_img', 'peer_sock')}
            argv = vm_once.build_qemu_argv(inputs, cfg_hi)
            self.assertEqual(argv[argv.index('-smp') + 1], '6')
            self.assertEqual(argv[argv.index('-m') + 1], '8192')
        for bad_env in (
            {'OC_POOL_VM_VCPUS': '0'},
            {'OC_POOL_VM_VCPUS': '9'},
            {'OC_POOL_VM_VCPUS': 'six'},
            {'OC_POOL_VM_MEMORY_MIB': '1024'},
            {'OC_POOL_VM_MEMORY_MIB': '16384'},
        ):
            with patch.dict(os.environ, bad_env, clear=True), self.assertRaises(vm_once.LaunchError):
                vm_once.config_from_env()


class EndToEndBrokerIngressTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_personal_dispatch_journal_is_redacted_and_observational(self):
        secret = '/private/NOT_FOR_JOURNAL'
        cfg = broker_mod.BrokerConfig(
            dispatch_lock_path=self.root / 'lock', release_queue_db=self.root / 'queue',
            disabled_flag=self.root / 'off', canonical_repo=self.root / 'canonical',
            worktrees_dir=self.root / 'empty', allowed_uid=os.getuid(),
            transport=SimpleNamespace(call=lambda *a, **kw: broker_mod.UNAVAILABLE),
        )
        server = broker_mod.BrokerServer(cfg)
        req = dict(v=1, profile='web-ts', nonce=JOB_A, snapshot=dict(
            base='b'*40, tree='c'*40, lock=LOCK_1, node='v20.20.2', npm='10.8.2', ts='5.9.3'))

        def check(stage, reason, request=req, rc=None):
            # Use the actual local framing; a completed nonzero exit is NOT a fallback.
            client, broker = socket.socketpair()
            with client, broker, patch.object(broker_mod.sys, 'stderr', io.StringIO()) as journal:
                client.settimeout(2)
                client.sendall((broker_mod.encode(request) + '\n').encode())
                client.shutdown(socket.SHUT_WR)
                server.handle_connection(broker)
                raw = client.recv(2049)
                if rc is None:
                    self.assertEqual(raw, broker_mod.UNAVAILABLE)
                else:
                    self.assertEqual(json.loads(raw), dict(request, rc=rc))
            profile = 'unknown' if stage == 'request' else 'web-ts'
            route = 'guest' if rc is not None else 'unavailable'
            lines = journal.getvalue().splitlines(keepends=True)
            self.assertNotIn(secret, journal.getvalue())
            self.assertNotIn(JOB_A, journal.getvalue())
            self.assertNotIn(LOCK_1, journal.getvalue())
            self.assertEqual(sum('action=submit' in line for line in lines), int(stage != 'request'))
            self.assertEqual(sum('action=exit' in line for line in lines), int(stage != 'request'))
            decision, = [line for line in lines if line.startswith('pool_dispatch_v1 ')]
            self.assertRegex(decision,
                             rf'\Apool_dispatch_v1 profile={profile} route={route} stage={stage} '
                             rf'reason={reason} elapsed_ms=[0-9]+ rc={rc if rc is not None else "-"}\n\Z')

        check('request', 'invalid', dict(req, profile=secret))
        cfg.disabled_flag.touch()
        check('admission', 'disabled')
        cfg.disabled_flag.unlink()
        _make_release_queue_db(cfg.release_queue_db, statuses=('queued',))
        check('admission', 'release_queue')
        # OC_POOL_SKIP_COMMERCIAL_QUEUE_CHECK=1 bypasses release_queue gate on non-commercial pool hosts
        cfg.skip_commercial_queue_check = True
        check('snapshot', 'unverified')
        cfg.skip_commercial_queue_check = False
        cfg.release_queue_db = self.root / 'empty-queue'
        with cfg.dispatch_lock_path.open('w') as held:
            broker_mod.fcntl.flock(held, broker_mod.fcntl.LOCK_EX)
            check('admission', 'busy')
        check('snapshot', 'unverified')
        with patch.object(broker_mod, 'locate_repo_for_snapshot', return_value=cfg.canonical_repo), \
                patch.object(server, '_remote_status') as status, \
                patch.object(broker_mod, 'build_minimal_packfile', return_value=(1, LOCK_2)), \
                patch.object(cfg.transport, 'call') as call:
            status.return_value = None
            check('status', 'transport')
            status.return_value = dict(busy=True, admissible=False, detail=secret)
            check('status', 'busy')
            status.return_value = dict(admissible=False, detail=secret)
            check('status', 'permit')
            status.return_value = dict(admissible=True, deps=[])
            with patch.object(server, '_ensure_local_deps_image', side_effect=RuntimeError(secret)):
                check('deps', 'build')
            status.return_value = dict(admissible=True, deps=[LOCK_1])
            call.side_effect = TimeoutError(secret)
            check('run', 'transport')
            call.side_effect = None
            call.return_value = broker_mod.UNAVAILABLE
            check('run', 'unavailable')
            call.return_value = (secret + '\n').encode()
            check('run', 'invalid_reply')
            for code in (0, 75, 124):
                call.return_value = (broker_mod.encode(dict(req, rc=code)) + '\n').encode()
                check('run', 'completed', rc=code)
            with patch.object(broker_mod.sys, 'stderr', io.StringIO()) as closed:
                closed.close()
                self.assertEqual(server.dispatch_request(req), dict(req, rc=124))

    def _init_git_repo(self, repo_dir):
        repo_dir.mkdir(parents=True)
        env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(repo_dir),
               'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null'}

        def git(*args):
            return subprocess.check_output(
                ['/usr/bin/git', '-C', str(repo_dir),
                 '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
                 '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', *args],
                env=env, stderr=subprocess.DEVNULL,
            ).decode('ascii').strip()

        git('init', '-q')
        lock_bytes = b'{"name":"openclaude","lockfileVersion":3}\n'
        (repo_dir / 'package-lock.json').write_bytes(lock_bytes)
        (repo_dir / 'node_modules').mkdir()
        (repo_dir / 'node_modules/.package-lock.json').write_bytes(lock_bytes)
        (repo_dir / 'src.ts').write_text('export const x = 1\n', encoding='ascii')
        git('add', 'package-lock.json', 'src.ts')
        git('commit', '-qm', 'init')
        base = git('rev-parse', 'HEAD')
        # Stage a change without committing so tree != HEAD^{tree}
        (repo_dir / 'src.ts').write_text('export const x = 2\n', encoding='ascii')
        git('add', 'src.ts')
        tree = git('write-tree')
        self.assertNotEqual(tree, git('rev-parse', 'HEAD^{tree}'))
        lock_sha = hashlib.sha256(lock_bytes).hexdigest()
        return base, tree, lock_sha

    def test_full_broker_ingress_permit_vm_pipeline_and_cleanup(self):
        # 1. Start PermitDaemon
        run_dir = self.root / 'run'
        run_dir.mkdir()
        pool_root = self.root / 'pool'
        (pool_root / 'images').mkdir(parents=True)
        for img in ('guest-vmlinuz', 'guest-initrd.img', 'guest-rootfs.sqfs'):
            (pool_root / 'images' / img).write_bytes(b'img')

        admissible_flag = {'ok': True}

        def probe_fn(_cfg, starting=True):
            return permit_mod.ProbeResult(
                boot='boot-e2e',
                sample_ms=permit_mod.boottime_ms(),
                healthy=admissible_flag['ok'],
                latency_ok=True,
                isolated=True,
                deploy_pending=False,
                enabled=True,
            )

        pcfg = permit_mod.PermitConfig(
            permit_path=run_dir / 'permit.json',
            ctl_sock=run_dir / 'permit-ctl.sock',
            allowed_uid=os.getuid(),
            tick_sec=0.1,
        )
        pdaemon = permit_mod.PermitDaemon(pcfg, probe_fn=probe_fn)
        _start_listener(self, permit_mod, pdaemon, pcfg.ctl_sock)

        # 2. Start IngressServer with fake VM peer & fstrim observer
        events = {'starts': 0, 'stops': 0, 'fstrims': 0, 'vm_rc': 0, 'tamper': False, 'unpacked_tree': None}

        def fake_ext4(staging_dir, img_path, _pack_size):
            # Verify staging has job.json + valid git packfile that unpacks cleanly
            meta = json.loads((staging_dir / 'job.json').read_text(encoding='ascii'))
            pack_bytes = (staging_dir / 'source.pack').read_bytes()
            self.assertTrue(pack_bytes.startswith(b'PACK'))
            with tempfile.TemporaryDirectory() as unpack_dir:
                u = Path(unpack_dir)
                env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null'}
                subprocess.check_call(['/usr/bin/git', '-C', str(u), 'init', '-q'], env=env)
                p = subprocess.run(['/usr/bin/git', '-C', str(u), 'unpack-objects', '-q'], input=pack_bytes, env=env, check=True)
                self.assertEqual(p.returncode, 0)
                subprocess.check_call(['/usr/bin/git', '-C', str(u), 'update-ref', '--no-deref', 'HEAD', meta['snapshot']['base']], env=env)
                subprocess.check_call(['/usr/bin/git', '-C', str(u), 'read-tree', meta['snapshot']['tree']], env=env)
                subprocess.check_call(['/usr/bin/git', '-C', str(u), 'checkout-index', '-a', '-f'], env=env)
                events['unpacked_tree'] = subprocess.check_output(['/usr/bin/git', '-C', str(u), 'write-tree'], env=env).decode().strip()
                self.assertEqual((u / 'src.ts').read_text(encoding='ascii'), 'export const x = 2\n')
            img_path.write_bytes(b'fake-ext4')

        def fake_unit(action, _unit):
            if action == 'start':
                events['starts'] += 1

                def fake_vm():
                    time.sleep(0.05)
                    job_dirs = list((pool_root / 'jobs').iterdir())
                    if not job_dirs:
                        return
                    psock = job_dirs[0] / 'peer.sock'
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                        s.settimeout(3)
                        s.connect(str(psock))
                        line = s.makefile('rb').readline(2049)
                        req = json.loads(line.decode('ascii'))
                        reply = dict(req, rc=events['vm_rc'])
                        if events['tamper']:
                            reply['nonce'] = '0' * 32
                        s.sendall((ingress_mod.encode(reply) + '\n').encode('ascii'))

                threading.Thread(target=fake_vm, daemon=True).start()
            elif action == 'stop':
                events['stops'] += 1

        icfg = ingress_mod.IngressConfig(
            ingress_sock=run_dir / 'ingress.sock',
            permit_ctl_sock=pcfg.ctl_sock,
            # This offline daemon is launched by the current test user,
            # not by systemd. Still require a real Unix peer credential.
            permit_ctl_uid=os.getuid(),
            run_lock_path=run_dir / 'ingress-run.lock',
            deps_lock_path=run_dir / 'ingress-deps.lock',
            pool_root=pool_root,
            allowed_client_uids=(os.getuid(),),
            vm_peer_uid=os.getuid(),
            vm_peer_gid=os.getgid(),
            skip_chown=True,
            unit_controller=fake_unit,
            ext4_builder=fake_ext4,
            fstrim_runner=lambda _p: events.__setitem__('fstrims', events['fstrims'] + 1),
            vm_connect_timeout_sec=5.0,
            vm_result_timeout_sec=5.0,
        )
        self.assertEqual(ingress_mod.IngressConfig().permit_ctl_uid, 0)
        with patch.object(icfg, 'permit_ctl_uid', os.getuid() + 1):
            with self.assertRaises(PermissionError):
                ingress_mod.permit_ctl_call(icfg, {'op': 'status'})
        iserver = ingress_mod.IngressServer(icfg)
        _start_listener(self, ingress_mod, iserver, icfg.ingress_sock)

        # Direct Unix transport mimicking ssh_client_relay -> ingress.sock
        class UnixTransport:
            def call(self, header_line, body_path=None, timeout=10.0, max_reply=16384):
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                    s.settimeout(timeout)
                    s.connect(str(icfg.ingress_sock))
                    s.sendall(header_line)
                    if body_path is not None:
                        s.sendall(Path(body_path).read_bytes())
                    s.shutdown(socket.SHUT_WR)
                    return s.makefile('rb').readline(max_reply + 1)

        # 3. Prepare local git repo + BrokerServer
        repo_dir = self.root / 'canonical'
        base, tree, lock_sha = self._init_git_repo(repo_dir)
        rq_db = self.root / 'rq.db'
        _make_release_queue_db(rq_db, statuses=('completed',))
        deps_built = {'count': 0}

        def fake_deps_builder(_checkout, out_path, _lock):
            deps_built['count'] += 1
            Path(out_path).write_bytes(_fake_sqfs('deps-' + str(deps_built['count'])))

        bcfg = broker_mod.BrokerConfig(
            guest_sock=run_dir / 'guest.sock',
            dispatch_lock_path=run_dir / 'broker-dispatch.lock',
            deps_build_lock_path=run_dir / 'broker-deps-build.lock',
            disabled_flag=self.root / 'broker.disabled',
            release_queue_db=rq_db,
            canonical_repo=repo_dir,
            worktrees_dir=self.root / 'worktrees',
            deps_cache_dir=self.root / 'deps-cache',
            allowed_uid=os.getuid(),
            transport=UnixTransport(),
            deps_builder=fake_deps_builder,
        )
        bserver = broker_mod.BrokerServer(bcfg)
        _start_listener(self, broker_mod, bserver, bcfg.guest_sock)

        def call_broker(req):
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.settimeout(10)
                s.connect(str(bcfg.guest_sock))
                s.sendall((broker_mod.encode(req) + '\n').encode('ascii'))
                s.shutdown(socket.SHUT_WR)
                return s.makefile('rb').readline(2049)

        fake_fs_ok = SimpleNamespace(f_blocks=100000, f_bfree=50000, f_bavail=50000, f_frsize=4096)
        fake_fs_full = SimpleNamespace(f_blocks=100000, f_bfree=10000, f_bavail=10000, f_frsize=4096)
        with patch.object(ingress_mod.os, 'statvfs', return_value=fake_fs_ok):
            req1 = {
                'v': 1,
                'nonce': '1' * 32,
                'profile': 'protocol',
                'snapshot': {'base': base, 'tree': tree, 'lock': lock_sha, 'node': 'v20.20.2', 'npm': '10.8.2', 'ts': '5.9.3'},
            }
            # First run: auto-builds & syncs deps, runs VM, cleans up job dir, calls fstrim
            raw1 = call_broker(req1)
            self.assertEqual(json.loads(raw1.decode('ascii')), {**req1, 'rc': 0})
            self.assertEqual(deps_built['count'], 1)
            self.assertEqual(events['unpacked_tree'], tree)
            self.assertEqual(events['starts'], 1)
            self.assertEqual(events['stops'], 1)
            self.assertEqual(events['fstrims'], 1)
            self.assertEqual(list((pool_root / 'jobs').iterdir()), [])
            self.assertEqual(json.loads(pcfg.permit_path.read_text(encoding='ascii'))['job'], '')

            # Second run with non-zero guest exit code (75): reuses synced deps without rebuild, preserves rc=75
            events['vm_rc'] = 75
            req2 = dict(req1, nonce='2' * 32)
            raw2 = call_broker(req2)
            self.assertEqual(json.loads(raw2.decode('ascii')), {**req2, 'rc': 75})
            self.assertEqual(deps_built['count'], 1)

            # Tampered VM response -> UNAVAILABLE\n
            events['vm_rc'] = 0
            events['tamper'] = True
            self.assertEqual(call_broker(dict(req1, nonce='3' * 32)), b'UNAVAILABLE\n')
            events['tamper'] = False

            # Permit inadmissible -> UNAVAILABLE\n
            admissible_flag['ok'] = False
            self.assertEqual(call_broker(dict(req1, nonce='4' * 32)), b'UNAVAILABLE\n')
            admissible_flag['ok'] = True

            # Active local release queue -> broker refuses without calling commercial
            _make_release_queue_db(self.root / 'rq-busy.db', statuses=('queued',))
            bcfg.release_queue_db = self.root / 'rq-busy.db'
            self.assertEqual(call_broker(dict(req1, nonce='5' * 32)), b'UNAVAILABLE\n')
            bcfg.release_queue_db = rq_db

            # Verify deps pruning keeps at most 2 old versions (3 total)
            tr = UnixTransport()
            for lock_id, tag in ((LOCK_2, 'b'), (LOCK_3, 'c'), (LOCK_4, 'd')):
                data = _fake_sqfs(tag)
                sha = hashlib.sha256(data).hexdigest()
                p = self.root / f'{tag}.sqfs'
                p.write_bytes(data)
                hdr = (ingress_mod.encode({'cmd': 'SYNC_DEPS', 'lock': lock_id, 'sha256': sha, 'size': len(data)}) + '\n').encode('ascii')
                res = json.loads(tr.call(hdr, body_path=p).decode('ascii'))
                self.assertTrue(res['ok'], res)
                time.sleep(0.02)
            deps_files = sorted(f.name for f in (pool_root / 'deps').iterdir())
            self.assertEqual(len(deps_files), 3)
            self.assertIn(f'deps-{LOCK_4}.sqfs', deps_files)

        # Disk >= 85% -> ingress refuses RUN and SYNC_DEPS fail-closed
        with patch.object(ingress_mod.os, 'statvfs', return_value=fake_fs_full):
            self.assertEqual(call_broker(dict(req1, nonce='6' * 32)), b'UNAVAILABLE\n')

        # Verify ssh_client_relay ignores SSH_ORIGINAL_COMMAND and proxies STATUS cleanly
        r_in, w_in = os.pipe()
        r_out, w_out = os.pipe()
        os.write(w_in, b'{"cmd":"STATUS"}\n')
        os.close(w_in)
        orig_lstat = Path.lstat

        def safe_lstat(p):
            st = orig_lstat(p)
            if p == icfg.ingress_sock.parent:
                return SimpleNamespace(st_mode=0o040755, st_uid=os.getuid())
            return st

        with os.fdopen(r_in, 'rb', closefd=True) as f_in, \
                os.fdopen(w_out, 'wb', closefd=True) as f_wout, \
                patch.dict(os.environ, SSH_ORIGINAL_COMMAND='rm -rf /'), \
                patch.object(sys, 'stdin', f_in), \
                patch.object(sys, 'stdout', f_wout), \
                patch.object(Path, 'lstat', autospec=True, side_effect=safe_lstat):
            rc = ingress_mod.ssh_client_relay(icfg.ingress_sock, expected_server_uid=os.getuid())
            self.assertEqual(rc, 0)
        with os.fdopen(r_out, 'rb', closefd=True) as f_out:
            status_doc = json.loads(f_out.read().decode('ascii'))
        self.assertTrue(status_doc['ok'])
        self.assertEqual(len(status_doc['deps']), 3)

        # Reject invalid SYNC_DEPS sha256, non-squashfs magic, and unknown commands
        bad_data = b'NOTSQFS' + b'\x00' * 32
        bad_file = self.root / 'bad.sqfs'
        bad_file.write_bytes(bad_data)
        bad_hdr = (ingress_mod.encode({
            'cmd': 'SYNC_DEPS',
            'lock': LOCK_1,
            'sha256': hashlib.sha256(bad_data).hexdigest(),
            'size': len(bad_data),
        }) + '\n').encode('ascii')
        with patch.object(ingress_mod.os, 'statvfs', return_value=fake_fs_ok):
            bad_res = json.loads(tr.call(bad_hdr, body_path=bad_file).decode('ascii'))
            self.assertFalse(bad_res['ok'])
            self.assertEqual(tr.call(b'{"cmd":"SHELL"}\n'), b'UNAVAILABLE\n')

        # SshIngressTransport refuses unconfigured host/key and builds strict SSH argv
        unconfigured = broker_mod.BrokerConfig(remote_host='')
        with self.assertRaises(RuntimeError):
            broker_mod.SshIngressTransport(unconfigured)._ssh_argv()
        key = self.root / 'id_ed25519'
        kh = self.root / 'known_hosts'
        key.write_text('key', encoding='ascii')
        kh.write_text('host ssh-ed25519 AAAA\n', encoding='ascii')
        configured = broker_mod.BrokerConfig(
            remote_host='10.0.0.2', remote_user='oc-pool-ingress', ssh_key=key, known_hosts=kh
        )
        ssh_argv = broker_mod.SshIngressTransport(configured)._ssh_argv()
        self.assertIn('-F', ssh_argv)
        self.assertIn('IdentitiesOnly=yes', ssh_argv)
        self.assertIn('StrictHostKeyChecking=yes', ssh_argv)
        self.assertEqual(ssh_argv[-1], 'oc-pool-ingress@10.0.0.2')

    def test_image_builder_syntax_and_help(self):
        builder = Path(__file__).with_name('v5_pool_image_builder.sh')
        self.assertTrue(builder.is_file())
        subprocess.check_call(['/bin/bash', '-n', str(builder)])
        out = subprocess.check_output(['/bin/bash', str(builder), '--help'], text=True)
        for token in ('all|kernel|initrd|rootfs|deps', '--out', '--repo', '--deps-source'):
            self.assertIn(token, out)

    def test_rootfs_peer_paths_under_private_service_umask(self):
        # Exercise the real staging mkdir/chmod and publish order without needing
        # root, a host toolchain copy or a VM. Fail at the chroot boundary.
        builder = Path(__file__).with_name('v5_pool_image_builder.sh')
        hooks = self.root / 'fixture.bash'
        hooks.write_text(r'''
busybox() { :; }
install() {
  if [[ "${!#}" == */dev/null ]]; then
    : > "${!#}"
  fi
}
cp() { :; }
python3() { cat >/dev/null; }  # skip ldd inventory
mksquashfs() { echo broken > "$2"; }
env() {
  printf '%s\n' "$@" > "$OUT_DIR/probe"
  umask > "$OUT_DIR/mask"
  cd "$TMP_ROOT/rootfs"
  [[ -f dev/null && -w dev/null ]] || return 38
  stat -c '%n %a' . root tmp usr/bin usr/lib usr/lib64 usr/lib/x86_64-linux-gnu \
    usr/lib/node_modules usr/share/git-core etc/passwd > "$OUT_DIR/modes"
  return 37
}
''')
        image = self.root / 'guest-rootfs.sqfs'
        image.write_bytes(b'previous')
        result = subprocess.run(
            ['/bin/bash', str(builder), 'rootfs', '--out', str(self.root)],
            umask=0o077, env={'PATH': os.environ['PATH'], 'BASH_ENV': str(hooks)},
            capture_output=True, text=True, timeout=15,
        )
        self.assertEqual(result.returncode, 37, result.stderr)
        self.assertEqual(image.read_bytes(), b'previous')
        self.assertEqual((self.root / 'mask').read_text().strip(), '0077')
        probe = (self.root / 'probe').read_text().splitlines()
        for arg in ('/usr/sbin/chroot', '--userspec=1000:1000', '--groups=1000', '/usr/bin/python3'):
            self.assertIn(arg, probe)
        modes = dict(line.split() for line in (self.root / 'modes').read_text().splitlines())
        self.assertEqual(modes.pop('root'), '700')
        self.assertEqual(modes.pop('tmp'), '1777')
        self.assertEqual(modes.pop('etc/passwd'), '644')
        for directory, mode in modes.items():
            self.assertEqual(mode, '755', directory)


if __name__ == '__main__':
    unittest.main()
