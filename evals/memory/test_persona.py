"""Synthetic, offline tests of the PersonaMem-v2 text adapter."""
import csv
import hashlib
import json
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest.mock import patch

if __package__:
    from . import persona
else:
    import persona


class PersonaTest(unittest.TestCase):
    def setUp(self):
        self.msg = [
            dict(role="system", content="PRIVATE_PROFILE"),
            dict(role="user", content="I like tea.", oracle="SECRET"),
            dict(role="assistant", content="Sure."),
            dict(role="user", content="Actually, make it cocoa."),
            dict(role="assistant", content=""),
        ]
        self.history = dict(metadata=dict(persona_id=9, total_messages=5), chat_history=self.msg)
        self.row = dict(
            persona_id="9", chat_history_32k_link="data/chat_history_32k/chat_history_250913_163134_persona9.json",
            short_persona="ORACLE", preference="HIDDEN", user_query=repr(dict(role="user", content="What drink?")),
            correct_answer="Hot cocoa", incorrect_answers=repr(["Tea", "Coffee", "Water"]),
            related_conversation_snippet=json.dumps(self.msg[3:]), distance_from_related_snippet_to_query_32k="0",
        )

    def test_no_oracle_or_answer_in_retrieval_and_ids_track_real_turns(self):
        case = persona._case("P041", self.row, self.history)
        self.assertEqual(case["history"], [
            dict(id="t0001", text="user: I like tea.\nassistant: Sure."),
            dict(id="t0002", text="user: Actually, make it cocoa."),
        ])
        self.assertEqual(case["retrieval_query"], "What drink?")
        self.assertEqual(case["gold"]["evidence"], ["t0002"])
        for hidden in ("PRIVATE_PROFILE", "SECRET", "ORACLE", "HIDDEN"):
            self.assertNotIn(hidden, str(case))
        del self.row["related_conversation_snippet"]
        self.assertNotIn("evidence", persona._case("P041", self.row, self.history)["gold"])

    def test_option_key_balanced_and_independent_of_subset_or_order(self):
        counts = Counter()
        for n in reversed(range(41, 81)):
            case = persona._case(f"P{n:03}", self.row, self.history)
            letter = case["gold"]["answer"]
            self.assertIn(f"{letter}. Hot cocoa", case["query"].splitlines())
            self.assertEqual(case, persona._case(case["id"], self.row, self.history))
            counts[letter] += 1
        self.assertEqual(counts, dict.fromkeys("ABCD", 10))

    def test_reject_leakage_wrong_history_and_ambiguous_evidence(self):
        for text in ("What drink?", "Hot cocoa", "Actually, make it cocoa."):
            self.msg[1]["content"] = text
            self.msg[2]["content"] = ""
            with self.assertRaises(ValueError):
                persona._case("P041", self.row, self.history)
        self.history["metadata"]["persona_id"] = 10
        with self.assertRaisesRegex(ValueError, "Wrong or incomplete"):
            persona._case("P041", self.row, self.history)

    def test_local_only_checks_csv_position_and_pinned_digests(self):
        rows = [dict(id="P041", ref="2", persona="9")]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / persona.CSV
            path = root / self.row["chat_history_32k_link"]
            with self.assertRaises(FileNotFoundError):
                list(persona.load(root, rows))
            source.parent.mkdir(parents=True)
            with source.open("w", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(f, fieldnames=self.row)
                writer.writeheader()
                writer.writerow({**self.row, "persona_id": "1", "short_persona": "multi\nline"})
                writer.writerow(self.row)
            raw = json.dumps(self.history).encode()
            with patch.object(persona, "CSV_SHA", hashlib.sha256(source.read_bytes()).hexdigest()), \
                    patch.dict(persona.HISTORY_SHA, {"9": hashlib.sha256(raw).hexdigest()}):
                with self.assertRaises(FileNotFoundError):
                    list(persona.load(root, rows))
                path.parent.mkdir(parents=True)
                path.write_bytes(raw)
                self.assertEqual(list(persona.load(root, rows))[0]["id"], "P041")
                with self.assertRaisesRegex(ValueError, "mismatched persona"):
                    list(persona.load(root, [dict(rows[0], ref="1")]))
                path.write_bytes(raw + b" ")
                with self.assertRaisesRegex(ValueError, "revision mismatch"):
                    list(persona.load(root, rows))
                source.write_bytes(b"changed")
                with self.assertRaisesRegex(ValueError, "revision mismatch"):
                    list(persona.load(root, rows))


if __name__ == "__main__":
    unittest.main()
