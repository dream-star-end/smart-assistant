"""OCV5-1237/1238/1245: isolated real Git DAG, real schema, no production actions."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS / "lib"))
import v5_lease_evidence as evidence  # noqa: E402


class EvidenceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.path = self.root / "lease.db"
        self.env = dict(os.environ, OC_USER_ID="3", OC_V5_LEASE_DB=str(self.path),
                        OC_V5_LEASE_REPO_ROOT=str(self.root),
                        OC_V5_LEASE_LIVE_LINK=str(self.root / "live"),
                        OC_V5_LEASE_SURVIVOR_STATE=str(self.root / "survivor"),
                        OC_V5_LEASE_SURVIVOR_COMMITTED=str(self.root / "marker"),
                        OC_V5_RELEASE_POLICY_CONTEXT=str(self.root / "hold"))
        subprocess.run(["bash", "-ec", 'source "$1"; lease_init_db', "_",
                        SCRIPTS / "v5-lease-lib.sh"], check=True, env=self.env)
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.git("init", "-q")
        self.git("config", "user.name", "test")
        self.git("config", "user.email", "test@example.invalid")
        self.base = self.commit("base")
        self.change = self.commit("change")
        self.head = self.commit("next")
        with self.db:
            for key, sha, doc in [
                ("lost", self.change, None),
                ("explicit", self.change, '{"request":{"releasePolicy":{}}}'),
                ("bound", self.head, '{"releasePolicyBinding":{"trainId":"old"}}'),
                ("bad", self.head, "{"),
                ("missing", "f" * 40, None),
            ]:
                self.db.execute(
                    """INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,
                       result_json,created_at,updated_at)
                       VALUES(?,'deploy:selfhost','ride','failed','user','3',?,?,1,1)""",
                    (key, sha, doc))
            self.db.execute("INSERT INTO event(subject_id,event,actor,detail,created_at)"
                            " VALUES('lost','failed','private','redacted',1)")
        self.proof = evidence.Proof(9, 4, "B", "after", self.head, "a" * 64)

    def git(self, *args):
        return evidence.run("git", "-C", str(self.root), *args)

    def commit(self, value):
        (self.root / "work").write_text(value)
        self.git("add", "work")
        self.git("commit", "--no-gpg-sign", "-qm", value)
        return self.git("rev-parse", "HEAD")

    def refresh(self):
        evidence.refresh(self.db, self.root, lambda: self.proof)

    def read(self, key="lost"):
        return evidence.report(self.db, key, "3", lambda: self.proof)

    def subscribe(self):
        with self.db:
            self.db.execute("""INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,
                created_at,updated_at) VALUES('ok','deploy:selfhost','ride','satisfied','user','3',?,1,1)""",
                            (self.change,))
            self.db.execute("INSERT INTO release_subscription_v1 VALUES('ok','3','session','p','verify')")
            self.db.execute("""INSERT INTO event(subject_id,event,actor,created_at)
                               VALUES('ok','satisfied','user',1)""")

    def effects(self):
        return self.db.execute("""SELECT version,feature,scope,code,activation,acceptance,source
            FROM release_effect_v1 ORDER BY revision""").fetchall()

    def observe(self, seq, source, value, **kwargs):
        data = dict(lease="ok", want=self.change, feature="preview", scope="web", seq=seq,
                    version=self.proof.version, generation=self.proof.generation,
                    source=source, value=value)
        evidence.observe(self.db, lambda: self.proof, {**data, **kwargs})

    def test_rollback_reverse_and_flag_by_scope_append_only(self):
        self.subscribe()
        original = self.db.execute("SELECT * FROM lease").fetchall()
        self.refresh()
        self.observe(1, "runtime", "active")
        self.observe(2, "acceptance", "passed")
        self.observe(2, "acceptance", "passed")  # lost receipt
        self.observe(1, "runtime", "active", scope="desktop")
        self.observe(3, "flag", "disabled")
        frozen = self.effects()
        self.assertEqual(len(frozen), 5)
        self.assertEqual(frozen[2][4:], ("active", "passed", "acceptance"))
        self.assertEqual(frozen[3][2:5], ("desktop", "contained", "active"))
        self.assertEqual(frozen[4][2:], ("web", "contained", "disabled", "unverified", "flag"))
        notices = self.db.execute("SELECT * FROM release_notice_v1 ORDER BY revision").fetchall()
        self.assertEqual(len(notices), 6)
        self.proof = evidence.Proof(11, 5, "A", "rollback", self.base, "b" * 64)
        self.refresh()
        self.assertEqual({r[2] for r in self.effects() if r[0] == 11 and r[3] == "absent"},
                         {"主服务", "web", "desktop"})
        with self.assertRaises(ValueError):
            self.observe(1, "runtime", "active")
        self.git("revert", "--no-edit", self.head)
        self.git("revert", "--no-edit", self.change)
        self.proof = evidence.Proof(13, 6, "B", "reverse", self.git("rev-parse", "HEAD"), "c" * 64)
        self.refresh()
        self.refresh()
        self.assertEqual({r[3:6] for r in self.effects() if r[0] == 13},
                         {("contained", "unverified", "unverified")})
        self.observe(1, "reverse", "reverted")
        self.assertEqual(self.effects()[-1][2:], ("web", "contained", "reverted", "unverified", "reverse"))
        self.assertEqual(self.effects()[:5], frozen)
        self.assertEqual(self.db.execute("SELECT * FROM lease").fetchall(), original)
        self.assertEqual(self.db.execute("SELECT * FROM release_notice_v1 ORDER BY revision").fetchall()[:6],
                         notices)
        self.assertEqual(self.db.execute("SELECT count(*) FROM outbox").fetchone(), (0,))
        with self.assertRaises(sqlite3.IntegrityError), self.db:
            self.db.execute("UPDATE release_effect_v1 SET source='runtime'")
        with self.assertRaises(sqlite3.IntegrityError), self.db:
            self.db.execute("DELETE FROM release_notice_v1 WHERE phase='feature'")
        self.assertEqual(self.effects()[:5], frozen)

    def test_scoped_conflict_late_and_unverified_new_generation(self):
        self.subscribe()
        self.refresh()
        self.observe(1, "runtime", "active")
        self.observe(2, "flag", "disabled")
        for fields in [dict(seq=1, source="reverse", value="reverted"), dict(seq=4),
                       dict(generation=3), dict(lease="lost"), dict(want=self.base),
                       dict(source="acceptance", value="passed"), dict(source="log"),
                       dict(feature="untrusted\nbody")]:
            with self.assertRaises(ValueError):
                self.observe(**{**dict(seq=3, source="runtime", value="active"), **fields})
        self.proof = evidence.Proof(12, 5, "A", "new", self.head, "d" * 64)
        self.refresh()
        self.assertEqual(self.effects()[-1][4:], ("unverified", "unverified", "git"))
        with self.assertRaises(ValueError):
            self.observe(1, "flag", "disabled", version=9)
        self.observe(1, "runtime", "active")
        self.assertEqual(self.effects()[-1][4:6], ("active", "unverified"))

    def test_late_subscription_and_ledger_upgrade(self):
        # Exercise the real ready guard: an older DB already has the receipt trigger.
        self.db.execute("DROP TABLE release_effect_v1")
        subprocess.run(["bash", "-ec", 'source "$1"; lease_init_db', "_",
                        SCRIPTS / "v5-lease-lib.sh"], check=True, env=self.env)
        self.refresh()
        self.subscribe()
        self.refresh()
        self.refresh()
        self.assertEqual(len(self.effects()), 1)
        with self.db:
            self.db.execute("INSERT INTO train(id,resource,target_sha,status,owner,created_at,updated_at)"
                            " VALUES('open','deploy:selfhost',?,'building','test',1,1)", (self.head,))
        with self.assertRaises(ValueError):
            self.observe(1, "runtime", "active")
        self.assertEqual(len(self.effects()), 1)

    def test_effect_and_notice_fail_atomically(self):
        self.subscribe()
        self.db.execute("""CREATE TRIGGER reject_effect BEFORE INSERT ON release_effect_v1
                           BEGIN SELECT RAISE(ABORT, 'fault'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.refresh()
        self.assertIsNone(evidence.latest(self.db))
        self.assertEqual(self.db.execute("SELECT count(*) FROM release_notice_v1").fetchone(), (1,))

    def test_sparse_idempotent_failures_and_policy(self):
        original = self.db.execute("SELECT * FROM lease").fetchall()
        self.refresh()
        self.refresh()
        self.assertEqual(self.read()["code"], "contained")
        self.assertEqual(self.read()["acceptance"], "unverified")
        self.assertEqual(self.read()["activation"], "unverified")
        self.assertEqual(self.read()["attempt"], "failed")
        self.assertEqual(len(self.read()["history"]), 1)
        self.assertEqual(self.read("missing")["code"], "unknown")
        for key in ("explicit", "bound", "bad"):
            self.assertEqual(self.read(key)["code"], "policy_required")
        self.assertEqual(self.db.execute("SELECT * FROM lease").fetchall(), original)
        self.assertEqual(self.db.execute("SELECT count(*) FROM outbox").fetchone(), (0,))
        self.assertEqual(self.db.execute("SELECT * FROM release_phase_v1").fetchone(),
                         ("dogfood/event/1", 1, 1, "lost", "failed", "1"))
        def unavailable():
            raise subprocess.TimeoutExpired("probe", 2)
        self.assertEqual(evidence.report(self.db, "lost", "3", unavailable)["code"], "unknown")
        with self.assertRaises(ValueError):
            evidence.report(self.db, "lost", "4", lambda: self.proof)

    def test_late_failure_same_generation_and_conflicting_proof(self):
        self.refresh()
        with self.db:
            self.db.execute("""INSERT INTO lease(id,resource,mode,status,owner,owner_uid,
                want_sha,created_at,updated_at)
                VALUES('late','deploy:selfhost','ride','failed','test','3',?,1,1)""",
                (self.head,))
        self.refresh()
        self.assertEqual(self.read("late")["code"], "contained")
        self.assertEqual(len(self.read()["history"]), 1)
        self.proof = evidence.Proof(9, 4, "A", "other", self.base, "d" * 64)
        with self.assertRaises(ValueError):
            self.refresh()
        self.assertEqual(self.read("late")["code"], "unknown")

    def test_rollback_revert_and_stale_version(self):
        self.refresh()
        old = self.proof
        self.proof = evidence.Proof(11, 5, "A", "rollback", self.base, "b" * 64)
        self.assertEqual(self.read()["code"], "unknown")
        self.refresh()
        self.assertEqual([x["code"] for x in self.read()["history"]], ["absent", "contained"])
        self.git("revert", "--no-edit", self.head)
        self.git("revert", "--no-edit", self.change)
        self.proof = evidence.Proof(13, 6, "B", "revert", self.git("rev-parse", "HEAD"), "c" * 64)
        self.refresh()
        self.assertEqual(self.read()["code"], "contained")  # ancestry, NOT effective code
        self.assertEqual(self.read()["acceptance"], "unverified")
        self.proof = old
        with self.assertRaises(ValueError):
            self.refresh()
        self.assertEqual(self.read()["code"], "unknown")

    def test_probe_drift_and_concurrent_train(self):
        values = iter([self.proof, None])
        with self.assertRaises(ValueError):
            evidence.refresh(self.db, self.root, lambda: next(values))
        self.assertIsNone(evidence.latest(self.db))
        other = sqlite3.connect(self.path)
        self.addCleanup(other.close)

        def racing():
            with other:
                other.execute("""INSERT OR IGNORE INTO train(id,resource,target_sha,status,
                              owner,created_at,updated_at) VALUES('busy','deploy:selfhost',?,
                              'building','test',1,1)""", (self.head,))
            return self.proof

        with self.assertRaises(ValueError):
            evidence.refresh(self.db, self.root, racing)
        self.assertIsNone(evidence.latest(self.db))

    def test_cli_without_evidence_never_exposes_stale_green(self):
        args = ["bash", SCRIPTS / "oc-lease.sh", "coverage", "--id", "lost"]
        for initialized in (False, True):
            if initialized:
                self.refresh()
            data = json.loads(subprocess.check_output(args, env=self.env))
            self.assertEqual(data["code"], "unknown")
            self.assertEqual(len(data["history"]), int(initialized))
            self.assertNotIn("proof", data)
        self.assertNotEqual(subprocess.run(args, env=dict(self.env, OC_USER_ID="4"),
                                          stderr=subprocess.PIPE).returncode, 0)

    def test_private_failure_rolls_back_entire_observation(self):
        self.refresh()
        self.db.execute("""CREATE TRIGGER fault BEFORE INSERT ON release_coverage_v1
                        BEGIN SELECT RAISE(ABORT, 'fault'); END""")
        self.proof = evidence.Proof(12, 5, "A", "older", self.base, "c" * 64)
        with self.assertRaises(sqlite3.IntegrityError):
            self.refresh()
        self.assertEqual(evidence.latest(self.db).version, 9)
        self.assertEqual(self.read()["code"], "unknown")


if __name__ == "__main__":
    unittest.main()
