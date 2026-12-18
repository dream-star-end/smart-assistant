"""Real loopback + Unix transport, synthetic pixels, no connected device needed."""
import http.client
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import zlib

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'device_lab'))
from avd import _Stop
from cast_bridge import PrivateServer, Preview, endpoint
from cast_frames import Decoder,RawFrames,command
from session import png_size
from cast_session import Live,Options,configure


def png():
    def chunk(tag,b):
        return struct.pack('>I',len(b))+tag+b+struct.pack('>I',zlib.crc32(tag+b))
    return (b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',82,90,8,2,0,0,0))+
            chunk(b'IDAT',zlib.compress((b'\0'+b'CLV1\x33\x01'*41)*90))+chunk(b'IEND',b''))


class Frames(unittest.TestCase):
    def test_queue_requires_two_focus_samples_and_evicts_stale_frames(self):
        from cast_sdk import Buffer
        q=Buffer(4)
        q.add((b'old',0),0)
        self.assertEqual(q.confirm(.1),[])
        for i in range(6):
            q.add((bytes([i]),i),.2+i*.1)
        self.assertEqual([n for _,n in q.confirm(.9)],[2,3,4,5])
        self.assertEqual(q.bytes,0)
        q.add((b'lost',0),1)
        self.assertFalse(q.confirm(3))

    def test_fragmentation_and_focus_trailer(self):
        data=png()
        d=Decoder()
        for block in (data[:12],data[12:]+b'CLV'):
            self.assertEqual(list(d.feed(block)),[])
        self.assertEqual(list(d.feed(b'1'+data+b'CLV1')),[(data,(82,90))]*2)
        for bad in [data+b'FAIL',data[:42]+b'x'+data[43:]+b'CLV1',data[:8]+b'\xff'*8]:
            with self.assertRaises(_Stop):
                list(Decoder().feed(bad))

    def test_raw_pixels_need_guard_and_bounded_dimensions(self):
        raw=struct.pack('<IIII',80,90,2,0)+bytes([10,20,30,0])*80*90
        d=RawFrames()
        self.assertEqual(list(d.feed(raw[:500])),[])
        self.assertEqual(list(d.feed(raw[500:]+b'CLV')),[])
        (frame,size),=d.feed(b'1')
        self.assertEqual(png_size(frame),size)
        self.assertEqual(size,(80,90))
        for bad in [raw+b'FAKE',struct.pack('<IIII',0,65535,1,0),struct.pack('<IIII',90,90,12,0)]:
            with self.assertRaises(_Stop):
                list(RawFrames().feed(bad))

    def test_no_guest_code_injection(self):
        for name in ('org.app;reboot','x','a.b\n','a.b$'):
            with self.assertRaises(_Stop):
                command(name)


