import copy
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from inspect_source import backup, volumes, when
import source_plan
from test_inventory import NOW, OWNER, bundle

COMMIT = "7" * 40


def sample():
    ok = {"at": NOW, "lastOkAt": NOW, "result": "ok", "lastOkReceiptSha256": "1"*64}
    return {
        "source": "private-source", "database": {
            "bytes": 293, "name": "private-db", "server": "160016", "otherDatabases": 3,
            "wal": "replica", "identityGaps": 2, "neverInstalled": 4,
        }, "volumes": volumes([OWNER], bundle()), "capturedAt": NOW,
        "localSqliteCandidates": 1, "commercialBackupTimerActive": True, "freeGiB": 22.4,
        "backup": backup({k: ok for k in source_plan.TIERS}, when(NOW)),
    }


class Plan(unittest.TestCase):
    def test_scope_not_a_grant(self):
        raw = sample()
        plan = source_plan.project(raw, COMMIT, True)
        self.assertEqual(plan["issues"], [])
        self.assertIs(plan["canCutover"], False)
        self.assertIn("isolated_restore", plan["requires"])
        self.assertFalse(plan["logicalWal"])
        self.assertEqual(plan["identityGaps"], 2)
        self.assertNotIn("private-", json.dumps(plan))
        self.assertNotIn(raw["volumes"]["metadataDigest"], json.dumps(plan))
        self.assertNotIn("1"*64, json.dumps(plan))
        digest = plan["scopeDigest"]
        busy = copy.deepcopy(raw)
        busy["volumes"]["noActiveContainer"] = 0
        busy["database"]["bytes"] += 20
        busy["freeGiB"] -= 1
        self.assertEqual(source_plan.project(busy, COMMIT, True)["scopeDigest"], digest)
        for data, release, single in [
            (raw, "8"*40, True), (raw, COMMIT, False),
            (dict(raw, source="different"), COMMIT, True),
            (dict(raw, commercialBackupTimerActive=False), COMMIT, True),
            (dict(raw, volumes=dict(raw["volumes"], metadataDigest="e"*64)), COMMIT, True),
        ]:
            self.assertNotEqual(source_plan.project(data, release, single)["scopeDigest"], digest)

    def test_missing_receipt_and_unknown_diagnostics(self):
        raw = sample()
        raw["backup"]["full"].update(ciphertextReceipt=False)
        self.assertEqual(source_plan.project(raw, COMMIT, True)["issues"], ["full_receipt"])
        raw["backup"]["full"].update(latest="private-error", **{"pass": False})
        raw["volumes"] = volumes([OWNER], bundle()[1:])
        plan = source_plan.project(raw, COMMIT, False)
        self.assertNotIn("private", json.dumps(plan))
        self.assertEqual(plan["issues"], ["full", "full_receipt", "volumes", "topology"])
        self.assertEqual(plan["volumes"]["issues"], {"missing": 1})
        raw["backup"]["full"].update(latest="skipped_over_cap")
        self.assertEqual(source_plan.project(raw, COMMIT, True)["backup"]["full"]["result"],
                         "skipped_over_cap")

    def test_release_change_rejected(self):
        root = Path(source_plan.__file__).resolve().parents[2]
        with (patch.object(source_plan, "LIVE") as link,
              patch("source_plan.os.getuid", return_value=0),
              patch("source_plan.os.geteuid", return_value=0),
              patch.object(Path, "read_bytes", return_value=json.dumps({"sourceCommit": COMMIT}).encode()),
              patch.object(source_plan, "collect_inventory", return_value=dict(sample(), release=root.name)),
              patch.object(source_plan, "run", return_value="1") as pg):
            link.resolve.side_effect = [root, root, root, root / "next"]
            self.assertEqual(source_plan.preflight()["issues"], [])
            self.assertIn("BEGIN READ ONLY", pg.call_args.args[-1])
            with self.assertRaisesRegex(ValueError, "inconsistent"):
                source_plan.preflight()


if __name__ == "__main__":
    unittest.main()
