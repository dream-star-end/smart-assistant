from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from bench import digest, read_lines
from gain51_demo import CASES, CONDITION, rehearse
from trial import blind, prepare, score


class GainTest(unittest.TestCase):
    def trial(self, *, change=None, application="correct", omit=None):
        source = list(read_lines(CASES))[:1]
        with TemporaryDirectory() as tmp:
            pack, judge = Path(tmp) / "trial", Path(tmp) / "judge"
            prepare("personal", source, CONDITION, pack)
            results = []
            for job in read_lines(pack / "schedule.jsonl"):
                arm = job["arm"]
                if arm == omit:
                    continue
                active = arm != "off"
                request = dict(job, condition=CONDITION)
                request.pop("expires")
                self.assertNotIn("memoryTarget", request["input"])
                row = dict(job=job["job"], binding=digest(request), firstAnswer="csv",
                           retrieved=active, delivered=active, used=active, relevantRecall=active,
                           repeat=False, reworks=0, corrections=0, misuse=False,
                           unauthorized=False, memoryUI=False)
                if arm == "new":
                    row.update(change or {})
                results.append(row)
            blind("personal", source, results, pack, judge)
            reviews = list(read_lines(judge))
            for row in reviews:
                self.assertEqual(set(row), {"review", "query", "criteria", "firstAnswer"})
            decisions = [dict(review=r["review"], success=True, application=application)
                         for r in reviews if r["firstAnswer"].strip()]
            return score("personal", source, decisions, pack)["gain51"]

    def test_rehearsal_and_frozen_digest(self):
        result = rehearse()
        self.assertEqual(result["trace"]["dataset"],
                         "5066a672ed142bb4e815d2ac77020ea08b38613797fb6ae1a25a8323c479d56d")
        self.assertNotIn("回款", str(result))
        metrics = result["overall"]
        self.assertEqual(metrics["firstUsable"]["n"], 8)
        self.assertEqual(metrics["firstUsable"]["vs"]["old"]["deltaPP"], 37.5)
        self.assertEqual(metrics["repeat"]["vs"]["old"]["relativePct"], -50)
        self.assertEqual(metrics["reworks"]["vs"]["old"]["deltaPerTask"], -0.375)
        self.assertEqual(metrics["misuse"]["arms"]["new"]["pairedTotal"], 1)
        self.assertIsNone(metrics["misuse"]["vs"]["off"]["relativePct"])
        self.assertEqual(result["required"]["correctRecall"]["arms"]["new"]["pairedMean"], .75)
        self.assertEqual(result["controls"]["conflict"]["misuse"]["arms"]["new"]["pairedTotal"], 0)
        self.assertEqual(result["controls"]["unrelated"]["misuse"]["arms"]["old"]["pairedTotal"], 2)

    def test_sent_or_claimed_is_not_confirmed_use(self):
        for attr in ("repeat", "misuse", "used", "reworks", "corrections", "delivered", "relevantRecall"):
            with self.subTest(attr=attr):
                use = self.trial(change={attr: None})["required"]["effectiveUse"]
                self.assertEqual((use["n"], use["unpaired"]), (0, 1))
                self.assertIsNone(use["vs"]["old"]["deltaPP"])
        self.assertEqual(self.trial(application=None)["required"]["effectiveUse"]["n"], 0)
        no_use = self.trial(change={"used": False})["required"]["effectiveUse"]
        self.assertEqual(no_use["arms"]["new"]["pairedMean"], 0)
        self.assertEqual(no_use["arms"]["off"]["pairedMean"], 0)
        self.assertEqual(no_use["vs"]["old"]["deltaPP"], -100)

    def test_empty_reply_keeps_known_failures_and_burden_without_a_verdict(self):
        result = self.trial(change=dict(firstAnswer=" \n", retrieved=False, relevantRecall=None,
                                        delivered=False, used=False, repeat=True, reworks=2))
        for field in ("correctRecall", "effectiveUse"):
            metric = result["required"][field]
            self.assertEqual((metric["n"], metric["unpaired"]), (1, 0))
            self.assertEqual(metric["vs"]["old"]["deltaPP"], -100)
        for field, total in (("firstUsable", 0), ("repeat", 1), ("reworks", 2)):
            metric = result["overall"][field]
            self.assertEqual(metric["arms"]["new"]["pairedTotal"], total)
            self.assertEqual(metric["arms"]["new"]["allTotal"], total)

    def test_empty_reply_is_not_a_missing_receipt_or_a_recall_miss(self):
        result = self.trial(change=dict(firstAnswer="", used=False, repeat=None, reworks=None))
        self.assertEqual(result["required"]["correctRecall"]["arms"]["new"]["pairedMean"], 1)
        self.assertEqual(result["required"]["effectiveUse"]["arms"]["new"]["pairedMean"], 0)
        for field in ("repeat", "reworks"):
            self.assertIsNone(result["overall"][field]["arms"]["new"]["allTotal"])
        unknown = self.trial(change=dict(firstAnswer="", retrieved=None, relevantRecall=None,
                                         delivered=None, used=None))
        self.assertEqual(unknown["required"]["correctRecall"]["n"], 0)
        self.assertEqual(unknown["required"]["effectiveUse"]["n"], 1)
        missing = self.trial(omit="new")
        self.assertEqual(missing["required"]["effectiveUse"]["n"], 0)
        self.assertEqual(missing["overall"]["firstUsable"]["n"], 0)

    def test_unpaired_harm_is_visible_and_bad_evidence_rejected(self):
        misuse = self.trial(change={"misuse": True}, omit="off")["overall"]["misuse"]
        self.assertEqual(misuse["n"], 0)
        self.assertEqual(misuse["arms"]["new"]["allTotal"], 1)
        self.assertIsNone(misuse["arms"]["new"]["pairedTotal"])
        for args in ({"change": {"retrieved": False}}, {"application": "wrong"},
                     {"application": "delivered"}, {"change": {"relevantRecall": 1}}):
            with self.assertRaises(ValueError):
                self.trial(**args)
