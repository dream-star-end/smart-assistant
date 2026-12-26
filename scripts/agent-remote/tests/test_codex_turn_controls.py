"""Turn-only Codex efforts stay outside ordinary driver preferences and launch policy."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from core.contract import normalize_effort, validate_encode_batch, validate_model_snapshot
from drivers import codex


ASTRA = "gpt-6.3-astra"
SOL = "gpt-6.2-sol"
LUNA = "gpt-6-luna"


def encode(model, effort, tier=None, cli_version="0.180.0", expected=None):
    state = {"initialized": True, "sessionId": "t1", "cliVersion": cli_version, "expectedModel": expected or model}
    command = {"kind": "newTurn", "commandId": "cmd", "model": model, "prompt": "hi", "effort": effort}
    if tier is not None:
        command["serviceTier"] = tier
    batch = validate_encode_batch(codex.encode(command, state), command)
    return json.loads(batch["lines"][0])["params"], batch["nextNativeState"]


class CodexTurnControls(unittest.TestCase):
    def test_only_new_turn_gets_the_requested_native_effort(self):
        for model, effort in [(ASTRA, "persistent"), (ASTRA, "ultra"), (SOL, "ultra")]:
            with self.subTest(model=model, effort=effort):
                params, state = encode(model, effort)
                self.assertEqual(params["effort"], effort)
                self.assertEqual(params["serviceTierForTurn"], "default")
                self.assertEqual(params["sandboxPolicy"], {"type": "readOnly", "networkAccess": False})
                self.assertEqual(params["approvalPolicy"], "never")
                self.assertNotIn(effort, json.dumps(state))
                next_turn = {"kind": "newTurn", "commandId": "next", "model": model, "prompt": "next", "effort": "high"}
                follow = json.loads(codex.encode(next_turn, state)["lines"][0])["params"]
                self.assertEqual(follow["effort"], "high")
                self.assertNotIn(effort, json.dumps(follow))
        self.assertIn("multi_agent", codex.CODEX_DISABLE)
        self.assertIn("multi_agent_v2", codex.CODEX_DISABLE)
        self.assertEqual(codex.POLICY["multi_agent_version"], "disabled")

    def test_reject_wrong_role_model_speed_and_cli(self):
        for effort in ("persistent", "ultra"):
            with self.assertRaises(ValueError):
                normalize_effort(effort)
            for kwargs in ({"tier": "fast"}, {"tier": "ultrafast"}, {"cli_version": "0.170.0"},
                           {"cli_version": None}, {"expected": LUNA}):
                with self.subTest(effort=effort, kwargs=kwargs), self.assertRaises(ValueError):
                    encode(ASTRA, effort, **kwargs)
            with self.assertRaises(ValueError):
                encode(LUNA, effort)
        with self.assertRaises(ValueError):
            encode(SOL, "persistent")

    def test_probe_preserves_actual_turn_only_support_but_never_defaults_to_it(self):
        with tempfile.TemporaryDirectory() as root:
            data = [
                {"model": model, "defaultReasoningEffort": "ultra",
                 "supportedReasoningEfforts": [{"reasoningEffort": e} for e in ("ultra", "persistent", "high")]}
                for model in (ASTRA, SOL, LUNA)
            ]
            lines = [
                {"id": 1, "result": {"userAgent": "codex-cli/0.180.0"}},
                {"id": 2, "result": {"account": {"planType": "pro"}}},
                {"id": 3, "result": {"data": data}},
            ]
            snap = validate_model_snapshot(codex.probe(
                {"cliPath": root + "/cli", "probeCwd": root, "codexHome": root, "systemCodexRoot": root},
                {"stdoutLines": list(map(json.dumps, lines)), "stdoutSha256": "a" * 64,
                 "artifactHashes": {"cli": "a" * 64, "native": "b" * 64}},
            ))
            self.assertEqual([row["supportedEfforts"] for row in snap["models"]],
                             [["ultra", "persistent", "high"], ["ultra", "high"], ["high"]])
            self.assertTrue(all(row["defaultEffort"] == "high" for row in snap["models"]))


if __name__ == "__main__":
    unittest.main()
