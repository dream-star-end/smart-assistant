"""Isolated pressure, deployment exclusion, busy inode and cache regression tests."""
import contextlib
import fcntl
import importlib.util
import io
import json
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

    def test_pages_are_bounded_and_fresh(self):
        def page(*ids):
            return json.dumps({'total': 5, 'items': [
                {'identifier': 'OCV5-' + str(i), 'status': 'done'} for i in ids]})

        want = {'OCV5-5', 'OCV5-2'}
        # A second independent snapshot omits a previously accepted shared task.
        sequence = [page(5, 4), page(3, 2), page(5, 4), page(3, 6), page(1)]
        with patch.object(gc, 'TICKET_PAGE', 2), patch.object(
                gc.subprocess, 'check_output', side_effect=sequence) as cmd:
            self.assertTrue(want <= gc.accepted_tickets(want))
            self.assertFalse(want <= gc.accepted_tickets(want))
            self.assertEqual([c.args[0][-1] for c in cmd.call_args_list], ['0', '2', '0', '2', '4'])
            self.assertIn('--project-id', cmd.call_args.args[0])
        with patch.multiple(gc, TICKET_PAGE=2, MAX_PAGES=1), patch.object(
                gc.subprocess, 'check_output', return_value=page(5, 4)) as cmd:
            self.assertNotIn('OCV5-2', gc.accepted_tickets(want))
            cmd.assert_called_once()
        for bad in (page(5, 4), page(3), page(3, 2).replace('done', 'running'),
                    page(3, 2).replace('OCV5-', 'FOREIGN-'), b'{', OSError()):
            with patch.object(gc, 'TICKET_PAGE', 2), patch.object(
                    gc.subprocess, 'check_output', side_effect=[page(5, 4), bad]):
                self.assertEqual(gc.accepted_tickets(want), set())
        with patch.object(gc.time, 'monotonic', side_effect=[0, 46]), patch.object(
                gc.subprocess, 'check_output') as cmd:
            self.assertEqual(gc.accepted_tickets(want), set())
            cmd.assert_not_called()

    def test_early_cache_is_scheduled_pressure_only_and_keeps_fences(self):
        args = gc.argparse.Namespace(scheduled=True, reviewed=None, apply=True)
        for name in ('deploy.lock', 'prepare.lock', 'deploy.lock.prewarm'):
            (self.root/name).touch()
        with patch.object(gc, 'RUN', self.root), patch.object(gc, 'references') as refs, \
                patch.object(gc, 'sweep_cache', return_value=15) as sweep, \
                patch.object(gc, 'free', side_effect=[60, 70]):
            for flag, value in [('reviewed',['only-this']), ('scheduled',False), ('apply',False)]:
                with patch.object(args,flag,value):
                    self.assertIsNone(gc.early_cache(args,self.root,True,95,42))
            self.assertIsNone(gc.early_cache(args,self.root,True,87,42))
            self.assertIsNone(gc.early_cache(args,self.root,False,95,42))
            with (self.root/'deploy.lock').open() as held:
                fcntl.flock(held,fcntl.LOCK_EX)
                with self.assertRaises(gc.ReleaseBusy):
                    gc.early_cache(args,self.root,True,95,42)
            refs.side_effect = gc.ReleaseBusy(75)
            with self.assertRaises(gc.ReleaseBusy):
                gc.early_cache(args,self.root,True,95,42)
            sweep.assert_not_called()
            refs.side_effect = None
            refs.return_value = (set(),set())
            self.assertEqual(gc.early_cache(args,self.root,True,95,42),(15,10))
            refs.assert_called_with(True,True)
            sweep.assert_called_once_with(self.root,True,42,refs.return_value)

    def test_pressure_retry_releases_all_locks_before_sleep(self):
        args = gc.argparse.Namespace(scheduled=True, reviewed=None)
        files = [self.root/name for name in ('deploy.lock', 'deploy.lock.prewarm',
                                              'prepare.lock', 'worktree-gc.lock')]
        for f in files:
            f.touch()
        with files[1].open() as held:
            fcntl.flock(held, fcntl.LOCK_EX)

            def wait(_):
                fcntl.flock(held, fcntl.LOCK_UN)
                for file in files:
                    with file.open() as probe:
                        fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)

            with patch.object(gc, 'RUN', self.root), patch.object(gc, 'disk', return_value=88), \
                    patch.object(gc, 'references') as refs, patch.object(gc, 'collect') as collect, \
                    patch.object(gc.time, 'sleep', side_effect=wait) as sleep:
                gc.apply_personal(args, self.root)
                sleep.assert_called_once_with(90)
                refs.assert_called_once_with(True, True)
                collect.assert_called_once_with(args, self.root, True)

    def test_only_busy_preflight_retries_and_only_once(self):
        args = gc.argparse.Namespace(scheduled=True, reviewed=None)
        for name in ('deploy.lock', 'prepare.lock', 'deploy.lock.prewarm'):
            (self.root/name).touch()
        with patch.object(gc, 'RUN', self.root), patch.object(gc, 'disk', return_value=93) as pct, \
                patch.object(gc, 'references', side_effect=gc.ReleaseBusy(75)) as refs, \
                patch.object(gc, 'collect') as collect, patch.object(gc.time, 'sleep') as sleep:
            self.assertEqual(gc.apply_personal(args, self.root), 75)
            self.assertEqual(refs.call_count, 2)
            sleep.assert_called_once_with(90)
            pct.side_effect = [90, 87]
            self.assertEqual(gc.apply_personal(args, self.root), 75)
            self.assertEqual(refs.call_count, 3)
            pct.side_effect = None
            sleep.reset_mock()
            with (self.root/'worktree-gc.lock').open() as held:
                fcntl.flock(held, fcntl.LOCK_EX)
                self.assertEqual(gc.apply_personal(args, self.root), 75)
            with (self.root/'deploy.lock').open() as held:
                fcntl.flock(held, fcntl.LOCK_EX)
                for args.scheduled, args.reviewed, pct.return_value in (
                        (False, None, 95), (True, ['token'], 95), (True, None, 87)):
                    self.assertEqual(gc.apply_personal(args, self.root), 75)
            pct.return_value = 93
            phase = self.root/'cutover-survivor.state'
            phase.write_text('phase=mutated\n')
            with self.assertRaises(SystemExit):
                gc.apply_personal(args, self.root)
            collect.assert_not_called()
            phase.write_text('phase=committed\n')
            refs.side_effect = None
            collect.side_effect = gc.ReleaseBusy(75)
            with self.assertRaises(gc.ReleaseBusy):
                gc.apply_personal(args, self.root)
            collect.assert_called_once()
            sleep.assert_not_called()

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
