import unittest
from bench import blind, paired, manifest, PUBLIC


def row(i, arm, success, **kwargs):
    base = dict(suite="personal", id=str(i), arm=arm, snapshot="s", model="m", tools="t",
                budget=1000, group="test-project", split="test", scenario="resume", success=success)
    return {**base, **kwargs}


class TestBench(unittest.TestCase):
    def test_manifest(self):
        self.assertEqual(sum(len(manifest(s)) for s in PUBLIC), 120)
        self.assertEqual(len({r["persona"] for r in manifest("persona")}), 40)

    def test_whitelist(self):
        data = dict(id="p", query="q", history=[dict(id="s", text="hi", answer=True)],
                    gold=dict(evidence=["s"], answer="secret"), future="secret", retrieval_query="bare")
        emitted = blind(data)
        self.assertNotIn("secret", str(emitted))
        self.assertEqual(emitted["history"], [{"id": "s", "text": "hi"}])
        self.assertEqual(emitted["retrievalQuery"], "bare")
        with self.assertRaises(ValueError):
            blind({**data, "history": data["history"] * 2})

    def test_pairs_and_missing(self):
        data = [row(i, a, ok) for i, pair in enumerate([(1, 1), (1, 0), (0, 1), (0, 0), (0, 1)])
                for a, ok in zip(("old", "new"), map(bool, pair))]
        data.extend([row(5, "new", None, unauthorized=True), row(5, "old", True), row(6, "new", True)])
        out = paired("personal", data)
        self.assertEqual(out["cells"], dict(bothPass=1, bothFail=1, newOnly=2, oldOnly=1))
        self.assertEqual((out["paired"], out["gap"], out["deltaPP"]), (5, 55, 20))
        self.assertEqual(out["new"]["allRuns"]["unauthorized"], {"yes": 1, "observed": 1})
        self.assertEqual(out["new"]["used"]["observed"], 0)
        self.assertIsNone(paired("commercial", [])["deltaPP"])

    def test_noncomparable(self):
        for bad in [dict(snapshot="other"), dict(tools="changed"), dict(budget=1), dict(model="other"),
                    dict(memoryUI=True), dict(success="unknown"), dict(split="dev"),
                    dict(group="other"), dict(suite="commercial"), dict(arm="old")]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                paired("personal", [row(1, "old", False), {**row(1, "new", True), **bad}])
