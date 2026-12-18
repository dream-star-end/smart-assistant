"""Real SQLite file + independent processes; no SDK, server or device required."""
import multiprocessing
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from ledger import Ledger


def _worker(path, capacity, slot, index, gate, results):
    ledger = Ledger(path, capacity)
    if not gate.wait(15):
        raise RuntimeError('test barrier timeout')
    token = ledger.claim(slot, 'job-' + str(index), 120)
    # Exit without release: a dead worker must not implicitly free a device.
    results.put(bool(token))


class LedgerTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name).resolve()/'pool.sqlite3'
        self.slots = {'web-a':'1'*64, 'web-b':'2'*64, 'phone':'3'*64}
        self.pool = Ledger(self.db, 2)
        self.pool.configure(self.slots)

    def status(self, name='web-a'):
        return next(s for s in self.pool.status() if s['slot']==name)

    def test_status_no_token_or_configuration_disclosure(self):
        token = self.pool.claim('web-a','one',60)
        self.assertTrue(token)
        row = self.status()
        self.assertEqual(set(row), {'slot','state','generation','expiresAt','job'})
        self.assertEqual((row['state'],row['job']),('leased','one'))
        self.assertGreater(row['expiresAt'],0)
        self.assertNotIn(token,str(row))
        self.assertNotIn(token.encode(), self.db.read_bytes())
        if os.name=='posix':
            self.assertEqual(self.db.stat().st_mode & 0o077, 0)
        self.assertEqual([r['slot'] for r in self.pool.status()],sorted(self.slots))

    def test_wrong_token_and_replay(self):
        token = self.pool.claim('web-a','one',30)
        other = self.pool.claim('web-b','two',30)
        for wrong in [other,'',None,'wrong']:
            self.assertFalse(self.pool.renew('web-a',wrong,30))
            self.assertFalse(self.pool.release('web-a',wrong,False))
        self.assertIsNone(self.pool.claim('phone','three',30))
        self.assertTrue(self.pool.release('web-a',token,True))
        self.assertEqual(self.status()['state'],'idle')
        new = self.pool.claim('web-a','three',30)
        self.assertTrue(new)
        self.assertNotEqual(token,new)
        self.assertFalse(self.pool.release('web-a',token,True))
        self.assertFalse(self.pool.renew('web-a',token,30))

    def test_deadline_renew_and_crash_recovery(self):
        with patch('ledger.time.time_ns') as clock:
            clock.return_value = 100_000_000_000
            token = self.pool.claim('web-a','job',5)
            clock.return_value = 104_000_000_000
            self.assertTrue(self.pool.renew('web-a',token,5))
            self.assertEqual(self.status()['expiresAt'],109)
            self.assertFalse(self.pool.recover('web-a',self.status()['generation']))
            clock.return_value = 109_000_000_000
            other = Ledger(self.db,2)
            self.assertFalse(other.release('web-a',token,True))
            self.assertFalse(other.renew('web-a',token,5))
            row = self.status()
            self.assertEqual((row['state'], row['job'], row['expiresAt']),('quarantined','job',0))
            self.assertIsNone(other.claim('web-a','new',10))
            self.assertFalse(other.recover('web-a',row['generation']+1))
            self.assertTrue(other.recover('web-a',row['generation']))
            self.assertFalse(other.recover('web-a',row['generation']))
            self.assertEqual(self.status()['job'],'')

    def test_dirty_slot_uses_capacity_until_recovered(self):
        token = self.pool.claim('phone','one',60)
        self.assertTrue(self.pool.release('phone',token,False))
        self.assertFalse(self.pool.release('phone',token,True))
        self.assertTrue(self.pool.claim('web-a','two',60))
        self.assertIsNone(self.pool.claim('web-b','three',60))
        self.assertTrue(self.pool.recover('phone', self.status('phone')['generation']))
        self.assertTrue(self.pool.claim('web-b','three',60))

    def test_configuration_cannot_drop_quarantine_or_raise_busy_capacity(self):
        token = self.pool.claim('web-a','pinned',30)
        bigger = Ledger(self.db,4)
        for dirty in (False,True):
            if dirty:
                self.pool.release('web-a',token,False)
            self.pool.configure(self.slots)  # idempotent while busy
            for new in ({}, {'phone':'3'*64}, {**self.slots,'web-a':'0'*64}):
                with self.assertRaises(RuntimeError):
                    self.pool.configure(new)
            with self.assertRaises(RuntimeError):
                bigger.configure(self.slots)
            self.assertIsNone(bigger.claim('phone','new',60))
            self.assertEqual(len(self.pool.status()),3)

    def test_old_config_and_old_recovery_fenced(self):
        old = Ledger(self.db,2)
        token = self.pool.claim('web-a','job',10)
        self.pool.release('web-a',token,False)
        first = self.status()['generation']
        self.pool.recover('web-a',first)
        self.pool.configure({'phone':'3'*64})
        self.pool.configure(self.slots)
        self.assertIsNone(old.claim('web-a','stale',30))
        token = self.pool.claim('web-a','job',10)
        self.pool.release('web-a',token,False)
        self.assertGreater(self.status()['generation'],first)
        self.assertFalse(self.pool.recover('web-a',first))
        self.assertEqual(self.status()['state'],'quarantined')

    def test_reject_invalid_before_mutation(self):
        before = self.pool.status()
        for cap in (0,True,5,1.0):
            with self.assertRaises(ValueError):
                Ledger(self.db,cap)
        for invalid in ({'../path':'a'*64},{'slot':'g'*64},{'slot':None}):
            with self.assertRaises(ValueError):
                self.pool.configure(invalid)
        for ttl in (False,0,1.2,-2):
            with self.assertRaises(ValueError):
                self.pool.claim('phone','job',ttl)
        for job in ('','x'*65,'bad id','secret/path'):
            with self.assertRaises(ValueError):
                self.pool.claim('phone',job,30)
        self.assertEqual(before,self.pool.status())

    def race(self, slots, expected):
        ctx = multiprocessing.get_context('spawn')
        gate = ctx.Event()
        results = ctx.Queue()
        children = [ctx.Process(target=_worker,args=(self.db,2,s,i,gate,results))
                    for i,s in enumerate(slots)]
        try:
            for p in children:
                p.start()
            gate.set()
            for p in children:
                p.join(25)
                self.assertEqual(p.exitcode,0)
            self.assertEqual(sum(results.get(timeout=3) for _ in children),expected)
            self.assertEqual(sum(s['state']=='leased' for s in self.pool.status()),expected)
        finally:
            for p in children:
                if p.is_alive():
                    p.terminate()
                    p.join(5)
            results.close()

    def test_multi_process_same_slot(self):
        self.race(['web-a']*4,1)

    def test_multi_process_distinct_slots_budget(self):
        self.race(['web-a','phone','web-b'],2)


if __name__=='__main__':
    unittest.main()
