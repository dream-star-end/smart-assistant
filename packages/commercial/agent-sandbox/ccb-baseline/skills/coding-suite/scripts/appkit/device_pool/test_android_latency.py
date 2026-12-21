"""Android manual SDK preview; pipe fixtures only, no device or listener."""
from dataclasses import replace
import json
from pathlib import Path
import subprocess
import sys
import time
import unittest
from unittest.mock import Mock, call, patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'device_lab'))
import test_focus_transport
from avd import _Job, _Stop
from cast_frames import MARK
from cast_session import Live, Options

FAST=Options(Path('.'),60,True,(),'',sdk=True,low_latency=True)


class ManualPull(unittest.TestCase):
    pipe=test_focus_transport.FocusTransport.pipe
    play=test_focus_transport.FocusTransport.play

    def setUp(self):
        test_focus_transport.FocusTransport.setUp(self)
        self.job.live=FAST

    def test_one_new_pull_per_confirmed_frame(self):
        self.play([(.005,self.guard,b'Y'),(.01,self.node,self.first+MARK),(.09,None,None),
                   (.1,self.guard,b'Y'),(.12,self.node,self.second+MARK),(.18,None,None),
                   (.19,self.guard,b'Y'),(.2,self.guard,b'')],'stream_focus_lost')
        self.assertEqual(self.seen,[(200,1,self.first),(200,2,self.second)])
        writes=self.node.stdin.write.call_args_list
        self.assertEqual(json.loads(writes[0].args[0]),dict(port=8554,token='fixture',fps=0))
        self.assertEqual(writes[1:],[call(b'frame\n')]*3)
        self.assertEqual(self.guard.stdin.write.call_args_list,[call(b'\n')]*2)
        self.assertEqual(self.owns.call_count,3)

    def test_outstanding_pull_is_not_duplicated(self):
        self.play([(.005,self.guard,b'Y'),(.09,None,None),(.1,self.guard,b'Y'),
                   (.12,self.node,self.first+MARK),(.18,None,None),
                   (.19,self.guard,b'Y'),(.2,self.guard,b'')],'stream_focus_lost')
        self.assertEqual(self.seen,[(200,1,self.first)])
        self.assertEqual(self.trace[3][:3],(2,1,0))

    def test_rejects_unsolicited_frame(self):
        self.play([(.005,self.guard,b'Y'),(.01,self.node,self.first+MARK+self.second+MARK)],
                  'sdk_sequence')
        self.assertEqual(self.live.seq,0)

    def test_extra_pulse_cannot_release_frame(self):
        self.play([(.005,self.guard,b'Y'),(.01,self.node,self.first+MARK),
                   (.02,self.guard,b'Y')],'stream_focus_lost')
        self.assertEqual(self.live.seq,0)

    def test_owner_must_still_match_on_release(self):
        self.owns.side_effect=[True,False]
        self.play([(.005,self.guard,b'Y'),(.01,self.node,self.first+MARK),(.09,None,None),
                   (.1,self.guard,b'Y')],'sdk_owner')
        self.assertEqual(self.live.seq,0)


