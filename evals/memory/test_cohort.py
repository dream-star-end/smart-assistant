import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from bench import read_lines
from cohort import pack, score, select


SAMPLE = dict(id="t1", group="example", split="test", grant="offline-example",
              suite="personal", scenario="style", reconstructed=True, at=200, expires=int(time.time())+3600,
              query="写摘要", history=[dict(at=100, allowed=True, text="先写结论", extra="must-not-leak")],
              criteria=["decision-first"])


class CohortTest(unittest.TestCase):
    def test_pack_blind_score(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / "pack"
            self.assertEqual(pack("personal", [SAMPLE], root)["jobs"], 3)
            for task in read_lines(root / "schedule.jsonl"):
                self.assertNotIn("decision-first", str(task))
                self.assertNotIn("must-not-leak", str(task))
                self.assertEqual(len(task["input"]["history"]), int(task["arm"] != "off"))
            blind = list(read_lines(root / "reference.jsonl"))
            self.assertTrue(all(set(row) == {"criteria", "job"} for row in blind))
            mapping = list(read_lines(root / "mapping.jsonl"))
            decisions = [dict(job=d["job"], success=True, model="m", budget=100, tools="read") for d in blind]
            self.assertEqual(score("personal", mapping, decisions)["cells"]["bothPass"], 1)
            with self.assertRaises(ValueError):
                score("personal", mapping, [dict(decisions[0], arm="old")])
            with self.assertRaises(ValueError):
                score("commercial", mapping, decisions)

    def test_rejects_scope_time_and_split(self):
        for edit in [dict(grant=""), dict(suite="commercial"), dict(expires=80),
                     dict(history=[dict(at=201, text="future", allowed=True)]),
                     dict(history=[dict(at=99, text="revoked", allowed=False)]),
                     dict(reconstructed=False)]:
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                list(select("personal", [{**SAMPLE, **edit}], 300))
        with self.assertRaises(ValueError):
            list(select("personal", [SAMPLE, dict(SAMPLE, id="2", split="dev", query="other")], 300))
