"""Isolated V4 protocol replay: Codex turn presentation and terminal classifications."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from core.contract import validate_decode_batch
from drivers import codex


class CodexTurnEvents(unittest.TestCase):
    def setUp(self):
        self.state = {"sessionId": "thread-1", "activeTurnId": "turn-1"}
        self.seq = 0

    def replay(self, method, **params):
        self.seq += 1
        frame = json.dumps({"method": method, "params": {"threadId": "thread-1", **params}}).encode()
        out = validate_decode_batch(
            codex.decode("native", frame, self.state), channel="native", raw_frame_bytes=frame, frame_seq=self.seq,
        )
        self.state = out["nextNativeState"]
        return out

    def compact(self, phase):
        out = self.replay("item/" + phase, turnId=self.state["activeTurnId"],
                          item={"type": "contextCompaction", "id": "summary-1"})
        self.assertEqual(out["securityEvents"], [])
        return out["presentation"]

    def test_compacting_only_opens_once_and_completion_is_not_terminal(self):
        self.assertEqual(self.compact("started"), [{"kind": "status", "code": "compacting"}])
        self.assertEqual(self.compact("started"), [])
        self.assertEqual(self.compact("completed"), [{"kind": "compaction"}])
        self.assertEqual(self.state, {"sessionId": "thread-1", "activeTurnId": "turn-1"})
        self.assertEqual(self.compact("started"), [{"kind": "status", "code": "compacting"}])

    def test_cross_turn_compaction_stays_rejected(self):
        with self.assertRaisesRegex(ValueError, "CODEX_ITEM_TURN_MISMATCH"):
            self.replay("item/started", turnId="old", item={"type": "contextCompaction", "id": "old"})

    def test_aborted_compaction_never_claims_success_or_leaks_into_next_turn(self):
        for sequence, status in enumerate(("failed", "interrupted"), 1):
            with self.subTest(status=status):
                self.assertTrue(self.compact("started"))
                terminal = self.replay("turn/completed", turn={"id": f"turn-{sequence}", "status": status})
                self.assertEqual(terminal["presentation"], [])
                self.assertEqual(terminal["securityEvents"][0]["status"], "error" if status == "failed" else status)
                self.assertNotIn("compacting", self.state)
                self.replay("turn/started", turn={"id": f"turn-{sequence + 1}"})

    def test_only_known_structured_terminal_errors_leave_the_driver(self):
        for info, code in (
            ("usageLimitExceeded", "RATE_LIMITED"),
            ({"code": "usage_limit_reached"}, "RATE_LIMITED"),
            ({"usageLimitExceeded": None}, "RATE_LIMITED"),
            ("modelNotFound", "MODEL_NOT_FOUND"),
            ({"modelNotFound": {}}, "MODEL_NOT_FOUND"),
            ({"type": "model_not_found"}, "MODEL_NOT_FOUND"),
            ({"kind": "usageLimitExceeded"}, "RATE_LIMITED"),
            ({"modelNotFound": False}, "CODEX_TURN_FAILED"),
            ({"httpConnectionFailed": {"httpStatusCode": 503}}, "CODEX_TURN_FAILED"),
            ({"other": "usageLimitExceeded"}, "CODEX_TURN_FAILED"),
            ({"modelNotFound": {}, "usageLimitExceeded": {}}, "CODEX_TURN_FAILED"),
            ({"type": ["modelNotFound"]}, "CODEX_TURN_FAILED"),
            (["usageLimitExceeded"], "CODEX_TURN_FAILED"),
            ("RATE_LIMITED", "CODEX_TURN_FAILED"),
            (None, "CODEX_TURN_FAILED"),
        ):
            with self.subTest(info=info):
                self.state = {"sessionId": "thread-1", "activeTurnId": "turn-1"}
                turn = {"id": "turn-1", "status": "failed", "error": {
                    "message": "401 usageLimitExceeded details-not-for-export", "codexErrorInfo": info,
                }}
                first = self.replay("turn/completed", turn=turn)
                self.assertEqual(first["securityEvents"], [
                    {"kind": "turnTerminal", "terminalId": "turn-1", "status": "error", "errorCode": code},
                ])
                self.assertNotIn("details-not-for-export", json.dumps(first))
                self.assertEqual(first, self.replay("turn/completed", turn=turn))


if __name__ == "__main__":
    unittest.main()
