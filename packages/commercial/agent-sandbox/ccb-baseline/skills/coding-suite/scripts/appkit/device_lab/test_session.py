"""Protocol + session tests, on loopback with a synthetic adapter. No device access."""
import hashlib
import http.client
import json
from pathlib import Path
import struct
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock
import zlib

from server import LabServer
from session import Session, Rejected, png_size, snapshot
from runner import _spawn as execute


def sample_png(w=4,h=6):
    def chunk(key,data):
        return struct.pack('>I',len(data))+key+data+struct.pack('>I',zlib.crc32(key+data))
    raw = (b'\0'+b'\x38\x53\x33'*w)*h
    return (b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))
            +chunk(b'IDAT', zlib.compress(raw))+chunk(b'IEND', b''))


class TestSession(unittest.TestCase):
    def setUp(self):
        self.options = SimpleNamespace(app='com.example.local',device='private-serial',target='android',duration=300)
        self.device = Mock()
        self.device.frame.return_value = sample_png()
        self.device.foreground.return_value = True
        self.lab = Session(self.device, lambda:True, self.options)
        self.call = self.lab.call

    def arm(self):
        self.call('control',{'enabled':True})
        self.lab.last_capture = 0
        return self.call('frame',{})[1]

    def test_no_action_default_or_arbitrary_command(self):
        _, token = self.call('frame',{})
        with self.assertRaises(Rejected):
            self.call('input', dict(kind='back',frame=token))
        self.device.back.assert_not_called()
        for op in ['shell','execute','cmd','pair','uninstall']:
            with self.assertRaises(Rejected):
                self.call(op,{})

    def test_armed_one_shot(self):
        event = dict(kind='tap',x=1,y=5,frame=self.arm())
        self.call('input',event)
        with self.assertRaises(Rejected):
            self.call('input',event)
        self.device.tap.assert_called_once_with(1,5)

    def test_outside_screen_untyped_or_extra_fields(self):
        for payload in [dict(x=0,y=6), dict(x=True,y=1), dict(x=4,y=2), dict(x=3,y=2,cmd='shell')]:
            with self.assertRaises(Rejected):
                self.call('input',dict(kind='tap',frame=self.arm(),**payload))
        self.device.tap.assert_not_called()

    def test_focus_lost_around_screenshot(self):
        self.device.foreground.side_effect = [True,False]
        with self.assertRaises(Rejected):
            self.call('frame',{})
        self.assertIsNone(self.lab.frame)
        self.device.foreground.side_effect = [False]
        with self.assertRaises(Rejected):
            self.call('frame',{})
        self.device.frame.assert_called_once()

    def test_changed_focus_after_capture(self):
        token=self.arm()
        self.device.foreground.return_value=False
        with self.assertRaises(Rejected):
            self.call('input',dict(kind='back',frame=token))
        self.assertFalse(self.lab.control)
        self.device.back.assert_not_called()

    def test_stale_frame_and_ended_session(self):
        token = self.arm()
        self.lab.frame = (*self.lab.frame[:3], 0)
        with self.assertRaises(Rejected):
            self.call('input', dict(kind='back',frame=token))
        self.call('stop',{})
        with self.assertRaises(Rejected):
            self.call('launch',{})
        self.device.launch.assert_not_called()

    def test_no_screen_or_log_leak(self):
        self.device.diagnostics.return_value = {'crash':1, 'data':'private data'}
        with self.assertRaises(Rejected):
            self.call('diagnostics',{})
        self.device.diagnostics.side_effect = RuntimeError('private log')
        with self.assertRaises(Rejected) as failure:
            self.call('diagnostics',{})
        self.assertNotIn('private',str(failure.exception))
        self.assertNotIn('private-serial',json.dumps(self.call('status',{})))

    def test_install_immutable_and_no_repeat_on_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            apk = Path(tmp).resolve()/'input.apk'
            apk.write_bytes(b'file')
            dest = apk.parent/'snapshot.apk'
            sha = hashlib.sha256(b'file').hexdigest()
            self.lab.artifact = snapshot(apk,sha,dest)
            apk.write_bytes(b'changed')
            self.assertEqual(dest.read_bytes(), b'file')
            with self.assertRaises(Rejected):
                self.call('install',{'digest':'wrong'})
            self.device.install.assert_not_called()
            self.device.install.side_effect = RuntimeError('uncertain')
            for _ in range(2):
                with self.assertRaises(Rejected):
                    self.call('install',{'digest':sha})
            self.device.install.assert_called_once_with(dest)

    def test_size_timeout_crc(self):
        self.assertEqual(png_size(sample_png()),(4,6))
        with self.assertRaises(Rejected):
            png_size(sample_png()[:-1]+b'x')
        self.assertEqual(execute(sys.executable,['-c','print(1)']).strip(),b'1')
        with self.assertRaises(RuntimeError):
            execute(sys.executable,['-c','print(1)'],limit=1)
        with self.assertRaises(RuntimeError):
            execute(sys.executable,['-c','import time;time.sleep(1)'],timeout=.05)

    def test_real_http_boundary(self):
        with LabServer(self.lab) as srv:
            thread = threading.Thread(target=srv.run)
            thread.start()
            try:
                def call(path, method='POST', **headers):
                    conn=http.client.HTTPConnection(srv.host,timeout=2)
                    args={'Origin':srv.origin,'Authorization':'Bearer '+srv.token,'Content-Type':'application/json'}
                    args.update(headers)
                    conn.request(method,path,b'{}',args)
                    res=conn.getresponse()
                    data=res.read()
                    conn.close()
                    return res, data
                for headers in [{'Host':'outside.invalid'}, {'Origin':'null'}, {'Authorization':'Bearer fake'},
                                {'Sec-Fetch-Site':'cross-site'}]:
                    self.assertEqual(call('/api/launch', **headers)[0].status,403)
                self.assertEqual(call('/api/launch','GET')[0].status,404)
                self.assertEqual(call('/api/../launch')[0].status,400)
                self.device.launch.assert_not_called()
                self.assertEqual(call('/','GET')[0].status,200)
                res, data = call('/api/frame')
                self.assertEqual((res.status,data),(200,sample_png()))
                self.assertEqual(res.headers['Cache-Control'],'no-store')
                self.assertEqual(len(res.headers['X-Frame']),32)
                self.assertNotIn('Access-Control-Allow-Origin',res.headers)
                self.assertEqual(call('/api/stop')[0].status,200)
            finally:
                self.lab.stopped=True
                thread.join(3)
                self.assertFalse(thread.is_alive())
