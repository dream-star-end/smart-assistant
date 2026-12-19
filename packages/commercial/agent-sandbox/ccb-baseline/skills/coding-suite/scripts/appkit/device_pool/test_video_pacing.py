"""Post-verification video pacing never authorizes an image or an action."""
import http.client
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock,patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'device_lab'))
from avd import _Stop
from cast_session import Live,Options
from cast_bridge import PrivateServer,Preview


class Delivery(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.s=Live(Mock(deadline=time.monotonic()+60),Options(self.root,60,False,(),'',True,24))

    def batch(self,n=8):
        now=time.monotonic()
        with patch('cast_session.time.monotonic',return_value=now):
            for i in range(n):
                self.s.publish(bytes([i]),(100,120))
        return now

    def test_no_burst_or_permanent_debt(self):
        import cast_session
        s=self.s
        first=self.batch(24)
        due=[cast_session.video_due(s.history,i+1) for i in range(24)]
        self.assertEqual(due[0],first)
        # Short bursts should use the available lead, large batches must
        # not front-load their delay and then send the rest all at once.
        self.assertAlmostEqual(cast_session.video_due(list(s.history)[:3],2)-first,.105)
        step=due[1]-first
        self.assertGreater(step,0)
        self.assertLess(step,1/24)
        for a,b in zip(due,due[1:]):
            self.assertAlmostEqual(b-a,step)
        for i,t in enumerate(due):
            self.assertLessEqual(t,first+min(i/24+.225,.6)+1e-6)
        self.assertEqual(cast_session.video_due(s.history,32),0)
        steady=[(i+1,first+i/24,None) for i in range(24)]
        self.assertAlmostEqual(cast_session.video_due(steady,24),steady[-1][1])
        self.assertEqual(cast_session.video_due(steady+[(25,first+5,None)],25),first+5)

    def test_original_immediate_and_video_waits_without_marking_delivered(self):
        s=self.s
        at=self.batch()
        with patch('cast_session.time.monotonic',return_value=at),patch.object(s.lock,'wait_for',wraps=s.lock.wait_for) as wait:
            self.assertEqual(s.request('/frame',dict(after=1))[1],2)
            self.assertFalse(any(0<c.kwargs['timeout']<1 for c in wait.call_args_list))
        shown=s.shown
        observed=[]
        def stop():
            with s.lock:
                observed.append(s.shown)
                s.fail(_Stop('stream_focus_lost'))
        real=s.lock.wait_for
        def intercept(check,timeout):
            if timeout<1:
                self.assertGreater(timeout,0)
                t=threading.Thread(target=stop)
                t.start()
                self.addCleanup(t.join)
            return real(check,timeout)
        with patch.object(s.lock,'wait_for',side_effect=intercept):
            self.assertEqual(s.request('/frame',dict(after=2),video=True),(410,0,{}))
        self.assertEqual(observed,[shown])
        self.assertFalse(s.shown_frames)
        self.assertFalse(s.frames)

    def test_first_and_stale_frames_do_not_wait(self):
        s=self.s
        now=self.batch()
        with patch('cast_session.time.monotonic',return_value=now),patch.object(s.lock,'wait_for',wraps=s.lock.wait_for) as wait:
            self.assertEqual(s.request('/frame',dict(after=0),video=True)[1],8)
            self.assertEqual(len(wait.call_args_list),1)
        with patch('cast_session.time.monotonic',return_value=now+1):
            self.assertEqual(s.request('/frame',dict(after=1),video=True)[1],8)
        self.assertEqual(s.request('/frame',dict(after=1,video=True))[0],409)

    def test_verified_batches_smooth_without_repeats_or_extra_reads(self):
        # Fixed 10 fps source, six frames per 600 ms positive focus pulse.
        # No timers or wall-clock assertions: preserve the exact sequence.
        s=self.s
        start=time.monotonic()
        with patch('cast_session.time.monotonic',return_value=start) as clock:
            def wait(check,timeout):
                if check():
                    return True
                self.assertLessEqual(timeout,.105)
                clock.return_value+=timeout
                return check()
            seen=[]
            with patch.object(s.lock,'wait_for',side_effect=wait):
                for b in range(4):
                    clock.return_value=start+b*.6
                    for j in range(6):
                        s.publish(bytes([6*b+j]),(100,120))
                    for j in range(6):
                        after=b*6+j
                        if not after:
                            # A real initial join starts at the freshest image.
                            self.assertEqual(s.request('/frame',dict(after=0),video=True)[1],6)
                            break
                        code,i,img=s.request('/frame',dict(after=after),video=True)
                        self.assertEqual((code,i,img),(200,after+1,bytes([after])))
                        seen.append(clock.return_value)
                        clock.return_value+=1/24
            self.assertEqual(len(seen),18)
            self.assertLess(max(b-a for a,b in zip(seen,seen[1:])),.250)

    def test_delivery_checks_expiry_after_wait(self):
        s=self.s
        now=self.batch(6)
        s.deadline=now+.05
        with patch('cast_session.time.monotonic',return_value=now) as clock:
            def wake(check,timeout):
                if check():
                    return True
                self.assertAlmostEqual(timeout,.05)
                clock.return_value=now+.06
                return False
            with patch.object(s.lock,'wait_for',side_effect=wake):
                self.assertEqual(s.request('/frame',dict(after=1),video=True),(410,0,{}))
        self.assertEqual(s.shown,0)
        self.assertFalse(s.shown_frames)

    def test_eviction_during_wait_reselects_from_current_frames(self):
        s=self.s
        now=self.batch(4)
        with patch('cast_session.time.monotonic',return_value=now) as clock:
            def wake(check,timeout):
                if check():
                    return True
                clock.return_value=now+.9
                s.publish(b'new',(100,120))
                return False
            with patch.object(s.lock,'wait_for',side_effect=wake):
                self.assertEqual(s.request('/frame',dict(after=1),video=True),(200,5,b'new'))
        self.assertEqual(s.shown_frames,{5})

    def test_only_validated_sender_can_select_video_pacing(self):
        def serve(server):
            t=threading.Thread(target=server.serve_forever,args=(.01,))
            t.start()
            self.addCleanup(server.server_close)
            self.addCleanup(t.join)
            self.addCleanup(server.shutdown)
            return server
        entry=Mock(wraps=self.s.request)
        serve(PrivateServer(self.root,entry))
        web=serve(Preview(self.root,0))
        web.rtc=Mock()
        web.rtc.source.side_effect=lambda key:key==b'sender'
        self.batch(1)
        def post(headers,data):
            c=http.client.HTTPConnection(web.host,timeout=3)
            try:
                c.request('POST','/frame',json.dumps(data),{'Origin':web.origin,'Content-Type':'application/json',**headers})
                r=c.getresponse()
                r.read()
                return r.status
            finally:
                c.close()
        view={'X-Cast-Token':web.token.decode()}
        self.assertEqual(post(view,dict(after=0,video=True)),409)
        self.assertEqual(post(view,dict(after=0)),200)
        self.assertFalse(entry.call_args.kwargs.get('video'))
        self.assertEqual(post({'X-Cast-Source':'bad'},dict(after=0)),403)
        self.assertEqual(post({'X-Cast-Source':'sender'},dict(after=0)),200)
        self.assertIs(entry.call_args.kwargs.get('video'),True)

    def test_slow_sender_cannot_back_up_an_entire_second_of_continuous_motion(self):
        s=self.s
        now=time.monotonic()
        with patch('cast_session.time.monotonic',return_value=now) as clock:
            for i in range(14):
                clock.return_value=now+i/24
                s.publish(bytes([i]),(80,96))
            # A verified original is independent of video-only catch-up.
            self.assertEqual(s.request('/frame',dict(after=1))[1],2)
            code,i,png=s.request('/frame',dict(after=1),video=True)
            self.assertEqual((code,i,png),(200,13,b'\x0c'))
            self.assertEqual(s.request('/frame',dict(after=i),video=True)[1],14)
            self.assertFalse(s.valid(12))

    def test_video_latency_limit_tracks_groups_not_individual_frames(self):
        s=self.s
        now=time.monotonic()
        with patch('cast_session.time.monotonic',return_value=now) as clock:
            for b in range(3):
                for i in range(4):
                    clock.return_value=now+.25*b+i*.002
                    s.publish(bytes([b*4+i]),(80,96))
            # Drop the superseded group only. Keep the entire next burst.
            code,i,img=s.request('/frame',dict(after=1),video=True)
            self.assertEqual((code,i,img),(200,5,b'\x04'))
            self.assertEqual(s.request('/frame',dict(after=i),video=True)[1],6)
            self.assertEqual(s.request('/frame',dict(after=0),video=True)[1],12)

    def test_control_uses_fresh_original_not_unseen_frames_from_the_old_queue(self):
        self.s=Live(Mock(deadline=time.monotonic()+60),Options(self.root,60,True,(),'',True,24))
        self.batch(8)
        self.assertEqual(self.s.request('/frame',dict(after=1))[1:],(8,bytes([7])))
        self.assertFalse(self.s.valid(2))
        self.assertTrue(self.s.valid(8))

    def test_irregular_small_focus_batches_are_not_treated_as_overload(self):
        s=self.s
        now=time.monotonic()
        with patch('cast_session.time.monotonic',return_value=now) as clock:
            for i,offset in enumerate((0,.01,.185,.19,.31)):
                clock.return_value=now+offset
                s.publish(bytes([i]),(80,96))
            self.assertEqual(s.request('/frame',dict(after=1),video=True)[1:],(2,bytes([1])))
