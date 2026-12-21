import fcntl
import os
import subprocess
import tempfile
import sys
from pathlib import Path
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'lib'))
import v5_space_budget as budget


class Space(unittest.TestCase):
    def test_guards_and_no_guessed_trend(self):
        out = budget.summarize((1,100,30), [])
        self.assertEqual(out['minimum_release_to_below_70pct'], 1)
        self.assertIsNone(out['hours_to_release_floor'])
        for delta, rc in [(-1,75),(0,0)]:
            with patch.object(budget.socket,'gethostname',return_value='v3-dev-sg'), \
                 patch.object(budget,'snapshot',return_value=(0,100<<30,budget.FLOOR+budget.FRESH+delta)):
                self.assertEqual(budget.main(['--fresh']),rc)

    def test_shared_and_materialized_boundaries(self):
        for mode, size in [('--shared', 512 << 20), ('--fresh', 2560 << 20), ('--hardlink', 2560 << 20)]:
            for delta, expected in [(-1, 75), (0, 0), (1, 0)]:
                sample = (0, 100 << 30, (8 << 30) + size + delta)
                with self.subTest(mode=mode, delta=delta), \
                        patch.object(budget.socket, 'gethostname', return_value='v3-dev-sg'), \
                        patch.object(budget, 'snapshot', return_value=sample):
                    self.assertEqual(budget.main([mode]), expected)
                    status = budget.summarize(sample, [])
                    self.assertEqual(status['shared_headroom_ok'], sample[2] >= (8 << 30) + (512 << 20))
                    self.assertEqual(status['fresh_headroom_ok'], sample[2] >= (8 << 30) + (2560 << 20))

    def test_checkout_lock_and_alias_without_touching_host(self):
        # Redirect the two fixed paths in a fixture only; no env-based production bypass.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            canonical, alias, lock = root/'canonical', root/'alias', root/'create.lock'
            for d in [canonical, root/'other']:
                (d/'.git').mkdir(parents=True)
                (d/'node_modules').mkdir()
            alias.symlink_to(canonical)
            script = Path(__file__).resolve().parents[1]/'v5-worktree-new.sh'
            runner = root/script.name
            runner.write_text(script.read_text()
                .replace('/opt/openclaude/openclaude-v5-selfhost', str(canonical)))
            (root/'lib').mkdir()
            guard = 'lib/v5-worktree-admission.sh'
            (root/guard).write_text((script.parent/guard).read_text()
                .replace('/run/openclaude-v5-selfhost/worktree-create.lock', str(lock)))
            (root/'lib/v5_space_budget.py').write_text(
                'import sys\nfrom pathlib import Path\n'
                'root=Path(__file__).resolve().parents[1]\n'
                '(root/"mode").write_text(sys.argv[1])\n'
                'sys.exit(0 if (root/"allow").exists() else 75)\n')
            (root/'lib/v5-workspace-links.py').write_text('print(0)\n')
            # No real Git writes, installs, donors or network. Verify both that the
            # lock is held through npm ci and that no child inherited its fd.
            for name, body in [('git', '''
case "$3" in
  fetch) exit 0 ;;
  rev-parse) echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
  worktree) touch "$ROOT/branch"; mkdir "$7" ;;
  *) exit 1 ;;
esac'''), ('npm', '''
test "$1" = ci
if flock -n "$ROOT/create.lock" true; then exit 10; fi
for fd in /proc/$$/fd/*; do
  if [[ "$fd" -ef "$ROOT/create.lock" ]]; then exit 11; fi
done
touch "$ROOT/checked"''')]:
                tool = root/name
                tool.write_text('#!/bin/bash\nset -eu\n'+body+'\n')
                tool.chmod(0o755)

            def run(*args, donor=alias):
                return subprocess.run(['bash', str(runner), '--donor', str(donor)+'/',
                    '--base-dir', tmp, *args, 'probe'], env={
                    'ROOT': tmp, 'PATH': tmp+os.pathsep+os.environ['PATH']},
                    capture_output=True, text=True, timeout=5)

            for flags, mode in [((), '--shared'), (('--method', 'hardlink'), '--hardlink'),
                                (('--fresh',), '--fresh')]:
                result = run(*flags)
                self.assertEqual(result.returncode, 75, result.stderr)
                self.assertEqual((root/'mode').read_text(), mode)
                self.assertFalse((root/'branch').exists())
                self.assertFalse((root/'openclaude-v5-probe').exists())
            # Same physical host workspace, separate bare repository tool:
            # low headroom must not create a checkout or a branch.
            other = root/'oc-dev-wt.sh'
            other.write_text((script.parent/other.name).read_text()
                .replace('/opt/openclaude/openclaude-v5-selfhost', str(canonical))
                .replace('/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace', tmp))
            bare = root/'.git-bare/smart-assistant.git'
            env = dict(os.environ, HOME=tmp, OC_DEV_WT_ROOT=tmp, OC_DEV_WT_BARE_DIR=str(bare))
            subprocess.run(['git', 'init', '--bare', '--quiet', str(bare)], check=True, env=env)
            result = subprocess.run(['bash', str(other), 'create', 'wt-guard'],
                                    env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 75, result.stderr)
            self.assertEqual((root/'mode').read_text(), '--shared')
            self.assertFalse((root/'wt-guard').exists())
            self.assertEqual(subprocess.check_output(['git', '-C', str(bare), 'branch', '--list']), b'')
            (root/'allow').touch()
            with lock.open('a') as held:
                fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = run('--fresh', donor=canonical)
                self.assertEqual(result.returncode, 75, result.stderr)
                self.assertFalse((root/'branch').exists())
            result = run('--fresh')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue((root/'checked').exists())
            with lock.open('a') as free:
                fcntl.flock(free, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = run('--self-check', str(root/'openclaude-v5-probe'))
                self.assertEqual(result.returncode, 0, result.stderr)
                (root/'mode').unlink()
                result = run('--fresh', '--path', str(root/'foreign'), donor=root/'other')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue((root/'foreign/.v5-worktree-cache.json').is_file())
                self.assertFalse((root/'mode').exists())

    def test_current_day_and_duplicate_hours_ignored(self):
        now=(10*86400,100<<30,12<<30)
        points=[f'{budget.TAG} {d*86400+h*3600} {100<<30} {(22-d)<<30}'
                for d in (7,8,9) for h in range(12)]
        poison=['junk',budget.TAG+' 0 0 0',f'{budget.TAG} {10*86400} {100<<30} 1']
        out=budget.summarize(now,points+poison)
        self.assertEqual(out['bytes_growth_per_day'],1<<30)
        self.assertEqual(out['hours_to_release_floor'],96)
        self.assertIsNone(budget.summarize(now,points[:-1]*2)['hours_to_release_floor'])
        self.assertIsNone(budget.summarize((now[0],200<<30,12<<30),points)['hours_to_release_floor'])


if __name__ == '__main__':
    unittest.main()
