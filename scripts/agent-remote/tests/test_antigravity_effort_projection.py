"""Synthetic CLI snapshots only. No node, credentials or upstream calls."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from core.contract import validate_encode_batch, validate_model_snapshot
from drivers import antigravity


HELIUM = "gemini-helium"
LEVELS = ["low", "medium", "high", "xhigh"]


def probe(rows):
    result = antigravity.probe({"cliPath": "/fixture/agy"}, {
        "stdoutLines": [json.dumps({"version": "1.6.4", "models": rows})],
        "returncode": 0, "artifactHashes": {"cli": "a" * 64}, "stdoutSha256": "b" * 64,
    })
    return {m["upstreamModelId"]: m for m in validate_model_snapshot(result)["models"]}


class EffortProjection(unittest.TestCase):
    def assert_fixed(self, row):
        self.assertEqual(row["supportedEfforts"], [])
        self.assertIsNone(row["defaultEffort"])
        cmd = {"kind": "initialize", "commandId": "init", "model": row["upstreamModelId"],
               "effort": row["defaultEffort"]}
        batch = validate_encode_batch(antigravity.encode(cmd, {}), cmd)
        self.assertEqual(json.loads(batch["lines"][0]), {"op": "init"})
        cmd = {"kind": "newTurn", "commandId": "next", "prompt": "hello"}
        turn = validate_encode_batch(antigravity.encode(cmd, batch["nextNativeState"]), cmd)
        self.assertNotIn("effort", json.loads(turn["lines"][0]))

    def test_bare_helium_cannot_select_unobserved_variants(self):
        for row in ({"id": HELIUM}, {"id": HELIUM, "efforts": LEVELS}):
            models = probe([row])
            self.assertEqual(list(models), [HELIUM])
            self.assert_fixed(models[HELIUM])

    def test_helium_only_selects_observed_suffixes(self):
        for levels in (["high", "xhigh"], LEVELS):
            rows = [{"id": HELIUM}] + [{"id": f"{HELIUM}-{level}"} for level in reversed(levels)]
            models = probe(rows)
            self.assertEqual(len(models), len(rows))
            self.assertEqual(models[HELIUM]["defaultEffort"], "high")
            for level in levels:
                m = models[f"{HELIUM}-{level}"]
                self.assertEqual(m["supportedEfforts"], levels)
                self.assertEqual(m["defaultEffort"], level)
                self.assertTrue(m["supportsVision"])

    def test_partial_helium_cannot_expand_an_explicit_effort_list(self):
        models = probe([{"id": HELIUM, "efforts": ["low", "xhigh"]},
                        {"id": HELIUM + "-high"}, {"id": HELIUM + "-xhigh"}])
        self.assertEqual(models[HELIUM]["supportedEfforts"], ["xhigh"])
        self.assertEqual(models[HELIUM]["defaultEffort"], "xhigh")

    def test_fixed_product_policy_does_not_change_node_evidence(self):
        # The product catalog suppresses these levels. Altering the raw
        # observation would invalidate every in-flight lease during rollout.
        for key in ("gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"):
            raw = probe([{"id": key}])[key]
            self.assertEqual(raw["supportedEfforts"], ["low", "medium", "high"])
            self.assertEqual(raw["defaultEffort"], "medium")
            self.assertEqual(probe([{"id": key, "efforts": LEVELS}])[key]["supportedEfforts"], LEVELS)


if __name__ == "__main__":
    unittest.main()
