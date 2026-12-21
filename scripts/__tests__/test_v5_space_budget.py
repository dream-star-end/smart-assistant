import sys
from pathlib import Path
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'lib'))
import v5_space_budget as budget


class Space(unittest.TestCase):
    def test_guards_and_no_guessed_trend(self):
        out = budget.summarize((1,100,30), [])
        self.assertEqual(out['minimum_release_to_below_70pct'], 1)
        self.assertIsNone(out['hours_to_release_floor'])
        for delta, rc in [(-1,75),(0,0)]:
            with patch.object(budget.socket,'gethostname',return_value='v3-dev-sg'), \
                 patch.object(budget,'snapshot',return_value=(0,100<<30,budget.FLOOR+budget.FRESH+delta)):
                self.assertEqual(budget.main(['--fresh']),rc)

    def test_current_day_and_duplicate_hours_ignored(self):
        now=(10*86400,100<<30,12<<30)
        points=[f'{budget.TAG} {d*86400+h*3600} {100<<30} {(22-d)<<30}'
                for d in (7,8,9) for h in range(12)]
        poison=['junk',budget.TAG+' 0 0 0',f'{budget.TAG} {10*86400} {100<<30} 1']
        out=budget.summarize(now,points+poison)
        self.assertEqual(out['bytes_growth_per_day'],1<<30)
        self.assertEqual(out['hours_to_release_floor'],96)
        self.assertIsNone(budget.summarize(now,points[:-1]*2)['hours_to_release_floor'])
        self.assertIsNone(budget.summarize((now[0],200<<30,12<<30),points)['hours_to_release_floor'])


if __name__ == '__main__':
    unittest.main()
