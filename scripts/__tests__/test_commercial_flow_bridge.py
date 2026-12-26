"""Isolated commercial A/B bridge exercise; no SSH, systemd, network or signals."""
from contextlib import contextmanager, ExitStack
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

LIB = Path(__file__).resolve().parents[1] / "lib"
SPEC = importlib.util.spec_from_file_location("commercial_bridge", LIB / "commercial_flow_bridge.py")
b = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(b)


class BridgeFixture(unittest.TestCase):
    previous_slot = "A"
    previous_sha = "ffb18a719efbfa92304d9efeb4e0210ab286eb65"
    previous_width = 1

    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        temp = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.root = temp
        self.master_logs = {s: temp / (s + ".log") for s in "AB"}
        stack.enter_context(patch.multiple(
            b, ROOT=temp / "releases", LINKS={s: temp / s for s in "AB"},
            PROC=temp / "proc", CGROUP=temp / "cg", LAUNCHER=temp / "launcher",
            WORKER_LOG=temp / "bridge.log", LOCK=temp / "mutation.lock",
            BASELINE=temp / "baseline.json", ENV_FILE=temp / "config",
            master_log=self.master_logs.get,
        ))
        stack.enter_context(patch.object(b, "trusted", side_effect=lambda p: p))
        stack.enter_context(patch.object(b, "capture", side_effect=self.capture))
        stack.enter_context(patch.object(b, "readiness", side_effect=self.ready))
        self.openfd = stack.enter_context(patch.object(os, "pidfd_open", side_effect=self.pin))
        self.send = stack.enter_context(patch.object(signal, "pidfd_send_signal", side_effect=self.send_term))
        stack.enter_context(patch.object(b.time, "sleep", return_value=None))
        b.LAUNCHER.write_bytes(b"selector")
        stack.enter_context(patch.object(b, "LAUNCHER_SHA", hashlib.sha256(b"selector").hexdigest()))
        self.targets = {}
        self.units = {}
        self.next_slot = "B" if self.previous_slot == "A" else "A"
        for i, slot in enumerate((self.previous_slot, self.next_slot)):
            sha = self.previous_sha if slot == self.previous_slot else "2" * 40
            path = b.ROOT / ("rel-" + sha[:9] + "-20261225-004000")
            code = path / b.PROGRAMS
            code.mkdir(parents=True)
            b.LINKS[slot].symlink_to(path)
            for f in b.FILES:
                (code / f).write_text("x=" + str(i))
            (path / ".complete").write_text(json.dumps(dict(sourceCommit=sha, artifactSha256="a" * 64)))
            (path / "flavor.manifest.json").write_text(json.dumps(dict(
                sourceCommit=sha, flavor="commercial", deployEnv="prod", builder="deploy-v5.sh",
                expectedRoots=[str(b.LINKS[slot])], expectedHosts=[b.socket.gethostname()],
                expectedDbNames=["openclaude_commercial"])))
            os.utime(path, (10 + i, 10 + i))
            pid = str(1000 + i)
            (b.PROC / pid).mkdir(parents=True)
            (b.PROC / pid / "cwd").symlink_to(path)
            self.units[b.MASTERS[slot]] = dict(LoadState="loaded", ActiveState="active",
                                              SubState="running", MainPID=pid)
            self.master_logs[slot].touch()
            self.targets[slot] = dict(slot=slot, release=path, sha=sha, digest=b.bridge_digest(code))
        b.WORKER_LOG.touch()
        self.group = b.CGROUP / "system.slice" / b.BRIDGE
        self.group.mkdir(parents=True)
        self.install(self.previous_slot, 101)
        self.admission = "4" * 32
        b.LOCK.touch()
        (temp / "mutation.lock.admission-nonce").write_text(self.admission)
        (temp / "mutation.lock.meta").write_text(json.dumps(
            dict(schema=1, mode="deploy", remote_pid=44, started_at=int(b.time.time()), ttl=300)))
        owner = b.PROC / "44"
        (owner / "fd").mkdir(parents=True)
        (owner / "fdinfo").mkdir()
        (owner / "fd/9").symlink_to(b.LOCK)
        (owner / "stat").write_text("44 (lease) S 42")
        (owner / "fdinfo/9").write_text("lock:\t1: FLOCK  ADVISORY  WRITE 234 00:18:3113 0 EOF\n")
        self.row = dict(id="cred", hostname=hashlib.sha256(b.socket.gethostname().encode()).hexdigest(),
                        version=b.VERSION, seen=100, now=110, busy=False, active=self.previous_slot,
                        old=str(self.targets[self.previous_slot]["release"]), op="p3-deploy-bg-rt-joint-flow-proof")
        self.fenced = False
        self.missing = set()
        self.set_stage("preflight")
        self.run_handoff()
        self.set_stage("refresh")

    def set_stage(self, stage):
        slot = self.next_slot if stage == "refresh" else self.previous_slot
        self.target = types.SimpleNamespace(**self.targets[slot], generation=5 if stage == "preflight" else 6,
                                            action=stage)
        phase, step = {"preflight": ("stable", 0), "refresh": ("finalizing", 6), "rollback": ("aborting", 3)}[stage]
        self.row.update(phase=phase, step=step, generation=self.target.generation,
                        leader=slot, control=slot, new=None if stage == "preflight" else str(self.targets[self.next_slot]["release"]),
                        candidate=None if stage == "preflight" else self.next_slot)
        self.units[b.MASTERS[self.next_slot]].update(
            ActiveState="active" if slot == self.next_slot else "inactive",
            MainPID="1001" if slot == self.next_slot else "0")

    def install(self, slot, pid):
        self.units[b.BRIDGE] = dict(LoadState="loaded", ActiveState="active", SubState="running",
            MainPID=str(pid), InvocationID=f"{pid:032x}", ControlGroup="/system.slice/" + b.BRIDGE,
            Restart="always", KillMode="control-group", ExecStart="{ path=" + str(b.LAUNCHER) + " ; argv[]=... }")
        proc = b.PROC / str(pid)
        (proc / "task" / str(pid)).mkdir(parents=True, exist_ok=True)
        (proc / "task" / str(pid) / "children").write_text("")
        args = ["/usr/bin/python3", str(b.LINKS[slot] / b.PROGRAMS / "flow_bridge.py"),
                "run", "--server", "http://127.0.0.1:80"]
        (proc / "cmdline").write_bytes("\0".join(args).encode())
        if not (proc / "exe").exists():
            (proc / "exe").symlink_to("/usr/bin/python3")
            (proc / "fd").mkdir()
            (proc / "fd/2").symlink_to(b.WORKER_LOG)
        (self.group / "cgroup.procs").write_text(str(pid))

    def capture(self, args, env=None):
        if args[0] == "/usr/bin/systemctl":
            self.assertEqual(args[1], "show")
            return "\n".join(f"{k}={v}" for k, v in self.units[args[2]].items())
        self.assertEqual(args[0], "/usr/bin/psql")
        self.assertIn("default_transaction_read_only=on", env["PGOPTIONS"])
        return json.dumps(self.row)

    def ready(self, slot, _secret):
        return dict(vipOwner=slot == self.target.slot, role="leader")

    @contextmanager
    def barrier(self, pg):
        self.fenced = True
        checks = Mock(spec=["assert_held", "remaining"])
        checks.remaining.side_effect = [5, 0]
        try:
            if "race" in self.missing:
                self.row["busy"] = True
            if "lost" in self.missing:
                checks.assert_held.side_effect = [None, RuntimeError("lost fence")]
            yield checks
        finally:
            self.fenced = False

    def pin(self, pid):
        self.assertTrue(self.fenced)
        self.assertEqual(str(pid), self.units[b.BRIDGE]["MainPID"])
        return os.open(os.devnull, os.O_RDONLY)

    def send_term(self, fd, sig):
        self.assertTrue(self.fenced)
        self.assertEqual(sig, signal.SIGTERM)
        if "pid" in self.missing:
            return
        slot = self.target.slot
        self.install(slot, 1 + int(self.units[b.BRIDGE]["MainPID"]))
        self.register(slot)

    def register(self, slot):
        width = self.previous_width if slot == self.previous_slot else 4
        self.row["now"] += 10
        if "db" not in self.missing:
            self.row["seen"] = self.row["now"]
        if "master" not in self.missing:
            ts = b.datetime.utcfromtimestamp(self.row["seen"]).isoformat() + "Z"
            line = dict(msg="flow_bridge_hello", credentialId="cred", bridgeVersion=b.VERSION, ts=ts,
                        maxConcurrency=1 if "wrong-master" in self.missing else width)
            with self.master_logs[slot].open("a") as out:
                out.write(json.dumps(line) + "\n")
        if "worker" not in self.missing:
            with b.WORKER_LOG.open("a") as out:
                suffix = ", capacity=4" if width == 4 and "width" not in self.missing else ""
                out.write("time INFO registered; profiles=1" + suffix + "\n")

    def run_handoff(self):
        try:
            return b.handoff(self.target, {}, "local", self.admission, self.barrier)
        finally:
            self.assertFalse(self.fenced)