class ManualGuard(unittest.TestCase):
    token='Window{abc u0 org.example.app/.Main}'
    window='mCurrentFocus='+token
    marker='\nCLARVY_PID\n'

    def setUp(self):
        self.job=_Job.__new__(_Job)
        self.job.app='org.example.app'
        self.job.adb=Mock(return_value=self.window+self.marker+'512')

    def test_one_adb_roundtrip_both_exit_statuses_mandatory(self):
        self.assertEqual(self.job.verify_live_foreground(),('512',self.token,'unknown'))
        self.job.adb.assert_called_once()
        args=self.job.adb.call_args.args[0]
        self.assertEqual(args[:2],['shell','-T'])
        for win,pid in [(1,0),(0,1),(0,0)]:
            script=('dumpsys(){ return %d; }; pidof(){ return %d; }; '%(win,pid))+args[2]
            result=subprocess.run(['/bin/sh','-c',script],stdout=subprocess.PIPE)
            self.assertEqual(result.returncode,win or pid)

    def test_rejects_ambiguous_window_or_pid(self):
        valid=self.window+self.marker
        for raw in (valid+'0',valid+'55 56',valid+'5'+self.marker+'6',self.window,
                    valid+'1\nextra',self.window+'\n'+valid+'5',valid.replace('u0','u1')+'5',
                    valid.replace('org.example.app','org.example.fake')+'5'):
            with self.subTest(raw=raw),self.assertRaises(_Stop) as exc:
                self.job.adb.return_value=raw
                self.job.verify_live_foreground()
            self.assertEqual(exc.exception.code,'foreground_unconfirmed')

    def test_invalid_package_rejected_before_shell(self):
        for name in ('org.example.app;foo','org.example.app\n','org.'+'x'*197):
            with self.assertRaises(_Stop):
                self.job.app=name
                self.job.verify_live_foreground()
        self.job.adb.assert_not_called()

    def test_each_command_needs_fresh_ownership_of_both_endpoints(self):
        job=self.job
        del job.adb
        job.server,job.emu=Mock(),Mock()
        job.server.poll.return_value=job.emu.poll.return_value=None
        job.private,job.ports=41443,(5554,5555)
        job.spawn=Mock()
        listeners={41443:{1},5554:{2},5555:{3}}
        with patch('avd._listeners',return_value=listeners) as scan, \
             patch('avd._owned_fds',side_effect=[{1},{2},{2,3}]):
            for _ in range(2):
                with self.assertRaises(_Stop) as exc:
                    job.adb(['shell','id'])
                self.assertEqual(exc.exception.code,'avd_port_busy')
            self.assertEqual(scan.call_args_list,[call((41443,5554,5555))]*2)
        job.spawn.assert_not_called()

    def test_only_explicit_manual_sdk_pull_uses_new_guard(self):
        for field in [dict(low_latency=False),dict(sdk=False),dict(control=False),
                      dict(plan=('tap',)),dict(fps=24)]:
            with self.subTest(field=field),patch('cast_session._check_kvm_active'):
                job=Mock(deadline=time.monotonic()+60)
                live=Live(job,replace(FAST,**field))
                live.guard()
                job.verify_foreground.assert_called_once_with()
                job.verify_live_foreground.assert_not_called()

    def test_checks_surround_input_and_drop_stale_frame(self):
        job=Mock(deadline=time.monotonic()+60)
        live=Live(job,FAST)
        live.publish(b'1',(80,80))
        live.request('/frame',{'after':0})
        with patch('cast_session._check_kvm_active') as kvm:
            self.assertTrue(live.act('tap',(10,20),1))
            self.assertEqual(job.method_calls,[
                call.check_time(),call.verify_live_foreground(),call.check_time(),
                call.check_time(),call.adb(['shell','input','tap','10','20']),
                call.check_time(),call.verify_live_foreground(),call.check_time()])
            self.assertEqual(kvm.call_args_list,[call(job.emu)]*2)
            live.publish(b'2',(80,80))
            self.assertFalse(live.act('tap',(10,20),1))
            self.assertEqual(job.adb.call_count,1)


class SDKInput(unittest.TestCase):
    def setUp(self):
        self.job=Mock(deadline=time.monotonic()+60,accel='kvm',ports=(5554,5555),private=40000,
                      live=replace(FAST,sdk_gesture=True))
        self.live=Live(self.job,self.job.live)
        self.live.publish(b'1',(720,1560))
        self.live.request('/frame',{'after':0})

    @patch('cast_session._check_kvm_active')
    @patch('cast_sdk.connect_info',return_value=(8554,'test-secret-within-pipe'))
    @patch('cast_sdk._owns_all',return_value=True)
    @patch('cast_sdk.subprocess.run')
    def test_helper_never_acks_or_replays_input(self,run,owned,info,kvm):
        run.return_value=Mock(returncode=0,stdout=b'ok\n')
        self.live.busy=True
        self.live.execute('tap',(23,50),1)
        self.assertTrue(self.live.busy)
        self.assertEqual(self.live.fence,2)
        self.assertEqual(self.job.verify_live_foreground.call_count,2)
        self.assertEqual(kvm.call_count,2)
        self.assertEqual(owned.call_count,2)
        self.assertEqual(json.loads(run.call_args.kwargs['input'])['points'],[23,50])
        self.assertNotIn('test-secret',str(run.call_args.args))
        self.assertFalse(self.live.act('tap',(23,50),1))
        run.assert_called_once()
        self.job.adb.assert_not_called()

    @patch('cast_session._check_kvm_active')
    @patch('cast_sdk.connect_info',return_value=(8554,'test-secret-within-pipe'))
    @patch('cast_sdk._owns_all',return_value=True)
    @patch('cast_sdk.subprocess.run')
    def test_ambiguous_transport_cannot_fall_back_to_adb(self,run,owned,info,kvm):
        run.side_effect=subprocess.TimeoutExpired('node',4)
        with self.assertRaises(_Stop):
            self.live.act('back',(),1)
        self.assertEqual(self.live.actions,0)
        run.assert_called_once()
        self.job.adb.assert_not_called()
        owned.return_value=False
        with self.assertRaises(_Stop):
            self.live.act('back',(),1)
        run.assert_called_once()


if __name__=='__main__':
    unittest.main()
