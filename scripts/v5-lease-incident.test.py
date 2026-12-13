#!/usr/bin/env python3
"""Concurrent real SQLite admission and disposable watch process, no host calls."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest

from lib import v5_lease_incident as ar


class Incidents(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "lease.db"
        lib = Path(__file__).resolve().parent / "v5-lease-lib.sh"
        subprocess.run(["bash", "-ec", 'source "$1"; lease_init_db', "_", str(lib)],
                       env=dict(os.environ, OC_V5_LEASE_DB=str(self.path)), check=True)
        self.db = ar.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.executescript(ar.SCHEMA)
        self.watch = self.root / "watch"
        self.watch.write_text('#!/bin/sh\necho "$@" >> "$0.calls"\necho verified\n')
        self.watch.chmod(0o700)
        self.calls = self.root / "watch.calls"
        self.args = (self.watch, self.root / "log", self.root / "manual", self.root / "disarm")
        self.train("tr-1")

    def train(self, key):
        self.db.execute("""INSERT INTO train(id,resource,target_sha,status,owner,created_at,updated_at)
                        VALUES(?,?,'abc','recovery_required','fixture','1','1')""", (key, ar.RESOURCE))

    def scalar(self, sql):
        return self.db.execute(sql).fetchone()[0]

    def test_parallel_subscriptions_and_one_physical_action(self):
        self.db.executemany("""INSERT INTO pr_lease(id,resource,mode,status,owner,owner_uid,
                     want_pr,last_error,created_at,updated_at)
                     VALUES(?,?,'ride','waiting','ci','3',?,'ci-failed','1','1')""",
                     [("pr-1", ar.RESOURCE, 1), ("pr-2", ar.RESOURCE, 2)])
        for n in (6, 4, 12, 24):
            with self.subTest(n=n):
                self.db.executemany("""INSERT INTO lease(id,resource,mode,status,owner,owner_uid,
                         callback_session_key,created_at,updated_at)
                         VALUES(?,?,'ride','registered','fixture','3',?,'1','1')""",
                         [(f"ls-{n}-{i}", ar.RESOURCE, f"session-{n}-{i}") for i in range(n)])
                barrier = threading.Barrier(n)

                def attempt(_):
                    with closing(ar.connect(self.path)) as con:
                        barrier.wait(timeout=15)
                        gen = ar.sync(con, "train", "")["generation"]
                        try:
                            grant = ar.reserve(con, gen, "restore", 1, 100)
                        except ValueError as exc:
                            if "outstanding action" not in str(exc):
                                raise
                            return gen, None
                        ar.execute(con, gen, grant, *self.args)
                        return gen, grant

                with ThreadPoolExecutor(n) as pool:
                    results = list(pool.map(attempt, range(n)))
                self.assertEqual(len(set(g for g, _ in results)), 1)
                [(gen, grant)] = [(g, t) for g, t in results if t]
                self.assertEqual(self.calls.read_text().splitlines(), ["--auto-recover"])
                self.assertEqual(self.scalar("""SELECT count(*) FROM release_member_v1
                        JOIN lease ON subject=lease.id WHERE kind='ride' AND status='registered'"""), n)
                self.assertEqual(self.scalar("SELECT count(*) FROM pr_lease WHERE last_error='ci-failed'"), 2)
                self.assertEqual(self.scalar("SELECT count(*) FROM outbox"), 0)
                self.assertEqual(self.scalar("SELECT count(*) FROM release_member_v1 WHERE subject LIKE 'pr-%'"), 0)
                with self.assertRaises(ValueError):
                    ar.execute(self.db, gen, grant, *self.args)
                self.assertEqual(len(self.calls.read_text().splitlines()), 1)
                self.calls.unlink()
                ar.consume(self.db, gen, grant)
                self.db.execute("UPDATE train SET status='failed'")
                self.db.execute("UPDATE lease SET status='satisfied'")
                ar.close(self.db, gen)
                self.train(f"tr-after-{n}")
        self.assertEqual(self.scalar("SELECT count(DISTINCT fingerprint) FROM release_incident_v1"), 1)
        self.assertEqual(self.scalar("SELECT count(*) FROM release_incident_v1 WHERE closed IS NOT NULL"), 4)
        self.assertEqual(self.scalar("SELECT count(*) FROM event WHERE event='recovery-started'"), 4)

    def test_expired_grant_rejected_at_actual_entry_and_on_finish(self):
        gen = ar.sync(self.db, "train", "")["generation"]
        old = ar.reserve(self.db, gen, "restore", 1, 100)
        self.db.execute("UPDATE release_action_v1 SET expires=0")
        with self.assertRaises(ValueError):
            ar.execute(self.db, gen, old, *self.args)
        self.assertFalse(self.calls.exists())
        observed = ar.sync(self.db, "train", gen)
        self.assertIsNone(observed["action"])
        with self.assertRaisesRegex(ValueError, "stale recovery decision"):
            ar.reserve(self.db, gen, "probe-only", 1, 101)
        new = ar.reserve(self.db, gen, "probe-only", 1, 101, observed["revision"])
        ar.enter(self.db, gen, new)
        with self.assertRaises(ValueError):
            ar.finish(self.db, gen, old, 0, "late")
        self.db.execute("UPDATE release_action_v1 SET expires=0")
        with self.assertRaises(ValueError):
            ar.finish(self.db, gen, new, 0, "expired")
        with closing(ar.connect(self.path)) as restarted:
            self.assertEqual(ar.sync(restarted, "train", gen)["action"]["state"], "running")
            with self.assertRaises(ValueError):
                ar.reserve(restarted, gen, "restore", 2, 200)
            with self.assertRaises(ValueError):
                ar.close(restarted, gen)

    def test_train_changed_while_unit_queued(self):
        gen = ar.sync(self.db, "train", "")["generation"]
        old = ar.reserve(self.db, gen, "restore", 1, 100)
        self.db.execute("UPDATE train SET status='failed'")
        self.train("tr-2")
        with self.assertRaises(ValueError):
            ar.execute(self.db, gen, old, *self.args)
        self.assertFalse(self.calls.exists())

    def test_reconcile_after_lost_reply_no_second_dispatch(self):
        gen = ar.sync(self.db, "train", "")["generation"]
        token = ar.reserve(self.db, gen, "restore", 1, 100)
        ar.execute(self.db, gen, token, *self.args)
        with closing(ar.connect(self.path)) as restarted:
            report = ar.sync(restarted, "train", gen)["action"]
            self.assertEqual((report["state"], report["rc"], report["detail"]), ("reported", 0, "verified"))
            with self.assertRaises(ValueError):
                ar.reserve(restarted, gen, "restore", 2, 200)
            ar.consume(restarted, gen, token)
        self.assertEqual(self.calls.read_text(), "--auto-recover\n")
        self.assertEqual(ar.ticket(self.db, gen), "create")
        self.assertEqual(ar.ticket(self.db, gen), "lookup")
        self.db.execute("UPDATE train SET status='failed'")
        with self.assertRaises(ValueError):
            ar.close(self.db, gen)
        ar.ticket(self.db, gen, "OCV5-900")
        self.assertEqual(ar.ticket(self.db, gen), "OCV5-900")
        with self.assertRaises(ValueError):
            ar.ticket(self.db, gen, "OCV5-901")
        ar.close(self.db, gen)
        self.assertTrue(ar.sync(self.db, "", gen)["closed"])
        self.train("tr-2")
        other = ar.sync(self.db, "train", "")["generation"]
        self.assertGreater(other, gen)
        with self.assertRaises(ValueError):
            ar.reserve(self.db, gen, "restore", 1, 300)
        self.assertEqual(ar.ticket(self.db, other), "create")


if __name__ == "__main__":
    unittest.main(verbosity=2)
