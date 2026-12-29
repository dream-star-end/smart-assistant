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

    def test_unrelated_compute_slots_do_not_block_gc_commit(self):
        for pool in ('heavy', 'medium'):
            with self.subTest(pool=pool), (self.slots / (pool + '-1.lock')).open() as held:
                fcntl.flock(held, EX)
                self.commit()
        meta = self.slots / 'heavy-12.meta'
        meta.touch()
        self.commit()
        self.assertEqual(self.run.call_count, 3)
        self.assert_released()

    def test_registered_lease_does_not_block_but_granted_or_deploy_lock_blocks(self):
        with sqlite3.connect(self.args[1]) as conn:
            conn.execute("INSERT INTO lease VALUES('deploy:selfhost', 'registered')")
        conn.close()
        self.commit()
        self.assertEqual(self.run.call_count, 1)

        with sqlite3.connect(self.args[1]) as conn:
            conn.execute("INSERT INTO lease VALUES('deploy:selfhost', 'granted')")
        conn.close()
        with self.assertRaisesRegex(gc.Skip, 'release active or granted'):
            self.commit()

        with sqlite3.connect(self.args[1]) as conn:
            conn.execute("DELETE FROM lease")
        conn.close()
        with self.deploy.open() as held:
            fcntl.flock(held, EX)
            with self.assertRaisesRegex(gc.Skip, 'busy: deploy.lock'):
                self.commit()
        self.assertEqual(self.run.call_count, 1)

    def test_normal_idle_psi_admits_and_high_or_malformed_psi_skips(self):
        (self.root / 'io').write_text('some avg10=5.46\nfull avg10=4.34 avg60=1.20\n')
        (self.root / 'memory').write_text('some avg10=1.50\nfull avg10=0.99 avg60=0.10\n')
        self.commit()
        self.assertEqual(self.run.call_count, 1)

        for resource, value in (
            ('io', ''),
            ('io', 'some avg10=0.00'),
            ('io', 'full avg10=15.00'),
            ('io', 'full avg10=0.00\nfull avg10=0.00'),
            ('memory', 'full avg10=5.00'),
        ):
            with self.subTest(resource=resource, value=value):
                (self.root / 'io').write_text('full avg10=0.50\n')
                (self.root / 'memory').write_text('full avg10=0.50\n')
                (self.root / resource).write_text(value)
                with self.assertRaisesRegex(gc.Skip, 'pressure'):
                    self.commit()
        self.assertEqual(self.run.call_count, 1)

    def test_queued_work_and_release_fence_remain_intact(self):
        def check(*args, **kwargs):
            self.assert_fenced()
            self.assertTrue(kwargs['close_fds'])
            self.assertIn('25s', args[0])
            return self.run.return_value

        self.run.side_effect = check
        self.commit()
        self.assertEqual(self.run.call_count, 1)
        self.assert_released()


if __name__ == '__main__':
    unittest.main()