@unittest.skipUnless(sys.platform=='linux','Linux AVD only')
class Bridge(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder=Path(tmp.name).resolve()
        job=Mock(deadline=time.monotonic()+300)
        self.s=Live(job,Options(self.folder,60,True,(),''))

    def serve(self,server):
        t=threading.Thread(target=server.serve_forever,args=(.02,))
        t.start()
        def close():
            server.shutdown()
            t.join()
            server.server_close()
        self.addCleanup(close)
        return server

    def test_private_directory_and_rebind(self):
        self.folder.chmod(0o750)
        with self.assertRaises(ValueError):
            endpoint(self.folder)
        self.folder.chmod(0o700)
        with PrivateServer(self.folder,self.s.request):
            self.assertTrue(Path(endpoint(self.folder)).is_socket())
            with self.assertRaises(OSError):
                PrivateServer(self.folder,self.s.request)
            self.assertTrue(Path(endpoint(self.folder)).is_socket())
        self.assertFalse(Path(endpoint(self.folder)).exists())

    def test_real_private_viewer(self):
        sock=self.serve(PrivateServer(self.folder,self.s.request))
        web=self.serve(Preview(self.folder,0))
        def call(route,data=None,**kwargs):
            headers={'Origin':web.origin,'Content-Type':'application/json',
                     'X-Cast-Token':web.token.decode(),**kwargs}
            c=http.client.HTTPConnection(web.host,timeout=5)
            try:
                c.request('GET' if data is None else 'POST',route,
                          None if data is None else json.dumps(data),headers)
                res=c.getresponse()
                return res.status,res.read(),res.headers
            finally:
                c.close()
        self.assertEqual(call('/')[0],404)
        self.assertIn(web.token,call(web.route)[1])
        for change in ({'Host':'foreign'},{'Origin':'https://other.example'},{'X-Cast-Token':'bad'}):
            self.assertEqual(call('/status',{},**change)[0],403)
        self.s.publish(png(),(82,90))
        code,data,h=call('/frame',{'after':0})
        self.assertEqual((code,data,h['X-Frame']),(200,png(),'1'))
        self.assertEqual(h['Cache-Control'],'no-store')
        self.assertEqual(call('/action',dict(frame=1,op='back'))[0],200)
        self.assertEqual(call('/action',dict(frame=1,op='back'))[0],409)
        sock.session='replacement'
        self.assertEqual(call('/action',dict(op='stop'))[0],410)
        self.assertFalse(self.s.stop.is_set())

    def test_sdk_discovery_only_our_private_emulator(self):
        import cast_sdk
        folder=self.folder/'avd'/'running'
        folder.mkdir(parents=True)
        job=Mock(env={'XDG_RUNTIME_DIR':str(self.folder)})
        job.emu.pid=123
        job.sdk_port=8554
        other=folder/'pid_999_info.ini'
        other.write_text('grpc.port=8554\ngrpc.token='+'x'*24)
        with self.assertRaises(_Stop):
            cast_sdk.connect_info(job)
        ours=folder/'pid_123_info.ini'
        ours.symlink_to(other)
        with self.assertRaises(_Stop):
            cast_sdk.connect_info(job)
        ours.unlink()
        ours.write_text(other.read_text())
        with patch('cast_sdk._owns',return_value=False):
            with self.assertRaises(_Stop):
                cast_sdk.connect_info(job)
        with patch('cast_sdk._owns',return_value=True):
            self.assertEqual(cast_sdk.connect_info(job),(8554,'x'*24))
            ours.rename(folder/'pid_123.ini')
            self.assertEqual(cast_sdk.connect_info(job),(8554,'x'*24))
            job.sdk_port=8550
            with self.assertRaises(_Stop):
                cast_sdk.connect_info(job)
        with self.assertRaises(_Stop):
            cast_sdk.guarded('name.pkg;reboot')

    def test_motion_frames_not_seen_cannot_control_and_outdated_taps_are_blocked(self):
        s=Live(self.s.job,Options(self.folder,60,True,(),'',True,12))
        for i in range(10):
            s.publish(bytes([i]),(82,90))
        self.assertEqual(s.request('/frame',dict(after=0))[1],10)
        self.assertFalse(s.valid(9))
        s.publish(b'x',(82,90))
        self.assertFalse(s.valid(10))
        for _ in range(30):
            s.publish(b'x',(82,90))
        self.assertLessEqual(len(s.frames),12)
        s.fail(_Stop('stream_focus_lost'))
        self.assertFalse(s.frames)
        self.assertEqual(s.request('/frame',dict(after=0))[0],410)

    def test_source_window_is_aggregate_only_and_expires(self):
        s=self.s
        def stats():
            return s.request('/status',{})[2]['source']
        now=time.monotonic()
        with patch('cast_session.time.monotonic',return_value=now):
            for frame in [b'a',b'a',b'b',b'a']:
                s.publish(frame,(82,90))
            self.assertEqual(stats(),dict(frames=4,distinct=2))
        with patch('cast_session.time.monotonic',return_value=now+2.01):
            self.assertEqual(stats(),dict(frames=0,distinct=0))
            s.publish(b'a',(82,90))
            s.discard()
            self.assertEqual(stats(),dict(frames=0,distinct=0))

    def test_input_requires_fresh_shown_frame(self):
        s=self.s
        s.publish(png(),(82,90))
        def action(**values):
            return s.request('/action',{'op':'tap','frame':1,'x':10,'y':20,**values})[0]
        self.assertEqual(action(),409)
        s.request('/frame',{'after':0})
        for bad in (dict(x=True),dict(y=90),dict(op='text'),dict(extra=1),dict(frame=True)):
            self.assertEqual(action(**bad),409)
        with patch('cast_session.time.monotonic',return_value=time.monotonic()+7):
            self.assertEqual(action(),409)
        s.publish(b'other',(82,90))
        self.assertEqual(action(),409)
        self.assertEqual(action(frame=2),409)
        s.request('/frame',{'after':1})
        self.assertEqual(action(frame=2),200)
        self.assertEqual(action(frame=2),409)
        self.assertEqual(s.request('/action',{'op':'stop'})[0],200)
        with self.assertRaises(_Stop):
            s.act('tap',(12,33))
        s.job.adb.assert_not_called()

    def test_manual_input_requires_fresh_post_action_frame(self):
        s=self.s
        s.publish(png(),(82,90))
        s.request('/frame',{'after':0})
        self.assertEqual(s.request('/action',dict(op='back',frame=1))[0],200)
        with patch.object(s,'guard'):
            s.execute(*s.pending)
        self.assertTrue(s.busy)
        s.publish(png(),(82,90))
        self.assertEqual(s.request('/action',dict(op='back',frame=1))[0],409)
        s.publish(png(),(82,90))
        self.assertTrue(s.busy)
        self.assertEqual(s.request('/frame',dict(after=1))[1],3)
        self.assertFalse(s.busy)
        self.assertEqual(s.request('/action',dict(op='back',frame=1))[0],409)
        self.assertEqual(s.request('/action',dict(op='back',frame=3))[0],200)

    def test_readonly_and_plan_are_not_manual_authorization(self):
        for plan in ((),('fixture',)):
            s=Live(self.s.job,Options(self.folder,60,False,plan,''))
            s.publish(png(),(82,90))
            s.request('/frame',{'after':0})
            self.assertEqual(s.request('/action',dict(frame=1,op='back'))[0],409)
            run=dict(frame=1,op='run')
            self.assertEqual(s.request('/action',run)[0],200 if plan else 409)
            self.assertEqual(s.request('/action',run)[0],409)

    def test_refuse_non_kvm_mixed_slots_and_changed_plan(self):
        opt=SimpleNamespace(live_dir=self.folder,parallel=1,require_kvm=True,allow_install=True,
                            isolated=True,digest='a'*64,apk='file.apk')
        slot=dict(kind='android-avd',accel='kvm')
        self.assertFalse(configure(opt,[slot]).control)
        for slots in ([slot,slot],[dict(slot,accel='auto')],[dict(kind='web')]):
            with self.assertRaises(ValueError):
                configure(opt,slots)
        opt.plan=Path(__file__).resolve()
        opt.plan_digest='b'*64
        with self.assertRaises(ValueError):
            configure(opt,[slot])
        opt.live_dir=None
        with self.assertRaises(ValueError):
            configure(opt,[slot])
