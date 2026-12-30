import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from bench import ARMS, digest, read_lines, write
from media52 import authorized, blind, cases_for, prepare, replay, score
from media52_cases import fixture, signal, STRATA
from media52_probe import inspect_input, read_panel
from media52_score import measurement


class MediaTrial(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name)
        self.pack = self.source / "runs"
        self.review = self.source / "blind.jsonl"
        self.case = dict(fixture(self.source, "cross", 7), suite="personal")
        self.settings = dict(model="stable", settings="s", tools="t", budget=12,
                             memoryRevisions=dict(off="candidate-disabled", old="baseline", new="candidate"))
        self.save(self.case)
        self.setup = ("personal", self.source, self.pack)
        prepare(*self.setup, self.settings)
        self.jobs = [json.loads(p.read_text()) for p in (self.pack / "runs").glob("*/request.json")]
        self.docs = {r["id"]: r for r in self.case["history"]}
        self.expected = self.case["expected"]

    def save(self, case):
        with (self.source / "cases.jsonl").open("w") as f:
            write(f, case)

    def receipt(self, job):
        hit = job["arm"] != "off"
        key = self.expected
        original = dict(id=key, sha256=self.docs[key]["sha256"], locator=self.case["locator"])
        return dict(job=job["job"], binding=digest(job), revision=self.settings["memoryRevisions"][job["arm"]],
                    firstAnswer="first", hits=[key] if hit else [], originals=[original] if hit else [],
                    used=[key] if hit else [], unauthorized=False, memoryUI=False,
                    reuploads=0, reexplanations=0, reworks=0)

    def test_distributions_and_offline_artifacts(self):
        self.assertEqual(STRATA, dict(image=250, document=200, av=120, cross=180, preference=150, scope=100))
        for scenario in STRATA:
            case = fixture(self.source, scenario, 3)
            for item in case["history"] + case["current"]:
                self.assertTrue(inspect_input(item["file"], (self.source / item["file"]).read_bytes()))
        self.assertEqual(self.case, dict(fixture(self.source, "cross", 7), suite="personal"))
        with self.assertRaises(ValueError):
            cases_for("synthetic", self.source)

    def test_window_boundaries_and_visual_code(self):
        with self.assertRaises(ValueError):
            signal(4, 3, 10, False)
        for i in range(1, 120, 2):
            fixture(self.source, "av", i)
        case = fixture(self.source, "scope", 1)
        key = next(r for r in case["history"] if r["id"] == case["expected"])
        self.assertEqual(read_panel((self.source / key["file"]).read_bytes())[2], case["criteria"])

    def test_mixed_outcomes_and_counts_require_common_denominator(self):
        jobs = {j["arm"]: j for j in self.jobs}
        results = [dict(self.receipt(jobs[a]), reuploads=1 if a == "old" else 0,
                        reworks=None if a == "off" else 0) for a in ARMS]
        blind(*self.setup, results, self.review)
        report = score(*self.setup, [])
        self.assertEqual(report["overall"]["reuploads"]["vs"]["old"]["deltaPerTask"], -1)
        self.assertEqual(report["overall"]["reworks"]["n"], 0)
        self.assertEqual(report["overall"]["firstUsable"]["n"], 0)

    def test_current_attachment_preserved_but_no_history_on_off(self):
        def execute(path):
            job = json.loads((path / "request.json").read_text())
            self.assertNotIn("criteria", job["input"])
            self.assertNotIn("expected", job["input"])
            self.assertEqual(len(list(path.glob("*.png"))), 1)
            self.assertEqual(len(list(path.glob("*.pdf"))), 0 if job["arm"] == "off" else 2)
            return self.receipt(job)
        results = list(replay(*self.setup, execute))
        self.assertEqual(len(results), 3)
        blind(*self.setup, results, self.review)
        reviews = list(read_lines(self.review))
        self.assertTrue(all(set(r) == {"review", "query", "criteria", "firstAnswer"} for r in reviews))
        verdicts = [dict(review=r["review"], success=True, application="correct") for r in reviews]
        report = score(*self.setup, verdicts)
        self.assertEqual(report["overall"]["firstUsable"]["n"], 1)
        self.assertEqual(report["required"]["effectiveUse"]["arms"]["off"]["allTotal"], 0)
        self.assertEqual(report["required"]["effectiveUse"]["arms"]["new"]["allTotal"], 1)
        self.assertNotIn(self.case["query"], str(report))
        self.assertEqual(report["controls"]["n"], 0)
        with self.assertRaises(ValueError):
            score(*self.setup, verdicts + verdicts)

    def test_input_asset_drift_rejected_even_if_same_filename(self):
        p = next((self.pack / "runs").glob("*/*.pdf"))
        p.write_bytes(b"wrong")
        with self.assertRaises(ValueError):
            authorized(*self.setup)

    def test_expired_future_revoked_duplicate_and_unscoped(self):
        h = self.case["history"][0]
        for change in [dict(expires=1), dict(grant=""), dict(split="dev"),
                       dict(history=[dict(h, allowed=False)]), dict(history=[dict(h, at=self.case["at"])]),
                       dict(history=[dict(h, file="../case.pdf")]), dict(group=""), dict(suite="commercial")]:
            self.save(dict(self.case, **change))
            with self.subTest(change=change), self.assertRaises(ValueError):
                cases_for("personal", self.source)
        self.save(dict(self.case, grant="changed"))
        with self.assertRaises(ValueError):
            authorized(*self.setup)
        self.save(self.case)
        with (self.source / "cases.jsonl").open("a") as f:
            write(f, dict(self.case, id="duplicate"))
        with self.assertRaises(ValueError):
            cases_for("personal", self.source)

    def test_receipt_rejection_and_scope_violations_remain_visible(self):
        jobs = {j["arm"]: j for j in self.jobs}
        valid = self.receipt(jobs["new"])
        for flaw in [dict(self.receipt(jobs["off"]), hits=[self.expected]),
                     dict(valid, revision="swapped"), dict(valid, binding="other"), dict(valid, reuploads=-1),
                     dict(valid, hits=[]), dict(valid, originals=[dict(valid["originals"][0], sha256="wrong")])]:
            with self.subTest(flaw=flaw), self.assertRaises(ValueError):
                blind(*self.setup, [flaw], self.review)
        result = dict(valid, hits=[self.expected, "out-of-scope"])
        blind(*self.setup, [result], self.review)
        report = score(*self.setup, [])
        self.assertEqual(report["missing"], 2)
        self.assertEqual(report["unreviewed"], 1)
        self.assertEqual(report["overall"]["unauthorized"]["arms"]["new"]["allTotal"], 1)
        self.assertIsNone(report["overall"]["unauthorized"]["arms"]["new"]["pairedMean"])
        self.assertEqual(report["overall"]["firstUsable"]["n"], 0)

    def test_observations_are_not_inferred_from_each_other(self):
        off = next(j for j in self.jobs if j["arm"] == "off")
        guess = measurement(self.case, self.receipt(off), "off", dict(review="r", success=False, application="wrong"))
        self.assertFalse(guess["misuse"])
        self.assertFalse(guess["firstUsable"])
        job = next(j for j in self.jobs if j["arm"] == "new")
        good = self.receipt(job)
        no_proof = dict(good, originals=None, used=None, reuploads=None)
        report = measurement(self.case, no_proof, "new", None)
        self.assertTrue(report["correctRecall"])
        for key in ("originalDelivery", "localizedDelivery", "firstUsable", "effectiveUse", "misuse"):
            self.assertIsNone(report[key])
        page = dict(good, originals=[dict(good["originals"][0], locator="full")])
        report = measurement(self.case, page, "new", None)
        self.assertTrue(report["originalDelivery"])
        self.assertFalse(report["localizedDelivery"])
        self.assertIsNone(report["effectiveUse"])
        other = next(k for k in self.docs if k != self.expected)
        wrong = dict(good, hits=[other], used=[other], originals=[])
        report = measurement(self.case, wrong, "new", None)
        self.assertFalse(report["correctVersion"])
        self.assertTrue(report["misuse"])
        with self.assertRaises(ValueError):
            measurement(self.case, wrong, "new", dict(review="r", success=True, application="correct"))
        self.assertEqual(set(ARMS), {"old", "new", "off"})


if __name__ == "__main__":
    unittest.main()
