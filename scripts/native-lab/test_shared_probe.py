"""Read-only supervisor probe: an early refusal must never reach the device."""
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import shared_probe as guard


class Probe(unittest.TestCase):
    def probe(self, args, disk=63000, ram=13500, run=1100, warm=False):
        def usage(path):
            return SimpleNamespace(free={"/var/lib": disk, "/run": run}[path] * guard.MIB)
        with patch.object(guard.shutil, "disk_usage", usage), patch.object(os, "geteuid", return_value=0), \
                patch.object(Path, "read_text", return_value=f"MemAvailable: {ram * 1024} kB"), \
                patch.object(Path, "is_dir", return_value=warm), patch.object(os, "execv", return_value=None) as launch:
            rc = guard.main(args)
            if rc is None:
                command = guard.PROBES[args[0]]
                launch.assert_called_once_with(command, [command, "probe"])
            else:
                launch.assert_not_called()
            return rc

    def test_observed_disk_pressure_blocks_both_before_worker(self):
        for platform in ("android", "harmony"):
            for disk in (57865, 62999):
                self.assertEqual(self.probe([platform], disk=disk), 75)
            self.assertIsNone(self.probe([platform]))

    def test_warm_harmony_reservation_cannot_mask_disk_or_global_memory_pressure(self):
        self.assertIsNone(self.probe(["harmony"], ram=7000, warm=True))
        self.assertEqual(self.probe(["harmony"], ram=5499, warm=True), 75)
        self.assertEqual(self.probe(["harmony"], disk=62999, warm=True), 75)
        self.assertEqual(self.probe(["harmony"], ram=13499), 75)
        self.assertEqual(self.probe(["android"], ram=13499, warm=True), 75)
        self.assertEqual(self.probe(["android"], run=1099), 75)

    def test_only_exact_probe_names(self):
        for args in ([], ["ios"], ["android", "start"], ["harmony;echo"], ["stop-warm"]):
            self.assertEqual(self.probe(args), 4)


if __name__ == "__main__":
    unittest.main()
