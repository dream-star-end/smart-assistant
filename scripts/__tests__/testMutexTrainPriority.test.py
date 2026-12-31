#!/usr/bin/env python3
"""P5: real SQLite/flock/process behavior, wholly inside a temporary workspace."""
import fcntl
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("priority", ROOT / "scripts/lib/test-train-priority.py")
PRIORITY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PRIORITY)


class TrainPriority(unittest.TestCase):
    @contextmanager
    def database(self):
        # sqlite3.Connection's context manager commits but does NOT close.
        # Close deterministically: otherwise live WAL pages can repair the
        # deliberately corrupted main file and turn that fixture into a valid DB.
        db = sqlite3.connect(self.db)
        try:
            with db:
                yield db
        finally:
            db.close()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="test-train-priority-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        for rel in ("scripts/lib", "packages/web-react", "packages/gateway/src", "locks", "bin"):
            (self.root / rel).mkdir(parents=True)
        for rel in ("scripts/test-mutex.sh", "scripts/check-test-train-priority.sh",
                    "scripts/lib/test-train-priority.sh", "scripts/lib/test-train-priority.py"):
            shutil.copyfile(ROOT / rel, self.root / rel)
        self.db = self.root / "lease.db"
        # Use the real lease schema; just extract its DDL, never source/init a host DB.
        lib = (ROOT / "scripts/v5-lease-lib.sh").read_text()
        ddl = lib.split("<<'SQL'\n", 1)[1].split("\nSQL", 1)[0]
        with self.database() as db:
            db.executescript(ddl)
        self.deploy = self.root / "deploy.lock"
        self.deploy.touch()
        self.prepare = self.root / "prepare.lock"
        self.prepare.touch()
        self.sentinel = self.root / "executed"
        self.env = {
            "PATH": os.environ["PATH"], "HOME": str(self.root),
            "OC_V5_LEASE_DB": str(self.db), "OC_V5_SELFHOST_DEPLOY_LOCK": str(self.deploy),
            "OC_V5_SELFHOST_PREPARE_LOCK": str(self.prepare),
            "OC_TEST_MUTEX_LOCK_DIR": str(self.root / "locks"), "OC_TEST_MUTEX_TIMEOUT": "20",
            "TEST_SENTINEL": str(self.sentinel),
        }

    def train(self, status, pid=None, resource="deploy:selfhost"):
        with self.database() as db:
            db.execute("""INSERT INTO train(id,resource,target_sha,status,owner,executor_pid,created_at,updated_at)
                VALUES('tr-fixture', ?, ?, ?, 'fixture', ?, 'now','now')""", (resource, "a" * 40, status, pid))

    def lease(self, status, mode="drive", resource="deploy:selfhost"):
        with self.database() as db:
            db.execute("""INSERT INTO lease(id,resource,mode,status,owner,owner_uid,created_at,updated_at)
                VALUES('ls-fixture',?,?,?,'fixture','fixture','now','now')""", (resource, mode, status))

    def run_mutex(self, command='touch "$TEST_SENTINEL"', *args, env=None, family="fixture"):
        return subprocess.run(["bash", str(self.root / "scripts/test-mutex.sh"), family, command, *args],
                              cwd=self.root, env=env or self.env, text=True, capture_output=True, timeout=15)

    def lock(self, path):
        handle = open(path, "a+")
        self.addCleanup(handle.close)
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return handle

    def start(self, argv, log, env=None):
        output = open(log, "w+")
        self.addCleanup(output.close)
        proc = subprocess.Popen(argv, cwd=self.root, env=env or self.env,
                                stdout=output, stderr=output, start_new_session=True)
        def clean():
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, 9)
                    proc.wait(timeout=5)
        self.addCleanup(clean)
        return proc

    def until(self, condition, detail):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(0.02)
        self.fail(detail)

    def assert_refused(self, result, code=75):
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        self.assertIn("wait-for-trains.sh", result.stderr)
        self.assertFalse(self.sentinel.exists())
        self.assertFalse(any((self.root / "locks").glob("*.holder")))

    def test_all_open_train_states_refuse_before_lock_or_command(self):
        for state in ("planned", "building", "cutover", "recovery_required"):
            with self.subTest(state=state):
                with self.database() as db:
                    db.execute("DELETE FROM train")
                self.train(state)
                before = self.db.read_bytes()
                self.assert_refused(self.run_mutex())
                self.assertEqual(self.db.read_bytes(), before)
                self.assertEqual(list((self.root / "locks").iterdir()), [])

    def test_terminal_and_other_resource_trains_allow(self):
        for state, resource in (("committed", "deploy:selfhost"), ("failed", "deploy:selfhost"),
                                ("building", "deploy:other")):
            with self.subTest(state=state, resource=resource):
                with self.database() as db:
                    db.execute("DELETE FROM train")
                self.train(state, resource=resource)
                result = self.run_mutex("exit 17")
                self.assertEqual(result.returncode, 17, result.stderr)

    def test_granted_lease_blocks_but_queued_and_terminal_leases_allow(self):
        self.lease("granted")
        self.assert_refused(self.run_mutex())
        for state in ("registered", "done", "revoked", "cancelled", "failed", "satisfied"):
            with self.subTest(state=state):
                with self.database() as db:
                    db.execute("UPDATE lease SET status=?", (state,))
                result = self.run_mutex("exit 0")
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_default_state_absence_is_allowed_without_creating_it(self):
        missing = str(self.root / "absent.db")
        with patch.dict(os.environ, {}, clear=True), patch.object(PRIORITY, "DEFAULT_DB", missing):
            self.assertEqual(PRIORITY.read_state(), ([], []))
        self.assertFalse(Path(missing).exists())

    def test_configured_missing_corrupt_or_unsupported_state_fails_closed(self):
        missing = self.root / "missing.db"
        self.assert_refused(self.run_mutex(env={**self.env, "OC_V5_LEASE_DB": str(missing)}), 2)
        self.assertFalse(missing.exists())
        self.db.write_text("not SQLite")
        self.assert_refused(self.run_mutex(), 2)
        self.db.unlink()
        with self.database() as db:
            db.execute("CREATE TABLE wrong_schema(id)")
        self.assert_refused(self.run_mutex(), 2)

    def test_invalid_deploy_lock_paths_fail_closed(self):
        self.deploy.unlink()
        self.assert_refused(self.run_mutex(), 2)
        self.deploy.symlink_to(self.db)
        self.assert_refused(self.run_mutex(), 2)

    def test_held_deploy_lock_refuses_even_before_train_registration(self):
        self.lock(self.deploy)
        self.assert_refused(self.run_mutex())
        self.assertEqual(list((self.root / "locks").iterdir()), [])

    def test_admission_check_is_inside_short_shared_deploy_lock(self):
        ready, release = self.root / "admission-ready", self.root / "admission-release"
        # Pause the external state reader, at a real process boundary. A train
        # must not acquire its exclusive lock between this read and test admission.
        shim = self.root / "bin/python3"
        shim.write_text('#!/bin/bash\ntouch "$TEST_READY"\n'
                        'while [ ! -f "$TEST_RELEASE" ]; do sleep 0.02; done\n'
                        'exec /usr/bin/python3 "$@"\n')
        shim.chmod(0o755)
        env = {**self.env, "PATH": str(shim.parent) + ":" + self.env["PATH"],
               "TEST_READY": str(ready), "TEST_RELEASE": str(release)}
        log = self.root / "admission.log"
        proc = self.start(["bash", "scripts/test-mutex.sh", "fixture", "exit 0"], log, env)
        self.until(ready.exists, "admission reader not reached")
        with open(self.deploy) as fd:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        release.touch()
        self.assertEqual(proc.wait(timeout=8), 0, log.read_text())
        self.lock(self.deploy)

    def test_claimed_owner_environment_does_not_bypass(self):
        self.train("building", pid=os.getpid())
        self.assert_refused(self.run_mutex(env={**self.env, "CI": "true",
            "OC_V5_SELFHOST_DEPLOY_LOCK_HELD": "1", "OC_V5_LEASE_TRAIN_ID": "tr-fixture"}))

    def test_waiting_test_yields_to_train_without_waiting_for_test_holder(self):
        lock = self.root / "locks/oc-test-fixture.lock"
        handle = self.lock(lock)
        holder = Path(str(lock) + ".holder")
        holder.write_text("existing holder")
        log = self.root / "waiter.log"
        proc = self.start(["bash", "scripts/test-mutex.sh", "fixture", 'touch "$TEST_SENTINEL"'], log)
        self.until(lambda: "被占" in log.read_text(), "waiter did not reach family mutex")
        self.train("planned")
        self.assertEqual(proc.wait(timeout=8), 75, log.read_text())
        self.assertIn("wait-for-trains.sh", log.read_text())
        self.assertEqual(holder.read_text(), "existing holder")
        self.assertFalse(self.sentinel.exists())
        handle.close()

    def test_existing_holder_continues_and_does_not_hold_deploy_admission_lock(self):
        log = self.root / "holder.log"
        proc = self.start(["bash", "scripts/test-mutex.sh", "fixture",
            'touch "$TEST_SENTINEL"; while [ ! -f release ]; do sleep 0.05; done; exit 19'], log)
        self.until(self.sentinel.exists, "test command never started")
        # A train can take its exclusive lock while the admitted test finishes.
        deploy = self.lock(self.deploy)
        self.train("building")
        self.assertIsNone(proc.poll())
        denied = self.run_mutex("exit 99", family="second")
        self.assertEqual(denied.returncode, 75, denied.stderr)
        (self.root / "release").touch()
        self.assertEqual(proc.wait(timeout=8), 19, log.read_text())
        self.assertFalse((self.root / "locks/oc-test-fixture.lock.holder").exists())
        deploy.close()
        with self.database() as db:
            db.execute("UPDATE train SET status='committed'")
        self.assertEqual(self.run_mutex("exit 0").returncode, 0)

    def test_waiting_test_runs_after_family_lock_release(self):
        handle = self.lock(self.root / "locks/oc-test-fixture.lock")
        log = self.root / "released.log"
        proc = self.start(["bash", "scripts/test-mutex.sh", "fixture", 'touch "$TEST_SENTINEL"'], log)
        self.until(lambda: "被占" in log.read_text(), "waiter did not wait")
        handle.close()
        self.assertEqual(proc.wait(timeout=8), 0, log.read_text())
        self.assertTrue(self.sentinel.exists())

    def owner_launcher(self, variant="valid", command="exit 23"):
        script = self.root / "owner.py"
        script.write_text('''import fcntl, os, sqlite3, subprocess, sys, time
lock = os.environ["OC_V5_SELFHOST_DEPLOY_LOCK"]
variant = sys.argv[1]
preparing = variant.startswith("prepare:")
if preparing:
    variant = variant.split(":", 1)[1]
    lock = os.environ["OC_V5_SELFHOST_PREPARE_LOCK"]
number = 9 if preparing else 8
if variant == "inherited":
    while os.getppid() == int(sys.argv[3]): time.sleep(0.02)
else:
    fd = os.open(lock, os.O_RDWR)
    os.dup2(fd, number)
    fcntl.flock(number, fcntl.LOCK_EX)
if variant == "wrong-inode":
    os.dup2(number, 7)
    wrong = os.open(lock + ".wrong", os.O_CREAT | os.O_RDWR, 0o600)
    os.dup2(wrong, number)
    fcntl.flock(number, fcntl.LOCK_EX)
elif variant == "no-flock":
    fcntl.flock(number, fcntl.LOCK_UN)
elif variant == "shared":
    fcntl.flock(number, fcntl.LOCK_SH)
with sqlite3.connect(os.environ["OC_V5_LEASE_DB"]) as db:
    db.execute("UPDATE train SET executor_pid=?", (os.getpid(),))
if variant == "sibling":
    open("owner-ready", "w").close()
    while not os.path.exists("owner-release"): time.sleep(0.02)
    sys.exit(0)
# An intermediary that detaches the proof and passes only the fixture paths.
# Owner flags/train-id are absent, as in the real callback supervisor.
code = "import subprocess,sys; sys.exit(subprocess.run(sys.argv[1:], start_new_session=True).returncode)"
rc = subprocess.run([sys.executable, "-c", code, "bash", "scripts/test-mutex.sh",
                     "commercial-proof", sys.argv[2]], env=dict(os.environ)).returncode
if variant == "inherited": open("inherited-result", "w").write(str(rc))
sys.exit(rc)
''')
        return ["python3", str(script), variant, command]

    def test_proven_train_descendant_runs_with_detached_scrubbed_child(self):
        self.train("building")
        result = subprocess.run(self.owner_launcher(), env=self.env, cwd=self.root,
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 23, result.stderr)

    def test_proven_train_accepts_worker_inherited_flock_after_worker_exit(self):
        self.train("building")
        owner = self.owner_launcher("inherited")
        worker = self.root / "worker.py"
        worker.write_text('''import fcntl,os,subprocess,sys
fd = os.open(os.environ["OC_V5_SELFHOST_DEPLOY_LOCK"], os.O_RDWR)
os.dup2(fd, 8)
fcntl.flock(8, fcntl.LOCK_EX)
subprocess.Popen([*sys.argv[1:], str(os.getpid())], pass_fds=(8,))
''')
        result = subprocess.run(["python3", str(worker), *owner], env=self.env, cwd=self.root,
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "inherited-result").read_text(), "23", result.stderr)

    def test_ancestor_without_kernel_lock_or_with_wrong_inode_is_refused(self):
        self.train("building")
        for variant in ("wrong-inode", "no-flock"):
            with self.subTest(variant=variant):
                result = subprocess.run(self.owner_launcher(variant), env=self.env, cwd=self.root,
                                        capture_output=True, text=True, timeout=15)
                self.assert_refused(result)

    def test_sibling_cannot_borrow_live_train_owner_identity(self):
        self.train("building")
        log = self.root / "owner.log"
        proc = self.start(self.owner_launcher("sibling"), log)
        self.until((self.root / "owner-ready").exists, "owner not ready")
        self.assert_refused(self.run_mutex(family="commercial-proof"))
        (self.root / "owner-release").touch()
        self.assertEqual(proc.wait(timeout=8), 0, log.read_text())

    def test_train_proof_still_obeys_its_family_mutex(self):
        self.train("building")
        handle = self.lock(self.root / "locks/oc-test-commercial-proof.lock")
        log = self.root / "proof.log"
        proc = self.start(self.owner_launcher(), log)
        self.until(lambda: "被占" in log.read_text(), "train proof bypassed its mutex")
        self.assertIsNone(proc.poll())
        handle.close()
        self.assertEqual(proc.wait(timeout=8), 23, log.read_text())

    def run_prepare_owner(self, variant="valid"):
        return subprocess.run(self.owner_launcher("prepare:" + variant), env=self.env,
                              cwd=self.root, capture_output=True, text=True, timeout=15)

    def test_preparing_train_detached_callback_runs_with_real_artifact_flock(self):
        self.train("building")
        result = self.run_prepare_owner()
        self.assertEqual(result.returncode, 23, result.stderr)

    def test_prepare_owner_requires_exclusive_correct_artifact_and_building_state(self):
        self.train("building")
        for variant in ("wrong-inode", "no-flock", "shared"):
            with self.subTest(variant=variant):
                self.assert_refused(self.run_prepare_owner(variant))
        for state in ("planned", "cutover", "recovery_required"):
            with self.subTest(state=state):
                with self.database() as db:
                    db.execute("UPDATE train SET status=?", (state,))
                self.assert_refused(self.run_prepare_owner())

    def test_prepare_owner_cannot_bypass_other_deploy_holder_or_grant(self):
        self.train("building")
        held = self.lock(self.deploy)
        self.assert_refused(self.run_prepare_owner())
        held.close()
        self.lease("granted")
        self.assert_refused(self.run_prepare_owner())

    def test_prepare_owner_requires_deploy_admission_path(self):
        self.train("building")
        self.deploy.unlink()
        self.assert_refused(self.run_prepare_owner(), 2)

    def test_external_sibling_cannot_borrow_prepare_owner(self):
        self.train("building")
        log = self.root / "prepare-owner.log"
        proc = self.start(self.owner_launcher("prepare:sibling"), log)
        self.until((self.root / "owner-ready").exists, "prepare owner not ready")
        self.assert_refused(self.run_mutex())
        (self.root / "owner-release").touch()
        self.assertEqual(proc.wait(timeout=8), 0, log.read_text())

    def test_prepare_callback_still_waits_for_family_mutex(self):
        self.train("building")
        held = self.lock(self.root / "locks/oc-test-commercial-proof.lock")
        log = self.root / "prepare-callback.log"
        proc = self.start(self.owner_launcher("prepare:valid"), log)
        self.until(lambda: "被占" in log.read_text(), "prepare proof bypassed family mutex")
        self.assertIsNone(proc.poll())
        held.close()
        self.assertEqual(proc.wait(timeout=8), 23, log.read_text())

    def test_arguments_exit_code_and_watchdog_are_preserved(self):
        result = self.run_mutex('printf "<%s>\\n" "$@"; exit 7', "a b", "$(touch injected)", "--reporter=dot")
        self.assertEqual(result.returncode, 7, result.stderr)
        self.assertEqual(result.stdout.splitlines(), ["<a b>", "<$(touch injected)>", "<--reporter=dot>"])
        self.assertFalse((self.root / "injected").exists())
        result = self.run_mutex("exec sleep 30", env={**self.env, "OC_TEST_MUTEX_TIMEOUT": "0.2"})
        self.assertEqual(result.returncode, 124, result.stderr)
        self.assertFalse(any((self.root / "locks").glob("*.holder")))
        self.lock(self.root / "locks/oc-test-fixture.lock")  # no orphan retaining fd 9

    def test_no_lock_directory_fallback_still_checks_train_and_preserves_args(self):
        env = {**self.env, "OC_TEST_MUTEX_LOCK_DIR": str(self.root / "absent")}
        result = self.run_mutex('printf "%s" "$1"', "a b", env=env)
        self.assertEqual((result.returncode, result.stdout), (0, "a b"))
        self.train("building")
        self.assert_refused(self.run_mutex(env=env))

    def gate_env(self, command, timeout="12"):
        # The gate and the real test-mutex share ONLY our private flock and DB.
        mem = self.root / "meminfo"
        mem.write_text("MemAvailable: 16384000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n")
        return {**self.env, "SSH_ORIGINAL_COMMAND": command,
                "OC_HOST_DEPLOY_LOCK_PATH": str(self.deploy), "OC_HOST_LEASE_DB_PATH": str(self.db),
                "OC_HOST_GATE_SLOTS_DIR": str(self.root / "slots"), "OC_HOST_MEMINFO_FILE": str(mem),
                "OC_HOST_WAIT_TIMEOUT_SEC": timeout, "OC_HOST_POLL_INTERVAL_SEC": "0.05",
                "OC_HOST_OOM_SCORE_ADJ_FILE": str(self.root / "oom"), "OC_HOST_SYSTEMD_RUN_BIN": "none"}

    def pair_fixture(self):
        # Real gate, processes, locks and SQLite. Only procfs samples and
        # systemd's per-scope files are local fixtures, never host resources.
        self.gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        self.slots = self.root / "slots"
        self.slots.mkdir()
        self.slice = self.root / "cgroup/oc.slice/oc-host.slice/oc-host-cmd.slice"
        self.slice.mkdir(parents=True)
        self.mib = 1024 * 1024
        self.sample = {}
        for name, mb in (("memory.current", 1152), ("memory.swap.current", 0),
                         ("memory.high", 7168), ("memory.max", 9216)):
            self.sample[self.slice / name] = str(mb * self.mib)
        self.sample[self.slice / "cpu.max"] = "1200000 100000"
        self.sample[self.root / "vmstat"] = "pswpin 15\npswpout 20"
        (self.root / "pressure").mkdir()
        for kind in ("cpu", "io", "memory"):
            line = ("some" if kind == "cpu" else "full") + " avg10=0.00 avg60=0.00 avg300=0.00 total=0"
            self.sample[self.root / "pressure" / kind] = self.sample[self.slice / (kind + ".pressure")] = line
        for f, v in self.sample.items():
            f.write_text(v + "\n")
        self.runner = self.root / "bin/scope"
        self.runner.write_text("""#!/bin/bash
set -eu
while [[ $# -gt 0 ]]; do
  case $1 in --unit=*) unit=${1#--unit=} ;; --) shift; break ;; esac
  shift
done
scope="$FIXTURE_SLICE/$unit.scope"
mkdir "$scope"
echo $$ >"$scope/cgroup.procs"
echo 1073741824 >"$scope/memory.current"
echo 1237319680 >"$scope/memory.peak"
trap 'echo -n >"$scope/cgroup.procs"' EXIT
"$@"
""")
        self.runner.chmod(0o755)
        self.base = self.root / "oc-v5-data-u3/_data/workspace"
        for key in "abc":
            t = self.base / ("wt-" + key)
            (t / "node_modules/.bin").mkdir(parents=True)
            for package in ("commercial", "cli", "protocol"):
                cfg = t / "packages" / package / "tsconfig.json"
                cfg.parent.mkdir(parents=True)
                cfg.write_text("{}")
            (t / ".git").touch()
            (t / ".v5-worktree-cache.json").write_text(
                json.dumps(dict(head=key * 40, fresh=0, method="symlink")))
            cli = t / "node_modules/.bin/tsc"
            cli.write_text("""#!/bin/bash
echo "$NODE_OPTIONS" >> started
for i in {1..2400}; do
  [[ ${HOLD:-0} == 1 && ! -f finish ]] || exit 0
  sleep .05
done
exit 91
""")
            cli.chmod(0o755)
        shutil.copy2(cli, self.root / "bin/npm")
        self.env.update(PATH=str(self.runner.parent) + ":" + self.env["PATH"],
                        FIXTURE_SLICE=str(self.slice), OC_HOST_CGROUP_ROOT=str(self.root / "cgroup"),
                        OC_HOST_SYSTEMCTL_BIN="none", OC_HOST_WATCHDOG_INTERVAL_SEC="0.1")

    def pair_job(self, key, command="./node_modules/.bin/tsc -b packages/protocol", hold=False, **extra):
        env = self.gate_env(f"cd {self.base}/wt-{key} && {command}", "12" if hold else "0")
        (self.root / "meminfo").write_text(
            f"MemAvailable: {extra.pop('available', 11264) * 1024} kB\nSwapTotal: 4194304 kB\nSwapFree: 3145728 kB\n")
        env.update(OC_HOST_SYSTEMD_RUN_BIN=str(self.runner), HOLD=str(int(hold)))
        env.update(extra)
        if not hold:
            (self.slots / "heavy.swap").write_text(f"{int(time.time()) - 1} 35 0\n")
            return subprocess.run(self.gate, cwd=self.root, env=env, text=True, capture_output=True, timeout=8)
        return self.start(self.gate, self.root / (key + ".log"), env)

    def pair_holder(self, command="node_modules/.bin/tsc -b"):
        self.pair_fixture()
        proc = self.pair_job("a", command, hold=True)
        self.until((self.base / "wt-a/started").exists, "missing first compiler")
        meta = self.slots / "heavy-1.meta"
        self.assertIn("compiler_heap_mb=4608", meta.read_text())
        self.assertIn("--max-old-space-size=4608", (self.base / "wt-a/started").read_text())
        # Move only the fixture start back to avoid sleeping on the startup guard.
        data = dict(row.split("=", 1) for row in meta.read_text().splitlines())
        data["compiler_start_ms"] = str(int(data["compiler_start_ms"]) - 3000)
        meta.write_text("".join(f"{k}={v}\n" for k, v in data.items()))
        return proc

    def release_pair(self, proc, key):
        (self.base / f"wt-{key}/finish").touch()
        self.assertEqual(proc.wait(timeout=6), 0, (self.root / (key + ".log")).read_text())

    def test_explicit_large_project_reserves_without_heap_or_pair_promotion(self):
        self.pair_fixture()
        cli = "node_modules/.bin/tsc"
        commercial = f"{cli} -p packages/commercial/tsconfig.json --incremental --pretty false"
        large = (commercial, f"./{cli} --project ./packages/cli/",
                 f"{cli} --pretty false --project packages/commercial",
                 f"{cli} -p {self.base}/wt-a/packages/cli/tsconfig.json")
        for command in large:
            with self.subTest(command=command):
                denied = self.pair_job("a", command, available=5500)
                self.assertEqual(denied.returncode, 75, denied.stderr)
                self.assertIn("reason=low_memory", denied.stderr)
                self.assertIn("threshold: 6144 MiB", denied.stderr)
        self.assertFalse((self.base / "wt-a/started").exists())
        for arg in ("-p packages/protocol", "--project packages/cli-tools",
                    "--outDir packages/commercial", "--project packages/commercial/tests"):
            small = self.pair_job("c", f"{cli} {arg}", available=5500)
            self.assertEqual(small.returncode, 0, small.stderr)
        cap = "--max-old-space-size=2048"
        bounded = self.pair_job("b", commercial, available=5500, NODE_OPTIONS=cap)
        self.assertEqual(bounded.returncode, 0, bounded.stderr)
        self.assertEqual((self.base / "wt-b/started").read_text().splitlines(), [cap])
        first = self.pair_job("a", commercial, hold=True)
        try:
            started = self.base / "wt-a/started"
            self.until(started.exists, "missing explicit compiler")
            self.assertEqual(started.read_text().splitlines(), ["--max-old-space-size=3072"])
            meta = (self.slots / "heavy-1.meta").read_text()
            self.assertIn("root_tsc_budget=1", meta)
            self.assertNotIn("compiler_heap_mb=3072", meta)
            blocked = self.pair_job("b", large[1])
            self.assertEqual(blocked.returncode, 75, blocked.stderr)
            self.assertIn("reason=root_tsc_budget", blocked.stderr)
        finally:
            self.release_pair(first, "a")

    def test_dynamic_compiler_pair_and_contraction(self):
        first = self.pair_holder()
        # Unwhitelisted commands, chained commands, same worktree, and symlink alias are still denied.
        for cmd in ("npm run bundle", "./node_modules/.bin/tsc -b && true"):
            self.assertEqual(self.pair_job("b", cmd).returncode, 75, cmd)
        self.assertEqual(self.pair_job("a").returncode, 75)
        (self.base / "wt-alias").symlink_to(self.base / "wt-a")
        self.assertEqual(self.pair_job("alias").returncode, 75)
        # Two root tsc -b compilers fit 9 GiB MemoryMax when holder peak is low, even with 98% cold swap.
        two_root = self.pair_job("b", "node_modules/.bin/tsc -b", available=8971)
        self.assertEqual(two_root.returncode, 0, two_root.stderr)
        (self.base / "wt-b/started").unlink()
        # Resource recovery must start the same queued process only once.
        psi = self.root / "pressure/io"
        psi.write_text("full avg10=10.00\n")
        second = self.pair_job("b", hold=True)
        self.until(lambda: list(self.slots.glob("compiler.queue.*")), "no compiler ticket")
        self.assertFalse((self.base / "wt-b/started").exists())
        psi.write_text(self.sample[psi] + "\n")
        self.until((self.base / "wt-b/started").exists, "second compiler not admitted")
        self.assertEqual(len(list(self.slots.glob("heavy-*.meta"))), 2)
        self.assertEqual((self.base / "wt-b/started").read_text().splitlines(), ["--max-old-space-size=3072"])
        self.assertEqual(self.pair_job("c").returncode, 75)
        for kind in ("medium", "heavy"):
            cmd = {**self.gate_env("true", "0"), "OC_HOST_CLASS": kind}
            probe = subprocess.run(self.gate, env=cmd, cwd=self.root, text=True, capture_output=True)
            self.assertEqual(probe.returncode, 75, probe.stderr)
        psi.write_text("full avg10=16.00\n")
        self.assertIsNone(first.poll())
        self.assertIsNone(second.poll())
        self.release_pair(second, "b")
        self.assertEqual(self.pair_job("c").returncode, 75)
        self.assertFalse((self.base / "wt-c/started").exists())
        psi.write_text(self.sample[psi] + "\n")
        allowed = self.pair_job("c", "npm run typecheck --workspace packages/web-react")
        self.assertEqual(allowed.returncode, 0, allowed.stderr)
        self.release_pair(first, "a")
        self.assertFalse(list(self.slots.glob("compiler.queue.*")))

    def test_root_bundle_alias_uses_web_pair_budget(self):
        first = self.pair_holder()
        for cmd in ("npm run bundle:web-react", "npm run-script bundle:web-react"):
            with self.subTest(cmd=cmd):
                self.assertEqual(self.pair_job("b", cmd, available=5000).returncode, 75)
                started = self.base / "wt-b/started"
                self.assertFalse(started.exists())
                second = self.pair_job("b", cmd, hold=True)
                self.until(started.exists, "root bundle alias not paired")
                meta = (self.slots / "heavy-2.meta").read_text()
                self.assertIn("root_tsc_budget=1", meta)
                self.assertIn("compiler_heap_mb=3072", meta)
                self.assertIn("compiler_family=tsc-web-" + "b" * 40, meta)
                self.assertEqual(self.pair_job("c").returncode, 75)
                self.release_pair(second, "b")
                started.unlink()
                (self.base / "wt-b/finish").unlink()
        self.release_pair(first, "a")

    def test_verbose_root_carries_the_full_profile_and_shares_only_with_a_fit(self):
        verbose = "node_modules/.bin/tsc -b --verbose"
        first = self.pair_holder(verbose)
        self.assertIn("compiler_family=tsc-root-" + "a" * 40,
                      (self.slots / "heavy-1.meta").read_text())
        self.assertEqual(self.pair_job("b", verbose + " && true").returncode, 75)
        self.assertEqual(self.pair_job("b", verbose).returncode, 0)
        self.assertEqual(self.pair_job("b", "npm run bundle:web-react").returncode, 0)
        self.release_pair(first, "a")

    def test_managed_solution_project_profiles(self):
        large = "node_modules/.bin/tsc -b packages/commercial"
        first = self.pair_holder(large)
        self.assertIn("compiler_family=tsc-root-" + "a" * 40,
                      (self.slots / "heavy-1.meta").read_text())
        for cmd in ("node_modules/.bin/tsc -b packages/unknown", large + " packages/protocol",
                    large + " --watch", large + " && true"):
            self.assertEqual(self.pair_job("b", cmd).returncode, 75, cmd)
        small = self.pair_job("b", hold=True)
        self.until((self.base / "wt-b/started").exists, "bounded project never paired")
        self.assertIn("compiler_heap_mb=3072", (self.slots / "heavy-2.meta").read_text())
        self.assertEqual(self.pair_job("c").returncode, 75)
        self.release_pair(small, "b")
        self.release_pair(first, "a")

    def test_dynamic_compiler_pair_denies_unproven_capacity(self):
        first = self.pair_holder()
        def denied(**kwargs):
            p = self.pair_job("b", **kwargs)
            self.assertEqual(p.returncode, 75, (kwargs, p.stdout, p.stderr))
            self.assertFalse((self.base / "wt-b/started").exists())
        denied(available=5000)
        denied(OC_HOST_COMPILER_PAIR="0")
        denied(OC_HOST_DETACH="1")
        denied(OC_HOST_SYSTEMD_RUN_BIN="none")
        denied(NODE_OPTIONS="--max-old-space-size=4096")
        stamp = self.base / "wt-b/.v5-worktree-cache.json"
        previous = stamp.read_text()
        stamp.write_text((self.base / "wt-a/.v5-worktree-cache.json").read_text())
        denied()
        stamp.write_text(previous)
        meta = self.slots / "heavy-1.meta"
        original = meta.read_text()
        for key in ("compiler_heap_mb", "compiler_tree", "compiler_family", "scope_unit", "child_start_ticks", "compiler_start_ms"):
            meta.write_text("".join(s for s in original.splitlines(True) if not s.startswith(key + "=")))
            denied()
        meta.write_text(original)
        [scope] = self.slice.glob("*.scope")
        holder_pids = scope / "cgroup.procs"
        before = holder_pids.read_text()
        holder_pids.write_text("1\n")
        denied()
        holder_pids.write_text(before)
        with self.lock(self.slots / "medium-2.lock"):
            denied()
        with self.lock(self.slots / "heavy-7.lock"):
            denied()
        for file, value in ((self.slice / "memory.max", str(5000 * self.mib)),
                            (self.slice / "memory.high", str(1024 * self.mib)),
                            (self.slice / "memory.swap.current", str(256 * self.mib)),
                            (self.slice / "memory.current", str(7500 * self.mib)),
                            (self.slice / "cpu.max", "300000 100000"),
                            (self.slice / "memory.pressure", "full avg10=1.00"),
                            (self.root / "pressure/cpu", "some avg10=33.00"),
                            (self.root / "pressure/io", "malformed")):
            with self.subTest(file=file, value=value):
                file.write_text(value + "\n")
                denied()
                file.unlink()
                denied()
                file.write_text(self.sample[file] + "\n")
        # Active swap thrashing (_swap_hot=1) denies pairing; static high cold swap does not.
        vmstat = self.root / "vmstat"
        vmstat.write_text("pswpin 50000\npswpout 0\n")
        denied()
        vmstat.write_text(self.sample[vmstat] + "\n")
        with self.lock(self.deploy):
            denied()
        with self.lock(self.prepare):
            denied()
        self.train("building")
        denied()
        with self.database() as db:
            db.execute("UPDATE train SET status='committed'")
        self.assertIsNone(first.poll())
        allowed = self.pair_job("b")
        self.assertEqual(allowed.returncode, 0, allowed.stderr)
        self.release_pair(first, "a")

    def test_personal_root_ts_budget_survives_seed_and_preserves_admission(self):
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        tree = self.root / "oc-v5-data-u3/_data/workspace/wt-root"
        launcher = tree / "node_modules/.bin/tsc"
        seed = tree / "scripts/lib/build-v5-worktree-tsc-seed.mjs"
        tsc = tree / "node_modules/typescript/bin/tsc"
        for file in (launcher, seed, tsc):
            file.parent.mkdir(parents=True)
        shutil.copyfile(ROOT / "scripts/lib/v5-worktree-tsc.cjs", launcher)
        launcher.chmod(0o755)
        # Measure the effective V8 heap in BOTH real Node processes.
        seed.write_text("import v8 from 'node:v8'; console.log(v8.getHeapStatistics().heap_size_limit)\n")
        tsc.write_text("console.log(require('node:v8').getHeapStatistics().heap_size_limit)\n")
        (tree / ".git").touch()
        head = "a" * 40
        stamp = tree / ".v5-worktree-cache.json"
        stamp.write_text(json.dumps(dict(head=head, method="symlink", fresh=0)))
        cmd = f"cd {tree} && node_modules/.bin/tsc -b"

        def run(command=cmd, **extra):
            env = {**self.gate_env(command, "0"), **extra}
            return subprocess.run(gate, cwd=self.root, env=env, text=True, capture_output=True, timeout=10)

        def check(mib, command=cmd, *, cli_only=False, **extra):
            p = run(command, **extra)
            self.assertEqual(p.returncode, 0, p.stderr)
            limits = [int(v) // 2**20 for v in p.stdout.splitlines()]
            self.assertEqual(len(limits), 1 if cli_only or "CI" in extra else 2)
            self.assertTrue(all(mib <= v <= mib + 128 for v in limits), limits)

        check(4608)
        verbose = cmd + " --verbose"
        check(4608, command=verbose)
        check(4608, command=f"cd {tree} && ./node_modules/.bin/tsc --build --verbose")
        for package in ("commercial", "cli", "protocol", "unknown"):
            cfg = tree / "packages" / package / "tsconfig.json"
            cfg.parent.mkdir(parents=True)
            cfg.write_text("{}")
        commercial = cmd + " packages/commercial"
        check(4608, commercial, cli_only=True)
        check(4608, cmd + " ./packages/cli/tsconfig.json --verbose", cli_only=True)
        check(3072, cmd + " packages/protocol", cli_only=True)
        for other in (" packages/unknown", " packages/commercial --force",
                      " packages/commercial packages/cli", " packages/../packages/commercial"):
            check(3072, cmd + other, cli_only=True)
        check(3072, "true && " + commercial, cli_only=True)
        check(3072, commercial, cli_only=True, CI="1")
        check(2048, commercial, cli_only=True, NODE_OPTIONS="--max-old-space-size=2048")
        family = self.root / f"slots/family.tsc-root-{head}.launch"
        with self.lock(family):
            blocked = run()
            self.assertEqual(blocked.returncode, 75, blocked.stderr)
            self.assertIn("reason=test_family", blocked.stderr)
            self.assertEqual(run(verbose).returncode, 75)
            (tree / "packages/protocol/dist-types").mkdir(parents=True)
            self.assertEqual(run(commercial).returncode, 75)
            marker = tree / "packages/commercial/dist-types/.tsbuildinfo"
            marker.parent.mkdir(parents=True)
            marker.touch()
            check(4608, commercial, cli_only=True)
            check(4608)  # warm builds need a budget but no cold-peer lock
            check(4608, command=verbose)
        check(2048, OC_HOST_DEFAULT_NODE_MAX_OLD_SPACE_MB="2048")
        check(3072, NODE_OPTIONS="--max-old-space-size=3072")
        check(1536, NODE_OPTIONS="--max_old_space_size=1536")
        check(3072, CI="1")
        check(3072, command=verbose, CI="1")
        check(3072, command="true && " + verbose)
        check(3072, command=verbose, NODE_OPTIONS="--max-old-space-size=3072")
        check(2048, command=verbose, OC_HOST_DEFAULT_NODE_MAX_OLD_SPACE_MB="2048")
        low = self.root / "low"
        low.write_text("MemAvailable: 6290432 kB\n")
        blocked = run(OC_HOST_MEMINFO_FILE=str(low))
        self.assertEqual(blocked.returncode, 75)
        self.assertIn("reason=low_memory", blocked.stderr)
        self.assertIn("threshold: 6144 MiB", blocked.stderr)
        self.assertEqual(run(verbose, OC_HOST_MEMINFO_FILE=str(low)).returncode, 75)
        self.assertEqual(run(commercial, OC_HOST_MEMINFO_FILE=str(low)).returncode, 75)
        check(2048, NODE_OPTIONS="--max-old-space-size=2048", OC_HOST_MEMINFO_FILE=str(low))

        # Hold a real, different-head compiler between admission and exit.
        sibling = tree.with_name("wt-second")
        shutil.copytree(tree, sibling)
        (sibling / stamp.name).write_text(json.dumps(dict(head="b" * 40, method="symlink", fresh=0)))
        (sibling / tsc.relative_to(tree)).write_text("""
const fs = require('node:fs')
fs.writeFileSync('started', '')
const until = Date.now() + 20000
const timer = setInterval(() => {
  if (fs.existsSync('finish') || Date.now() >= until) clearInterval(timer)
}, 50)
""")
        log = self.root / "compiler.log"
        p = self.start(gate, log, self.gate_env(cmd.replace(str(tree), str(sibling))))
        try:
            self.until(lambda: (sibling / "started").exists(), "no compiler child")
            blocked = run()
            self.assertEqual(blocked.returncode, 75, blocked.stderr)
            self.assertIn("reason=root_tsc_budget", blocked.stderr)
            slots = self.root / "slots"
            self.assertEqual(len(list(slots.glob("*.meta"))), 1)
            self.assertFalse(list(slots.glob("*.wait.*")))
            check(2048, NODE_OPTIONS="--max-old-space-size=2048")
            # 3 (auto root) + 2 (normal heavy) leaves room for neither
            # a third heavy nor a medium. Verify both selector directions.
            second = slots / "heavy-2.lock"
            with self.lock(second):
                for kind in ("heavy", "medium"):
                    denied = run("true", OC_HOST_CLASS=kind)
                    self.assertEqual(denied.returncode, 75, denied.stderr)
                    self.assertIn("reason=joint_budget", denied.stderr)
            self.assertEqual(run("true", OC_HOST_CLASS="medium").returncode, 0)
        finally:
            (sibling / "finish").touch()
        self.assertEqual(p.wait(timeout=5), 0, log.read_text())
        check(4608)
        cfg = tree / "packages/commercial/tsconfig.json"
        cfg.unlink()
        cfg.symlink_to("../protocol/tsconfig.json")
        check(3072, commercial, cli_only=True)
        stamp.unlink()
        check(3072)
        check(3072, command=verbose)

    def test_typecheck_reservation_includes_warm_unstamped_and_legacy_launches(self):
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        slots = self.root / "slots"
        npm = self.root / "bin/npm"
        npm.write_text("""#!/bin/bash
echo "$NODE_OPTIONS" >> "$TEST_SENTINEL"
if [[ ${HOLD:-} == 1 ]]; then
  for i in {1..600}; do [[ ! -e "$HOME/finish" ]] || exit 0; sleep .1; done
  exit 91
fi
""")
        npm.chmod(0o755)
        for tool in ("npx", "tsc"):
            (npm.parent / tool).symlink_to(npm)
        self.env["PATH"] = str(npm.parent) + ":" + self.env["PATH"]
        base = self.root / "oc-v5-data-u3/_data/workspace"
        first, second = base / "wt-a", base / "wt-b"
        for tree in (first, second):
            (tree / "node_modules/.bin").mkdir(parents=True)
            shutil.copy2(npm, tree / "node_modules/.bin/tsc")
            (tree / "packages/protocol/dist-types").mkdir(parents=True)
            (tree / "packages/web-react").mkdir()
            (tree / "packages/web-react/tsconfig.tsbuildinfo").touch()
            (tree / ".git").touch()
            (tree / ".v5-worktree-cache.json").write_text(
                json.dumps(dict(head=tree.name[-1] * 40, method="symlink", fresh=0)))

        def run(command, **extra):
            return subprocess.run(gate, cwd=self.root, env={**self.gate_env(command, "0"), **extra},
                                  text=True, capture_output=True, timeout=10)

        def blocked(command, reason="root_tsc_budget", **extra):
            result = run(command, **extra)
            self.assertEqual(result.returncode, 75, result.stderr)
            self.assertIn("reason=" + reason, result.stderr)
            self.assertFalse(list(slots.glob("*.wait.*")))
            return result

        cmd = f"cd {second} && npm run typecheck"
        root = f"cd {second} && node_modules/.bin/tsc -b"
        low = self.root / "low"
        low.write_text("MemAvailable: 6290432 kB\n")
        denied = blocked(cmd, "low_memory", OC_HOST_MEMINFO_FILE=str(low))
        self.assertIn("threshold: 6144 MiB", denied.stderr)
        self.assertFalse(list(slots.glob("*.meta")))
        # Existing gate processes can outlive the atomic installation.
        meta = slots / "heavy-3.meta"
        with self.lock(meta.with_suffix(".lock")):
            meta.write_text("cmd_kind=npm:run:typecheck\n")
            blocked(cmd)
            blocked(root)
            # Both the pre-reservation gate (absent) and its first
            # generation (zero) can still be running Vite at refresh.
            meta.write_text("cmd_kind=npm:run:bundle\n")
            blocked(root)
            meta.write_text("cmd_kind=npm:run-script:bundle\nroot_tsc_budget=0\n")
            blocked(cmd)
            for action in ("run", "run-script"):
                meta.write_text(f"cmd_kind=npm:{action}:bundle:web-react\nroot_tsc_budget=0\n")
                blocked(root)
        meta.unlink()
        self.assertFalse(self.sentinel.exists())

        log = self.root / "holder.log"
        holder = self.start(gate, log, {**self.gate_env(f"cd {first} && npm run typecheck"), "HOLD": "1"})
        try:
            self.until(self.sentinel.exists, "npm was not admitted")
            [active] = slots.glob("*.meta")
            self.assertIn("root_tsc_budget=1", active.read_text())
            blocked(cmd, NODE_OPTIONS="--max-old-space-size=2048")
            blocked(root)
            for other in ("npm run-script typecheck", "npm -w packages/web-react run typecheck",
                          "npm run bundle", "npm run-script bundle", "npm -w packages/web-react run bundle",
                          "npm run bundle --workspace packages/web-react", "npm ci && npm run bundle",
                          "npm run bundle:web-react", "npm run-script bundle:web-react",
                          "npm run typecheck --workspace packages/web-react", "npm run build:web-react",
                          "npm run build --workspace packages/web-react", "npm ci && npm run typecheck",
                          "npm exec -- tsc -b", "npx --no-install tsc --build", "time tsc -b",
                          "node node_modules/typescript/bin/tsc --build",
                          "bash -c 'npm run typecheck >log'", "echo \"$(npm run typecheck)\""):
                with self.subTest(command=other):
                    blocked(other)
            # Only executable positions count, not text inside another job.
            self.assertEqual(run("true 'npm run typecheck' 'tsc -b'", OC_HOST_CLASS="heavy").returncode, 0)
            self.assertEqual(run("true 'npm run bundle'", OC_HOST_CLASS="heavy").returncode, 0)
            self.assertEqual(self.sentinel.read_text().splitlines(), ["--max-old-space-size=3072"])
            # Observe a live waiter *between* admission attempts, not only
            # after timeout cleanup. No compute slot or FIFO ticket is its own.
            sleeper = self.root / "bin/sleep"
            sleeper.write_text("""#!/bin/bash
if [[ ${PAUSE_POLL:-} == 1 && "$1" == 0.05 ]]; then
  touch "$HOME/paused"
  for i in {1..300}; do [[ ! -e "$HOME/finish" ]] || break; /bin/sleep .1; done
fi
exec /bin/sleep "$@"
""")
            sleeper.chmod(0o755)
            waiting_log = self.root / "waiting.log"
            waiter = self.start(gate, waiting_log, {**self.gate_env(cmd, "30"), "PAUSE_POLL": "1",
                                                    "NODE_OPTIONS": "--max-old-space-size=2048"})
            self.until((self.root / "paused").exists, "second typecheck never waited")
            self.assertIsNone(waiter.poll())
            self.assertFalse(list(slots.glob("*.wait.*")))
            self.assertEqual(run("true", OC_HOST_CLASS="medium").returncode, 0)
            self.assertEqual(run("true", OC_HOST_CLASS="heavy").returncode, 0)
            self.assertEqual(list(slots.glob("*.meta")), [active])
        finally:
            (self.root / "finish").touch()
        self.assertEqual(holder.wait(timeout=8), 0, log.read_text())
        self.assertEqual(waiter.wait(timeout=8), 0, waiting_log.read_text())
        self.assertEqual(self.sentinel.read_text().splitlines(),
                         ["--max-old-space-size=3072", "--max-old-space-size=2048"])
        self.assertEqual(run("npm run bundle").returncode, 0)
        self.assertEqual(run("npm run bundle", NODE_OPTIONS="--max-old-space-size=2048").returncode, 0)
        self.assertEqual(self.sentinel.read_text().splitlines()[-2:],
                         ["--max-old-space-size=3072", "--max-old-space-size=2048"])
        self.assertFalse(list(slots.glob("*.meta")))
        self.assertFalse(list(slots.glob("*.wait.*")))

    def test_maintenance_cannot_drain_inside_the_selector(self):
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        slots = self.root / "slots"
        slots.mkdir()
        for name in ("heavy", "medium", "joint"):
            path = slots / (name + ".admission")
            path.touch()
            for cmd in (f'exec 6<"{path}";flock -w 5 6 || exit 1; touch executed',
                        f'flock -n "{path}" touch executed',
                        f'slots={slots}\nexec 6<"$slots/{path.name}"\n  flock -n 6\ntouch executed'):
                run = subprocess.run(gate, env=self.gate_env(cmd), cwd=self.root,
                                     capture_output=True, text=True, timeout=4)
                self.assertEqual(run.returncode, 75, (cmd, run.stderr))
                self.assertIn("reason=manual_admission_lock", run.stderr)
                self.assertFalse(self.sentinel.exists())
        # Inspecting a selector or using a private, unrelated mutex is fine.
        for cmd in (f'cat {path}', f'echo flock -n {path}', f'ls {path}; flock -n own.lock true'):
            run = subprocess.run(gate, env=self.gate_env(cmd), cwd=self.root,
                                 capture_output=True, text=True, timeout=4)
            self.assertEqual(run.returncode, 0, (cmd, run.stderr))

    def test_compiler_fifo_survives_contention_cancellation_and_release(self):
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        slots = self.root / "slots"
        slots.mkdir()
        tsc = self.root / "bin/tsc"
        tsc.write_text("""#!/bin/bash
echo "$LABEL" >> "$TEST_SENTINEL"
exit "$RESULT"
""")
        tsc.chmod(0o755)
        self.env["PATH"] = str(tsc.parent) + ":" + self.env["PATH"]
        held = self.lock(slots / "heavy-1.lock")
        meta = slots / "heavy-1.meta"
        meta.write_text("root_tsc_budget=1\n")
        # Kernel has released the dead waiter's flock, but not its name.
        ghost = slots / "compiler.queue.0000000000000001-g-123-456"
        ghost.touch()

        def tickets():
            return sorted(slots.glob("compiler.queue.*"))

        def submit(name, count, result="0"):
            log = self.root / (name + ".log")
            p = self.start(gate, log, {**self.gate_env("tsc -b"), "LABEL": name, "RESULT": result})
            self.until(lambda: len(tickets()) == count and not ghost.exists(), name + " not queued")
            return p

        dead = submit("cancelled", 1)
        first = submit("first", 2, "75")
        second = submit("second", 3)
        dead.kill()
        dead.wait(timeout=5)
        self.until(lambda: len(tickets()) == 2, "abandoned ticket not collected")
        self.assertFalse(self.sentinel.exists())
        self.assertFalse(list(slots.glob("*.wait.*")))
        for kind in ("heavy", "medium"):
            run = subprocess.run(gate, env={**self.gate_env("true"), "OC_HOST_CLASS": kind},
                                 cwd=self.root, text=True, capture_output=True, timeout=6)
            self.assertEqual(run.returncode, 0, run.stderr)

        # The owner of the next turn still has to pass release and memory
        # checks. Never launch after cancellation or replay an actual exit 75.
        release = self.lock(self.deploy)
        meta.unlink()
        held.close()
        self.until(lambda: any(f.read_text()[:1] in tuple("123456789") for f in slots.glob("heavy.wait.*")),
                   "no release wait")
        self.assertFalse(self.sentinel.exists())
        release.close()
        self.assertEqual(first.wait(timeout=8), 75)
        self.assertEqual(second.wait(timeout=8), 0)
        self.assertEqual(self.sentinel.read_text().splitlines(), ["first", "second"])
        self.assertFalse(tickets())

    def test_busy_selector_requires_actual_compiler_evidence(self):
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        slots = self.root / "slots"
        slots.mkdir()
        self.lock(slots / "heavy.admission")
        (slots / "heavy-3.meta").write_text("root_tsc_budget=1\n")
        cmd = "tsc -b"
        env = self.gate_env(cmd, "0")
        def reason():
            run = subprocess.run(gate, env=env, cwd=self.root,
                                 capture_output=True, text=True, timeout=4)
            self.assertEqual(run.returncode, 75)
            self.assertFalse(list(slots.glob("compiler.queue.*")))
            return run.stderr
        with self.lock(slots / "heavy-3.lock"):
            self.assertIn("reason=root_tsc_budget", reason())
        self.assertIn("reason=slot_busy", reason())  # stale metadata alone

    def test_compiler_head_rechecks_missing_train_hint_without_granting_admission(self):
        src = (ROOT / "scripts/host/oc-host-cmd-gate.sh").read_text()
        funcs = src[src.index("_release_snapshot() {"):src.index("_release_probe() (")]
        funcs += src[src.index("_next_wait_interval() {"):src.index("_budget=0 _mem_full=0")]
        def check(expected, **env):
            subprocess.run(["bash", "-euc", funcs + """
                _now=3000 _queue_head='' _QUEUE_FILE=behind-busy-head _compiler_busy=0
                _COMPILER_HEAD=1 _COMPILER_TICKET=first RELEASE_GRACE_SEC=1200
                _next_wait_interval
                (( _paused_until == EXPECTED && _compiler_until == 0 ))
            """], cwd=self.root, env={**self.env, "EXPECTED": str(expected),
                                     "LEASE_DB_PATH": str(self.db), **env}, check=True)
        check(0)
        self.train("building")
        check(5500)
        check(0, OC_HOST_WAIT_TIMEOUT_SEC="5")
        bad = self.root / "broken.db"
        bad.write_text("not a ledger")
        check(0, LEASE_DB_PATH=str(bad))

    def test_compiler_wait_credit_never_stacks_or_travels_to_a_ticket(self):
        # Drive the shipped timing functions with monotonic samples rather
        # than sleeping for 23 minutes. All limits are in milliseconds.
        src = (ROOT / "scripts/host/oc-host-cmd-gate.sh").read_text()
        funcs = src[src.index("_account_wait() {"):src.index("_budget=0 _mem_full=0")]
        subprocess.run(["bash", "-euc", funcs + """
            _last_ms=1000 _now=1000 _queue_head='' _QUEUE_FILE='' _compiler_busy=1
            _release_ms=0 _compiler_ms=0 RELEASE_GRACE_SEC=1200
            _next_wait_interval
            (( _compiler_until == 3500 && _paused_until == 0 ))
            _now=6000; _account_wait
            (( _compiler_ms == 2500 && _release_ms == 0 ))
            _release_ms=1197000
            _next_wait_interval; _now=7000; _account_wait
            (( _compiler_ms == 3000 && _release_ms == 1197000 ))
            _compiler_busy=0; _next_wait_interval
            _paused_until=9500; _now=8100; _account_wait
            (( _release_ms + _compiler_ms == 1200000 ))
            _compiler_busy=1 OC_HOST_WAIT_TIMEOUT_SEC=1; _next_wait_interval
            (( _compiler_until == 0 ))
            unset OC_HOST_WAIT_TIMEOUT_SEC
            _QUEUE_FILE=not-empty; _next_wait_interval
            (( _compiler_until == 0 ))
        """], check=True, env=self.env)

    def test_gate_busy_web_run_waits_outside_pool_then_runs_real_mutex(self):
        self.npm_fixture()
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        slots = self.root / "slots"
        held = self.lock(self.root / "locks/oc-test-web-react.lock")
        cmd = 'npm run test:web-react -- src/demo.test.tsx --reporter=dot'
        # An explicit zero queue budget makes "not started" deterministic.
        # Always release the fixture lock even on an unexpected admission.
        log = self.root / "blocked.log"
        p = self.start(gate, log, self.gate_env(cmd, "0"))
        try:
            self.until(lambda: p.poll() is not None or list(slots.glob("*.meta")), "gate failed to decide")
            self.assertFalse(list(slots.glob("*.meta")), "took compute before mutex")
            self.assertEqual(p.wait(timeout=4), 75, log.read_text())
            self.assertIn("reason=test_family", log.read_text())
            self.assertFalse(self.sentinel.exists())
            self.assertFalse(list(slots.glob("*.wait.*")))
            # The lock can also appear AFTER this request joined a FIFO.
            fcntl.flock(held, fcntl.LOCK_UN)
            deploy = self.lock(self.deploy)
            queued = self.start(gate, self.root / "queued.log", self.gate_env(cmd))
            self.until(lambda: list(slots.glob("medium.wait.*")), "no medium FIFO")
            fcntl.flock(held, fcntl.LOCK_EX)
            self.until(lambda: not list(slots.glob("medium.wait.*")), "blocked family kept its FIFO ticket")
            deploy.close()
            # Same class, unrelated work must run even with a family waiter.
            (self.root / "independent.test.mjs").write_text('import fs from "node:fs"; fs.writeFileSync("other", "ran");\n')
            other = subprocess.run(gate, cwd=self.root, env=self.gate_env("node --test independent.test.mjs", "2"),
                                   capture_output=True, text=True, timeout=10)
            self.assertIsNone(queued.poll())
            self.assertFalse(list(slots.glob("*.meta")))
            self.assertFalse(list(slots.glob("*.wait.*")))
            self.assertEqual(other.returncode, 0, other.stderr)
            self.assertEqual((self.root / "other").read_text(), "ran")
            self.assertFalse(self.sentinel.exists())
        finally:
            held.close()
        self.assertEqual(queued.wait(timeout=12), 0, (self.root / "queued.log").read_text())
        self.assertEqual(json.loads(self.sentinel.read_text()), ["run", "src/demo.test.tsx", "--reporter=dot"])

    def test_gate_web_launch_race_across_pools_and_no_fd_leak(self):
        # Pause before npm can even open the real mutex. A second entrant
        # must not consume a medium slot behind the heavy launcher.
        npm = self.root / "bin/npm"
        npm.write_text("""#!/bin/bash
for f in /proc/$$/fd/*; do
  [[ "$(readlink "$f")" != */family.*.launch ]] || exit 90
done
if [[ "$2" == test:web-react && $# == 2 ]]; then
  touch launched
  for i in {1..200}; do [[ ! -e finish ]] || exit 23; sleep .05; done
  exit 91
fi
echo "$2" >> runs
""")
        npm.chmod(0o755)
        self.env["PATH"] = str(npm.parent) + ":" + self.env["PATH"]
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        p = self.start(gate, self.root / "launch.log", self.gate_env("cd . && npm run test:web-react"))
        def run(cmd):
            return subprocess.run(gate, cwd=self.root, env=self.gate_env(cmd, "0"),
                                  capture_output=True, text=True, timeout=8)
        try:
            self.until(lambda: (self.root / "launched").exists(), "first launcher missing")
            cmd = "npm run-script test:web-react -- src/a.test.tsx"
            blocked = run(cmd)
            self.assertEqual(blocked.returncode, 75, blocked.stderr)
            self.assertIn("reason=test_family", blocked.stderr)
            self.assertEqual(run("npm run test:gateway").returncode, 0)
            self.assertEqual((self.root / "runs").read_text(), "test:gateway\n")
        finally:
            (self.root / "finish").touch()
        self.assertEqual(p.wait(timeout=5), 23)
        self.assertEqual(run(cmd).returncode, 0)
        self.assertEqual((self.root / "runs").read_text().splitlines(), ["test:gateway", "test:web-react"])

    def test_gate_family_probe_is_negative_only_and_preserves_train_fence(self):
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        npm = self.root / "bin/npm"
        npm.write_text('#!/bin/bash\necho ok > "$TEST_SENTINEL"\n')
        npm.chmod(0o755)
        self.env["PATH"] = str(npm.parent) + ":" + self.env["PATH"]
        def run(cmd):
            return subprocess.run(gate, cwd=self.root, env=self.gate_env(cmd, "0"),
                                  capture_output=True, text=True, timeout=8)
        lock = self.root / "locks/oc-test-commercial.lock"
        held = self.lock(lock)
        cmd = 'true; npm run test:commercial:integ; true'
        self.assertIn("reason=test_family", run(cmd).stderr)
        held.close()
        self.assertTrue(lock.exists())
        self.train("planned")
        blocked = run(cmd)
        self.assertEqual(blocked.returncode, 75)
        self.assertIn("reason=train_active", blocked.stderr)
        self.assertFalse(self.sentinel.exists())
        with self.database() as db:
            db.execute("UPDATE train SET status='committed'")
        self.assertEqual(run(cmd).returncode, 0)
        self.assertTrue(self.sentinel.exists())

    def test_gate_only_first_runnable_medium_uses_residual_during_plan(self):
        # A release can overlap one non-batch medium. Two older targeted
        # suites must keep their tickets but cannot use that last opening.
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        self.lease("registered", "ride")
        slots = self.root / "slots"
        slots.mkdir()
        with self.database() as db:
            seq = db.execute("SELECT seq FROM lease").fetchone()[0]
        now = int(float(Path("/proc/uptime").read_text().split()[0]))
        turn = slots / "plan.turn"
        turn.write_text(f"{seq} {now} {now}\n")
        npm = self.root / "bin/npm"
        npm.write_text('#!/bin/bash\necho "$4" >> order\n')
        npm.chmod(0o755)
        self.env["PATH"] = str(npm.parent) + ":" + self.env["PATH"]

        def queued(n):
            tickets = sorted(slots.glob("medium.wait.*"))
            return len(tickets) == n and tickets[0].read_text().split("\n")[0] not in ("", "0")

        def launch(cmd, tag):
            return self.start(gate, self.root / tag, self.gate_env(cmd, "40"))

        def independent(tag):
            file = tag + ".test.mjs"
            (self.root / file).write_text(
                'import fs from "node:fs"; fs.appendFileSync("order", "' + tag + '\\n");\n'
                'for (let i=0; !fs.existsSync("finish-' + tag + '"); ++i) {\n'
                '  if (i > 400) process.exit(91); await new Promise(r=>setTimeout(r,50));\n}\n')
            return "node --test " + file

        order = self.root / "order"
        def lines():
            return order.read_text().splitlines() if order.exists() else []

        suite = "npm run test:web-react -- src/"
        first = launch(suite + "a.test.tsx", "a")
        self.until(lambda: queued(1), "first batch did not observe reservation")
        second = launch(suite + "b.test.tsx", "b")
        self.until(lambda: queued(2), "second batch did not queue")
        original = sorted(slots.glob("medium.wait.*"))
        front = launch(independent("front"), "front.log")
        self.until(lambda: lines() == ["front"], "eligible command stranded behind batch FIFO")
        self.assertEqual(sorted(slots.glob("medium.wait.*")), original)
        self.assertEqual(len(list(slots.glob("*.meta"))), 1)
        # With an occupied residual slot, no second medium may start.
        next_job = launch(independent("next"), "next.log")
        self.until(lambda: queued(3), "next command did not queue")
        self.train("planned")
        (self.root / "finish-front").touch()
        self.assertEqual(front.wait(timeout=8), 0)
        # A real train now blocks EVERYONE, including new arrivals.
        denied = subprocess.run(gate, cwd=self.root, env=self.gate_env(independent("late"), "1"),
                                text=True, capture_output=True, timeout=8)
        self.assertEqual(denied.returncode, 75, denied.stderr)
        self.assertEqual(lines(), ["front"])
        self.assertIsNone(next_job.poll())
        with self.database() as db:
            db.execute("UPDATE train SET status='committed'")
        self.until(lambda: lines() == ["front", "next"], "oldest eligible did not resume")
        (self.root / "finish-next").touch()
        self.assertEqual(next_job.wait(timeout=8), 0)
        self.assertEqual(sorted(slots.glob("medium.wait.*")), original)
        self.assertFalse(list(slots.glob("*.meta")))
        turn.unlink()
        self.assertEqual(first.wait(timeout=8), 0)
        self.assertEqual(second.wait(timeout=8), 0)
        self.assertEqual(lines(), ["front", "next", "src/a.test.tsx", "src/b.test.tsx"])
        self.assertFalse(list(slots.glob("*.wait.*")))

    def test_gate_residual_hint_cannot_grant_or_pass_an_older_runnable_ticket(self):
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        self.lease("registered", "ride")
        slots = self.root / "slots"
        slots.mkdir()
        with self.database() as db:
            seq = db.execute("SELECT seq FROM lease").fetchone()[0]
        now = int(float(Path("/proc/uptime").read_text().split()[0]))
        head = self.lock(slots / "medium.wait.0000000000000001-g-123-456")
        (self.root / "probe.test.mjs").write_text(
            'import fs from "node:fs"; fs.writeFileSync("executed", "once");\n')

        def probe(tag="plan_batch\n", age=0, pressure=False):
            # Model the instant after the head published but before it
            # can refresh: never rely on scheduler timing for this race.
            stamp = int(float(Path("/proc/uptime").read_text().split()[0]) * 1000)
            head.seek(0)
            head.truncate()
            head.write(f"{stamp+2300-age}\n{stamp} {stamp+2300} 2\n" + tag)
            head.flush()
            env = self.gate_env("node --test probe.test.mjs", "0")
            if pressure:
                (self.root / "meminfo").write_text("MemAvailable: 5242880 kB\n")
            return subprocess.run(gate, cwd=self.root, env=env, text=True,
                                  capture_output=True, timeout=8)

        def denied(reason="fifo", **kwargs):
            result = probe(**kwargs)
            self.assertEqual(result.returncode, 75, result.stderr)
            self.assertIn("reason=" + reason, result.stderr)
            self.assertFalse(self.sentinel.exists())
            self.assertFalse(list(slots.glob("*.meta")))

        denied()  # no actual reservation, despite a fresh hint
        turn = slots / "plan.turn"
        turn.write_text(f"{seq} {now} {now}\n")
        denied(tag="")  # mixed-version head
        denied(tag="ordinary\n")
        denied(age=4000)
        denied("plan_turn", pressure=True)
        lock = self.lock(self.deploy)
        denied("deploy_lock")
        lock.close()
        older = slots / "medium.wait.0000000000000002-g-123-457"
        follower = self.lock(older)
        older.write_text("0\n1 2 2\nordinary\n")
        denied()
        follower.close()  # abandoned ticket no longer prevents progress
        with self.database() as db:
            db.execute("UPDATE lease SET status='cancelled'")
        denied()
        with self.database() as db:
            db.execute("UPDATE lease SET status='registered'")
        result = probe()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sentinel.read_text(), "once")

    def npm_fixture(self):
        package = json.loads((ROOT / "package.json").read_text())
        package["workspaces"] = ["packages/web-react"]
        (self.root / "package.json").write_text(json.dumps(package))
        shutil.copyfile(ROOT / "packages/web-react/package.json", self.root / "packages/web-react/package.json")
        binaries = self.root / "node_modules/.bin"
        binaries.mkdir(parents=True)
        for name in ("npx", "vitest"):
            binary = binaries / name
            binary.write_text('#!/usr/bin/env python3\nimport json,os,sys\n'
                              'open(os.environ["TEST_SENTINEL"], "w").write(json.dumps(sys.argv[1:]))\n')
            binary.chmod(0o755)

    def test_npm_root_and_workspace_entrypoints_refuse_before_test_binaries(self):
        self.npm_fixture()
        self.train("planned")
        for args in (["test"], ["run", "test:gateway"], ["run", "test:commercial"],
                     ["run", "test:commercial:unit"], ["run", "test:commercial:integ"],
                     ["run", "test:web-react"], ["test", "--workspace", "packages/web-react"]):
            with self.subTest(args=args):
                result = subprocess.run(["npm", *args], cwd=self.root, env=self.env,
                                        capture_output=True, text=True, timeout=15)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("wait-for-trains.sh", result.stderr)
                self.assertFalse(self.sentinel.exists())

    def test_one_residual_handoff_at_the_end_of_a_long_heavy(self):
        self.lease("registered", "ride")
        with self.database() as db:
            seq = db.execute("SELECT seq FROM lease").fetchone()[0]
        slots = self.root / "slots"
        slots.mkdir()
        (slots / "joint.admission").touch()
        turn = slots / "plan.turn"
        meta = slots / "medium-1.meta"
        self.lock(meta.with_suffix(".lock"))
        meta.write_text("cmd_kind=node:test\n")
        pressure = self.root / "pressure"
        pressure.mkdir()
        (pressure / "memory").write_text("full avg10=0.00\n")
        (pressure / "io").write_text("full avg10=5.67\n")
        env = self.gate_env("true")
        gate = (ROOT / "scripts/host/oc-host-cmd-gate.sh").read_text()
        reader = gate[gate.index("_plan_turn() {"):].split("\n}", 1)[0] + "\n}"

        def tick(now, expected=80, action='selfhost_try_planning_lock "$seq"'):
            script = f"""
                source "{ROOT}/scripts/lib/v5-selfhost-batch-admission.sh"
                exec 8>"{self.deploy}"
                SLOTS_DIR="$OC_HOST_GATE_SLOTS_DIR" LEASE_DB_PATH="$OC_HOST_LEASE_DB_PATH" seq={seq}
                selfhost_turn_clock() {{ echo {now}; }}
                _now_ms() {{ echo {now * 1000}; }}
                {reader}
                {action}
            """
            result = subprocess.run(["bash", "-euc", script], env=env, text=True, capture_output=True, timeout=5)
            self.assertEqual(result.returncode, expected, result.stderr)

        # UTC 07:02:45 last heavy, +39s one residual rejected on PSI,
        # +75s queued heavy, +77s first low-pressure planning attempt.
        original = f"{seq} 1000 2725\nheavy-drain-v1\n"
        turn.write_text(original)
        tick(2764)
        renewed = turn.read_text()
        self.assertNotEqual(renewed, original)
        tick(2800, 0, "_plan_turn")
        tick(2801)
        self.assertEqual(turn.read_text(), renewed)
        (pressure / "io").write_text("full avg10=0.00\n")
        tick(2802, 0)
        self.assertEqual(turn.read_text(), renewed)
        tick(2839, 1, "_plan_turn")
        tick(2928, 0, 'selfhost_offer_turn "$SLOTS_DIR" "$seq" 1')
        self.assertEqual(turn.read_text(), renewed)
        tick(2929, 0, 'selfhost_offer_turn "$SLOTS_DIR" "$seq" 1')
        self.assertEqual(turn.read_text(), f"{seq} 2929 2929\n")

        (pressure / "io").write_text("full avg10=5.67\n")
        for marker, now in ((original, 2800), (original.replace(f"{seq} ", f"{seq+1} ", 1), 2764),
                            (f"{seq} 1000 1880\nunknown\n", 1919)):
            turn.write_text(marker)
            tick(now)
            self.assertEqual(turn.read_text(), marker)
        turn.write_text(original)
        meta.write_text("cmd_kind=npm:run:test:gateway\n")
        tick(2764, 76)
        self.assertEqual(turn.read_text(), original)
        meta.write_text("cmd_kind=node:test\n")
        with self.lock(slots / "medium-2.lock"):
            (slots / "medium-2.meta").write_text("cmd_kind=node:test\n")
            tick(2764)
            self.assertEqual(turn.read_text(), original)
        turn.write_text(f"{seq} 1000 3040\nheavy-drain-v1\n")
        tick(3079)
        tick(3099, 0, "_plan_turn")
        tick(3100, 1, "_plan_turn")

    def test_plan_turn_compiler_cap_is_not_pressure(self):
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        self.lease("registered", "ride")
        with self.database() as db:
            seq = db.execute("SELECT seq FROM lease").fetchone()[0]
        slots = self.root / "slots"
        slots.mkdir()
        now = int(float(Path("/proc/uptime").read_text().split()[0]))
        (slots / "plan.turn").write_text(f"{seq} {now} {now}\n")
        pressure = self.root / "pressure"
        pressure.mkdir()
        self.lock(slots / "heavy-1.lock")
        holder = slots / "heavy-1.meta"
        holder.write_text("cmd_kind=npm:run:typecheck\n")
        (self.root / "probe.test.mjs").write_text(
            'import fs from "node:fs"; fs.writeFileSync("executed", "once");\n')
        npm = self.root / "bin/npm"
        npm.write_text('#!/bin/bash\ntouch "$TEST_SENTINEL"\n')
        npm.chmod(0o755)
        self.env["PATH"] = str(npm.parent) + ":" + self.env["PATH"]

        def probe(reason=None, cmd="node --test probe.test.mjs", avail=7168, swap=77,
                  mem="0.00", io="0.10", **extra):
            self.sentinel.unlink(missing_ok=True)
            env = {**self.gate_env(cmd, "0"), **extra}
            meminfo = f"MemAvailable: {avail*1024} kB\n"
            if swap is not None:
                meminfo += f"SwapTotal: 100000 kB\nSwapFree: {(100-swap)*1000} kB\n"
            (self.root / "meminfo").write_text(meminfo)
            for key, value in (("memory", mem), ("io", io)):
                if value is None:
                    (pressure / key).unlink(missing_ok=True)
                else:
                    (pressure / key).write_text(f"full avg10={value} avg60=0.00 avg300=0.00 total=1\n")
            result = subprocess.run(gate, cwd=self.root, env=env, text=True, capture_output=True, timeout=8)
            self.assertEqual(result.returncode, 75 if reason else 0, result.stderr)
            if reason:
                self.assertIn("reason=" + reason, result.stderr)
                self.assertFalse(self.sentinel.exists())
            else:
                self.assertEqual(self.sentinel.read_text(), "once")
            self.assertFalse(list(slots.glob("*.wait.*")))

        # Actual old compiler holder (3) + first ordinary medium (1)
        # fits 4/5. No second medium, nested batch, or extra heavy.
        probe()
        holder.write_text("cmd_kind=npm:run:typecheck\nroot_tsc_budget=1\n")
        probe(avail=6144, swap=84, mem="0.99", io="2.99")
        probe("plan_turn", cmd="npm run test:web-react -- src/check.test.tsx")
        probe("plan_turn", cmd="true", OC_HOST_CLASS="heavy")
        with self.lock(slots / "medium-1.lock"):
            probe("plan_turn")
        with self.lock(slots / "heavy-2.lock"):
            probe("joint_budget")
        with self.lock(self.prepare):
            probe("artifact_budget")
        with self.lock(self.deploy):
            probe("deploy_lock")
        probe("plan_turn", avail=6143)
        probe("plan_turn", swap=85)
        probe("plan_turn", swap=None)
        probe("plan_turn", mem="1.00")
        probe("plan_turn", io="3.00")
        probe("plan_turn", io=None)
        probe("plan_turn", mem="bad")
        probe("plan_turn", OC_HOST_CMD_MAX_SWAP_PCT="75")
        self.train("planned")
        probe("train_active")

    def test_gate_plan_turn_aligns_residual_medium_with_psi_and_admission_diag(self):
        gate = ["bash", str(ROOT / "scripts/host/oc-host-cmd-gate.sh")]
        self.lease("registered", "ride")
        slots = self.root / "slots"
        slots.mkdir()
        (self.root / "pressure").mkdir()
        with self.database() as db:
            seq = db.execute("SELECT seq FROM lease").fetchone()[0]
        now = int(float(Path("/proc/uptime").read_text().split()[0]))
        turn = slots / "plan.turn"
        turn.write_text(f"{seq} {now} {now}\n")
        (self.root / "probe.test.mjs").write_text(
            'import fs from "node:fs"; fs.writeFileSync("executed", "ok");\n')

        def run_medium(io_avg, mem_avg, swap_used_kb=0, swap_total_kb=0):
            if self.sentinel.exists():
                self.sentinel.unlink()
            env = self.gate_env("node --test probe.test.mjs", "0")
            (self.root / "meminfo").write_text(
                f"MemAvailable: 16384000 kB\nSwapTotal: {swap_total_kb} kB\n"
                f"SwapFree: {swap_total_kb - swap_used_kb} kB\n"
            )
            (self.root / "pressure/io").write_text(f"full avg10={io_avg} avg60=0.00 avg300=0.00 total=1\n")
            (self.root / "pressure/memory").write_text(f"full avg10={mem_avg} avg60=0.00 avg300=0.00 total=1\n")
            return subprocess.run(gate, cwd=self.root, env=env, text=True, capture_output=True, timeout=8)

        # High IO PSI (5.13 >= 3) must reject residual medium during plan.turn to prevent rc=80 self-lock.
        high_io = run_medium("5.13", "0.00")
        self.assertEqual(high_io.returncode, 75, high_io.stderr)
        self.assertIn("reason=plan_turn", high_io.stderr)
        self.assertFalse(self.sentinel.exists())

        # High Memory PSI (1.00 >= 1) and high swap (>= 85%) also reject residual medium during plan.turn.
        high_mem = run_medium("0.50", "1.00")
        self.assertEqual(high_mem.returncode, 75, high_mem.stderr)
        self.assertIn("reason=plan_turn", high_mem.stderr)

        high_swap = run_medium("0.50", "0.00", swap_used_kb=850000, swap_total_kb=1000000)
        self.assertEqual(high_swap.returncode, 75, high_swap.stderr)
        self.assertIn("reason=plan_turn", high_swap.stderr)

        # Normal PSI (io < 3, mem < 1) admits the single residual medium.
        ok = run_medium("2.50", "0.50")
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertEqual(self.sentinel.read_text(), "ok")

        # Verify batch-admission diagnostic output on rc=80 and rc=76, and plan.turn retention until explicit clear.
        (slots / "joint.admission").touch()
        med_lock = self.lock(slots / "medium-1.lock")
        (slots / "medium-1.meta").write_text("cmd_kind=tsc\n")
        (self.root / "pressure/io").write_text("full avg10=5.13 avg60=0.00 avg300=0.00 total=1\n")
        admission_env = {**self.env, "OC_HOST_GATE_SLOTS_DIR": str(slots),
                         "OC_HOST_MEMINFO_FILE": str(self.root / "meminfo")}
        rc80 = subprocess.run(
            ["bash", "-c", f'source "{ROOT}/scripts/lib/v5-selfhost-batch-admission.sh"; exec 8>"{self.deploy}"; selfhost_try_planning_lock "{seq}"'],
            env=admission_env, text=True, capture_output=True, timeout=8
        )
        self.assertEqual(rc80.returncode, 80, rc80.stderr)
        self.assertIn("heavy=0 medium=1 batch=0 residual_ok=0", rc80.stderr)

        (slots / "medium-1.meta").write_text("cmd_kind=npm:run:test:gateway\n")
        rc76 = subprocess.run(
            ["bash", "-c", f'source "{ROOT}/scripts/lib/v5-selfhost-batch-admission.sh"; exec 8>"{self.deploy}"; selfhost_try_planning_lock "{seq}"'],
            env=admission_env, text=True, capture_output=True, timeout=8
        )
        self.assertEqual(rc76.returncode, 76, rc76.stderr)
        self.assertIn("heavy=0 medium=1 batch=1 residual_ok=0", rc76.stderr)
        med_lock.close()
        (slots / "medium-1.meta").unlink()

        # Acquiring planning lock keeps plan.turn intact until selfhost_clear_plan_turn is called.
        keep = subprocess.run(
            ["bash", "-c", f'source "{ROOT}/scripts/lib/v5-selfhost-batch-admission.sh"; exec 8>"{self.deploy}"; selfhost_try_planning_lock "{seq}"'],
            env=admission_env, text=True, capture_output=True, timeout=8
        )
        self.assertEqual(keep.returncode, 0, keep.stderr)
        self.assertTrue(turn.exists())
        cleared = subprocess.run(
            ["bash", "-c", f'source "{ROOT}/scripts/lib/v5-selfhost-batch-admission.sh"; selfhost_clear_plan_turn "{slots}"'],
            env=admission_env, text=True, capture_output=True, timeout=8
        )
        self.assertEqual(cleared.returncode, 0, cleared.stderr)
        self.assertFalse(turn.exists())

    def test_web_react_npm_arguments_reach_vitest(self):
        self.npm_fixture()
        result = subprocess.run(["npm", "run", "test:web-react", "--", "a b.test.ts", "--reporter=dot"],
                                cwd=self.root, env=self.env, capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads(self.sentinel.read_text()), ["run", "a b.test.ts", "--reporter=dot"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
