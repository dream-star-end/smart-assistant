"""Offline guard exercises. Never contacts a service or executes a launcher."""
import importlib.util
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('guard', Path(__file__).with_name('v5_pool_guard.py'))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)

JOB = 'f' * 32
GREEN = dict(boot='boot', sample_ms=1000, job=JOB, enabled=True, healthy=True,
             latency_ok=True, isolated=True, deploy_pending=False)


class Guard(unittest.TestCase):
    def test_permit(self):
        self.assertEqual(guard.permission(GREEN, 'boot', 3000), JOB)
        with self.assertRaises(guard.Denied):
            guard.unique_keys([('healthy', False), ('healthy', True)])
        cases = [dict(healthy=False), dict(enabled=1), dict(latency_ok=None), dict(deploy_pending=True),
                 dict(isolated=False), dict(boot='old'), dict(sample_ms=9000), dict(sample_ms=0),
                 dict(sample_ms=True), dict(job='unknown'), dict(extra=1)]
        for case in cases:
            with self.subTest(case=case), self.assertRaises(guard.Denied):
                guard.permission({**GREEN, **case}, 'boot', 4000)
        for key in GREEN:
            incomplete = GREEN.copy()
            del incomplete[key]
            with self.assertRaises(guard.Denied):
                guard.permission(incomplete, 'boot', 3000)

    def test_limits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            normal = {'memory.max': 8 * guard.GIB, 'memory.swap.max': 0, 'cpu.max': '400000 100000',
                      'cpu.weight': 10, 'pids.max': 256,
                      'io.max': '8:3 rbps=33554432 wbps=33554432 riops=500 wiops=500'}
            for key, value in normal.items():
                (root / key).write_text(str(value))
            guard.limits(root, '8:3')
            with self.assertRaises(guard.Denied):
                guard.limits(root, '8:2')
            for key, value in {'cpu.max': '500000 100000', 'cpu.weight': 11, 'pids.max': 257,
                               'memory.max': 9 * guard.GIB, 'memory.swap.max': 1,
                               'io.max': normal['io.max'].replace('riops=500', 'riops=900')}.items():
                (root / key).write_text(str(value))
                with self.subTest(limit=key), self.assertRaises(guard.Denied):
                    guard.limits(root, '8:3')
                (root / key).write_text(str(normal[key]))

    def test_mutation_is_observed_not_locked(self):
        fake = SimpleNamespace(st_dev=os.makedev(8, 10), st_ino=72112)
        held = '6: FLOCK ADVISORY WRITE 1298 08:0a:72112 0 EOF'
        shared_read = '6: FLOCK ADVISORY READ 1298 08:0a:72112 0 EOF'
        guard.no_mutation(fake, held.replace('72112', '13'))
        guard.no_mutation(fake, shared_read)
        for row in (held, held.replace('6:', '6: ->'), shared_read.replace('6:', '6: ->')):
            with self.assertRaises(guard.Denied):
                guard.no_mutation(fake, row)

    def test_disk(self):
        for free in (0, 11, 15, 16):
            fake = SimpleNamespace(f_blocks=100, f_bfree=free, f_bavail=free)
            with patch.object(guard.os, 'statvfs', return_value=fake):
                if free > 15:
                    guard.disk_ok('/')
                else:
                    with self.assertRaises(guard.Denied):
                        guard.disk_ok('/')

    def test_pressure(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            (proc / 'pressure').mkdir()
            free = proc / 'meminfo'
            free.write_text('MemAvailable: 22020096 kB\n')
            for name in ('cpu', 'memory', 'io'):
                (proc / 'pressure' / name).write_text('some avg10=0.00 avg60=0.00\n')
            guard.headroom(proc, True)
            free.write_text('MemAvailable: 14680064 kB\n')
            with self.assertRaises(guard.Denied):
                guard.headroom(proc, True)
            guard.headroom(proc, False)
            for name in ('cpu', 'memory', 'io'):
                sample = proc / 'pressure' / name
                for data in ('', 'some avg10=nan ', 'some avg10=11.10 '):
                    sample.write_text(data)
                    with self.assertRaises(guard.Denied):
                        guard.headroom(proc, False)
                sample.write_text('some avg10=0.00 ')
            free.write_text('MemAvailable: 10485760 kB\n')
            with self.assertRaises(guard.Denied):
                guard.headroom(proc, False)

    def test_never_start_if_unavailable(self):
        with patch.object(guard, 'admit', side_effect=guard.Denied), patch.object(guard, 'launch') as launch:
            with self.assertRaises(guard.Denied):
                guard.supervise(Mock())
            launch.assert_not_called()

    def test_only_fixed_unprivileged_launcher_no_secrets(self):
        with patch.object(guard, 'trusted') as check, \
                patch.object(guard.pwd, 'getpwnam') as account, \
                patch.object(guard.grp, 'getgrnam', return_value=SimpleNamespace(gr_gid=751)), \
                patch.object(guard.subprocess, 'Popen') as popen:
            account.return_value = SimpleNamespace(pw_uid=0)
            with self.assertRaises(guard.Denied):
                guard.launch(JOB)
            popen.assert_not_called()
            account.return_value = SimpleNamespace(pw_uid=732)
            guard.launch(JOB)
            check.assert_called_with(guard.LAUNCHER)
            args, params = popen.call_args
            self.assertEqual(args, (['/usr/local/libexec/oc-v5-pool-vm-once'],))
            self.assertEqual(params['user'], 732)
            self.assertEqual(params['group'], 751)
            self.assertEqual(params['extra_groups'], [751])
            self.assertEqual(params['env'], {'PATH': '/usr/bin:/bin', 'OC_POOL_JOB': JOB})

    def test_duplicate_admission_denied_without_launch(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(guard, 'trusted'), \
                patch.object(guard, 'PERMIT', Path(tmp) / 'permit.json'), \
                patch.object(guard, 'PROC', Path(tmp)), patch.object(guard.os, 'getuid', return_value=0), \
                patch.object(guard.os, 'geteuid', return_value=0), patch.object(guard.sys, 'argv', ['guard']), \
                patch.dict(os.environ, WATCHDOG_USEC='5000000', NOTIFY_SOCKET='/unused'), \
                patch.object(guard, 'supervise') as supervise, patch.object(guard.socket, 'socket') as sock, \
                patch('sys.stderr'):
            (Path(tmp) / 'self').mkdir()
            (Path(tmp) / 'self/status').write_text('NoNewPrivs:\t1\n')
            fd = os.open(tmp, os.O_DIRECTORY | os.O_RDONLY)
            try:
                guard.fcntl.flock(fd, guard.fcntl.LOCK_EX)
                self.assertEqual(guard.main(), 75)
                supervise.assert_not_called()
                sock.assert_not_called()
            finally:
                os.close(fd)
            supervise.return_value = 0
            self.assertEqual(guard.main(), 0)
            supervise.assert_called_once()

    def test_shared_cpu_pressure_yields_only_own_child_and_rechecks_before_resume(self):
        import signal
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp) / 'stat'
            f.write_text('cpu  50 0 50 900 0 0 0 200 100 0\ncpu0 1 2 3\n')
            self.assertEqual(guard.cpu_ticks(Path(tmp)), (1200, 200))
            f.write_text('cpu 1 2 3\n')
            with self.assertRaises(guard.Denied):
                guard.cpu_ticks(Path(tmp))
        for revoke in (False, True):
            vm = Mock()
            vm.poll.side_effect = [None, None, None, 0, 0] if not revoke else [None] * 6
            vm.returncode = 0
            notices = Mock()
            responses = [JOB, JOB, JOB, guard.Denied('revoked') if revoke else JOB, JOB, JOB]
            env = {'OC_POOL_HOST_MODE': 'site_db_shared', 'OC_POOL_STEAL_YIELD': '1'}
            with patch.dict(os.environ, env, clear=True), \
                    patch.object(guard, 'trusted', return_value=SimpleNamespace(st_size=2, st_nlink=1)), \
                    patch.object(guard, 'admit', side_effect=responses), \
                    patch.object(guard, 'launch', return_value=vm), \
                    patch.object(guard, 'cpu_ticks', side_effect=[(100, 1),(500, 81),(900, 81),(1300, 81)]), \
                    patch.object(guard.time, 'sleep'):
                if revoke:
                    with self.assertRaises(guard.Denied):
                        guard.supervise(notices)
                    vm.kill.assert_called_once()
                else:
                    self.assertEqual(guard.supervise(notices), 0)
                    vm.kill.assert_not_called()
                signals = [c.args[0] for c in vm.send_signal.call_args_list]
                self.assertEqual(signals, [signal.SIGSTOP] if revoke else [signal.SIGSTOP, signal.SIGCONT])
        for mode in ('standalone', 'commercial'):
            with patch.dict(os.environ, {'OC_POOL_HOST_MODE': mode, 'OC_POOL_STEAL_YIELD': '1'}):
                self.assertFalse(guard.steal_yield_enabled())

    def test_running_preemption(self):
        for issue in (FileNotFoundError(), guard.Denied(), 'e' * 32, 'expiry'):
            vm = Mock()
            vm.poll.return_value = None
            notify = Mock()
            with patch.object(guard, 'admit', side_effect=[JOB, JOB, issue]), \
                    patch.object(guard, 'launch', return_value=vm) as launch, \
                    patch.object(guard.time, 'monotonic', side_effect=[0, 1, 901 if issue == 'expiry' else 2]), \
                    patch.object(guard.time, 'sleep'):
                with self.assertRaises((guard.Denied, FileNotFoundError)):
                    guard.supervise(notify)
                launch.assert_called_once_with(JOB)
                notify.assert_called_once_with(b'READY=1\nWATCHDOG=1')
                vm.kill.assert_called_once()
                vm.wait.assert_called_once_with(timeout=2)

    def test_clean_exit_and_vm_error(self):
        for status, expected in [(0, 0), (1, 75)]:
            vm = Mock(returncode=status)
            vm.poll.return_value = status
            with patch.object(guard, 'admit', return_value=JOB), patch.object(guard, 'launch', return_value=vm):
                self.assertEqual(guard.supervise(Mock()), expected)
                vm.kill.assert_not_called()

    def test_configurable_limits_and_bounds(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg = {'memory.max': 8 * guard.GIB, 'memory.swap.max': 0, 'cpu.max': '800000 100000',
                   'cpu.weight': 10, 'pids.max': 256,
                   'io.max': '7:0 rbps=67108864 wbps=67108864 riops=1000 wiops=1000'}
            for key, value in cfg.items():
                (root / key).write_text(str(value))
            # Default commercial caps reject 800% CPU and 64MiB/s I/O
            with self.assertRaises(guard.Denied):
                guard.limits(root, '7:0')
            with patch.dict(os.environ, {
                'OC_POOL_CPU_QUOTA_MAX_PCT': '800',
                'OC_POOL_IO_BPS_MAX': str(64 * 1024 ** 2),
                'OC_POOL_IO_IOPS_MAX': '1000',
            }, clear=False):
                guard.limits(root, '7:0')
                (root / 'cpu.max').write_text('900000 100000')
                with self.assertRaises(guard.Denied):
                    guard.limits(root, '7:0')
                (root / 'cpu.max').write_text('800000 100000')
            # Safety upper bounds rejected
            for bad_env in (
                {'OC_POOL_CPU_QUOTA_MAX_PCT': '2000'},
                {'OC_POOL_CPU_QUOTA_MAX_PCT': '50'},
                {'OC_POOL_IO_BPS_MAX': str(1024 ** 3)},
                {'OC_POOL_IO_IOPS_MAX': '99999'},
            ):
                with patch.dict(os.environ, bad_env, clear=False), self.assertRaises(guard.Denied):
                    guard.limits(root, '7:0')

    def test_non_commercial_headroom_and_env_forwarding(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            (proc / 'pressure').mkdir()
            for name in ('cpu', 'memory', 'io'):
                (proc / 'pressure' / name).write_text('some avg10=0.50 avg60=0.00\n')
            # 8 GiB available: fails commercial (20 GiB) but passes site_db_shared/standalone (7 GiB)
            (proc / 'meminfo').write_text(f'MemAvailable: {8 * 1024 * 1024} kB\n')
            with self.assertRaises(guard.Denied):
                guard.headroom(proc, True)
            with patch.dict(os.environ, {'OC_POOL_HOST_MODE': 'site_db_shared'}, clear=False):
                guard.headroom(proc, True)
                # 5 GiB fails starting (7 GiB) but passes running (2 GiB)
                (proc / 'meminfo').write_text(f'MemAvailable: {5 * 1024 * 1024} kB\n')
                with self.assertRaises(guard.Denied):
                    guard.headroom(proc, True)
                guard.headroom(proc, False)
                # 1 GiB fails running (2 GiB)
                (proc / 'meminfo').write_text(f'MemAvailable: {1 * 1024 * 1024} kB\n')
                with self.assertRaises(guard.Denied):
                    guard.headroom(proc, False)
            # Custom PSI and invalid host_mode / bounds
            (proc / 'meminfo').write_text(f'MemAvailable: {8 * 1024 * 1024} kB\n')
            (proc / 'pressure/io').write_text('some avg10=4.50 avg60=0.00\n')
            with patch.dict(os.environ, {'OC_POOL_HOST_MODE': 'standalone', 'OC_POOL_PSI_IO': '5.0'}, clear=False):
                guard.headroom(proc, True)
            with patch.dict(os.environ, {'OC_POOL_HOST_MODE': 'invalid_mode'}, clear=False), self.assertRaises(guard.Denied):
                guard.headroom(proc, True)
            with patch.dict(os.environ, {'OC_POOL_MEM_ADMIT_GIB': '3', 'OC_POOL_MEM_RUN_GIB': '5'}, clear=False), \
                    self.assertRaises(guard.Denied):
                guard.headroom(proc, True)

        # launch() forwards only validated OC_POOL_VM_VCPUS / OC_POOL_VM_MEMORY_MIB, never secrets
        with patch.object(guard, 'trusted'), \
                patch.object(guard.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=732)), \
                patch.object(guard.grp, 'getgrnam', return_value=SimpleNamespace(gr_gid=751)), \
                patch.object(guard.subprocess, 'Popen') as popen, \
                patch.dict(os.environ, {
                    'OC_POOL_VM_VCPUS': '6',
                    'OC_POOL_VM_MEMORY_MIB': '6144',
                    'SECRET_TOKEN': 'do-not-leak',
                }, clear=False):
            guard.launch(JOB)
            _, params = popen.call_args
            self.assertEqual(params['env'], {
                'PATH': '/usr/bin:/bin',
                'OC_POOL_JOB': JOB,
                'OC_POOL_VM_VCPUS': '6',
                'OC_POOL_VM_MEMORY_MIB': '6144',
            })
        with patch.object(guard, 'trusted'), \
                patch.object(guard.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=732)), \
                patch.object(guard.grp, 'getgrnam', return_value=SimpleNamespace(gr_gid=751)), \
                patch.dict(os.environ, {'OC_POOL_VM_VCPUS': '9'}, clear=False), \
                self.assertRaises(guard.Denied):
            guard.launch(JOB)


if __name__ == '__main__':
    unittest.main()
