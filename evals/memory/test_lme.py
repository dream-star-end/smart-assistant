"""Offline adapter checks using artificial fixtures, not user conversations."""
import gzip
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

if __package__:
    from . import lme
else:
    import lme


def item(ref):
    return {
        "question_id": ref, "question_type": "private_label",
        "question": "What was agreed?", "question_date": "2025/06/03",
        "answer": "hidden_scoring_key",
        "answer_session_ids": ["answer_42"],
        "haystack_session_ids": ["other", "answer_42", "other"],
        "haystack_dates": ["2025/05/01", "2025/06/01", "2025/06/02"],
        "haystack_sessions": [
            [{"role": "assistant", "content": "Old topic."}],
            [{"role": "user", "content": "改为周二。", "has_answer": True, "marker": "private_label"}],
            [{"role": "user", "content": "Next topic."}],
        ],
    }


class LongMemEvalTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.rows = [{"id": "P001", "ref": "a"}, {"id": "P002", "ref": "b_abs"}]

    def fixture(self, values, compressed=False):
        data = json.dumps(values, ensure_ascii=False).encode("utf-8")
        path = self.root / (lme.FILE + (".gz" if compressed else ""))
        path.write_bytes(gzip.compress(data) if compressed else data)
        return patch.object(lme, "SHA256", hashlib.sha256(data).hexdigest())

    def test_order_labels_abstention_and_duplicate_session_ids(self):
        with self.fixture([item("b_abs"), item("unused"), item("a")]):
            one, two = list(lme.load(self.root, self.rows))
        self.assertEqual([one["id"], two["id"]], ["P001", "P002"])
        self.assertEqual(one["query"], "Question date: 2025/06/03\nWhat was agreed?")
        self.assertEqual(one["history"], two["history"])
        self.assertEqual(len({h["id"] for h in one["history"]}), 3)
        self.assertEqual(one["history"][1], {"id": "s0002", "text": "Session date: 2025/06/01\nuser: 改为周二。"})
        self.assertEqual(one["gold"]["evidence"], ["s0002"])
        self.assertTrue(two["gold"]["abstain"])
        self.assertEqual(two["gold"]["evidence"], [])
        self.assertEqual(two["gold"]["context_evidence"], ["s0002"])
        for case in (one, two):
            exposed = json.dumps({k: v for k, v in case.items() if k != "gold"})
            for label in ("answer_42", "has_answer", "hidden_scoring_key", "private_label", "_abs"):
                self.assertNotIn(label, exposed)

    def test_gzip_spanning_multiple_blocks(self):
        long = item("a")
        long["haystack_sessions"][0][0]["content"] = "题" * (2**20)
        with self.fixture([long, item("b_abs")], compressed=True):
            cases = list(lme.load(self.root, self.rows))
        self.assertEqual(cases[0]["history"][0]["text"].count("题"), 2**20)
        self.assertEqual(cases[1]["id"], "P002")

    def test_missing_oracle_only_or_wrong_revision(self):
        (self.root / "longmemeval_oracle.json").write_text("[]")
        with self.assertRaises(FileNotFoundError):
            list(lme.load(self.root, self.rows))
        (self.root / lme.FILE).write_text("[]")
        with self.assertRaisesRegex(ValueError, "revision"):
            list(lme.load(self.root, self.rows))

    def test_missing_ref_or_broken_history(self):
        with self.fixture([item("a")]), self.assertRaisesRegex(ValueError, "b_abs"):
            next(lme.load(self.root, self.rows))
        bad = item("a")
        bad["haystack_dates"].pop()
        with self.fixture([bad]), self.assertRaisesRegex(ValueError, "P001"):
            next(lme.load(self.root, self.rows[:1]))
