"""Offline tests for personal selfhost flow-bridge hash-checked graceful restart (OCV5-1476)."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SPEC = importlib.util.spec_from_file_location(
    "selfhost_flow_bridge", ROOT / "scripts/lib/selfhost_flow_bridge.py"
)
fb = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(fb)

GOOD_EXEC = (
    "{ path=/usr/bin/python3 ; argv[]=/usr/bin/python3 "
    "/opt/openclaude/openclaude-v5-selfhost-live/packages/commercial/flow-bridge/flow_bridge.py "
    "run --server http://127.0.0.1:18790 --state-dir /etc/openclaude/flow-bridge/state ; }"
)
INV_A = "a" * 32
INV_B = "b" * 32
INV_C = "c" * 32


def make_unit(
    *,
    load="loaded",
    active="active",
    sub="running",
    pid=1001,
    inv=INV_A,
    exec_start=GOOD_EXEC,
):
    return fb.UnitStatus(
        load_state=load,
        active_state=active,
        sub_state=sub,
        main_pid=pid,
        invocation_id=inv,
        exec_start=exec_start,
    )


class FlowBridgeReconcileTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.rel = self.root / "rel-111111111-20261220-120000"
        self.live = self.root / "openclaude-v5-selfhost-live"
        self.state = self.root / "state/flow-bridge-state.json"
        self.env = self.root / "commercial-v5-selfhost.env"
        self.env.write_text(
            "OTHER=1\nDATABASE_URL='postgres://oc_user:s3cr%40t@127.0.0.1:5432/openclaude_v5_selfhost'\n",
            encoding="utf-8",
        )
        self.bridge = self.rel / fb.BRIDGE_REL_DIR
        self.bridge.mkdir(parents=True)
        (self.bridge / "flow_bridge.py").write_text("x = 1\n", encoding="utf-8")
        (self.bridge / "studio_runner.py").write_text("y = 2\n", encoding="utf-8")
        (self.bridge / "studio_browser.js").write_text("const a = 1;\n", encoding="utf-8")
        (self.bridge / "project_seal.js").write_text("const b = 2;\n", encoding="utf-8")
        (self.bridge / "README.md").write_text("docs v1\n", encoding="utf-8")
        tests_dir = self.bridge / "tests"
        tests_dir.mkdir()
        (tests_dir / "test_flow.py").write_text("assert True\n", encoding="utf-8")
        self.live.symlink_to(self.rel)
        self.logs: list[str] = []
        self.clock = [100.0]

    def _sleep(self, sec: float) -> None:
        self.clock[0] += sec

    def _mono(self) -> float:
        return self.clock[0]

    def test_hash_tracks_runtime_files_and_ignores_docs_and_tests(self):
        h1 = fb.compute_bridge_hash(self.bridge)
        self.assertRegex(h1, r"^[0-9a-f]{64}$")

        (self.bridge / "README.md").write_text("docs v2\n", encoding="utf-8")
        (self.bridge / "tests/test_flow.py").write_text("assert 1 == 1\n", encoding="utf-8")
        self.assertEqual(fb.compute_bridge_hash(self.bridge), h1)

        (self.bridge / "studio_browser.js").write_text("const a = 2;\n", encoding="utf-8")
        h2 = fb.compute_bridge_hash(self.bridge)
        self.assertNotEqual(h2, h1)

        (self.bridge / "studio_browser.js").write_text("const a = 1;\n", encoding="utf-8")
        self.assertEqual(fb.compute_bridge_hash(self.bridge), h1)

    def test_hash_rejects_symlinks_in_runtime_tree(self):
        (self.bridge / "evil.py").symlink_to(self.env)
        with self.assertRaises(ValueError):
            fb.compute_bridge_hash(self.bridge)

    def test_parse_database_url_env_never_requires_argv_secret(self):
        pg = fb.parse_database_url_env(self.env)
        self.assertEqual(pg["PGHOST"], "127.0.0.1")
        self.assertEqual(pg["PGPORT"], "5432")
        self.assertEqual(pg["PGUSER"], "oc_user")
        self.assertEqual(pg["PGPASSWORD"], "s3cr@t")
        self.assertEqual(pg["PGDATABASE"], "openclaude_v5_selfhost")
        self.assertIn("default_transaction_read_only=on", pg["PGOPTIONS"])

    def test_first_run_restarts_verifies_hello_and_subsequent_unchanged_skips_fast(self):
        unit_state = [make_unit(pid=1001, inv=INV_A)]
        restarts = []
        db_calls = []

        def inspect_u(_u):
            return unit_state[0]

        def restart_u(u):
            restarts.append(u)
            unit_state[0] = make_unit(pid=2002, inv=INV_B)
            return True

        def active_jobs(_pg):
            db_calls.append("active")
            return 0

        rc, tag = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            unit_inspector=inspect_u,
            unit_restarter=restart_u,
            active_jobs_fn=active_jobs,
            child_pids_fn=lambda _p: [],
            hello_baseline_fn=lambda _pg: (True, 1700000000.5, 1),
            hello_seen_fn=lambda _pg, ts: ts == 1700000000.5,
            sleep_fn=self._sleep,
            monotonic_fn=self._mono,
            log_fn=self.logs.append,
        )
        self.assertEqual((rc, tag), (0, "restarted"))
        self.assertEqual(restarts, [fb.SELFHOST_UNIT])
        saved = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(saved["invocationId"], INV_B)
        self.assertEqual(saved["pid"], 2002)
        self.assertEqual(saved["hash"], fb.compute_bridge_hash(self.bridge))

        # Second cutover with unchanged flow-bridge skips immediately without touching DB or restarting.
        db_calls.clear()
        restarts.clear()
        rc2, tag2 = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            unit_inspector=inspect_u,
            unit_restarter=restart_u,
            active_jobs_fn=active_jobs,
            child_pids_fn=lambda _p: [9999],  # not even called on hash match
            hello_baseline_fn=lambda _pg: self.fail("should not query DB on unchanged hash"),
            hello_seen_fn=lambda _pg, _ts: self.fail("should not query DB on unchanged hash"),
            sleep_fn=self._sleep,
            monotonic_fn=self._mono,
            log_fn=self.logs.append,
        )
        self.assertEqual((rc2, tag2), (0, "skipped:hash_match"))
        self.assertEqual(db_calls, [])
        self.assertEqual(restarts, [])

        # Runtime change triggers restart; rollback restores previous hash and restarts again.
        (self.bridge / "project_seal.js").write_text("const b = 3;\n", encoding="utf-8")

        def restart_u2(u):
            restarts.append(u)
            unit_state[0] = make_unit(pid=3003, inv=INV_C)
            return True

        rc3, tag3 = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            unit_inspector=inspect_u,
            unit_restarter=restart_u2,
            active_jobs_fn=lambda _pg: 0,
            child_pids_fn=lambda _p: [],
            hello_baseline_fn=lambda _pg: (True, 1700000100.0, 1),
            hello_seen_fn=lambda _pg, _ts: True,
            sleep_fn=self._sleep,
            monotonic_fn=self._mono,
            log_fn=self.logs.append,
        )
        self.assertEqual((rc3, tag3), (0, "restarted"))
        self.assertEqual(restarts, [fb.SELFHOST_UNIT])
        self.assertEqual(json.loads(self.state.read_text(encoding="utf-8"))["invocationId"], INV_C)

    def test_waits_for_inflight_jobs_and_children_before_restart(self):
        unit_state = [make_unit(pid=1001, inv=INV_A)]
        job_seq = iter([2, 1, 0, 0])
        child_seq = iter([[4001], [], [4002], []])
        restarts = []

        def restart_u(u):
            restarts.append((u, self.clock[0]))
            unit_state[0] = make_unit(pid=2002, inv=INV_B)
            return True

        rc, tag = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            drain_timeout_sec=30,
            poll_sec=3,
            unit_inspector=lambda _u: unit_state[0],
            unit_restarter=restart_u,
            active_jobs_fn=lambda _pg: next(job_seq),
            child_pids_fn=lambda _p: next(child_seq),
            hello_baseline_fn=lambda _pg: (True, 1700000000.0, 1),
            hello_seen_fn=lambda _pg, _ts: True,
            sleep_fn=self._sleep,
            monotonic_fn=self._mono,
            log_fn=self.logs.append,
        )
        self.assertEqual((rc, tag), (0, "restarted"))
        self.assertEqual(len(restarts), 1)
        self.assertEqual(restarts[0][1], 109.0)  # waited 3 polls * 3s = 9s

    def test_defers_safely_when_busy_past_timeout_without_touching_state_or_killing(self):
        restarts = []
        rc, tag = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            drain_timeout_sec=10,
            poll_sec=4,
            unit_inspector=lambda _u: make_unit(),
            unit_restarter=lambda u: restarts.append(u) or True,
            active_jobs_fn=lambda _pg: 1,
            child_pids_fn=lambda _p: [],
            hello_baseline_fn=lambda _pg: self.fail("must not reach baseline while busy"),
            hello_seen_fn=lambda _pg, _ts: True,
            sleep_fn=self._sleep,
            monotonic_fn=self._mono,
            log_fn=self.logs.append,
        )
        self.assertEqual((rc, tag), (0, "deferred:busy"))
        self.assertEqual(restarts, [])
        self.assertFalse(self.state.exists())
        self.assertTrue(any("⚠" in line and "deferred restart" in line for line in self.logs))

    def test_db_query_failure_is_fail_closed_and_never_restarts(self):
        restarts = []
        rc, tag = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            drain_timeout_sec=6,
            poll_sec=3,
            unit_inspector=lambda _u: make_unit(),
            unit_restarter=lambda u: restarts.append(u) or True,
            active_jobs_fn=lambda _pg: None,
            child_pids_fn=lambda _p: [],
            hello_baseline_fn=lambda _pg: self.fail("must not restart when DB check fails"),
            hello_seen_fn=lambda _pg, _ts: True,
            sleep_fn=self._sleep,
            monotonic_fn=self._mono,
            log_fn=self.logs.append,
        )
        self.assertEqual((rc, tag), (1, "failed:db-check"))
        self.assertEqual(restarts, [])
        self.assertFalse(self.state.exists())

    def test_refuses_commercial_unit_and_commercial_exec_start(self):
        rc1, tag1 = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            unit="openclaude-v5-commercial-flow-bridge.service",
            log_fn=self.logs.append,
        )
        self.assertEqual((rc1, tag1), (1, "refused:unit"))

        commercial_exec = (
            "{ path=/usr/bin/python3 ; argv[]=/usr/bin/python3 "
            "/opt/openclaude/openclaude-v5-selfhost-live/packages/commercial/flow-bridge/flow_bridge.py "
            "run --server https://claudeai.chat --state-dir /etc/openclaude/flow-bridge/state-commercial ; }"
        )
        rc2, tag2 = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            unit_inspector=lambda _u: make_unit(exec_start=commercial_exec),
            unit_restarter=lambda _u: self.fail("must never restart commercial exec"),
            log_fn=self.logs.append,
        )
        self.assertEqual((rc2, tag2), (1, "refused:exec"))

    def test_skips_inactive_unit_without_starting_it(self):
        restarts = []
        rc, tag = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            unit_inspector=lambda _u: make_unit(active="inactive", sub="dead", pid=0, inv=""),
            unit_restarter=lambda u: restarts.append(u) or True,
            log_fn=self.logs.append,
        )
        self.assertEqual((rc, tag), (0, "skipped:inactive"))
        self.assertEqual(restarts, [])

    def test_syntax_error_aborts_before_restarting_live_worker(self):
        (self.bridge / "flow_bridge.py").write_text("def broken(:\n", encoding="utf-8")
        restarts = []
        rc, tag = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            unit_inspector=lambda _u: make_unit(),
            unit_restarter=lambda u: restarts.append(u) or True,
            log_fn=self.logs.append,
        )
        self.assertEqual((rc, tag), (1, "failed:syntax"))
        self.assertEqual(restarts, [])
        self.assertFalse((self.bridge / "__pycache__").exists())

    def test_failed_hello_verification_does_not_persist_state(self):
        unit_state = [make_unit(pid=1001, inv=INV_A)]

        def restart_u(_u):
            unit_state[0] = make_unit(pid=2002, inv=INV_B)
            return True

        rc, tag = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            verify_timeout_sec=3,
            unit_inspector=lambda _u: unit_state[0],
            unit_restarter=restart_u,
            active_jobs_fn=lambda _pg: 0,
            child_pids_fn=lambda _p: [],
            hello_baseline_fn=lambda _pg: (True, 1700000000.0, 1),
            hello_seen_fn=lambda _pg, _ts: False,
            sleep_fn=self._sleep,
            monotonic_fn=self._mono,
            log_fn=self.logs.append,
        )
        self.assertEqual((rc, tag), (1, "failed:verify"))
        self.assertFalse(self.state.exists())

    def test_skips_when_live_symlink_moved_to_another_release(self):
        other = self.root / "rel-222222222-20261220-120500"
        other.mkdir()
        self.live.unlink()
        self.live.symlink_to(other)
        rc, tag = fb.reconcile_flow_bridge(
            self.rel,
            self.live,
            self.env,
            state_file=self.state,
            unit_inspector=lambda _u: self.fail("should skip before inspecting unit"),
            log_fn=self.logs.append,
        )
        self.assertEqual((rc, tag), (0, "skipped:live-moved"))

    def test_deploy_script_wires_flow_bridge_hook_after_committed_and_before_gc(self):
        src = (ROOT / "scripts/deploy-v5-selfhost.sh").read_text(encoding="utf-8")
        cutover = src[src.index("cmd_cutover() {") :]
        idx_committed = cutover.index('cutover_persist_phase "committed"')
        idx_referee = cutover.index('v5_selfhost_post_committed_sync_referee "$rel" "$head"')
        idx_fb = cutover.index('python3 -I -B "$SCRIPT_DIR/lib/selfhost_flow_bridge.py"')
        idx_prepared = cutover.index('selfhost_prepared_complete "$head" "$rel"')
        idx_gc = cutover.index("v5-release-gc.sh")
        self.assertTrue(idx_committed < idx_referee < idx_fb < idx_prepared < idx_gc)
        self.assertNotIn("openclaude-v5-commercial-flow-bridge", cutover)


if __name__ == "__main__":
    unittest.main()
