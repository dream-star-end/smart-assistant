#!/usr/bin/env python3
"""The tool host runs the fixed full-profile command and reaps escaped children."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import uuid


def load_supervisor():
    source = Path(__file__).with_name('cc5-toolhost-supervisor.py').resolve()
    spec = importlib.util.spec_from_file_location('cc5_toolhost_supervisor', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ToolHostCommand(unittest.TestCase):
    def test_supervisor_runs_the_full_profile_host_command(self):
        module = load_supervisor()
        node = '/opt/node/bin/node'
        entry = Path('/srv/openclaude/claude-code-best/dist/cli-node.js')
        profile = '/run/user/1000/cc5/host-profile.json'
        self.assertEqual(
            module.command_for(node, entry, profile),
            [node, str(entry), 'mcp', 'serve', '--tool-profile', 'full',
             '--host-profile', profile])
        self.assertEqual(
            module.command_for(node, entry, '--standby'),
            [node, str(entry), 'mcp', 'serve', '--tool-profile', 'full',
             '--standby'])

    def test_main_accepts_exact_standby_target_and_rejects_variants(self):
        module = load_supervisor()
        with tempfile.TemporaryDirectory(prefix='cc5-standby-') as temporary:
            root = Path(temporary)
            proof = root / 'stopped.json'
            lifecycle = str(uuid.uuid4())
            node = str(Path(sys.executable).resolve())
            captured = []

            def fake_supervise(command, proof_path, lifecycle_id):
                captured.append((command, proof_path, lifecycle_id))
                return 0

            previous_argv = sys.argv
            previous_supervise = module.supervise
            module.supervise = fake_supervise
            try:
                sys.argv = ['cc5-toolhost-supervisor.py', node, str(proof), lifecycle, '--standby']
                self.assertEqual(module.main(), 0)
                self.assertEqual(len(captured), 1)
                self.assertEqual(captured[0][0][-4:], ['serve', '--tool-profile', 'full', '--standby'])
                self.assertEqual(captured[0][1], str(proof))
                self.assertEqual(captured[0][2], lifecycle)

                for bad_target in ['--standby=1', 'standby', '--host-profile']:
                    sys.argv = ['cc5-toolhost-supervisor.py', node, str(proof), lifecycle, bad_target]
                    self.assertEqual(module.main(), 126)
            finally:
                sys.argv = previous_argv
                module.supervise = previous_supervise

    def test_main_rejects_incomplete_or_relative_arguments_before_spawning(self):
        module = load_supervisor()
        with tempfile.TemporaryDirectory(prefix='cc5-argv-') as temporary:
            root = Path(temporary)
            proof, profile = root / 'stopped.json', root / 'host-profile.json'
            lifecycle = str(uuid.uuid4())
            node = str(Path(sys.executable).resolve())

            def main_with(*argv):
                previous = sys.argv
                sys.argv = ['cc5-toolhost-supervisor.py', *argv]
                try:
                    return module.main()
                finally:
                    sys.argv = previous

            for argv in [
                (),
                (node,),
                (node, str(proof)),
                (node, str(proof), lifecycle),
                ('node', str(proof), lifecycle, str(profile)),
                (node, str(root / 'proof.json'), lifecycle, str(profile)),
                (node, str(proof), 'not-a-lifecycle', str(profile)),
                (node, str(proof), lifecycle, 'relative-profile.json'),
                (node, str(proof), lifecycle, str(profile), 'extra'),
            ]:
                with self.subTest(argv=argv):
                    self.assertEqual(main_with(*argv), 126)


@unittest.skipUnless(sys.platform == 'linux', 'Linux child/pidfd implementation')
class ToolHostStop(unittest.TestCase):
    def test_stop_reaps_escaped_child_before_clean_proof(self):
        self.check_stop(False)

    def test_outer_subreaper_recovers_killed_owner_and_escaped_child(self):
        self.check_stop(True)

    def test_deep_adoption_does_not_abandon_the_tree_after_one_budget(self):
        self.check_stop(False, deep=True)

    def check_stop(self, kill_owner, deep=False):
        source = Path(__file__).with_name('cc5-toolhost-supervisor.py').resolve()
        with tempfile.TemporaryDirectory(prefix='cc5-stop-') as temporary:
            root = Path(temporary)
            ready, marker, proof = root / 'ready', root / 'late-write', root / 'stopped.json'
            # Each generation becomes the keeper's direct child only after
            # its own parent is reaped. Twelve TERM-resistant layers exceed
            # the old one-second cleanup budget without stubbing the kernel.
            delay = 3 if deep else .6
            escaped = f"""import os, signal, time
from pathlib import Path
os.setsid()
signal.signal(signal.SIGTERM, signal.SIG_IGN)
for _ in range({11 if deep else 0}):
    if os.fork():
        time.sleep(6)
        os._exit(0)
Path({str(ready)!r}).write_text("ready")
time.sleep({delay})
Path({str(marker)!r}).write_text("unsafe")
"""
            child_code = ('import subprocess,sys,time; '
                          f'subprocess.Popen([sys.executable,"-c",{escaped!r}]); time.sleep(30)')
            lifecycle = str(uuid.uuid4())
            loader = ('import importlib.util; '
                      f's=importlib.util.spec_from_file_location("supervisor",{str(source)!r}); '
                      'm=importlib.util.module_from_spec(s);s.loader.exec_module(m); '
                      f'raise SystemExit(m.supervise([{sys.executable!r},"-c",{child_code!r}],{str(proof)!r},{lifecycle!r}))')
            worker = subprocess.Popen([sys.executable, '-I', '-B', '-c', loader],
                                      stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            try:
                until = time.monotonic() + 2
                while not ready.exists() and time.monotonic() < until:
                    if worker.poll() is not None:
                        self.fail('supervisor exited before real escaped child readiness')
                    time.sleep(.01)
                self.assertTrue(ready.exists())
                if kill_owner:
                    children = Path(f'/proc/{worker.pid}/task/{worker.pid}/children')
                    owner, = children.read_text().split()
                    fd = os.pidfd_open(int(owner))
                    try:
                        signal.pidfd_send_signal(fd, signal.SIGKILL)
                    finally:
                        os.close(fd)
                else:
                    worker.send_signal(signal.SIGTERM)
                self.assertEqual(worker.wait(timeout=8), 0)
                record = json.loads(proof.read_text())
                self.assertEqual(record['lifecycleId'], lifecycle)
                self.assertEqual(record['supervisorPid'], worker.pid)
                self.assertTrue(record['localStopped'])
                time.sleep(delay + .05)
                self.assertFalse(marker.exists(), 'escaped child wrote after Stop proof')
            finally:
                if worker.poll() is None:
                    worker.kill()
                    worker.wait(timeout=2)
                worker.stderr.close()


if __name__ == '__main__':
    unittest.main()
