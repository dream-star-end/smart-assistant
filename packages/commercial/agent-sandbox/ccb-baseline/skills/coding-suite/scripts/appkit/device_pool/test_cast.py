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

    def test_manual_text_longpress_and_keys_on_live_session(self):
        s=self.s
        s.job.app='org.example.demo'
        s.publish(png(),(82,90))
        s.request('/frame',{'after':0})
        # Reject invalid payloads for longpress, text, key.
        for bad in (
            dict(op='longpress',frame=1,x=82,y=10),
            dict(op='longpress',frame=1,x=10,y=20,extra=1),
            dict(op='text',frame=1,text=''),
            dict(op='text',frame=1,text='a'*501),
            dict(op='text',frame=1,text='bad\x00x'),
            dict(op='text',frame=1,text='bad\rx'),
            dict(op='text',frame=1,text=123),
            dict(op='key',frame=1,key='power'),
            dict(op='key',frame=1,key='enter',extra=1),
        ):
            self.assertEqual(s.request('/action',bad)[0],409,bad)
        # Read-only session rejects all new manual ops.
        ro=Live(self.s.job,Options(self.folder,60,False,(),''))
        ro.publish(png(),(82,90))
        ro.request('/frame',{'after':0})
        for op_req in (dict(op='longpress',frame=1,x=10,y=20),
                       dict(op='text',frame=1,text='hi'),
                       dict(op='key',frame=1,key='enter')):
            self.assertEqual(ro.request('/action',op_req)[0],409)
        # Blinking cursor / new frame blocks positional tap, but allows text/key within 6s.
        s.publish(b'cursor-blink',(82,90))
        self.assertEqual(s.request('/action',dict(op='tap',frame=1,x=10,y=20))[0],409)
        self.assertEqual(s.request('/action',dict(op='longpress',frame=1,x=10,y=20))[0],409)
        self.assertEqual(s.request('/action',dict(op='text',frame=1,text='hello; rm -rf /\nline2'))[0],200)
        with patch.object(s,'guard'):
            s.execute(*s.pending)
        self.assertEqual(s.code,'ok')
        cmds=[c.args[0] for c in s.job.adb.call_args_list]
        self.assertEqual(cmds,[
            ['shell','input','text',"'hello;%srm%s-rf%s/'"],
            ['shell','input','keyevent','KEYCODE_ENTER'],
            ['shell','input','text','line2'],
        ])
        # Deliver post-action frames to clear fence/busy.
        s.publish(png(),(82,90))
        s.publish(png(),(82,90))
        seq=s.request('/frame',dict(after=1))[1]
        self.assertFalse(s.busy)
        # Longpress on latest frame succeeds.
        s.job.adb.reset_mock()
        self.assertEqual(s.request('/action',dict(op='longpress',frame=seq,x=12,y=34))[0],200)
        with patch.object(s,'guard'):
            s.execute(*s.pending)
        self.assertEqual(s.code,'ok')
        s.job.adb.assert_called_once_with(['shell','input','swipe','12','34','12','34','650'])
        # Non-ASCII text uses ADB_INPUT_B64 broadcast and skips fallback when result=-1.
        s.publish(png(),(82,90))
        s.publish(png(),(82,90))
        seq=s.request('/frame',dict(after=seq))[1]
        s.job.adb.reset_mock()
        s.job.adb.return_value='Broadcast completed: result=-1\n'
        self.assertEqual(s.request('/action',dict(op='text',frame=seq,text='你好'))[0],200)
        with patch.object(s,'guard'):
            s.execute(*s.pending)
        self.assertEqual(s.job.adb.call_args.args[0][:6],['shell','am','broadcast','-a','ADB_INPUT_B64','--es'])
        # Keys: enter, backspace, home, relaunch (with relaunch grace cleared after restore).
        for key_name,responses,expected_cmd in [
            ('enter',[''],['shell','input','keyevent','KEYCODE_ENTER']),
            ('backspace',[''],['shell','input','keyevent','KEYCODE_DEL']),
            ('home',['','org.example.demo/.Main','Status: ok\n'],['shell','input','keyevent','KEYCODE_HOME']),
            ('relaunch',['','org.example.demo/.Main','Status: ok\n'],['shell','am','force-stop','--user','0','org.example.demo']),
        ]:
            s.publish(png(),(82,90))
            s.publish(png(),(82,90))
            seq=s.request('/frame',dict(after=seq))[1]
            s.publish(b'animated-next',(82,90))  # Non-positional key survives blinking cursor.
            s.job.adb.reset_mock()
            s.job.adb.side_effect=responses
            self.assertEqual(s.request('/action',dict(op='key',frame=seq,key=key_name))[0],200)
            with patch.object(s,'guard'), patch.object(s,'_wait_foreground') as wait_fg:
                s.execute(*s.pending)
            self.assertEqual(s.code,'ok')
            sent=[c.args[0] for c in s.job.adb.call_args_list]
            self.assertIn(expected_cmd,sent)
            if key_name in ('home','relaunch'):
                wait_fg.assert_called_once()
                self.assertFalse(s.job.relaunching)
                self.assertGreater(s.job.relaunch_grace_until,0.0)
        # Expired frame (>6s) still rejected for text/key.
        s.publish(png(),(82,90))
        s.publish(png(),(82,90))
        seq=s.request('/frame',dict(after=seq))[1]
        with patch('cast_session.time.monotonic',return_value=time.monotonic()+7):
            self.assertEqual(s.request('/action',dict(op='text',frame=seq,text='late'))[0],409)
            self.assertEqual(s.request('/action',dict(op='key',frame=seq,key='enter'))[0],409)

    def test_sdk_gesture_routes_new_ops_through_adb_not_manual_gesture(self):
        job=Mock(deadline=time.monotonic()+300,app='org.example.demo',accel='kvm')
        opt=Options(self.folder,60,True,(),'',sdk=True,low_latency=True,sdk_gesture=True)
        s=Live(job,opt)
        s.publish(png(),(720,1560))
        s.request('/frame',{'after':0})
        with patch.object(s,'guard'), patch('cast_sdk.manual_gesture',side_effect=AssertionError('should not use manual_gesture')):
            self.assertTrue(s.act('longpress',(100,200),1))
            self.assertTrue(s.act('text',('hello',),1))
            self.assertTrue(s.act('key',('enter',),1))
        cmds=[c.args[0] for c in job.adb.call_args_list]
        self.assertEqual(cmds,[
            ['shell','input','swipe','100','200','100','200','650'],
            ['shell','input','text','hello'],
            ['shell','input','keyevent','KEYCODE_ENTER'],
        ])

    def test_sdk_pump_survives_relaunch_grace_without_leaking_frames(self):
        import cast_sdk
        from cast_frames import MARK, encode_rgba
        def pipe():
            rd,wr=os.pipe()
            os.set_blocking(rd,False)
            proc=SimpleNamespace(stdout=os.fdopen(rd,'rb',0),writer=os.fdopen(wr,'wb',0),
                                 stdin=Mock(),poll=Mock(return_value=None),wait=Mock())
            self.addCleanup(proc.writer.close)
            self.addCleanup(proc.stdout.close)
            proc.stdin.write.side_effect=len
            return proc
        def pic(v):
            row=(bytes([v,0,0,255])*40+bytes([255,255,255,255])*40)
            return encode_rgba(row*80,80,80,1)
        node,guard1,guard2=pipe(),pipe(),pipe()
        opt=Options(self.folder,60,True,(),'',sdk=True,low_latency=True)
        job=SimpleNamespace(deadline=100,live=opt,api=29,accel='kvm',clean=True,
            server=object(),emu=object(),private=41321,ports=(5554,5555),env={},home=Path('.'),
            adb_bin='fixture',serial='emulator-5554',app='org.example.fixture',check_time=Mock(),
            relaunching=False,relaunch_grace_until=0.0)
        at=[0.0]
        clock=SimpleNamespace(monotonic=lambda:at[0])
        f1,leaked,f2=pic(10),pic(90),pic(200)
        selector=Mock()
        live=Live(job,opt)
        events=iter([
            (.005,guard1,b'Y',None),
            (.010,node,f1+MARK,None),
            (.090,None,None,None),
            (.100,guard1,b'Y',lambda:(setattr(job,'relaunching',True),setattr(job,'relaunch_grace_until',10.0))),
            (.150,guard1,b'',None),
            (.200,node,leaked+MARK,None),
            (.250,None,None,lambda:setattr(job,'relaunching',False)),
            (.350,None,None,None),
            (.360,guard2,b'Y',None),
            (.370,node,f2+MARK,None),
            (.460,None,None,None),
            (.470,guard2,b'Y',None),
            (.480,None,None,lambda:live.stop.set()),
        ])
        def select(timeout):
            t,proc,payload,hook=next(events)
            at[0]=t
            if hook is not None:
                hook()
            if proc is None:
                return []
            if payload:
                proc.writer.write(payload)
            else:
                proc.writer.close()
            return [(SimpleNamespace(fileobj=proc.stdout),1)]
        selector.select.side_effect=select
        with patch('cast_sdk.time',clock), patch('cast_session.time',clock), \
             patch('cast_sdk.connect_info',return_value=(8554,'fixture')), \
             patch('cast_sdk.shutil.which',return_value='node'), \
             patch('cast_sdk._owns',return_value=True), patch('cast_sdk._owns_all',return_value=True), \
             patch('cast_sdk._terminate',return_value=True), \
             patch('cast_sdk.subprocess.Popen',side_effect=[node,guard1,guard2]) as popen, \
             patch('cast_sdk.selectors.DefaultSelector') as factory:
            factory.return_value.__enter__.return_value=selector
            live.read_frames()
        self.assertIsNone(live.error)
        self.assertEqual(popen.call_count,3)
        self.assertEqual(live.seq,2)
        self.assertEqual(live.frame,f2)
        # Config must only be sent once to node.stdin (never re-sent after guard respawn).
        config_writes=[c for c in node.stdin.write.call_args_list if c.args[0].startswith(b'{')]
        self.assertEqual(len(config_writes),1)

