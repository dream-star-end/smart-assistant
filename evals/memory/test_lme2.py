"""Offline, synthetic checks. No remote calls or real benchmark text."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

if __package__:
    from . import lme2
else:
    import lme2


def digest(value):
    return hashlib.sha256(value).hexdigest()


def lines(items):
    return b"".join(json.dumps(item).encode() + b"\n" for item in items)


class AdapterTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.rows = [{"id": "P081", "ref": "b"}, {"id": "P082", "ref": "a"}]
        self.image = "question_screenshots/b.png"
        questions = [
            {"id": ref, "question": "Query " + ref, "answer": "hidden-answer",
             "question_type": "procedure-abs" if ref == "a" else "errors-gotchas",
             "eval_function": "hidden-judge", "image": self.image if ref == "b" else None}
            for ref in ("a", "b")
        ]
        order = [f"hidden-id-{i}" for i in range(100)]
        stack = {"a": order, "b": order[::-1]}
        trajectories = [
            {"id": key, "goal": f"Goal {i}", "outcome": "hidden-outcome",
             "states": [{"url": "local", "action": None, "accessibility_tree": "First"},
                        {"url": "local", "action": "Select", "accessibility_tree": "Second",
                         "thought": "hidden-thought", "has_answer": "hidden-marker",
                         "screenshot": "hidden-path"}]}
            for i, key in enumerate(order)
        ]
        blobs = {lme2.QUESTIONS: lines(questions), lme2.TRAJECTORIES: lines(trajectories),
                 lme2.STACKS: json.dumps(stack).encode(), self.image: b"image fixture"}
        manifest = "".join(f"{digest(data)}  {name}\n" for name, data in blobs.items()).encode()
        for name, data in {**blobs, lme2.MANIFEST: manifest}.items():
            target = self.root / name
            target.parent.mkdir(exist_ok=True)
            target.write_bytes(data)
        pin = patch.object(lme2, "MANIFEST_SHA", digest(manifest))
        pin.start()
        self.addCleanup(pin.stop)

    def test_order_and_no_answer_or_source_metadata(self):
        b, a = lme2.load(self.root, self.rows)
        self.assertEqual([b["id"], a["id"]], ["P081", "P082"])
        self.assertEqual(b["images"], [self.image])
        self.assertEqual(len(b["history"]), 100)
        self.assertEqual(b["history"][0]["id"], "t0001")
        self.assertIn("Goal 99", b["history"][0]["text"])
        self.assertIn("Goal 0", a["history"][0]["text"])
        self.assertRegex(a["history"][0]["text"], r"(?s)First.*Select.*Second")
        self.assertTrue(a["gold"]["abstain"])
        self.assertFalse(b["gold"]["abstain"])
        self.assertEqual(b["gold"]["evidence"], [])
        self.assertEqual(b["gold"]["answer"], "hidden-answer")
        self.assertNotIn("hidden-", json.dumps({k: v for k, v in b.items() if k != "gold"}))

    def test_missing_is_not_a_shorter_track(self):
        (self.root / self.image).unlink()
        b, a = lme2.load(self.root, self.rows)
        self.assertIn("missing", b)
        self.assertNotIn("missing", a)
        (self.root / lme2.TRAJECTORIES).unlink()
        skipped = list(lme2.load(self.root, self.rows))
        self.assertEqual([r["id"] for r in skipped if "missing" in r], ["P081", "P082"])

    def test_bad_revision_fails_closed(self):
        for name in (self.image, lme2.TRAJECTORIES, lme2.QUESTIONS, lme2.STACKS, lme2.MANIFEST):
            path = self.root / name
            original = path.read_bytes()
            path.write_bytes(original + b" ")
            with self.assertRaises(ValueError):
                next(lme2.load(self.root, self.rows))
            path.write_bytes(original)

    def test_stream_preserves_source_order_and_verifies_unselected_bytes(self):
        raw = lines([{"id": "z"}, {"id": "x"}, {"id": "y"}]).rstrip()
        expected = lines([{"id": "z"}, {"id": "y"}])
        target = self.root / "selection"
        with patch.object(lme2, "SMALL_SHA", digest(expected)):
            chunks = [raw[i:i+3] for i in range(0, len(raw), 3)]
            lme2._extract(chunks, target, {"y", "z"}, digest(raw))
            self.assertEqual(target.read_bytes(), expected)
            with self.assertRaises(ValueError):
                lme2._extract([raw.replace(b"x", b"a")], target, {"y", "z"}, digest(raw))


if __name__ == "__main__":
    unittest.main()
