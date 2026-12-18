"""End-to-end dispatch contracts with SDK calls replaced at the device boundary."""
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import threading
import unittest
from unittest.mock import Mock,patch

import jobs
import pool
from summary import write_summary


class Dispatch(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.state=self.root/'state'
        self.db,self.slots=pool.registry(self.state,{'schema':'clarvy.slots/1','capacity':2,'slots':[
            dict(id='phone',kind='web',profile='phone'),
            dict(id='emu',kind='android-avd',avd='Example',port=5554,accel='auto'),
            dict(id='lab',kind='harmony-device',serial='secret-serial')]})
        self.job=self.root/'result'
        self.args=SimpleNamespace(slot=['phone'],isolated=True,state=self.state,wait=0,timeout=10,
            parallel=2,require_kvm=False,root=None,cases=None,apk=None,digest=None,allow_install=False,
            app='org.example.demo',capture=False)

    def run_job(self):
        return jobs.run_job(self.args,self.db,self.slots,self.job)

    def test_require_kvm_rejects_wrong_slots_before_execution(self):
        self.args.require_kvm=True
        for targets in (['phone'],['emu'],['lab','emu']):
            self.args.slot=targets
            with self.assertRaises(pool.Invalid):
                self.run_job()
            self.assertFalse(self.job.exists())

    def test_kvm_does_not_bypass_approval(self):
        self.args.require_kvm=True
        self.args.slot=['emu']
        self.slots['emu']['accel']='kvm'
        with patch('avd.run_avd') as run:
            self.assertEqual(self.run_job()['results'][0]['code'],'test_install_approval_required')
            run.assert_not_called()

    def test_missing_inputs_never_trigger_install(self):
        self.args.slot=['emu','phone']
        with patch('avd.run_avd') as run:
            report=self.run_job()
            run.assert_not_called()
        self.assertEqual(report['state'],'blocked')
        self.assertEqual([r['code'] for r in report['results']],
                         ['test_install_approval_required','independent_cases_required'])
        self.assertTrue(all(x['state']=='idle' for x in self.db.status()))
        self.assertNotIn('secret-serial',(self.job/'report.json').read_text())
        self.assertIn('阻塞',(self.job/'summary.html').read_text())

    def test_wrong_digest_never_reaches_sdk(self):
        self.args.slot=['emu']
        self.args.apk=self.root/'first.apk'
        self.args.apk.write_bytes(b'not a package')
        self.args.digest='a'*64
        self.args.allow_install=True
        with patch('jobs._check_apk') as check,patch('avd.run_avd') as run:
            self.assertEqual(self.run_job()['results'][0]['code'],'apk_verification_blocked')
            check.assert_not_called()
            run.assert_not_called()

    def test_devices_never_install_or_capture_in_batch(self):
        self.args.slot=['lab']
        self.args.capture=True
        with self.assertRaises(pool.Invalid):
            self.run_job()
        self.args.capture=False
        self.args.allow_install=True
        with self.assertRaises(pool.Invalid):
            self.run_job()

    def test_physical_read_only(self):
        self.args.slot=['lab']
        with patch('link.open_device') as link:
            adapter=link.return_value.__enter__.return_value.adapter
            adapter.foreground.side_effect=[True,False]
            report=self.run_job()
        self.assertEqual(report['results'][0]['code'],'foreground_changed')
        self.assertEqual([r[0] for r in adapter.method_calls],['foreground','foreground'])
        self.assertNotIn('secret-serial',json.dumps(report))

    def test_reject_duplicate_and_rewrite(self):
        self.args.slot=['phone','phone']
        with self.assertRaises(pool.Invalid):
            self.run_job()
        self.args.slot=['phone']
        self.job.mkdir()
        with self.assertRaises(pool.Invalid):
            self.run_job()

    def test_concurrent_barrier(self):
        barrier=threading.Barrier(2)
        def run(slot,cancel):
            barrier.wait(timeout=4)
            return dict(state='passed',code='ok',checks=[dict(id='probe',passed=True)]),True
        report=pool.batch(self.db,[self.slots[s] for s in ('phone','emu')],2,6,0,run)
        self.assertEqual(report['state'],'passed')
        self.assertEqual(len(report['results']),2)
        self.assertTrue(all(x['state']=='idle' for x in self.db.status()))

    def test_timeout_quarantines_only_unconfirmed_cleanup(self):
        def run(cancel):
            cancel.wait(2)
            return pool.blocked('interrupted'),False
        out=pool.perform(self.db,self.slots['phone'],run,wait=0,stop=threading.Event(),timeout=.05)
        self.assertFalse(out['clean'])
        self.assertEqual(next(s for s in self.db.status() if s['slot']=='phone')['state'],'quarantined')

    def test_timeout_keeps_verified_stages_without_awarding_success(self):
        def late(cancel):
            cancel.wait(2)
            return dict(state='blocked',code='cancelled',checks=[
                dict(id='adb_server',passed=True),dict(id='avd_boot',passed=False)]),True
        result=pool.perform(self.db,self.slots['emu'],late,wait=0,stop=threading.Event(),timeout=.05)
        self.assertEqual((result['state'],result['code'],result['clean']),('blocked','timed_out',True))
        self.assertEqual(result['checks'],[dict(id='adb_server',passed=True),dict(id='avd_boot',passed=False)])
