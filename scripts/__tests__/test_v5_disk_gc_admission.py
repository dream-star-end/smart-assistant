"""No real host locks, Docker commands or deletions in this handoff drill."""
import fcntl
import importlib.util
import io
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    'disk_guard', Path(__file__).resolve().parents[1] / 'lib/v5_disk_gc_guard.py')
gc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gc)
EX = fcntl.LOCK_EX | fcntl.LOCK_NB


class Handoff(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.slots = self.root / 'slots'
        self.slots.mkdir(mode=0o700)
        self.deploy = self.root / 'deploy.lock'
        self.release = [self.deploy, self.root / 'prepare.lock', self.root / 'deploy.lock.prewarm']
        for file in self.release:
            file.touch()
        for pool in ('heavy', 'medium'):
            (self.slots / (pool + '-1.lock')).touch()
        for name in ('io', 'memory'):
            (self.root / name).write_text('some avg10=12.14\nfull avg10=0.99 avg60=0.12\n')
        db = self.root / 'lease.db'
        with sqlite3.connect(db) as conn:
            conn.executescript('CREATE TABLE train(resource,status); CREATE TABLE lease(resource,status);')
        conn.close()
        self.args = (self.deploy, db, self.root / 'state', self.root)
        for change in (patch.multiple(gc, PERSONAL_DEPLOY=self.deploy,
                                      SLOTS=self.slots, PRESSURE=self.root),
                       patch.object(gc.signal, 'alarm')):
            change.start()
            self.addCleanup(change.stop)
        gc.guard('probe', *self.args)
        runner = patch.object(gc.subprocess, 'run')
        self.run = runner.start()
        self.addCleanup(runner.stop)
        self.run.return_value.returncode = 0

    def commit(self):
        with patch.object(gc.sys, 'stdin') as src:
            src.buffer = io.BytesIO(b'commit_gc() { :; }\ncommit_gc </dev/null\n')
            gc.guard('commit', *self.args)

    def assert_released(self):
        for lock in self.release:
            with lock.open() as handle:
                fcntl.flock(handle, EX)

    def assert_fenced(self):
        for path in self.release:
            with path.open() as reader, self.assertRaises(BlockingIOError):
                fcntl.flock(reader, fcntl.LOCK_SH | fcntl.LOCK_NB)

    def test_busy_before_handoff_never_acquires_deploy(self):
        for pool in ('heavy', 'medium'):
            with self.subTest(pool=pool), (self.slots / (pool + '-1.lock')).open() as held, \
                    patch.object(gc, 'try_lock', wraps=gc.try_lock) as take:
                fcntl.flock(held, EX)
                with self.assertRaisesRegex(gc.Skip, 'busy: ' + pool):
                    self.commit()
                self.assertFalse(any(c.args[1] in self.release for c in take.call_args_list))
        self.run.assert_not_called()

    def test_new_compiler_between_checks_wins_even_before_meta_publish(self):
        original = gc.compute_idle
        with (self.slots / 'heavy-1.lock').open() as held:
            def race():
                if check.call_count == 1:
                    self.assert_released()
                else:
                    self.assert_fenced()
                original()
                fcntl.flock(held, EX)
            with patch.object(gc, 'compute_idle', side_effect=race) as check:
                with self.assertRaisesRegex(gc.Skip, 'busy: heavy'):
                    self.commit()
                self.assertEqual(check.call_count, 2)
        self.assert_released()
        self.run.assert_not_called()

    def test_queued_work_does_not_starve_commit_and_no_selector_is_held(self):
        def check(*args, **kwargs):
            self.assert_fenced()
            for path in self.slots.glob('*.lock'):
                with path.open() as handle:
                    fcntl.flock(handle, EX)
            self.assertTrue(kwargs['close_fds'])
            self.assertIn('25s', args[0])
            return self.run.return_value

        self.run.side_effect = check
        for ticket in ('heavy.wait.1', 'medium.wait.2', 'compiler.queue.3'):
            with (self.slots / ticket).open('w') as waiter:
                fcntl.flock(waiter, EX)
                self.commit()
        self.assertEqual(self.run.call_count, 3)
        self.assertFalse(list(self.slots.glob('*.admission')))
        self.assert_released()

    def test_detached_meta_even_without_a_lock_is_not_idle(self):
        meta = self.slots / 'heavy-12.meta'
        meta.touch()
        with self.assertRaisesRegex(gc.Skip, 'detached'):
            self.commit()
        self.assertTrue(meta.exists())
        self.run.assert_not_called()

    def test_pressure_unknown_or_busy_skips(self):
        for value in ('', 'some avg10=0.00', 'full avg10=1.00', 'full avg10=0.00\nfull avg10=0.00'):
            with self.subTest(value=value):
                (self.root / 'io').write_text(value)
                with self.assertRaisesRegex(gc.Skip, 'pressure'):
                    self.commit()
        self.run.assert_not_called()

    def test_never_follows_a_symlink(self):
        (self.slots / 'medium-3.lock').symlink_to(self.deploy)
        with self.assertRaisesRegex(gc.Skip, 'unsafe'):
            self.commit()
        self.assert_released()
        self.run.assert_not_called()


if __name__ == '__main__':
    unittest.main()
