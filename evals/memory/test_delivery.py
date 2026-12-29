from unittest import TestCase
from bench import ARMS, OBS
from delivery import delivery_effects
from schedule_demo import demo


class DeliveryTest(TestCase):
    def test_csv_artifacts_scored_against_current_calendar(self):
        result = demo()
        self.assertEqual(result["matched"], 5)
        self.assertEqual(result["comparisons"]["old"],
                         dict(improved=1, regressed=1, bothPass=3, bothFail=0, netRate=0))
        self.assertNotIn("meeting-", str(result))

    def test_an_unverified_control_is_not_a_comparable_task(self):
        assignment = {a: dict(arm=a, id="task") for a in ARMS}
        rows = [dict(job=a, answered=True, success=True, memoryUI=False, unauthorized=False,
                     corrections=0, reworks=0) for a in ARMS]
        result = delivery_effects(assignment, rows)
        self.assertEqual(result["matched"], 0)
        self.assertEqual(result["arms"]["off"]["unknown"], 1)

    def test_unknown_burden_is_not_zero_or_failure(self):
        assignment = {a: dict(arm=a, id="task") for a in ARMS}
        rows = [dict(dict.fromkeys(OBS, False), job=a, answered=True, success=True, memoryUI=False, unauthorized=False,
                     corrections=0, reworks=None if a == "new" else 0) for a in ARMS]
        summary = delivery_effects(assignment, rows)
        new = summary["arms"]["new"]
        self.assertEqual((new["passed"], new["unknown"], new["failed"]), (0, 1, 0))
        self.assertIsNone(new["usableRate"])
        self.assertEqual(summary["matched"], 0)
        self.assertIsNone(summary["comparisons"]["old"]["netRate"])
        self.assertIsNone(summary["burden"]["reworks"]["old"])

    def test_mixed_deliveries_and_repeated_corrections(self):
        assignment, rows = {}, []
        for i in range(6):
            for arm in ARMS:
                job = arm + str(i)
                assignment[job] = dict(arm=arm, id=str(i))
                if i == 4 and arm == "new":
                    continue
                success = i < 3
                row = dict(dict.fromkeys(OBS, False), job=job, answered=True, success=success, corrections=0, reworks=0,
                           memoryUI=False, unauthorized=False)
                if i == 0 and arm != "new":
                    row.update(success=False, corrections=2)
                if i == 1 and arm == "new":
                    row.update(success=False, reworks=1)
                if i == 3:
                    row.update(answered=False)
                if i == 5:
                    row.update(success=None)
                rows.append(row)
        result = delivery_effects(assignment, rows)
        self.assertEqual((result["matched"], result["unpaired"]), (4, 2))
        self.assertEqual(result["comparisons"]["old"],
                         dict(improved=1, regressed=1, bothPass=1, bothFail=1, netRate=0))
        new = result["arms"]["new"]
        self.assertEqual((new["requested"], new["missing"], new["empty"], new["answered"]), (6, 1, 1, 4))
        self.assertEqual(result["burden"]["corrections"]["old"]["repeated"], 1)
        self.assertEqual(result["burden"]["reworks"]["new"]["affected"], 1)
