"""Synthetic checks; no model, real user data, or network."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import answers, bench, persona_control as control
else:
    import answers
    import bench
    import persona_control as control


OPTIONS = "A. pear\nB. coffee\nC. tea\nD. apple"


def sample():
    return {
        "id": "P041", "query": "Favourite drink?" + control._PROMPT + OPTIONS,
        "retrieval_query": "Favourite drink?", "gold": {"answer": "B"},
        "history": [{"id": "t1", "text": "I like coffee."}, {"id": "t2", "text": "tea"}],
    }


def response(arm, answer):
    return dict(id="P041", snapshot=bench.digest(bench.blind(sample())), arm=arm, answer=answer,
                tools="fixed", model="test", budget="fixed")


class ScoringTest(unittest.TestCase):
    def test_persona_one_choice_only(self):
        gold = {"answer": "B"}
        self.assertTrue(answers._grade("persona", gold, " b "))
        for guess in ("", "AB", "B or D", "B.", "UNKNOWN"):
            self.assertFalse(answers._grade("persona", gold, guess))

    def test_v2_single_choice_last_box_and_unknown(self):
        rule = {"answer": "F", "eval_function": "mc_choice_match|require_non_empty=true"}
        for prediction in (r"\boxed{A} and then \boxed{Option F.}", "choice f", "F."):
            self.assertTrue(answers._grade("lme2", rule, prediction))
        for prediction in ("EF", "F and E", "F or B", r"F \boxed{UNKNOWN}"):
            self.assertFalse(answers._grade("lme2", rule, prediction))
        self.assertEqual(answers._boxed(r"\boxed{a{b}c}"), "a{b}c")

    def test_v2_whole_terms_hyphens_order_and_exact_separator(self):
        spec = "|lower=true|normalize_hyphen=true|strip_punct=true|separators=,;|require_non_empty=true"
        rule = {"answer": "one, Open-tab", "eval_function": "norm_phrase_set_match" + spec}
        self.assertFalse(answers._grade("lme2", rule, "someone Open tab"))
        self.assertTrue(answers._grade("lme2", rule, "Open_tab then One!"))
        rule["eval_function"] = "norm_phrase_set_match_ordered" + spec
        self.assertFalse(answers._grade("lme2", rule, "Open_tab then One!"))
        self.assertTrue(answers._grade("lme2", rule, r"\boxed{one then open tab}"))
        rule["eval_function"] = rule["eval_function"].replace(",;", ";")
        self.assertFalse(answers._grade("lme2", rule, "one then open tab"))
        self.assertTrue(answers._grade("lme2", rule, "one open tab"))

    def test_freeform_and_unrecognized_rules_are_not_graded(self):
        self.assertIsNone(answers._grade("lme", {"answer": "yes"}, "yes"))
        for name in ("llm_abstention_checker", "llm_gotchas_checker", "unknown_rule",
                     "mc_choice_match|strip_chars=?"):
            gold = {"answer": "A", "eval_function": name + "|require_non_empty=true"}
            self.assertIsNone(answers._grade("lme2", gold, "A"))

    def test_unpaired_missing_and_invalid_trials(self):
        with patch.object(bench, "manifest", return_value=[{"id": "P041"}]), \
                patch.object(answers.persona, "load", return_value=[sample()]):
            old = response("old", "UNKNOWN")
            out = answers.score("persona", Path("."), [old])
            self.assertEqual(out["arms"]["new"]["missing"], 1)
            self.assertEqual(out["arms"]["old"]["wrong"], 1)
            self.assertIsNone(out["deltaPP"])
            new = response("new", "B")
            self.assertEqual(answers.score("persona", Path("."), [old, new])["deltaPP"], 100)
            for invalid in (old, dict(new, id="P042"), dict(new, model="x"),
                            dict(new, snapshot="other"), dict(new, success=True)):
                with self.assertRaises(ValueError):
                    answers.score("persona", Path("."), [old, invalid])


class ControlTest(unittest.TestCase):
    def test_no_evidence_or_tied_evidence_never_picks_first_option(self):
        query = sample()["query"]
        self.assertEqual(control.choose(query, []), "UNKNOWN")
        self.assertEqual(control.choose(query, ["coffee", "tea"]), "UNKNOWN")
        self.assertEqual(control.choose(query, ["tea"]), "C")
        self.assertEqual(control.choose(query, ["teapot"]), "UNKNOWN")

    def test_rank_whitelist_and_blind_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            blind, old, new = [Path(directory) / k for k in ("blind", "old", "new")]
            case = bench.blind(sample())
            blind.write_text(json.dumps(case))
            old.write_text(json.dumps(dict(id="P041", literal=[], keywords=["t1"])))
            new.write_text(json.dumps(dict(id="P041", literal=["t2"])))
            guesses = {r["arm"]: r["answer"] for r in control.run(blind, old, new)}
            self.assertEqual(guesses, dict(off="UNKNOWN", old="UNKNOWN", new="C"))
            for bad in (["t3"], ["t1", "t1"]):
                new.write_text(json.dumps(dict(id="P041", literal=bad)))
                with self.assertRaises(ValueError):
                    list(control.run(blind, old, new))
            new.write_text(old.read_text())
            blind.write_text(json.dumps(dict(case, gold={"answer": "B"})))
            with self.assertRaises(ValueError):
                list(control.run(blind, old, new))


if __name__ == "__main__":
    unittest.main()
