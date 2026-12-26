"""Offline worker protocol tests. No network or psql client required."""
import importlib.util
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch


path = Path(__file__).resolve().parents[1] / "lib" / "v5-commercial-flow-fence.py"
spec = importlib.util.spec_from_file_location("flow_fence", path)
fence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fence)
env = {"PGDATABASE": "openclaude_commercial", "PGUSER": "openclaude_app",
       "PGHOST": "127.0.0.1", "PGPORT": "5432", "PGPASSWORD": "fixture-only"}


# Run the actual Popen/pipe protocol, no psql/network even if DATABASE_URL is set.
PSQL = r"""
import os,sys
mode = sys.argv[1]
# With -u, print writes a value and its newline separately. A single-read
# keeper probe can then see a partial reply and leave the newline for ROLLBACK.
def reply(value):
    os.write(1, (value + "\n").encode("ascii"))

assert 'fixture-only' not in ' '.join(sys.argv)
assert os.environ['PGAPPNAME'].startswith('oc-flow-cutover-')
assert 'idle_in_transaction_session_timeout=24000' in os.environ['PGOPTIONS']
assert 'DATABASE_URL' not in os.environ
if len(sys.argv) > 2 and sys.argv[-2] == '-c':
    sql = sys.argv[-1]
    assert all(k in sql for k in ['pg_locks','l.pid = 123','application_name','ShareRowExclusiveLock'])
    reply('f' if mode=='lost' else 't')
    sys.exit(0)
query = ''
for line in sys.stdin:
    query += line
    if not line.rstrip().endswith(';'):
        continue
    if "ELSE 'ready'" in line:
        assert 'READ COMMITTED' in query and "interval '90 seconds'" in query
        if mode == 'incomplete':
            os.write(1, b'busy')  # no newline: never a valid busy reply
        else:
            reply({'busy':'busy', 'identity':'invalid'}.get(mode, 'ready'))
    elif 'pg_backend_pid()' in line:
        assert 'SHARE ROW EXCLUSIVE MODE NOWAIT' in query
        reply({'race':'busy','bad_pid':'-1'}.get(mode, '123'))
    elif "'released'" in line:
        assert 'ROLLBACK;' in query
        reply('invalid' if mode=='bad_release' else 'released')
"""


class Protocol(unittest.TestCase):
    def simulated(self, mode):
        return patch.object(fence, "_FLOW_PSQL", (sys.executable, "-I", "-B", "-u", "-c", PSQL, mode))

    def test_held_until_handoff_and_unusable_after(self):
        with self.simulated("ok"):
            with fence.flow_admission_fence(env) as rail:
                self.assertGreater(rail.remaining(), 0)
                self.assertLessEqual(rail.remaining(), 23)
                rail.assert_held(min_seconds=1)
                keeper = rail._keeper
            self.assertEqual(keeper.returncode, 0)
            with self.assertRaises(fence.FlowFenceError):
                rail.assert_held()

    def test_abort_also_releases_keeper(self):
        with self.simulated("ok"), self.assertRaisesRegex(RuntimeError, "worker failed"):
            with fence.flow_admission_fence(env) as rail:
                keeper = rail._keeper
                raise RuntimeError("worker failed")
        self.assertEqual(keeper.returncode, 0)

    def test_never_enter_if_busy_or_insert_raced_lock(self):
        for name in ("busy", "race"):
            with self.subTest(name=name), self.simulated(name):
                with self.assertRaises(fence.FlowFenceBusy):
                    with fence.flow_admission_fence(env):
                        self.fail("entered while occupied")

    def test_bad_role_or_environment_does_not_spawn(self):
        for patch_env in ({"PGDATABASE": "openclaude_v5_selfhost"}, {"PGUSER": "postgres"},
                          {"PGOPTIONS": "-c role=postgres"}, {"PGHOST": ""}):
            with self.subTest(fields=list(patch_env)), patch.object(subprocess, "Popen") as spawn:
                with self.assertRaisesRegex(fence.FlowFenceError, "invalid commercial database binding"):
                    with fence.flow_admission_fence({**env, **patch_env}):
                        self.fail("entered with invalid PG config")
                spawn.assert_not_called()

    def test_unknown_and_ambiguous_evidence_rejected(self):
        for mode, reason in (("identity", "primary and privileges"), ("lost", "writer fence lost"),
                             ("bad_pid", "writer fence denied"), ("incomplete", "probe incomplete")):
            with self.subTest(mode=mode), self.simulated(mode), self.assertRaisesRegex(fence.FlowFenceError, reason):
                with fence.flow_admission_fence(env):
                    self.fail("entered on ambiguous evidence")

    def test_no_success_without_release_ack(self):
        with self.simulated("bad_release"), self.assertRaisesRegex(fence.FlowFenceError, "release"):
            with fence.flow_admission_fence(env):
                pass

    def test_handoff_cannot_start_without_remaining_budget(self):
        with self.simulated("ok"), self.assertRaisesRegex(fence.FlowFenceError, "expired"):
            with fence.flow_admission_fence(env) as rail:
                rail.assert_held(min_seconds=24)

    def test_loss_of_keeper_during_handoff_is_failure(self):
        with self.simulated("ok"), self.assertRaises(fence.FlowFenceError):
            with fence.flow_admission_fence(env) as rail:
                rail._keeper.terminate()
                rail._keeper.wait(timeout=2)


if __name__ == "__main__":
    unittest.main()
