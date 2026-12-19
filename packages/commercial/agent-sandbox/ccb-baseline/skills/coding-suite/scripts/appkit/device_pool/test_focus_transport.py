"""Scripted SDK and focus pipes: real framing and live session, no device or process."""
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'device_lab'))
import cast_sdk
from cast_frames import encode_rgba, MARK
from cast_session import Live, Options


def picture(x):
    row=b'\x00\x00\x00\xff'*x+b'\xff\xff\xff\xff'*(80-x)
    return encode_rgba(row*80,80,80,1)


class FocusTransport(unittest.TestCase):
    def pipe(self):
        rd,wr=os.pipe()
        os.set_blocking(rd,False)
        proc=SimpleNamespace(stdout=os.fdopen(rd,'rb',0),writer=os.fdopen(wr,'wb',0),
                             stdin=Mock(),poll=Mock(return_value=None),wait=Mock())
        self.addCleanup(proc.writer.close)
        self.addCleanup(proc.stdout.close)
        proc.stdin.write.side_effect=len
        return proc

    def setUp(self):
        self.node,self.guard=self.pipe(),self.pipe()
        opt=Options(Path('.'),60,False,(),'',sdk=True,fps=24)
        self.job=SimpleNamespace(deadline=100,live=opt,api=29,accel='kvm',clean=True,
            server=object(),emu=object(),private=41321,ports=(5554,5555),env={},home=Path('.'),
            adb_bin='fixture',serial='emulator-5554',app='org.example.fixture',check_time=Mock())
        self.at=0
        self.clock=SimpleNamespace(monotonic=lambda:self.at)
        self.owns=Mock(return_value=True)
        self.terminate=Mock(return_value=True)
        self.first,self.second=picture(22),picture(47)
        self.trace=[]

    def play(self,events,code):
        # Trace BEFORE each event: timeouts can make an ACK due without
        # signalling that any bytes have actually arrived on either pipe.
        selector=Mock()
        script=iter(events)
        self.seen=[]
        teardown=[]
        def terminate(proc):
            # Termination can block for several seconds. Another thread may
            # request pixels as soon as the first child starts shutting down.
            if self.seen:
                live=self.live
                empty=not (live.frame or live.frames or live.history or live.shown_frames
                           or live.verified or live.sent or live.buffered)
                teardown.append((live.stop.is_set(),empty,
                                 live.request('/frame',{'after':0},video=True)[0]))
            return True
        self.terminate.side_effect=terminate

        def select(timeout):
            self.trace.append((self.node.stdin.write.call_count,self.guard.stdin.write.call_count,
                               self.live.seq,self.live.frame))
            if self.live.seq>len(self.seen):
                self.seen.append(self.live.request('/frame',{'after':0},video=True))
            self.at,proc,payload=next(script)
            if proc is None:
                return []
            if payload:
                proc.writer.write(payload)
            else:
                proc.writer.close()
            return [(SimpleNamespace(fileobj=proc.stdout),1)]
        selector.select.side_effect=select
        with patch('cast_sdk.time',self.clock), patch('cast_session.time',self.clock), \
             patch('cast_sdk.connect_info',return_value=(8554,'fixture')), \
             patch('cast_sdk.shutil.which',return_value='node'), \
             patch('cast_sdk._owns',return_value=True), patch('cast_sdk._owns_all',self.owns), \
             patch('cast_sdk._terminate',self.terminate), \
             patch('cast_sdk.subprocess.Popen',side_effect=[self.node,self.guard]) as spawn, \
             patch('cast_sdk.selectors.DefaultSelector') as factory:
            factory.return_value.__enter__.return_value=selector
            self.live=Live(self.job,self.job.live)
            self.live.read_frames()
            self.assertEqual(spawn.call_args.args[0][-3:],['shell','-T',cast_sdk.guarded(self.job.app,True)])
            self.assertEqual(self.live.error.code,code)
            self.assertEqual(len(self.trace),len(events))
            self.assertTrue(self.live.stop.is_set())
            self.assertFalse(self.live.frame or self.live.frames or self.live.history or
                             self.live.shown_frames or self.live.verified or self.live.sent)
            self.assertEqual(self.live.buffered,0)
            for video in (False,True):
                self.assertEqual(self.live.request('/frame',{'after':0},video=video),(410,0,{}))
            self.assertEqual(self.terminate.call_args_list,[call(self.guard),call(self.node)])
            if self.seen:
                self.assertEqual(teardown,[(True,True,410)]*2)

    def test_approval_precedes_subscription_and_one_ack_per_batch(self):
        self.play([
            (.005,self.guard,b'Y'),
            (.010,self.node,self.first+MARK),
            (.090,None,None),
            (.100,self.guard,b'Y'),
            (.120,self.node,self.second+MARK),
            (.180,None,None),
            (.190,self.guard,b'Y'),
            (.200,self.guard,b''),  # loss, even with a previously usable frame
        ],'stream_focus_lost')
        self.assertEqual(self.trace,[
            (0,0,0,b''),(1,0,0,b''),(1,0,0,b''),(1,1,0,b''),(1,1,1,self.first),
            (1,1,1,self.first),(1,2,1,self.first),(1,2,2,self.second)])
        self.assertEqual(self.seen,[(200,1,self.first),(200,2,self.second)])
        self.assertEqual(json.loads(self.node.stdin.write.call_args.args[0]),
                         dict(port=8554,token='fixture',fps=24))
        self.assertEqual(self.guard.stdin.write.call_args_list,[call(b'\n'),call(b'\n')])
        self.assertEqual(self.owns.call_args_list,[
            call((self.job.emu,(5554,5555,8554)),(self.job.server,(41321,)))]*3)

    def test_no_subscription_if_first_answer_is_doubled(self):
        self.play([(.001,self.guard,b'YY')],'stream_focus_lost')
        self.node.stdin.write.assert_not_called()
        self.guard.stdin.write.assert_not_called()

    def test_owner_loss_at_first_answer(self):
        self.owns.return_value=False
        self.play([(.001,self.guard,b'Y')],'sdk_owner')
        self.node.stdin.write.assert_not_called()

    def test_unsolicited_second_pulse_does_not_authorize_a_frame(self):
        self.play([(.001,self.guard,b'Y'),(.01,self.node,self.first+MARK),
                   (.015,self.guard,b'Y')],'stream_focus_lost')
        self.guard.stdin.write.assert_not_called()
        self.assertEqual(self.live.seq,0)

    def test_loss_after_a_good_batch_rejects_queued_and_inflight_pixels(self):
        self.play([(.005,self.guard,b'Y'),(.010,self.node,self.first+MARK),(.09,None,None),
                   (.11,self.guard,b'Y'),(.18,None,None),
                   (.19,self.node,self.second+MARK),(.20,self.guard,b'N')],'stream_focus_lost')
        self.assertEqual(self.trace[-1],(1,2,1,self.first))
        self.assertEqual(self.live.seq,1)

    def test_owner_loss_before_release(self):
        self.owns.side_effect=[True,True,False]
        self.play([(.005,self.guard,b'Y'),(.010,self.node,self.first+MARK),(.09,None,None),
                   (.10,self.guard,b'Y'),(.18,None,None),(.19,self.node,self.second+MARK),
                   (.20,self.guard,b'Y')],'sdk_owner')
        self.assertEqual(self.live.seq,1)

    def test_stale_ack_cannot_let_an_expired_batch_through(self):
        self.play([(.005,self.guard,b'Y'),(.010,self.node,self.first+MARK),(.090,None,None),
                   (1.150,self.guard,b'Y'),(1.155,self.guard,b'')],'stream_focus_lost')
        self.assertEqual(self.live.seq,0)

    def test_stats_are_rolling_aggregates_of_approved_frames_only(self):
        job=self.job
        job.deadline=200
        with patch('cast_session.time.monotonic',return_value=10) as clock:
            session=Live(job,job.live)
            def stats():
                return session.request('/status',{})[2]['timing']
            blank={'verificationMs':None,'toSenderMs':None}
            self.assertEqual(stats(),blank)
            session.publish(b'data',(80,120),arrived=9.92)
            self.assertEqual(stats(),dict(blank,verificationMs=80))
            session.request('/frame',{'after':0})
            self.assertIsNone(stats()['toSenderMs'])
            clock.return_value=10.04
            session.request('/frame',{'after':0},video=True)
            self.assertEqual(stats(),dict(blank,verificationMs=80,toSenderMs=120))
            clock.return_value=13.1
            self.assertEqual(stats(),blank)
            session.publish(b'test',(80,120),arrived=13.03)
            session.discard()
            self.assertEqual(stats(),blank)

    def test_pre_action_batches_cannot_clear_an_input_fence(self):
        job=self.job
        job.deadline=200
        with patch('cast_session.time.monotonic',return_value=10) as clock:
            session=Live(job,job.live)
            session.busy=True
            with patch.object(session,'act',return_value=True):
                session.execute('back',(),1)
            clock.return_value=10.3
            for _ in range(4):
                session.publish(b'old',(80,120),arrived=9.95)
            self.assertFalse(session.history)
            self.assertTrue(session.busy)
            for _ in range(2):
                session.publish(b'fresh',(80,120),arrived=10.25)
            self.assertEqual(session.request('/frame',dict(after=0))[2],b'fresh')
            self.assertFalse(session.busy)

    def test_high_rate_statistics_cover_the_full_three_second_window(self):
        with patch('cast_session.time',self.clock):
            live=Live(self.job,self.job.live)
            for n in range(72):
                self.at=10+n/24
                # Eight higher waits must not disappear just because
                # frame history is capped independently of time samples.
                arrived=self.at-(.25 if n<8 else .07)
                live.publish(self.first,(80,80),arrived=arrived)
                live.request('/frame',{'after':0},video=True)
            stats=live.request('/status',{})[2]['timing']
            self.assertEqual(stats,{'verificationMs':90,'toSenderMs':90})
