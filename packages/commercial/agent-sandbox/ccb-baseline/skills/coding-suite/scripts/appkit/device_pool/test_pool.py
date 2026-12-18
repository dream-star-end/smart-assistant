"""No connected device required; integration tests exercise a real SQLite ledger."""
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from ledger import Ledger
import pool


class PoolTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name).resolve()
        self.db = Ledger(self.root/'ledger.sqlite',2)
        self.entries = pool.inventory(pool.DEFAULT)
        self.db.configure({k:'c'*64 for k in self.entries})

    def test_first_frame_diagnostics_are_bounded_and_redacted(self):
        stats=dict(attempts=4,blanks=3,waits=0,window='drawn',source='raw')
        row=dict(state='passed',code='ok',checks=[dict(id='capture',passed=True)])
        result=pool.checked(dict(row,firstFrame=dict(stats,private='do not publish')))
        self.assertEqual(result['firstFrame'],stats)
        for bad in (dict(attempts=True),dict(blanks=7),dict(source='url'),
                    dict(blanks=5),dict(window='target activity')):
            with self.assertRaises(pool.Invalid):
                pool.checked(dict(row,firstFrame={**stats,**bad}))

    def test_strict_inventory(self):
        for slot in [
            dict(id='x',kind='web',profile='other'),
            dict(id='x',kind='android-avd',avd='../../path',port=5554,accel='off'),
            dict(id='a',kind='android-device',serial='192.168.1.2:5555'),
            dict(id='b',kind='harmony-device',serial='phone',command='foo'),
            dict(id='../a',kind='web',profile='phone')]:
            with self.assertRaises(pool.Invalid):
                pool.inventory(dict(schema='clarvy.slots/1',capacity=2,slots=[slot]))
        for key in ('serial','id'):
            one=dict(id='one',kind='android-device',serial='test1')
            two=dict(id='two',kind='android-device',serial='test2')
            two[key]=one[key]
            with self.assertRaises(pool.Invalid):
                pool.inventory(dict(schema='clarvy.slots/1',capacity=2,slots=[one,two]))

    def run_job(self,fn,slot='phone',wait=0):
        return pool.perform(self.db,self.entries[slot],fn,wait=wait,stop=threading.Event(),timeout=20)

    @staticmethod
    def ok(cancel):
        return dict(state='passed',code='ok',checks=[dict(id='check',passed=True)]),True

    def test_busy_and_reuse(self):
        token=self.db.claim('phone','held',60)
        r=self.run_job(self.ok)
        self.assertEqual(r['state'],'blocked')
        self.assertNotIn(token,json.dumps(r))
        self.assertTrue(self.db.release('phone',token,True))
        self.assertEqual(self.run_job(self.ok)['state'],'passed')

    def test_unclean_or_invalid_result(self):
        def dirty(cancel):
            return self.ok(cancel)[0],False
        r=self.run_job(dirty)
        self.assertFalse(r['clean'])
        self.assertEqual(r['state'],'blocked')
        self.assertEqual(self.run_job(self.ok)['state'],'blocked')
        def no_checks(cancel):
            return dict(state='passed',code='ok',checks=[]),True
        self.assertEqual(self.run_job(no_checks,'tablet')['state'],'blocked')

    def test_failure_not_infrastructure(self):
        def red(cancel):
            return dict(state='failed',code='checks_failed',checks=[dict(id='x',passed=False)]),True
        self.assertEqual(self.run_job(red)['state'],'failed')
        self.assertTrue(all(r['state']=='idle' for r in self.db.status()))

    def test_worker_exception_redacted(self):
        def boom(cancel):
            raise RuntimeError('raw_device_serial')
        result=self.run_job(boom)
        self.assertEqual(result['state'],'blocked')
        self.assertNotIn('raw_device_serial',json.dumps(result))
        self.assertFalse(result['clean'])

    def test_cancellation_while_waiting(self):
        self.db.claim('phone','held',60)
        cancel=threading.Event()
        cancel.set()
        r=pool.perform(self.db,self.entries['phone'],self.ok,wait=10,stop=cancel,timeout=20)
        self.assertEqual(r['code'],'cancelled')

    def test_reject_released_or_superseded_results(self):
        with patch.object(self.db,'release',return_value=False):
            result=self.run_job(self.ok)
        self.assertFalse(result['clean'])
        self.assertEqual(result['state'],'blocked')