class PairedRollbackTest(BridgeFixture):
    previous_slot = "B"
    previous_sha = "39bec9f0916edf1cec6478b2508f9301fa9dab86"
    previous_width = 4

    def test_return_to_four_way_b_and_recover_without_resignal(self):
        self.assertEqual(self.run_handoff()[0]["slot"], "A")
        self.set_stage("rollback")
        old, result = self.run_handoff()
        self.assertEqual((old["slot"], result), ("B", "verified"))
        journal = json.loads(b.BASELINE.read_text())
        del journal["rollback"]["verified"]
        b.save_receipt(journal)
        self.assertEqual(self.run_handoff(), (old, "verified"))
        self.register("B")
        self.assertEqual(self.run_handoff(), (old, "verified"))
        self.assertEqual(self.send.call_count, 2)

    def test_original_b_reregistered_before_abort(self):
        self.set_stage("rollback")
        self.register("B")
        self.assertEqual(self.run_handoff()[1], "original-worker")
        self.send.assert_not_called()

    def test_unconfirmed_a_can_return_to_verified_b(self):
        self.missing = {"master"}
        with self.assertRaisesRegex(b.BridgeRefused, "registration-timeout"):
            self.run_handoff()
        self.missing.clear()
        self.set_stage("rollback")
        old, result = self.run_handoff()
        self.assertEqual((old["slot"], result), ("B", "verified"))
        self.assertEqual(self.send.call_count, 2)

    def test_unknown_predecessor_cannot_inherit_either_width(self):
        self.set_stage("rollback")
        self.target.sha = "a" * 40
        for width in (1, 4):
            mark = b.proof(self.target, b.worker(), self.row)
            self.previous_width = width
            self.register("B")
            self.assertFalse(b.hello(self.target, mark, self.row))
        self.send.assert_not_called()

    def test_old_single_worker_format_is_not_a_paired_receipt(self):
        self.run_handoff()
        self.set_stage("rollback")
        self.previous_width = 1
        with self.assertRaisesRegex(b.BridgeRefused, "registration-timeout"):
            self.run_handoff()
        with self.assertRaisesRegex(b.BridgeRefused, "unconfirmed-replacement"):
            self.run_handoff()
        self.assertEqual(self.send.call_count, 2)

    def test_b_requires_matching_capacity_in_both_logs(self):
        self.set_stage("rollback")
        for missing in ("width", "wrong-master"):
            with self.subTest(missing=missing):
                self.missing = {missing}
                self.register("B")
                with self.assertRaisesRegex(b.BridgeRefused, "unknown-original-worker"):
                    self.run_handoff()
        self.send.assert_not_called()


