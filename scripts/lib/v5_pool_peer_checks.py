"""Offline checks for OCV5-1466. No host connection, downloads or real permit."""
from contextlib import contextmanager, redirect_stdout, redirect_stderr, ExitStack
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('peer', Path(__file__).with_name('v5_pool_peer.py'))
peer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(peer)
REQ = dict(v=1, nonce='a' * 32, profile='kernel', snapshot={'tree': 'a' * 40})


@contextmanager
def project():
    with tempfile.TemporaryDirectory() as tmp:
        cwd = Path.cwd()
        try:
            os.chdir(tmp)
            yield Path.cwd()
        finally:
            os.chdir(cwd)


class Snapshot(unittest.TestCase):
    def test_staged_only(self):
        with project():
            def git(*args):
                return subprocess.check_output(['/usr/bin/git', '-c', 'user.name=fixture',
                                                '-c', 'user.email=fixture@example.invalid',
                                                '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
                                                *args], stderr=subprocess.DEVNULL,
                                               env={'PATH': peer.PATH, 'HOME': str(Path.cwd()),
                                                    'GIT_CONFIG_NOSYSTEM': '1'}).decode().strip()
            git('init', '-q')
            Path('.gitignore').write_text('/node_modules/\n')
            Path('node_modules/typescript').mkdir(parents=True)
            Path('node_modules/typescript/package.json').write_text('{"version":"5.8.1"}')
            Path('package-lock.json').write_text('{}')
            code = Path('file')
            code.write_text('source')
            git('add', '.')
            git('commit', '-qm', 'fixture')
            # Simulate another writer: our read must neither need nor alter its lock.
            marker = Path('.git/index.lock')
            marker.write_text('in progress')
            before = Path('.git/index').read_bytes()
            seen = peer.snapshot()
            self.assertEqual(marker.read_text(), 'in progress')
            self.assertEqual(Path('.git/index').read_bytes(), before)
            marker.unlink()
            self.assertEqual(set(seen), {'tree', 'base', 'lock', 'node', 'npm', 'ts'})
            self.assertEqual(seen['tree'], git('rev-parse', 'HEAD^{tree}'))
            self.assertEqual(seen['base'], git('rev-parse', 'HEAD'))
            self.assertEqual(seen['ts'], '5.8.1')
            self.assertEqual(seen['lock'], peer.sha256(b'{}').hexdigest())
            stamp = Path('.v5-worktree-cache.json')
            stamp.write_text('{}')
            code.write_text('new source')
            with self.assertRaises(subprocess.CalledProcessError):
                peer.snapshot()
            git('add', 'file')
            self.assertNotEqual(peer.snapshot()['tree'], seen['tree'])
            other = Path('untracked')
            other.touch()
            with self.assertRaises(ValueError):
                peer.snapshot()
            other.unlink()
            stamp.unlink()
            stamp.symlink_to(code)
            with self.assertRaises(ValueError):
                peer.snapshot()
            stamp.unlink()
            git('update-index', '--assume-unchanged', 'file')
            with self.assertRaises(ValueError):
                peer.snapshot()

    def test_equal_size_edit_in_index_timestamp_tick(self):
        with project() as root:
            def git(*args):
                return subprocess.check_output(
                    ['/usr/bin/git', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
                     '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', *args],
                    env={'PATH': peer.PATH, 'HOME': str(root), 'GIT_CONFIG_NOSYSTEM': '1'},
                ).decode().strip()

            git('init', '-q')
            # Model a coarse clock: the index entry and the edit have identical
            # stat data. Age both timestamps so this does not depend on sleep.
            git('config', 'core.trustctime', 'false')
            Path('.gitignore').write_text('/node_modules/\n')
            Path('node_modules/typescript').mkdir(parents=True)
            Path('node_modules/typescript/package.json').write_text('{"version":"5.8.2"}')
            Path('package-lock.json').write_text('{}')
            src = Path('src.ts')
            tick = (1_700_000_000, 1_700_000_000)
            src.write_text('export const a = 1\n')
            os.utime(src, tick)
            git('add', '.')
            git('commit', '-qm', 'fixture')
            index = Path('.git/index')
            os.utime(index, tick)
            before = index.read_bytes()
            src.write_text('export const a = 2\n')
            os.utime(src, tick)

            tree = peer.snapshot(allow_dirty=True)['tree']
            self.assertEqual(git('show', f'{tree}:src.ts'), 'export const a = 2')
            with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                peer.snapshot()
            self.assertEqual(index.read_bytes(), before)
            self.assertEqual(index.stat().st_mtime, tick[1])

    def test_allow_dirty_private_index_worktree_and_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            base_dir = Path(tmp).resolve()
            origin = base_dir / 'origin'
            origin.mkdir()

            def git_in(cwd, *args):
                return subprocess.check_output(
                    ['/usr/bin/git', '-c', 'user.name=fixture',
                     '-c', 'user.email=fixture@example.invalid',
                     '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
                     *args],
                    cwd=cwd, stderr=subprocess.DEVNULL,
                    env={'PATH': peer.PATH, 'HOME': str(base_dir),
                         'GIT_CONFIG_NOSYSTEM': '1'},
                ).decode().strip()

            git_in(origin, 'init', '-q')
            (origin / '.gitignore').write_text('/node_modules/\n/ignored.log\n')
            (origin / 'package-lock.json').write_text('{"lockfileVersion":3}\n')
            (origin / 'file').write_text('source\n')
            (origin / 'gone').write_text('delete me\n')
            git_in(origin, 'add', '.')
            git_in(origin, 'commit', '-qm', 'fixture')

            wt = base_dir / 'wt-dirty'
            git_in(origin, 'worktree', 'add', '-q', '-b', 'wt-dirty-branch', str(wt))
            (wt / 'node_modules/typescript').mkdir(parents=True)
            (wt / 'node_modules/typescript/package.json').write_text('{"version":"5.8.1"}')

            prev = Path.cwd()
            try:
                os.chdir(wt)
                # Leave a staged file in the real index, plus unstaged edit, untracked file,
                # unstaged deletion, ignored file, and worktree stamp file.
                (wt / 'staged.txt').write_text('staged\n')
                git_in(wt, 'add', 'staged.txt')
                (wt / 'file').write_text('dirty source\n')
                (wt / 'sub').mkdir()
                (wt / 'sub/untracked.ts').write_text('export const dirty = 1\n')
                (wt / 'gone').unlink()
                (wt / 'ignored.log').write_text('should be ignored\n')
                stamp = wt / '.v5-worktree-cache.json'
                stamp.write_text('{"cached":true}\n')

                real_index = Path(git_in(wt, 'rev-parse', '--git-path', 'index'))
                index_lock = real_index.with_name('index.lock')
                index_lock.write_text('in progress')
                before_index = real_index.read_bytes()

                # Default clean snapshot still rejects dirty tree.
                with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                    peer.snapshot()

                dirty = peer.snapshot(allow_dirty=True)
                self.assertEqual(index_lock.read_text(), 'in progress')
                self.assertEqual(real_index.read_bytes(), before_index)
                self.assertEqual(stamp.read_text(), '{"cached":true}\n')
                index_lock.unlink()

                self.assertEqual(set(dirty), {'tree', 'base', 'lock', 'node', 'npm', 'ts'})
                self.assertEqual(dirty['base'], git_in(wt, 'rev-parse', 'HEAD'))
                self.assertNotEqual(dirty['tree'], git_in(wt, 'rev-parse', 'HEAD^{tree}'))
                self.assertEqual(git_in(wt, 'cat-file', '-t', dirty['tree']), 'tree')
                files = set(git_in(wt, 'ls-tree', '-r', '--name-only', dirty['tree']).splitlines())
                self.assertEqual(files, {'.gitignore', 'file', 'package-lock.json', 'staged.txt', 'sub/untracked.ts'})
                self.assertEqual(git_in(wt, 'cat-file', '-p', f"{dirty['tree']}:file"), 'dirty source')
                self.assertEqual(git_in(wt, 'cat-file', '-p', f"{dirty['tree']}:sub/untracked.ts"), 'export const dirty = 1')
                self.assertEqual(dirty['lock'], peer.sha256((wt / 'package-lock.json').read_bytes()).hexdigest())

                # CLI snapshot --allow-dirty works; plain snapshot and serve --allow-dirty fail with 75.
                peer_script = Path(peer.__file__).resolve()
                ok_cli = subprocess.run([sys.executable, '-I', '-B', str(peer_script), 'snapshot', '--allow-dirty'],
                                        cwd=wt, capture_output=True, text=True, timeout=30)
                self.assertEqual(ok_cli.returncode, 0, ok_cli.stderr)
                self.assertEqual(json.loads(ok_cli.stdout), dirty)
                self.assertEqual(real_index.read_bytes(), before_index)

                strict_cli = subprocess.run([sys.executable, '-I', '-B', str(peer_script), 'snapshot'],
                                            cwd=wt, capture_output=True, text=True, timeout=30)
                self.assertEqual(strict_cli.returncode, 75)

                bad_serve = subprocess.run([sys.executable, '-I', '-B', str(peer_script), 'serve', '--allow-dirty'],
                                           cwd=wt, capture_output=True, text=True, timeout=30)
                self.assertEqual(bad_serve.returncode, 75)
                with self.assertRaises(ValueError):
                    peer.main('serve', allow_dirty=True)

                # Concurrent edit during snapshot(allow_dirty=True) must fail closed.
                real_check_output = subprocess.check_output
                mutated = {'done': False}

                def mutate_mid_snapshot(args, *a, **kw):
                    if args and args[0] == 'node' and not mutated['done']:
                        mutated['done'] = True
                        (wt / 'file').write_text('concurrent edit\n')
                    return real_check_output(args, *a, **kw)

                with patch.object(peer.subprocess, 'check_output', side_effect=mutate_mid_snapshot):
                    with self.assertRaises(subprocess.CalledProcessError):
                        peer.snapshot(allow_dirty=True)
                self.assertEqual(real_index.read_bytes(), before_index)
                (wt / 'file').write_text('dirty source\n')

                # Symlink stamp or package-lock.json still rejected even with allow_dirty=True.
                stamp.unlink()
                stamp.symlink_to(wt / 'file')
                with self.assertRaises(ValueError):
                    peer.snapshot(allow_dirty=True)
                stamp.unlink()

                lock_backup = (wt / 'package-lock.json').read_bytes()
                (wt / 'package-lock.json').unlink()
                (wt / 'package-lock.json').symlink_to(wt / 'file')
                with self.assertRaises(ValueError):
                    peer.snapshot(allow_dirty=True)
                (wt / 'package-lock.json').unlink()
                (wt / 'package-lock.json').write_bytes(lock_backup)

                # assume-unchanged and skip-worktree still rejected even with allow_dirty=True.
                git_in(wt, 'update-index', '--assume-unchanged', 'file')
                with self.assertRaises(ValueError):
                    peer.snapshot(allow_dirty=True)
                git_in(wt, 'update-index', '--no-assume-unchanged', 'file')
                git_in(wt, 'update-index', '--skip-worktree', 'file')
                with self.assertRaises(ValueError):
                    peer.snapshot(allow_dirty=True)
            finally:
                os.chdir(prev)


