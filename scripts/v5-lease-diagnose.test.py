"""Exercise the host CLI on a disposable lease schema and pointer only."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parent


class DiagnoseTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.path = root / "lease.db"
        self.pointer = root / "platform/turn-generations/current.json"
        self.pointer.parent.mkdir(parents=True)
        self.env = dict(os.environ, OC_V5_LEASE_DB=str(self.path),
                        OC_V5_LEASE_LOCK=str(root / "no-lock"),
                        OC_V5_RELEASE_BRIDGE_URL="http://invalid.invalid")
        subprocess.run(["bash", "-ec", 'source "$1"; lease_init_db', "_",
                        SCRIPTS / "v5-lease-lib.sh"], check=True, env=self.env)
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)

    def run_cli(self, *args, code=0):
        result = subprocess.run(["bash", SCRIPTS / "oc-lease.sh", "diagnose", *args],
                                env=self.env, capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, code, result.stderr)
        self.assertNotIn("SECRET", result.stdout + result.stderr)
        self.assertFalse((self.path.parent / "no-lock").exists())
        return result.stdout

    def snapshot(self):
        return json.loads(self.run_cli("--json"))

    def test_stages_are_independent_and_redacted(self):
        self.pointer.write_text('{"disabled":true,"debug":"SECRET"}')
        self.db.executescript("""
          INSERT INTO pr_lease(id,resource,mode,status,owner,owner_uid,want_pr,created_at,updated_at,last_error)
            VALUES('pre-SECRET','deploy:selfhost','ride','waiting','SECRET','3',139,
                   datetime('now','-1 hour'),datetime('now'),'ci-failed:SECRET');
          INSERT INTO lease(id,resource,mode,status,owner,owner_uid,created_at,updated_at)
            VALUES('ride-SECRET','deploy:selfhost','ride','registered','SECRET','3',
                   datetime('now','-2 hours'),datetime('now')),
                  ('done-SECRET','deploy:selfhost','ride','satisfied','SECRET','3',
                   datetime('now','-4 hours'),datetime('now')),
                  ('foreign','other:host','ride','registered','SECRET','3',
                   datetime('now','-3 days'),datetime('now'));
          INSERT INTO event(subject_id,event,actor,detail,created_at)
            VALUES('ride-SECRET','pr-promoted','SECRET','SECRET',datetime('now','-6 minutes')),
                  ('ride-SECRET','capacity-held','SECRET','strict-journal',datetime('now','-4 minutes')),
                  ('ride-SECRET','capacity-held','SECRET','host-budget',datetime('now','-2 minutes'));
          INSERT INTO train(id,resource,target_sha,status,owner,created_at,updated_at,finished_at)
            VALUES('old','deploy:selfhost','SECRET','committed','SECRET',
                   datetime('now','-2 hours'),datetime('now'),datetime('now','-1 hour')),
                  ('current','deploy:selfhost','SECRET','building','SECRET',
                   datetime('now','-1 minute'),datetime('now'),NULL);
          INSERT INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,last_error,created_at)
            VALUES('one','id1','done-SECRET','satisfied','session','SECRET','SECRET',
                   'pending','in_flight',datetime('now','-10 minutes')),
                  ('two','id2','foreign','satisfied','session','SECRET','SECRET',
                   'pending','in_flight',datetime('now','-2 hours')),
                  ('hold','hold','done-SECRET','satisfied','session','SECRET','SECRET',
                   'pending','runtime_handoff',datetime('now','-9 minutes')),
                  ('burst','burst','done-SECRET','satisfied','session','SECRET','SECRET',
                   'pending','verify_capacity',datetime('now','-3 minutes')),
                  ('transition','transition','done-SECRET','satisfied','session','SECRET','SECRET',
                   'pending','verify_transition:42',datetime('now','-2 minutes')),
                  ('down','down','done-SECRET','satisfied','session','SECRET','SECRET',
                   'pending','no_transport',datetime('now','-7 minutes')),
                  ('three','id3','done-SECRET','satisfied','ticket','SECRET','SECRET',
                   'pending','SECRET',datetime('now','-2 hours'));
        """)
        version = self.db.execute("PRAGMA data_version").fetchone()
        data = self.snapshot()
        self.assertEqual(data["waitingPr"]["ciFailed"], 1)
        self.assertEqual(data["outstandingRides"]["count"], 1)
        self.assertIn(data["outstandingRides"]["oldestSec"], range(360, 375))
        self.assertEqual(data["outstandingRides"]["oldestLastHold"], "host-budget")
        self.assertEqual(data["latestTrain"]["status"], "building")
        self.assertIn(data["lastMasterCommitAgoSec"], range(3600, 3615))
        self.assertEqual(data["turnPointer"], "disabled")
        self.assertEqual(data["successCallbacks"]["pending"], 5)
        self.assertEqual(data["successCallbacks"]["verifyCapacity"], 1)
        self.assertEqual(data["successCallbacks"]["verifyTransition"], 1)
        self.assertEqual(data["successCallbacks"]["runtimeHandoff"], 1)
        self.assertEqual(data["successCallbacks"]["noTransport"], 1)
        self.assertEqual(data["successCallbacks"]["inFlight"], 1)
        self.assertIn(data["successCallbacks"]["oldestSec"], range(600, 615))
        summary = self.run_cli()
        self.assertIn("disabled", summary)
        self.assertIn("等待验收名额 1", summary)
        self.assertIn("等待下一班 1", summary)
        self.assertIn("至少 5 分钟", summary)
        self.assertEqual(self.db.execute("PRAGMA data_version").fetchone(), version)
        self.db.executescript("""
          UPDATE train SET status='failed' WHERE id='current';
          INSERT INTO event(subject_id,event,actor,detail,created_at)
            VALUES('current','train-capacity-deferred','SECRET','SECRET',datetime('now')),
                  ('ride-SECRET','capacity-held','SECRET','SECRET',datetime('now'));
        """)
        data = self.snapshot()
        self.assertEqual(data["latestTrain"]["status"], "deferred")
        self.assertEqual(data["outstandingRides"]["oldestLastHold"], "unknown")

    def test_strict_binding_hold_is_not_a_journal_or_relay_drain(self):
        self.db.executescript("""
          INSERT INTO lease(id,resource,mode,status,owner,owner_uid,created_at,updated_at)
            VALUES('ride-SECRET','deploy:selfhost','ride','registered','SECRET','3',
                   datetime('now','-10 minutes'),datetime('now'));
          INSERT INTO event(subject_id,event,actor,detail,created_at)
            VALUES('ride-SECRET','capacity-held','SECRET','strict-binding',datetime('now'));
        """)
        self.assertEqual(self.snapshot()["outstandingRides"]["oldestLastHold"], "strict-binding")
        text = self.run_cli()
        self.assertIn("远端绑定", text)
        self.assertNotIn("严格账务检查", text)
        self.assertNotIn("排空", text)

    def test_master_inflight_names_the_actual_blocker(self):
        self.db.executescript("""
          INSERT INTO lease(id,resource,mode,status,owner,owner_uid,created_at,updated_at)
            VALUES('r','deploy:selfhost','ride','registered','SECRET','3',datetime('now'),datetime('now'));
          INSERT INTO event(subject_id,event,actor,detail,created_at)
            VALUES('r','capacity-held','SECRET','master-inflight',datetime('now'));
        """)
        self.assertEqual(self.snapshot()["outstandingRides"]["oldestLastHold"], "master-inflight")
        self.assertIn("主服务上不可迁移的请求", self.run_cli())

    def test_pr_times_keep_missing_evidence_out_of_successes(self):
        # All three eligible master receipts count. One has no valid split,
        # one callback is pending, and only one reached the session by 300s.
        for i, end, delivered, start, policy in [
            (1, 250, 300, '-1 hour', 'verify'), (2, 280, 301, '-1 hour', 'verify'),
            (3, 800, None, '-1 hour', 'verify'), (4, 90, 100, '-25 hours', 'verify'),
            (5, 240, 245, '-1 hour', 'notice'),
        ]:
            k = f'SECRET{i}'
            self.db.execute("""
              INSERT INTO pr_lease(id,resource,mode,status,owner,owner_uid,want_pr,created_at,updated_at,
                                   promoted_lease_id,promoted_sha)
              VALUES(?,'deploy:selfhost','ride','promoted','test','3',?,datetime('now',?),datetime('now'),?,'sha')
            """, (k, i, start, k))
            self.db.execute("""
              INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,callback_session_key,
                                created_at,updated_at,result_json)
              SELECT id,resource,mode,'satisfied',owner,owner_uid,promoted_sha,'session',created_at,
                     datetime(created_at,?),
                     CASE WHEN want_pr=3 THEN 'malformed' ELSE json_object('prResolution',
                       json_object('prNumber',want_pr,'mergeCommitSha',promoted_sha,
                                   'mergedAt',datetime(created_at,'+120 seconds'))) END
              FROM pr_lease WHERE id=?
            """, (f'+{end} seconds', k))
            self.db.execute("INSERT INTO release_subscription_v1 VALUES(?,'3','session','p',?)", (k, policy))
            self.db.execute("""
              INSERT INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,created_at,delivered_at)
              SELECT id,id,id,'satisfied','session','session','SECRET',?,updated_at,datetime(created_at,?)
              FROM lease WHERE id=?
            """, ('delivered' if delivered else 'pending', f'+{delivered} seconds' if delivered else None, k))
        self.db.commit()
        timings = self.snapshot()['verifyRides24h']
        self.assertEqual(timings, dict(
            total=3, timed=3, splitTimed=2, registerToMergeP50Sec=120, mergeToSatisfiedP50Sec=130,
            registerToSatisfiedP50Sec=280, deliveredTimed=2, registerToDeliveryP50Sec=300, within300Sec=1))
        # Runtime follow-ups must neither hide nor replace the first delivery.
        self.db.executescript("""
          INSERT INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,created_at,delivered_at)
          SELECT 'lease:'||lease_id||':runtime-verify','next-'||id,lease_id,kind,target_kind,target,body,
                 CASE WHEN id='SECRET1' THEN 'pending' ELSE 'delivered' END,delivered_at,
                 CASE WHEN id='SECRET2' THEN datetime('now') END
            FROM outbox WHERE id IN ('SECRET1','SECRET2');
        """)
        self.assertEqual(self.snapshot()['verifyRides24h'], timings)
        self.db.executescript("""
          UPDATE outbox SET status='fallback_ticket' WHERE id='SECRET1';
          UPDATE outbox SET target='different' WHERE id='SECRET2';
          UPDATE lease SET result_json=replace(result_json,'sha','other') WHERE id='SECRET2';
        """)
        data = self.snapshot()['verifyRides24h']
        self.assertEqual((data['splitTimed'], data['deliveredTimed'], data['within300Sec']), (1, 0, 0))
        self.assertIsNone(data['registerToDeliveryP50Sec'])

    def test_recent_excludes_other_environments_and_separates_retained_rides(self):
        self.db.executemany("""
          INSERT INTO train(id,resource,target_sha,status,owner,created_at,updated_at,finished_at)
          VALUES(?,?,'SECRET',?,'SECRET',datetime('now',?),datetime('now'),datetime('now'))
        """, [(str(n), 'deploy:selfhost', 'committed', f'-{n} seconds') for n in range(1, 11)] + [
            ('foreign', 'other', 'committed', '-12 hours'), ('old', 'deploy:selfhost', 'failed', '-4 days'),
            ('late', 'deploy:selfhost', 'failed', '-10 hours'), ('red', 'deploy:selfhost', 'failed', '-20 minutes')])
        self.db.execute("""INSERT INTO event(subject_id,event,actor,detail,created_at)
                        VALUES('late','train-capacity-deferred','SECRET','SECRET',datetime('now'))""")
        self.db.commit()
        self.assertEqual(self.snapshot()['trains72h'], dict(total=12, committed=10, failed=1,
                                                             deferred=1, timed=10, p50Sec=5, p90Sec=9))

    def test_ledger_is_not_initialized_or_forwarded(self):
        missing = self.path.parent / "missing.db"
        self.env["OC_V5_LEASE_DB"] = str(missing)
        self.run_cli("--json", code=2)
        self.assertFalse(missing.exists())

    def test_empty_queue_and_pointer_are_never_acceptance(self):
        data = self.snapshot()
        self.assertIsNone(data["outstandingRides"]["oldestSec"])
        self.assertIsNone(data["lastMasterCommitAgoSec"])
        self.assertEqual(data["turnPointer"], "unknown")
        self.pointer.write_text('{"imageReady":true,"release":"rel-123456789abc"}')
        data = self.snapshot()
        self.assertEqual(data["turnPointer"], "advertised")
        self.assertNotIn("disabled", self.run_cli())
        self.assertEqual(data["activation"], "unverified")
        self.assertEqual(data["acceptance"], "unverified")
        self.pointer.write_text("broken SECRET")
        self.assertEqual(self.snapshot()["turnPointer"], "unknown")
        self.run_cli("--uid", "SECRET", code=2)


if __name__ == "__main__":
    unittest.main()
