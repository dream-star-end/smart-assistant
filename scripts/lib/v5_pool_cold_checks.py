"""Offline cold CAS policy checks: temporary unit tree and fake systemd only."""
from contextlib import redirect_stdout
import importlib.util
import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('cold', Path(__file__).with_name('v5_pool_cold.py'))
cold = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cold)


class Cold(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        root = Path(d.name).resolve()
        for name in ('BASE', 'RUNTIME', 'DROP', 'GROUP'):
            self.enterContext(patch.object(cold, name, root / getattr(cold, name).relative_to('/')))
        cold.BASE.parent.mkdir(parents=True)
        cold.BASE.write_text('[Service]\nMemoryMax=1G\n')
        cold.RUNTIME.parent.mkdir(parents=True)
        cold.RUNTIME.write_text('# transient\n[Service]\nMemoryMax=' + cold.CAP + '\n')
        cold.GROUP.mkdir(parents=True)
        (cold.GROUP / 'memory.events').write_text('oom 0\noom_kill 0\n')
        (cold.GROUP / 'memory.max').write_text(cold.CAP + '\n')
        self.host = self.enterContext(patch.object(cold.socket, 'gethostname', return_value='v3-dev-sg'))
        self.enterContext(patch.object(cold.os, 'geteuid', return_value=0))
        # The CI user owns the synthetic tree; retain all file-type and mode checks.
        lstat = Path.lstat

        def owned(path):
            fields = list(lstat(path))
            fields[4] = 0
            return os.stat_result(fields)

        self.enterContext(patch.object(Path, 'lstat', owned))
        self.enterContext(patch.object(cold, 'ctl', self.ctl))
        self.enterContext(redirect_stdout(io.StringIO()))
        self.reloads = 0
        self.pid_changed = False
        self.drift = {}

    def ctl(self, *args):
        if args == ('daemon-reload',):
            self.reloads += 1
            return ''
        self.assertEqual(args, ('show', '--property=' + ','.join(cold.PROPS), cold.UNIT))
        managed = cold.DROP.exists()
        (cold.GROUP / 'io.weight').write_text('default ' + ('80' if managed else '100') + '\n')
        paths = ' '.join(str(p) for p in [cold.DROP, cold.RUNTIME] if p.exists())
        info = dict(Id=cold.UNIT, FragmentPath=str(cold.BASE), ControlGroup='/system.slice/' + cold.UNIT,
                    ActiveState='active', SubState='running', MainPID=12 if self.pid_changed and managed else 11,
                    NRestarts=21, InvocationID='test', NeedDaemonReload='no', MemoryMax=cold.CAP,
                    IOWeight='80' if managed else '[not set]', DropInPaths=paths)
        info.update(self.drift)
        return '\n'.join(f'{k}={v}' for k, v in info.items())

    def test_persist_idempotent_and_rollback(self):
        baseline = [p.read_bytes() for p in (cold.BASE, cold.RUNTIME)]
        cold.execute('dry-run')
        self.assertFalse(cold.DROP.parent.exists())
        with self.assertRaises(RuntimeError):
            cold.execute('verify')
        for action in ('apply', 'apply', 'verify'):
            cold.execute(action)
        self.assertEqual(self.reloads, 1)
        self.assertEqual(cold.DROP.read_text().splitlines()[1:],
                         ['[Service]', 'MemoryMax=6442450944', 'IOWeight=80'])
        cold.execute('rollback')
        self.assertFalse(cold.DROP.exists())
        self.assertEqual(self.reloads, 2)
        self.assertEqual([p.read_bytes() for p in (cold.BASE, cold.RUNTIME)], baseline)

    def test_post_reboot_keeps_cap(self):
        cold.execute('apply')
        cold.RUNTIME.unlink()
        cold.execute('verify')
        with self.assertRaises(RuntimeError):
            cold.execute('rollback')
        self.assertEqual(cold.DROP.read_bytes(), cold.POLICY)

    def test_unverified_inputs_refused(self):
        self.host.return_value = 'different-host'
        with self.assertRaises(RuntimeError):
            cold.execute('apply')
        self.host.return_value = 'v3-dev-sg'
        for change in (dict(NeedDaemonReload='yes'), dict(ActiveState='inactive'), dict(Id='different.service'),
                       dict(DropInPaths='/other.conf'), dict(MemoryMax='3221225472'), dict(IOWeight='50')):
            self.drift = change
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                cold.execute('apply')
        self.drift = {}
        cold.RUNTIME.write_text('[Service]\nMemoryMax=3G\n')
        with self.assertRaises(RuntimeError):
            cold.execute('apply')
        self.assertEqual(self.reloads, 0)
        self.assertFalse(cold.DROP.exists())

    def test_refuse_unowned_or_linked_policy(self):
        cold.DROP.parent.mkdir()
        cold.DROP.write_text('managed elsewhere')
        with self.assertRaises(RuntimeError):
            cold.execute('apply')
        self.assertEqual(cold.DROP.read_text(), 'managed elsewhere')
        cold.DROP.unlink()
        cold.DROP.symlink_to(cold.RUNTIME)
        with self.assertRaises(RuntimeError):
            cold.execute('rollback')
        self.assertEqual(self.reloads, 0)
        self.assertTrue(cold.DROP.is_symlink())

    def test_identity_drift_undo(self):
        self.pid_changed = True
        with self.assertRaisesRegex(RuntimeError, 'identity'):
            cold.execute('apply')
        self.assertEqual(self.reloads, 2)
        self.assertFalse(cold.DROP.exists())


if __name__ == '__main__':
    unittest.main()
