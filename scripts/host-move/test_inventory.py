import copy
import unittest
from inspect_source import ROLES, backup, volumes, when


NOW = "2026-12-18T10:00:00Z"
OWNER = {"uid": "9", "host_uuid": "source", "observed": when(NOW), "installed": True,
         "disposition": "enrolled", "state": "vanished"}


def bundle():
    return [{"Name": "oc-v5-" + role + "-u9", "CreatedAt": "2026-12-16T09:00:00Z",
             "Driver": "local", "Scope": "local", "Labels": {
                 "com.openclaude.v3.managed": "1", "com.openclaude.v3.uid": "9",
                 "com.openclaude.runtime_channel": "v5"}} for role in ROLES]


class Inventory(unittest.TestCase):
    def test_volumes(self):
        all_five = bundle()
        ok = volumes([OWNER], all_five)
        self.assertEqual(ok["issues"], {})
        self.assertEqual(ok, volumes([OWNER], list(reversed(all_five))))
        for i in range(5):
            bad = copy.deepcopy(all_five)
            bad[i]["Labels"]["com.openclaude.v3.uid"] = "10"
            self.assertIn("ownership_mismatch", volumes([OWNER], bad)["issues"])
            bad[i]["CreatedAt"] = "2026-12-19T10:00:00+00:00"
            self.assertIn("newer_than_install", volumes([OWNER], bad)["issues"])
            bad.pop(i)
            self.assertEqual(volumes([OWNER], bad)["issues"], {"missing": 1})
        self.assertIn("orphan", volumes([], all_five)["issues"])
        self.assertIn("duplicate", volumes([OWNER], all_five + all_five)["issues"])
        other = dict(OWNER, uid="11", host_uuid="other", installed=False)
        self.assertIn("ambiguous_hosts", volumes([OWNER, other], all_five)["issues"])

    def test_classify_before_counting(self):
        retired = dict(OWNER, uid="10", disposition="deleted")
        report = volumes([OWNER, retired], bundle())
        self.assertEqual(report["installedUsers"], 1)
        self.assertEqual(report["excludedDeleted"], 1)
        self.assertEqual(report["noActiveContainer"], 1)
        self.assertFalse(report["issues"])
        orphan = dict(bundle()[0], Name="oc-v5-data-u10")
        issues = volumes([OWNER, retired], [*bundle(), orphan])["issues"]
        self.assertEqual(issues, {"retained_after_deletion": 1})
        pending = dict(retired, disposition="unresolved")
        self.assertIn("unresolved_account", volumes([OWNER, pending], bundle())["issues"])
        incomplete = dict(retired, installed=False, disposition="enrolled")
        self.assertIn("unfinished_install", volumes([OWNER, incomplete], bundle())["issues"])

    def test_recent_core_does_not_cover_old_or_skipped_full(self):
        ok = {"result": "ok", "lastOkAt": NOW, "at": NOW}
        for latest in [None, dict(ok, result="skipped_over_cap"),
                       dict(ok, at="2026-12-06T11:00:00Z", lastOkAt="2026-12-06T11:00:00Z"),
                       dict(ok, lastOkAt="2026-12-19T11:00:00Z")]:
            state = backup({"core": ok, "full": latest}, when(NOW))
            self.assertTrue(state["core"]["pass"])
            self.assertFalse(state["full"]["pass"])
        self.assertTrue(backup({"full": ok}, when(NOW))["full"]["pass"])


if __name__ == "__main__":
    unittest.main()
