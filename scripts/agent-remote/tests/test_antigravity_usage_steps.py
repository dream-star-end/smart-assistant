#!/usr/bin/env python3
"""v4 sample identity: only verified AGY step indices carry ordering."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core.contract import load_driver, validate_decode_batch, validate_encode_batch  # noqa: E402


class StepSampleTests(unittest.TestCase):
    def begin(self, scope):
        self.driver, _, _ = load_driver("antigravity")
        cmd = {"kind": "newTurn", "commandId": scope, "prompt": "test"}
        self.state = validate_encode_batch(self.driver.encode(cmd, {"sessionId": "session"}), cmd)["nextNativeState"]
        self.seq = 0

    def decode(self, raw):
        self.seq += 1
        wire = json.dumps({"ev": "cli", "raw": raw, "turnSeq": 1}).encode()
        result = validate_decode_batch(
            self.driver.decode("native", wire, self.state),
            channel="native", raw_frame_bytes=wire, frame_seq=self.seq,
        )
        self.state = result["nextNativeState"]
        return result["securityEvents"]

    def step(self, index, tokens):
        return self.decode({"event": "step_update", "step_update": {
            "conversation_id": "session", "state": "DONE", "step_type": "agent_response",
            **({"step_index": index} if index is not None else {}),
            "usage": {"input_tokens": tokens, "output_tokens": 1},
        }})

    def test_out_of_order_done_steps_keep_every_actual_sample_and_terminal(self):
        self.begin("scope")
        samples = [self.step(n, tokens)[0] for n, tokens in ((2, 800), (1, 100))]
        self.assertEqual([s["sampleId"] for s in samples], ["scope-step-2", "scope-step-1"])
        self.assertEqual([s["rawCounters"]["input_tokens"] for s in samples], [800, 900])
        self.assertEqual(self.step(2, 800), [])
        usage, terminal = self.decode({"event": "result", "result": {"conversation_id": "session", "status": "SUCCESS"}})
        self.assertEqual(usage["rawCounters"], {"input_tokens": 900, "output_tokens": 2, "cache_read_tokens": 0})
        self.assertEqual({s["scopeId"] for s in [*samples, usage]}, {"scope"})
        self.assertEqual((usage["sampleId"], terminal["terminalId"]), ("scope", "scope"))

    def test_missing_or_invalid_step_never_aliases_real_step(self):
        for invalid in (None, -1, "2", False):
            with self.subTest(index=invalid):
                self.begin("scope")
                self.assertEqual(self.step(2, 8)[0]["sampleId"], "scope-step-2")
                self.assertEqual(self.step(invalid, 1)[0]["sampleId"], "scope-s2")

    def test_long_scope_ids_are_opaque_unique_and_never_truncate(self):
        scope = "x" * 128
        self.begin(scope)
        samples = [self.step(n, 1)[0] for n in (101, 102, None)]
        ids = [s["sampleId"] for s in samples]
        self.assertEqual(len(set(ids + [scope])), 4)
        self.assertTrue(all(s["scopeId"] == scope for s in samples))
        self.begin(scope)
        self.assertEqual([self.step(n, 1)[0]["sampleId"] for n in (101, 102, None)], ids)


if __name__ == "__main__":
    unittest.main()
