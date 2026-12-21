import cmath
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from science_bridge import data, examples, read_csv, read_science, write_csv, write_science


class BridgeTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name)

    def test_numeric_references(self):
        examples(self.base)
        rows = read_csv(self.base / "tones.csv")["rows"]
        self.assertEqual(len(rows), 256)
        for freq, expected in ((8, 2), (21, .5), (15, 0)):
            amp = abs(sum(v * cmath.exp(-1j * math.tau * freq * t) for t, v in rows)) * 2 / len(rows)
            self.assertAlmostEqual(amp, expected, places=11)
        obj = read_science(self.base / "saddle.science.json")
        self.assertEqual(obj["mode"], "surface")
        self.assertEqual(len(obj["input"]["rows"]), 441)
        self.assertIn([0, 2, -4], obj["input"]["rows"])
        self.assertRaises(FileExistsError, examples, self.base)

    def test_browser_roundtrip(self):
        path = self.base / "values.csv"
        path.write_text('\ufeff"时刻 (s)","振幅, V"\r\n0,-1e-3\r\n', encoding="utf-8")
        table = read_csv(path)
        self.assertEqual(table["rows"], [[0, -.001]])
        dest = self.base / "roundtrip.csv"
        write_csv(dest, **table)
        self.assertEqual(read_csv(dest), table)
        model = {"format": "oc-science", "version": 1, "mode": "vlbi", "values": [1000, 60],
                 "view": {"yaw": 35, "pitch": 30, "zoom": 1}}
        path.write_text(json.dumps(model), encoding="utf-8")
        self.assertEqual(read_science(path)["values"], [1000, 60])

    def test_rejects_bad_data(self):
        for name in (" =1", "\ufeff=1", "\t+SUM()", "＠foo", "－2", "a\nb", "x", "😀" * 13):
            self.assertRaises(ValueError, data, ["x", name], [[0, 1]])
        for bad in (False, "3", "=1", float("nan"), math.inf, 1e13):
            self.assertRaises(ValueError, data, ["x", "y"], [[0, bad]])
        for rows in ([], [[0]], [[0, 1]] * 4097):
            self.assertRaises(ValueError, data, ["x", "y"], rows)
        self.assertRaises(ValueError, write_science, self.base / "bad.json", ["x", "y", "z"],
                          [[0, 1, 2], [0, 1, 3]], title="xyz", source="test")
        for cell in ("=1", "1e-999", "nan", "1e9999"):
            path = self.base / "bad.csv"
            path.write_text("x,y\n1," + cell, encoding="utf-8")
            self.assertRaises(ValueError, read_csv, path)


if __name__ == "__main__":
    unittest.main()
