#!/usr/bin/env python3
"""Replay the real v4 encoder, decoder and validator, with no CLI or upstream calls."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from core.contract import load_driver, validate_decode_batch, validate_encode_batch  # noqa: E402

FIXTURE = ROOT.parents[1] / "packages/gateway/src/__tests__/fixtures/antigravity/stream-text.ndjson"
SESSION = "session-agy-test"
USAGE = {"input_tokens": 10, "output_tokens": 4, "cache_read_tokens": 2}


class ResultTailTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.driver, _, _ = load_driver("antigravity")

    def setUp(self):
        self.state = {}
        self.seq = 0
        self.resumed = False
        self.baseline = -1

    def command(self, kind, **extra):
        cmd = {"kind": kind, "commandId": f"cmd-{kind}-{self.seq}", **extra}
        self.state = validate_encode_batch(self.driver.encode(cmd, self.state), cmd)["nextNativeState"]

    def frame(self, raw, **extra):
        self.seq += 1
        wire = json.dumps({
            "ev": "cli", "turnSeq": self.state.get("activeTurnSeq", 0), "raw": raw,
            "resumed": self.resumed, "baselineStepIndex": self.baseline, **extra,
        }).encode()
        decoded = validate_decode_batch(
            self.driver.decode("native", wire, self.state),
            channel="native", raw_frame_bytes=wire, frame_seq=self.seq,
        )
        # The relay hands JSON, not Python objects, to the pinned worker on the next frame.
        self.state = json.loads(json.dumps(decoded["nextNativeState"]))
        security = decoded["securityEvents"]
        answer = [ev["delta"] for ev in security if ev["kind"] == "textDelta" and ev["channel"] == "answer"]
        shown = [item["text"] for item in decoded["presentation"] if item["kind"] == "text_delta"]
        self.assertEqual(answer, shown)
        self.events = security
        return "".join(answer)

    def begin(self, *, resumed=False, anchor=True, baseline=-1):
        self.resumed, self.baseline = resumed, baseline
        if not self.state:
            self.frame({"event": "init", "conversation_id": SESSION})
        self.command("newTurn", prompt="test")
        if anchor:
            self.step("user_input", baseline + 1)

    def step(self, kind, index, **fields):
        return self.frame({"event": "step_update", "step_update": {
            "conversation_id": SESSION, "step_type": kind, "step_index": index, "state": "DONE", **fields,
        }})

    def result(self, response, *, status="SUCCESS", session=SESSION, **extra):
        return self.frame({"event": "result", "result": {
            "conversation_id": session, "response": response, "status": status,
        }}, **extra)

    def test_recorded_partial_response_completes_before_terminal_once(self):
        frames = [json.loads(s) for s in FIXTURE.read_text().splitlines() if s]
        self.command("newTurn", prompt="test")
        # Reproduce a dropped final delta without dropping DONE usage.
        frames[-2]["step_update"].pop("text_delta")
        streamed = "".join(self.frame(raw) for raw in frames[:-1])
        self.assertEqual(streamed, "Alpha Beta Gamma")
        self.assertEqual(self.frame(frames[-1]), ".\n")
        self.assertEqual([e["kind"] for e in self.events], ["textDelta", "usage", "turnTerminal"])
        self.assertEqual(self.events[-1]["status"], "success")
        self.assertEqual(self.events[-2]["rawCounters"], {"input_tokens": 100, "output_tokens": 14, "cache_read_tokens": 0})
        self.assertEqual(self.frame(frames[-1]), "")

    def test_unicode_repeated_chunks_and_warm_turn_reset(self):
        self.begin()
        prefix = "🪶好e\u0301"
        self.assertEqual(self.step("agent_response", 1, text_delta=prefix, state="ACTIVE"), prefix)
        self.assertEqual(self.step("agent_response", 1, text_delta=prefix, usage=USAGE), prefix)
        self.assertEqual(self.result(prefix * 2 + "！\n"), "！\n")
        self.begin(baseline=1)
        self.step("agent_response", 3, usage=USAGE)
        self.assertEqual(self.result("结果帧才有正文"), "结果帧才有正文")
        self.assertEqual(self.events[-2]["rawCounters"], USAGE)

    def test_complete_divergent_shorter_and_empty_are_not_appended(self):
        for result in ("hello", "heron and more", "he", "", "  ", None, ["hello world"]):
            with self.subTest(result=result):
                self.begin()
                self.step("agent_response", 1, text_delta="hello", usage=USAGE)
                self.assertEqual(self.result(result), "")

    def test_partial_chunks_and_edits_in_earlier_blocks(self):
        pieces = ["a" * 63, "🐾中", "b" * 70, "末段"]
        prefix = "".join(pieces)
        for result, expected in ((prefix + "尾", "尾"), ("x" + prefix[1:] + "尾", "")):
            with self.subTest(expected=expected):
                self.begin()
                for text in pieces:
                    self.step("agent_response", 1, text_delta=text, state="ACTIVE")
                self.step("agent_response", 1, usage=USAGE)
                self.assertEqual(self.result(result), expected)
                self.assertNotIn("answerPrefix", self.state)

    def test_resumed_history_is_not_an_answer_boundary(self):
        self.begin(resumed=True, anchor=False, baseline=5)
        self.assertEqual(self.step("user_input", 2), "")
        self.assertEqual(self.step("agent_response", 3, text_delta="old", usage=USAGE), "")
        self.step("agent_response", 6, usage=USAGE)
        self.assertEqual(self.result("old history"), "")
        self.begin(resumed=True, baseline=6)
        self.step("agent_response", 8, text_delta="new", usage=USAGE)
        self.assertEqual(self.result("new text"), " text")

    def test_unbound_or_stale_result_never_paints(self):
        for extra in ({"turnSeq": 99}, {"turnSeq": True}, {"turnSeq": None}, {"session": ""}):
            with self.subTest(extra=extra):
                self.begin()
                self.step("agent_response", 1, text_delta="hi", usage=USAGE)
                self.assertEqual(self.result("hi from another turn", **extra), "")
        self.begin()
        self.step("agent_response", 1, usage=USAGE)
        with self.assertRaisesRegex(ValueError, "AGY_RESULT_SESSION_MISMATCH"):
            self.result("wrong conversation", session="other")

    def test_stale_user_boundary_cannot_authorize_current_tail(self):
        self.begin(anchor=False)
        self.frame({"event": "step_update", "step_update": {
            "conversation_id": SESSION, "step_index": 0, "step_type": "user_input", "state": "DONE",
        }}, turnSeq=0)
        self.step("agent_response", 1, usage=USAGE)
        self.assertEqual(self.result("stale answer"), "")

    def test_failures_and_cancelled_turns_do_not_backfill(self):
        for status in ("ERROR", "CANCELED", "INTERRUPTED"):
            with self.subTest(status=status):
                self.begin()
                self.step("agent_response", 1, text_delta="hi", usage=USAGE)
                self.assertEqual(self.result("hi stale", status=status), "")
        self.begin()
        self.step("agent_response", 1, usage=USAGE)
        self.step("error_message", 2, error={"message": "failed"})
        self.assertEqual(self.result("stale"), "")
        self.assertEqual(self.events[-1]["status"], "error")
        self.begin()
        self.step("agent_response", 1, usage=USAGE)
        self.command("interrupt")
        self.frame({}, ev="interrupt_ack", commandId=self.state["pendingInterruptCommandId"])
        self.assertEqual(self.result("late"), "")

    def test_success_still_requires_usage(self):
        self.begin()
        with self.assertRaisesRegex(ValueError, "AGY_USAGE_MISSING"):
            self.result("unverified")

    def test_long_prefix_does_not_amplify_native_state(self):
        self.begin()
        prefix = "unpersisted text 🔎" * 12000
        self.step("agent_response", 1, text_delta=prefix, usage=USAGE)
        snapshot = json.dumps(self.state)
        self.assertLess(len(snapshot), 2048)
        self.assertNotIn("unpersisted text", snapshot)
        self.assertEqual(self.result(prefix + "✓"), "✓")


if __name__ == "__main__":
    unittest.main()
