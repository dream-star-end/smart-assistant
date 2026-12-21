"""Offline tests: no real PostgreSQL connection and only synthetic CAS paths."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "tape_sizes", Path(__file__).resolve().parents[1] / "lib/v5_tape_storage_report.py")
report = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(report)


def inventory():
    return dict(db=report.DB, readonly="on", relations=[
        dict(name=name, total=111, toast_incl_indexes=85, indexes=6)
        for name in report.TABLES])


class TapeStorageReport(unittest.TestCase):
    def test_catalog_only_and_never_inherited_credentials(self):
        with patch.dict(os.environ, PGHOST="remote", PGPASSWORD="ignored"), \
                patch.object(report.subprocess, "run") as run:
            run.return_value.stdout = json.dumps(inventory())
            self.assertEqual(report.catalog(), inventory())
        args, opts = run.call_args
        self.assertIn("/var/run/postgresql", args[0])
        self.assertEqual(set(opts["env"]), {"PATH", "PGOPTIONS"})
        self.assertIn("default_transaction_read_only=on", opts["env"]["PGOPTIONS"])
        sql = opts["input"]
        self.assertIn("BEGIN READ ONLY;", sql)
        self.assertIn("SET LOCAL search_path = pg_catalog;", sql)
        self.assertNotRegex(sql, r"(?i)\b(?:from|join)\s+(?:public\.|client_session_)")
        self.assertNotRegex(sql, r"(?i)\b(?:delete|update|alter|vacuum|truncate|copy|insert)\b")

    def test_no_double_counting(self):
        doc = report.split_sizes(inventory())
        self.assertEqual(doc["relations_total_bytes"], 333)
        self.assertEqual(doc["relations"][0]["main_incl_aux"], 20)

    def test_incomplete_catalog_is_not_zero(self):
        for mode in ("missing", "wrong-db", "readwrite", "negative"):
            d = inventory()
            if mode == "missing":
                d["relations"].pop()
            elif mode == "wrong-db":
                d["db"] = "unknown"
            elif mode == "readwrite":
                d["readonly"] = "off"
            else:
                d["relations"][0]["total"] = 0
            with self.assertRaises(ValueError):
                report.split_sizes(d)

    def test_budget_and_strict_watermark(self):
        self.assertEqual(report.capacity(100, 30)["extra_bytes_to_below_70pct"], 1)
        self.assertEqual(report.capacity(100, 31)["extra_bytes_to_below_70pct"], 0)
        self.assertEqual(report.capacity(2*report.FLOOR, report.FLOOR-1)["margin_bytes"], -1)

    def test_cas_counts_allocated_blocks_not_logical_reclaim(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            shard = root / "objects/ab"
            shard.mkdir(parents=True)
            obj = shard / ("ab" + "7" * 62)
            obj.write_bytes(b"synthetic")
            result = report.candidate(root)
            self.assertTrue(result["complete"])
            self.assertEqual(result["observed_objects"], 1)
            self.assertEqual(result["observed_allocated_bytes"], obj.stat().st_blocks * 512)
            self.assertEqual(result["same_root_device"], root.stat().st_dev == Path("/").stat().st_dev)
            self.assertFalse(report.candidate(root, max_entries=1)["complete"])
            os.link(obj, shard / ("ab" + "8" * 62))
            self.assertFalse(report.candidate(root)["complete"])

    def test_cas_refuses_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "objects").symlink_to(root, target_is_directory=True)
            self.assertFalse(report.candidate(root)["complete"])
            with self.assertRaises(ValueError):
                report.candidate(root / "objects")

    def test_host_guard_before_sql(self):
        with patch.object(report.socket, "gethostname", return_value="elsewhere"), \
                patch.object(report.sys, "argv", ["report"]), patch.object(report, "catalog") as db:
            with self.assertRaises(SystemExit):
                report.main()
            db.assert_not_called()


if __name__ == "__main__":
    unittest.main()
