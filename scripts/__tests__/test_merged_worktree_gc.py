"""Isolated pressure, deployment exclusion, busy inode and cache regression tests."""
import contextlib
import fcntl
import importlib.util
import io
import json
import os
from pathlib import Path
import re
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

    def test_ticket_evidence_is_required_for_tagged_tasks_and_untagged_trees_are_allowed(self):
        meta = {'branch': 'refs/heads/fix/ocv5-1234-gc', 'HEAD': 'f'*40}
        with patch.object(gc, 'git', return_value=b'also OCV5-9876'):
            self.assertFalse(gc.accepted(self.root, self.root/'wt-1234', meta, {'OCV5-1234'}))
            self.assertTrue(gc.accepted(self.root, self.root/'wt-1234', meta,
                                        {'OCV5-1234', 'OCV5-9876'}))
        # Clean merged worktrees without an OCV5-NNN ticket prefix are allowed.
        untagged = {'branch': 'refs/heads/feat/build-pool-cleanup', 'HEAD': 'a'*40}
        self.assertTrue(gc.accepted(self.root, self.root/'wt-plan-a-buildpool', untagged, set()))
        with patch.object(gc.subprocess, 'check_output', side_effect=OSError):
            self.assertEqual(gc.accepted_tickets(), set())

    def test_pages_are_bounded_and_fresh(self):
        def page(*ids, total=5):
            return json.dumps({'total': total, 'items': [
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
        # Total growing mid-pagination no longer drops the entire done set.
        with patch.object(gc, 'TICKET_PAGE', 2), patch.object(
                gc.subprocess, 'check_output', side_effect=[page(5, 4, total=4), page(3, 2, total=5)]):
            self.assertTrue(want <= gc.accepted_tickets(want))
        with patch.multiple(gc, TICKET_PAGE=2, MAX_PAGES=1), patch.object(
                gc.subprocess, 'check_output', return_value=page(5, 4)) as cmd:
            self.assertNotIn('OCV5-2', gc.accepted_tickets(want))
            cmd.assert_called_once()
        for bad in (page(3, 2).replace('done', 'running'),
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

    def _screen(self, rows, setup=None):
        # Synthetic personal discovery, never running the host CLI or removing a tree.
        work = self.root / 'workspace'
        trees = {}
        for name in rows:
            wt = work / name
            wt.mkdir(parents=True)
            gd = self.root / 'worktrees' / name
            gd.mkdir(parents=True)
            (gd / 'gitdir').write_text(str(wt / '.git'))
            trees[wt] = {'branch': 'refs/heads/test', 'HEAD': 'f'*40}
        if setup:
            setup(work)

        def git(wt, *args):
            if args[0] == 'log':
                return b'OCV5-12 OCV5-13'
            case = rows[wt.name]
            if args[0] == 'status':
                return {'dirty': b'?? work.txt\0', 'ignored': b'!! private/\0'}.get(case, b'')
            if '--others' in args:
                return b'node_modules/a/cert.pem\0' if case == 'sensitive' else b''
            if '--stage' in args:
                return b'160000 module\0' if case == 'submodule' else b''
            self.fail(args)

        args = gc.argparse.Namespace(target_branch=None, merged_oids_file=None, min_age_hours=None,
                                    keep=[], apply=False, scheduled=False, reviewed=None)
        out = io.StringIO()
        with contextlib.ExitStack() as stack:
            stack.enter_context(contextlib.redirect_stdout(out))
            stack.enter_context(patch.object(gc, 'WORK', work))
            stack.enter_context(patch.object(Path, 'cwd', return_value=self.root/'runner'))
            stack.enter_context(patch.object(gc.time, 'time', return_value=100000))
            stack.enter_context(patch.object(gc, 'lines', side_effect=lambda w, *a: [
                str(self.root if w == self.root else self.root/'worktrees'/w.name)]))
            stack.enter_context(patch.object(gc, 'git', side_effect=git))
            stack.enter_context(patch.object(gc, 'activity', side_effect=lambda w, *a:
                                             99999.5 if rows[w.name] == 'recent' else 0))
            for key, result in (
                    ('disk', 96), ('worktrees', trees), ('target_ref', ('origin/'+gc.TRUNK, 'f'*40)),
                    ('merged_oids', set()), ('proof', 'ancestor'), ('references', (set(), set())),
                    ('accepted_tickets', {'OCV5-12', 'OCV5-13'}), ('verify', [])):
                stack.enter_context(patch.object(gc, key, return_value=result))
            sweep = stack.enter_context(patch.object(gc, 'sweep_cache', return_value=0))
            incoming = stack.enter_context(patch.object(gc, 'incoming', wraps=gc.incoming))
            gc.collect(args, self.root, True)
            sweep.assert_called_once_with(self.root, False, 100000, (set(), set()))
        return out.getvalue(), incoming

    def test_personal_vetoes_avoid_full_reverse_walk_and_explain_holds(self):
        text, incoming = self._screen({
            'wt-12': 'dirty', 'wt-12-i': 'ignored', 'wt-12-s': 'sensitive',
            'wt-12-m': 'submodule', 'wt-12-r': 'recent', 'wt-14': 'missing',
        })
        incoming.assert_not_called()
        for reason in ('dirty', 'ignored', 'sensitive', 'submodule'):
            self.assertIn('[SKIP:' + reason + ']', text)
        self.assertIn('wt-14 missingDone=OCV5-14', text)
        self.assertIn('wt-12-r recheckUTC=1970-01-02T09:46:40Z', text)
        self.assertIn('accepted=4 candidates=0 reverseRoots=0', text)
        self.assertIn('eligible=0', text)
        # Clean merged worktree without OCV5-NNN prefix is admitted as a candidate.
        untagged_text, untagged_incoming = self._screen({'wt-unassigned': 'ok'})
        untagged_incoming.assert_called_once()
        self.assertIn('accepted=1 candidates=1', untagged_text)
        self.assertIn('eligible=1', untagged_text)

    def test_cross_tree_fence_can_only_reject_a_direct_donor(self):
        def setup(work):
            deps = work/'wt-13'/'node_modules'/'@test'
            deps.mkdir(parents=True)
            (deps/'donor').symlink_to(gc.ALIAS/'wt-12'/'node_modules'/'lib')
        text, incoming = self._screen({'wt-12': 'ok', 'wt-13': 'dirty'}, setup)
        incoming.assert_not_called()
        self.assertIn('[SKIP:referenced]', text)

    def test_any_survivor_requires_all_roots_including_rejected_consumers(self):
        def setup(work):
            deps = work/'wt-12'/'node_modules'
            deps.mkdir()
            (deps/'self').symlink_to('../packages/a')
            (work/'wt-13'/'not-a-dep').symlink_to(work/'wt-12'/'nested')
        text, incoming = self._screen({'wt-12': 'ok', 'wt-13': 'dirty'}, setup)
        incoming.assert_called_once()
        self.assertEqual({p.name for p in incoming.call_args.args[0]}, {'wt-12', 'wt-13'})
        self.assertIn('candidates=1 reverseRoots=2', text)
        self.assertIn('[SKIP:referenced]', text)
        self.assertIn('eligible=0', text)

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

    def test_cross_namespace_container_and_host_gitdirs_and_exit128_resilience(self):
        git_env = dict(
            os.environ,
            GIT_AUTHOR_NAME='Test',
            GIT_AUTHOR_EMAIL='test@example.com',
            GIT_COMMITTER_NAME='Test',
            GIT_COMMITTER_EMAIL='test@example.com',
            GIT_CONFIG_NOSYSTEM='1',
            GIT_CONFIG_GLOBAL='/dev/null',
        )

        def run_git(cwd, *cmd):
            return gc.subprocess.check_output(['git', '-C', str(cwd), *cmd], env=git_env).decode().strip()

        host_ws = self.root / 'host_vol' / 'workspace'
        fake_container_ws = self.root / 'unmounted_container' / 'workspace'
        repo = host_ws / 'main-repo'
        repo.mkdir(parents=True)
        run_git(repo, 'init', '-q', '-b', gc.TRUNK)
        (repo / 'README.md').write_text('trunk\n')
        run_git(repo, 'add', 'README.md')
        run_git(repo, 'commit', '-qm', 'init')

        wt_container = host_ws / 'wt-ocv5-container-view'
        wt_rel = host_ws / 'wt-ocv5-relative-view'
        wt_broken = host_ws / 'wt-ocv5-broken-128'
        run_git(repo, 'worktree', 'add', '-q', '-b', 'fix/container-view', str(wt_container), gc.TRUNK)
        run_git(repo, 'worktree', 'add', '-q', '-b', 'fix/relative-view', str(wt_rel), gc.TRUNK)
        run_git(repo, 'worktree', 'add', '-q', '-b', 'fix/broken-view', str(wt_broken), gc.TRUNK)

        old = time.time() - 72 * 3600
        for wt in (wt_container, wt_rel, wt_broken):
            gd = Path(run_git(wt, 'rev-parse', '--absolute-git-dir'))
            log = gd / 'logs/HEAD'
            log.write_text(re.sub(r'> \d+ ([+-]\d{4})', rf'> {int(old)} \1', log.read_text()))
            for p in (wt, gd / 'HEAD', gd / 'index', log):
                if p.exists():
                    os.utime(p, (old, old))

        # Rewrite wt_container to container-perspective paths in BOTH .git and worktrees/<id>/gitdir
        gd_container = Path(run_git(wt_container, 'rev-parse', '--absolute-git-dir'))
        container_gd_str = str(fake_container_ws / gd_container.relative_to(host_ws))
        container_dot_str = str(fake_container_ws / wt_container.relative_to(host_ws) / '.git')
        (wt_container / '.git').write_text(f'gitdir: {container_gd_str}\n')
        (gd_container / 'gitdir').write_text(f'{container_dot_str}\n')
        os.utime(wt_container, (old, old))

        # Rewrite wt_rel .git to a relative gitdir pointer
        gd_rel = Path(run_git(wt_rel, 'rev-parse', '--absolute-git-dir'))
        (wt_rel / '.git').write_text(f'gitdir: {os.path.relpath(gd_rel, wt_rel)}\n')
        os.utime(wt_rel, (old, old))

        # Corrupt wt_broken .git to point to a truly non-existent gitdir (triggers git exit 128)
        (wt_broken / '.git').write_text('gitdir: /nonexistent/foreign/gitdir/worktrees/wt-broken\n')
        os.utime(wt_broken, (old, old))

        args_dry = gc.argparse.Namespace(
            target_branch=gc.TRUNK, merged_oids_file=None, min_age_hours=24,
            keep=[], apply=False, scheduled=False, reviewed=None)
        out_dry = io.StringIO()
        # Use non-WORK parent alias test first (personal=False checks not wt.is_relative_to(WORK))
        other_host = self.root / 'other_host_vol'
        with patch.multiple(gc, WORK=host_ws, ALIAS=fake_container_ws):
            # Bidirectional translation works in both directions
            self.assertEqual(gc.translate_ws(container_gd_str), str(gd_container))
            # Verify non-personal dry-run by patching WORK check while keeping translation active
            with patch.object(Path, 'is_relative_to', return_value=False), contextlib.redirect_stdout(out_dry):
                gc.collect(args_dry, repo, False)
        dry_log = out_dry.getvalue()
        self.assertIn('[DRY-RUN]', dry_log)
        self.assertIn('wt-ocv5-container-view', dry_log)
        self.assertIn('wt-ocv5-relative-view', dry_log)
        self.assertIn('[SKIP:git-error]', dry_log)
        # Dry-run must NOT mutate wt_container/.git on disk
        self.assertIn(str(fake_container_ws), (wt_container / '.git').read_text())

        # Now apply removal: eligible container-view and relative-view are cleanly removed; broken-128 is skipped without crash
        args_apply = gc.argparse.Namespace(
            target_branch=gc.TRUNK, merged_oids_file=None, min_age_hours=24,
            keep=[], apply=True, scheduled=False, reviewed=None)
        out_apply = io.StringIO()
        with patch.multiple(gc, WORK=host_ws, ALIAS=fake_container_ws), \
                patch.object(Path, 'is_relative_to', return_value=False), \
                contextlib.redirect_stdout(out_apply):
            gc.collect(args_apply, repo, False)
        apply_log = out_apply.getvalue()
        self.assertIn('removed=2', apply_log)
        self.assertFalse(wt_container.exists())
        self.assertFalse(wt_rel.exists())
        self.assertTrue(wt_broken.exists())

        # Reverse direction: host-perspective path translated inside container perspective
        with patch.multiple(gc, WORK=fake_container_ws, ALIAS=host_ws):
            host_style = str(fake_container_ws / 'main-repo')
            self.assertEqual(gc.translate_ws(host_style), str(repo))


if __name__ == '__main__':
    unittest.main()