class Guest(unittest.TestCase):
    def test_admission_diagnostics_are_bounded_and_not_results(self):
        for exc, tag in [(ValueError('sensitive'), 'CHECK'),
                         (peer.SnapshotMismatch('sensitive'), 'PIN'),
                         (subprocess.CalledProcessError(1, ['sensitive']), 'TOOL'),
                         (subprocess.TimeoutExpired(['sensitive'], 1), 'TIME')]:
            self.assertEqual(peer.admission_error(exc), tag)

    def test_closed_protocol(self):
        wire = json.dumps(REQ).encode() + b'\n'
        self.assertEqual(peer.parse(wire), REQ)
        for item in [dict(v=True), dict(profile='kernel;echo yes'), dict(cmd='whoami'),
                     dict(nonce='0' * 31), dict(nonce='x' * 32), dict(snapshot=[])]:
            with self.subTest(item=item), self.assertRaises(ValueError):
                peer.parse(json.dumps({**REQ, **item}).encode() + b'\n')
        for raw in [wire.rstrip(), b'{"v":1,' + wire[1:], b' ' * 2049 + wire]:
            with self.assertRaises(ValueError):
                peer.parse(raw)

    def test_one_claim_bound_to_boot_profile_and_snapshot(self):
        with project() as root, ExitStack() as stack:
            stack.enter_context(patch.multiple(peer, STATE=root, SOURCE=root, SCRIPT=Path(peer.__file__),
                                               snapshot=lambda: REQ['snapshot'], owned=lambda p, **kw: p.lstat()))
            stack.enter_context(patch.multiple(os, getuid=lambda: 1000, geteuid=lambda: 1000,
                                               getgid=lambda: 1000, getegid=lambda: 1000, getgroups=lambda: []))
            stack.enter_context(patch.object(Path, 'iterdir', return_value=[Path('lo')]))
            permit = root / 'guest.json'
            doc = dict(v=1, profile=REQ['profile'], snapshot=REQ['snapshot'], job='f' * 32,
                       boot=Path('/proc/sys/kernel/random/boot_id').read_text().strip())
            claim = root / 'guest.claim'
            claim.touch()
            Path('node_modules/.bin').mkdir(parents=True)
            Path('node_modules/.package-lock.json').touch()
            Path('node_modules/.bin/tsx').touch(mode=0o755)
            for case in [dict(boot='other'), dict(job=''), dict(profile='protocol'), dict(snapshot={})]:
                permit.write_text(json.dumps({**doc, **case}))
                with self.assertRaises(ValueError):
                    peer.authorize(REQ)
                self.assertEqual(claim.read_bytes(), b'')
            permit.write_text(json.dumps(doc))
            with patch.object(peer, 'snapshot', return_value={}):
                with self.assertRaises(ValueError):
                    peer.authorize(REQ)
            with patch.object(Path, 'iterdir', return_value=[Path('lo'), Path('eth0')]):
                with self.assertRaises(ValueError):
                    peer.authorize(REQ)
            calls = []
            def strict_snapshot(*args, **kwargs):
                calls.append((args, kwargs))
                return REQ['snapshot']
            with patch.object(peer, 'snapshot', side_effect=strict_snapshot):
                peer.authorize(REQ)
            self.assertEqual(calls, [((), {})])
            with self.assertRaises((ValueError, OSError)):
                peer.authorize(dict(REQ, nonce='b' * 32))

    def test_real_child_isolated_and_bounded(self):
        with project() as root, patch.object(peer, 'SOURCE', root), patch.dict(os.environ, PRIVATE_FLAG='yes'):
            cmd = [sys.executable, '-I', '-B', '-c']
            self.assertEqual(
                peer.execute(
                    cmd + [
                        'import os; exit(1 if ("PRIVATE_FLAG" in os.environ '
                        'or os.environ.get("NODE_OPTIONS") != "--max-old-space-size=4096") else 75)'
                    ],
                    str(root),
                ),
                75,
            )
            with patch.object(peer, 'TTL', 0.1):
                self.assertEqual(peer.execute(cmd + ['import time; time.sleep(10)'], str(root)), 124)

    def test_optional_seed_never_replaces_cli_or_renews_budget(self):
        with project() as root, patch.object(peer, 'SEED', root / 'seed'), \
                patch.object(peer, 'owned') as owned:
            cli = peer.PROFILES['root-ts']
            with patch.object(peer, 'run_child', return_value=7) as child:
                self.assertEqual(peer.execute(cli, str(root)), 7)
                child.assert_called_once()
                self.assertEqual(child.call_args.args[0], cli)
                owned.assert_not_called()
            peer.SEED.touch()
            with patch.object(peer, 'run_child', return_value=0) as child:
                peer.execute(peer.PROFILES['web-ts'], str(root))
                child.assert_called_once()
                owned.assert_not_called()
            for code in (0, 75):
                with patch.object(peer, 'run_child', side_effect=[code, 2]) as child:
                    self.assertEqual(peer.execute(cli, str(root)), 2)
                    restore, run = child.call_args_list
                    self.assertEqual(restore.args[0], ['/usr/bin/node', str(peer.HELPER),
                                                       'pool-restore', str(peer.SEED)])
                    self.assertEqual(run.args[0], cli)
                    self.assertEqual(run.args[2], restore.args[2])
            self.assertEqual(owned.call_count, 6)
            for code in (1, 124, 137):
                with patch.object(peer, 'run_child', return_value=code) as child:
                    self.assertEqual(peer.execute(cli, str(root)), code)
                    child.assert_called_once()
            with patch.object(subprocess, 'Popen') as start:
                self.assertEqual(peer.run_child(cli, {}, 0), 124)
                start.assert_not_called()

    def test_response_is_not_a_transport_exit(self):
        for outcome in [0, 75, 124, 255, OSError('not running')]:
            wire = io.TextIOWrapper(io.BytesIO(json.dumps(REQ).encode() + b'\n'))
            with project() as root, patch.dict(os.environ), patch.object(sys, 'stdin', wire), \
                    patch.object(peer.signal, 'alarm'), patch.object(peer, 'SOURCE', root), \
                    patch.object(peer, 'authorize'), patch.object(peer, 'execute', side_effect=[outcome]), \
                    redirect_stdout(io.StringIO()) as output, redirect_stderr(io.StringIO()):
                if isinstance(outcome, Exception):
                    self.assertEqual(peer.main('serve'), 70)
                    self.assertEqual(output.getvalue(), '')
                else:
                    self.assertEqual(peer.main('serve'), 0)
                    self.assertEqual(json.loads(output.getvalue()), dict(REQ, rc=outcome))


if __name__ == '__main__':
    unittest.main()