class BridgeTest(BridgeFixture):
    def test_legacy_rollback_rejects_capacity_four(self):
        self.run_handoff()
        self.set_stage("rollback")
        self.previous_width = 4
        with self.assertRaisesRegex(b.BridgeRefused, "registration-timeout"):
            self.run_handoff()

    def test_dual_slot_promotion_and_revert(self):
        self.set_stage("preflight")
        self.assertEqual(self.run_handoff()[1], "preflight")
        self.send.assert_not_called()
        self.set_stage("refresh")
        self.assertEqual(self.run_handoff()[0]["slot"], "B")
        self.set_stage("rollback")
        self.assertEqual(self.run_handoff()[0]["slot"], "A")
        self.assertEqual(self.send.call_count, 2)

    def test_abort_before_handoff_does_not_signal_original(self):
        self.set_stage("preflight")
        self.run_handoff()
        self.set_stage("rollback")
        self.assertEqual(self.run_handoff()[1], "original-worker")
        self.send.assert_not_called()

    def test_recover_verified_legs_never_resignal(self):
        candidate = self.run_handoff()
        self.assertEqual(self.run_handoff(), candidate)
        self.send.assert_called_once()
        self.set_stage("rollback")
        old = self.run_handoff()
        self.assertEqual(self.run_handoff(), old)
        self.assertEqual(self.send.call_count, 2)

    def test_recover_after_signal_before_receipt_and_fail_on_unknown_pid(self):
        candidate = self.run_handoff()
        journal = json.loads(b.BASELINE.read_text())
        del journal["refresh"]["verified"]
        b.save_receipt(journal)
        self.assertEqual(self.run_handoff(), candidate)
        self.install("B", 151)
        with self.assertRaisesRegex(b.BridgeRefused, "receipt-invalidated"):
            self.run_handoff()
        self.send.assert_called_once()

    def test_pending_signal_with_unchanged_pid_is_never_retried(self):
        self.missing = {"pid"}
        with self.assertRaisesRegex(b.BridgeRefused, "registration-timeout"):
            self.run_handoff()
        with self.assertRaisesRegex(b.BridgeRefused, "handoff-unresolved"):
            self.run_handoff()
        self.send.assert_called_once()

    def test_fence_expiry_before_signal_does_not_poison_abort(self):
        self.missing = {"lost"}
        with self.assertRaisesRegex(RuntimeError, "lost fence"):
            self.run_handoff()
        self.missing.clear()
        self.set_stage("rollback")
        self.assertEqual(self.run_handoff()[1], "original-worker")
        self.send.assert_not_called()

    def test_never_signal_an_unknown_predecessor(self):
        self.install("A", 131)
        with self.assertRaisesRegex(b.BridgeRefused, "unknown-predecessor"):
            self.run_handoff()
        self.send.assert_not_called()

    def test_busy_or_unverified_registration_can_revert_observed_candidate(self):
        self.missing = {"width"}
        with self.assertRaisesRegex(b.BridgeRefused, "registration-timeout"):
            self.run_handoff()
        self.set_stage("rollback")
        self.assertEqual(self.run_handoff()[0]["slot"], "A")
        self.assertEqual(self.send.call_count, 2)

    def test_proofs_not_replaceable_by_stale_or_partial_logs(self):
        b.WORKER_LOG.write_text("time INFO registered; profiles=1, capacity=4\n")
        self.master_logs["B"].write_text('{"msg":"flow_bridge_hello","credentialId":"cred","bridgeVersion":"1.2-flow-pool","maxConcurrency":4}\n')
        for cause in ("pid", "master", "worker", "width", "db"):
            with self.subTest(cause=cause):
                self.install("A", 101)
                self.set_stage("preflight")
                self.run_handoff()
                self.set_stage("refresh")
                self.missing = {cause}
                with self.assertRaisesRegex(b.BridgeRefused, "registration-timeout"):
                    self.run_handoff()
                self.send.assert_called_once()
                self.send.reset_mock()

    def test_refuse_before_signal(self):
        for col, value in (("generation", 1), ("leader", "A"), ("control", "A"), ("candidate", "A"),
                           ("new", "/x"), ("op", "legacy"), ("phase", "stable"), ("step", 5),
                           ("busy", True), ("version", "1.0"), ("hostname", "other")):
            with self.subTest(column=col), patch.dict(self.row, {col: value}), self.assertRaises(b.BridgeRefused):
                self.run_handoff()
        for cause in ("race", "lost"):
            self.missing = {cause}
            with patch.dict(self.row, {}), self.assertRaises(RuntimeError):
                self.run_handoff()
        self.missing.clear()
        for col, value in (("ExecStart", "unrelated"), ("ActiveState", "failed"), ("Restart", "no")):
            with patch.dict(self.units[b.BRIDGE], {col: value}), self.assertRaises(b.BridgeRefused):
                self.run_handoff()
        self.send.assert_not_called()

    def test_pid_children_and_sibling_processes_are_busy(self):
        tasks = b.PROC / "101/task"
        (tasks / "102").mkdir()
        child = tasks / "102/children"
        child.write_text("45")
        with self.assertRaisesRegex(b.BridgeRefused, "busy-children"):
            self.run_handoff()
        child.unlink()
        with self.assertRaises(OSError):
            self.run_handoff()
        child.touch()
        (self.group / "cgroup.procs").write_text("101\n122")
        with self.assertRaisesRegex(b.BridgeRefused, "busy-service"):
            self.run_handoff()
        self.send.assert_not_called()

    def test_changed_launcher_target_or_mutation_lease(self):
        self.admission = "0" * 32
        with self.assertRaisesRegex(b.BridgeRefused, "admission-changed"):
            self.run_handoff()
        self.admission = "4" * 32
        os.utime(b.LINKS["A"], (15, 15))
        with self.assertRaisesRegex(b.BridgeRefused, "launcher-would-select-peer"):
            self.run_handoff()
        os.utime(b.LINKS["A"], (10, 10))
        (self.target.release / b.PROGRAMS / "studio_browser.js").write_bytes(b"changed")
        with self.assertRaisesRegex(b.BridgeRefused, "program-hash"):
            self.run_handoff()
        self.send.assert_not_called()

    def test_config_does_not_redirect_pg_or_log_credentials(self):
        b.ENV_FILE.write_text("DATABASE_URL=postgres://openclaude_app:demo@localhost:5432/openclaude_commercial\nOC_EGRESS_SECRET=test\n")
        b.ENV_FILE.chmod(0o600)
        pg, _ = b.config()
        self.assertEqual(pg["PGUSER"], "openclaude_app")
        b.ENV_FILE.write_text(b.ENV_FILE.read_text().replace("commercial", "commercial?host=other"))
        with self.assertRaisesRegex(b.BridgeRefused, "database-option"):
            b.config()


if __name__ == "__main__":
    unittest.main()
