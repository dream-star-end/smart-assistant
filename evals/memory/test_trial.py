import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from bench import ARMS, digest, read_lines
from test_cohort import SAMPLE
from trial import prepare, blind, score


class TrialTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "pack"
        self.review = self.root.parent / "review.jsonl"
        self.cases = [SAMPLE, dict(SAMPLE, id="t2", query="总结会议", group="other")]
        settings = dict(model="m@1", tools="fixture-sha", budget=100, settings="deterministic")
        prepare("personal", self.cases, settings, self.root)
        self.jobs = [json.loads(f.read_text()) for f in (self.root / "runs").glob("*/request.json")]
        self.jobs.sort(key=lambda j: (j["input"]["query"], j["arm"]))
        self.results = [dict(job=j["job"], binding=digest(j), firstAnswer=f"response {i}",
                             corrections=None, reworks=None, memoryUI=False, unauthorized=False)
                        for i, j in enumerate(self.jobs)]

    def deliver(self):
        blind("personal", self.cases, self.results, self.root, self.review)
        return list(read_lines(self.review))

    def test_synthetic_demo(self):
        # Artificial runner receipts demonstrate the protocol, not a product comparison.
        for job, result in zip(self.jobs, self.results):
            answer = "结论：通过。\n依据：材料齐全。" if job["arm"] == "new" else "依据：材料齐全。\n结论：通过。"
            result.update(firstAnswer=answer, corrections=int(job["arm"] != "new"))
        verdicts = [dict(review=r["review"], success=r["firstAnswer"].startswith("结论："))
                    for r in self.deliver() if r["criteria"] == ["decision-first"]]
        out = score("personal", self.cases, verdicts, self.root)
        self.assertEqual(out["triples"]["success"], dict(off=0, old=0, new=2))
        self.assertEqual(out["triples"]["corrections"], dict(n=2, off=2, old=2, new=0))
        self.assertIsNone(out["triples"]["reworks"]["new"])

    def test_reject_memory_off_contamination_and_invalid_success(self):
        off = next(i for i, job in enumerate(self.jobs) if job["arm"] == "off")
        self.results[off]["delivered"] = True
        with self.assertRaises(ValueError):
            self.deliver()
        self.results[off]["delivered"] = False
        self.results[0]["corrections"] = 1
        self.results[1]["unauthorized"] = None
        self.results[2]["firstAnswer"] = ""
        for r in self.deliver():
            if r["firstAnswer"] in ("response 0", "response 1", ""):
                with self.assertRaises(ValueError):
                    score("personal", self.cases, [dict(review=r["review"], success=True)], self.root)

    def test_three_arm_delivery_and_paired_burden(self):
        self.assertEqual(len(self.jobs), 6)
        for i, j in enumerate(self.jobs):
            self.assertEqual(bool(j["input"]["history"]), j["arm"] != "off")
            self.assertNotIn("decision-first", str(j))
            self.assertNotIn("offline-example", str(j))
            if i < 3:
                count = int(j["arm"] != "new")
                self.results[i].update(corrections=count, reworks=count)
        # One missing execution, risk still counts outside the complete triples.
        self.results.pop()
        self.results[-1]["memoryUI"] = True
        reviews = self.deliver()
        self.assertEqual(len(reviews), 5)
        for r in reviews:
            self.assertEqual(set(r), {"review", "query", "criteria", "firstAnswer"})
            self.assertNotIn("先写结论", str(r))
            self.assertNotIn(r["review"], {j["job"] for j in self.jobs})
        decisions = [dict(review=r["review"], success=r["firstAnswer"] == "response 0") for r in reviews]
        out = score("personal", self.cases, decisions, self.root)
        self.assertEqual(out["triples"]["n"], 1)
        self.assertEqual(out["triples"]["missing"], 1)
        self.assertEqual(out["triples"]["success"], dict(new=1, old=0, off=0))
        self.assertEqual(out["triples"]["corrections"], dict(n=1, new=0, old=1, off=1))
        self.assertEqual(out["triples"]["reworks"]["n"], 1)
        self.assertEqual(sum(out[a]["allRuns"]["memoryUI"]["yes"] for a in ARMS), 1)
        self.assertNotIn("offline-example", str(out))
        self.assertNotIn("response", str(out))

    def test_missing_counts_and_unreviewed_arms_are_not_zeros(self):
        reviews = self.deliver()
        verdicts = [dict(review=r["review"], success=True) for r in reviews]
        out = score("personal", self.cases, verdicts, self.root)
        self.assertEqual(out["triples"]["n"], 2)
        self.assertEqual(out["triples"]["reworks"]["n"], 0)
        self.assertIsNone(out["triples"]["reworks"]["new"])
        self.assertEqual(score("personal", self.cases, [], self.root)["triples"]["n"], 0)
        with self.assertRaises(ValueError):
            score("personal", self.cases, [dict(verdicts[0], arm="new")], self.root)
        with self.assertRaises(ValueError):
            score("personal", self.cases[1:], verdicts, self.root)

    def test_reject_drift_before_export(self):
        for change in [dict(arm="off"), dict(input={"query": "different"}),
                       dict(condition={**self.jobs[0]["condition"], "model": "m@2"}),
                       dict(condition={**self.jobs[0]["condition"], "budget": 1}),
                       dict(condition={**self.jobs[0]["condition"], "tools": "changed"})]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.results[0]["binding"] = digest({**self.jobs[0], **change})
                self.deliver()
        self.assertFalse(self.review.exists())
        self.results[0]["binding"] = digest(self.jobs[0])
        self.results[0]["corrections"] = -1
        with self.assertRaises(ValueError):
            self.deliver()

    def test_empty_missing_and_unobserved_are_distinct(self):
        self.results[0]["firstAnswer"] = "  "
        self.results.pop()
        handoff = blind("personal", self.cases, self.results, self.root, self.review)
        self.assertEqual(handoff, dict(jobs=6, delivered=4, empty=1, missing=1))
        effects = score("personal", self.cases, [], self.root)["delivery"]
        self.assertEqual(sum(a["failed"] for a in effects["arms"].values()), 1)
        self.assertEqual(sum(a["unknown"] for a in effects["arms"].values()), 5)
        self.assertEqual(effects["unpaired"], 2)

    def test_undeclared_conditions_and_modified_execution_input_cannot_pass(self):
        self.results[0]["model"] = "other"
        with self.assertRaises(ValueError):
            self.deliver()
        del self.results[0]["model"]
        job = next(j for j in self.jobs if j["arm"] == "off")
        job["input"]["history"] = [{"at": 1, "text": "not empty"}]
        path = self.root / "runs" / job["job"] / "request.json"
        path.write_text(json.dumps(job))
        with self.assertRaises(ValueError):
            self.deliver()
        self.assertFalse(self.review.exists())
