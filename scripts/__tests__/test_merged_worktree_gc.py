"""Isolated pressure, deployment exclusion, busy inode and cache regression tests."""
import contextlib
import fcntl
import importlib.util
import io
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('gc_impl', Path(__file__).resolve().parents[1] / 'lib/merged_worktree_gc.py')
gc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gc)


class GuardTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name).resolve()

    def test_streak_recovery(self):
        state = self.root / 'streak'
        with patch.object(gc, 'notify_pressure') as alert:
            self.assertEqual(gc.note_pressure(state, 93, 0), 1)
            alert.assert_not_called()
            self.assertEqual(gc.note_pressure(state, 90, 0), 2)
            alert.assert_called_once()
            self.assertEqual(gc.note_pressure(state, 90, 100), 0)
            self.assertEqual(gc.note_pressure(state, 87, 0), 0)

    def test_ticket_evidence_is_required_for_all_shared_tasks(self):
        meta = {'branch': 'refs/heads/fix/ocv5-1234-gc', 'HEAD': 'f'*40}
        with patch.object(gc, 'git', return_value=b'also OCV5-9876'):
            self.assertFalse(gc.accepted(self.root, self.root/'wt-1234', meta, {'OCV5-1234'}))
            self.assertTrue(gc.accepted(self.root, self.root/'wt-1234', meta,
                                        {'OCV5-1234', 'OCV5-9876'}))
        with patch.object(gc.subprocess, 'check_output', side_effect=OSError):
            self.assertEqual(gc.accepted_tickets(), set())

    def test_watch_alert_spools_without_network_flush(self):
        with patch.object(gc.syslog, 'syslog'), patch.object(gc.subprocess, 'run') as cmd:
            gc.notify_pressure('test-only')
            self.assertIn('worktree_gc_pressure', cmd.call_args.args[0])
            self.assertNotIn('--flush', cmd.call_args.args[0])

    def test_lock_and_phase(self):
        for name in ('deploy.lock', 'deploy.lock.prewarm', 'prepare.lock'):
            (self.root/name).touch()
        with patch.object(gc, 'RUN', self.root):
            with (self.root/'prepare.lock').open() as f:
                fcntl.flock(f, fcntl.LOCK_EX)
                with self.assertRaises(SystemExit) as cm, gc.release_guard(True):
                    self.fail('prepare lock not respected')
                self.assertEqual(cm.exception.code, 75)
            phase = self.root/'cutover-survivor.state'
            phase.write_text('phase=flipping\n')
            with self.assertRaises(SystemExit), gc.release_guard(True):
                self.fail('cutover phase not respected')
            phase.write_text('phase=committed\n')
            with gc.release_guard(True):
                pass

    def test_competing_dependency_install_changes_fence(self):
        deps = self.root/'node_modules'/'@scope'
        deps.mkdir(parents=True)
        before = gc.dependency_fence([self.root])
        (deps/'new-link').symlink_to(self.root)
        self.assertNotEqual(before, gc.dependency_fence([self.root]))

    def test_real_open_file_and_nested_write(self):
        p = self.root/'nested'
        p.mkdir()
        file = p/'write'
        file.touch()
        with file.open():
            paths, inodes = gc.references(False)
            self.assertIn(str(file), paths)
            with self.assertRaisesRegex(gc.Skip, 'open'):
                gc.digest_tree(self.root, inodes, float('inf'))
        with self.assertRaisesRegex(gc.Skip, 'nested-recent'):
            gc.digest_tree(self.root, set(), time.time() - 3600)

    def test_hourly_only_at_pressure(self):
        args = gc.argparse.Namespace(scheduled=True)
        with patch.object(gc, 'disk', return_value=84), patch.object(gc.time, 'gmtime', return_value=time.gmtime(3600)):
            with contextlib.redirect_stdout(io.StringIO()) as out:
                gc.collect(args, self.root, True)
            self.assertIn('six-hour', out.getvalue())

    def test_cache_age_identity_and_heads(self):
        tsx, seeds = self.root/'tsx', self.root/'tsc'
        tsx.mkdir()
        seeds.mkdir()
        now = time.time()
        old = now - 9 * 86400
        paths = [tsx / ('100-' + ch * 40) for ch in 'abcdef']
        for f in paths[:-1]:
            f.write_bytes(b'x')
            os.utime(f, (old, old))
        paths[-1].symlink_to(paths[0])
        os.utime(paths[1], (now, old))
        os.link(paths[2], tsx/'hardlink')
        names = ['1'*40, '2'*40, '3'*40]
        for name in names:
            leaf = seeds/name/'packages/p/dist-types/test.d.ts'
            leaf.parent.mkdir(parents=True)
            leaf.touch()
            os.utime(leaf, (old, old))
            os.utime(seeds/name, (old, old))
        (seeds/names[2]/'packages/unexpected.txt').touch()
        st = paths[3].stat()
        refs = {str(paths[4])}, {(st.st_dev, st.st_ino)}
        with patch.multiple(gc, TSX=tsx, SEEDS=seeds), patch.object(
                gc, 'worktrees', return_value=[(self.root, {'HEAD': names[1]})]), patch.object(
                gc, 'CACHE_OWNER', os.getuid()):
            gc.sweep_cache(self.root, False, now, refs)
            self.assertTrue(paths[0].exists())
            gc.sweep_cache(self.root, True, now, refs)
            self.assertFalse(paths[0].exists())
            self.assertTrue(all(f.exists() for f in paths[1:5]))
            self.assertTrue(paths[-1].is_symlink())
            self.assertFalse((seeds/names[0]/'packages/p/dist-types/test.d.ts').exists())
            for name in names[1:]:
                self.assertTrue((seeds/name/'packages/p/dist-types/test.d.ts').exists())


if __name__ == '__main__':
    unittest.main()
