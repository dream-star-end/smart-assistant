"""No phones or LAN access. Exercise the wizard against its real authenticated server."""
from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from unittest.mock import Mock, patch
import unittest

from desktop import Desktop
import link
from server import LabServer
from session import Rejected
import wireless


APP = 'org.clarvy.inspection'
ADDRESS = '192.168.8.21:42015'


def request(target='android', mode='wifi', device=ADDRESS):
    return dict(target=target,mode=mode,app=APP,device=device,ability='EntryAbility',isolated=True)


class TestDesktop(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = patch.object(Path, 'home',return_value=Path(tmp.name))
        home.start()
        self.addCleanup(home.stop)

    def test_windows_lock_is_exclusive_and_releases(self):
        import ctypes
        api = Mock()
        api.CreateMutexW.return_value = 44
        with patch.object(ctypes,'WinDLL',return_value=api,create=True), \
             patch.object(ctypes,'set_last_error',create=True), \
             patch.object(ctypes,'get_last_error',side_effect=[0,183],create=True):
            with link.windows_lock('target'):
                with self.assertRaises(Rejected):
                    with link.windows_lock('target'):
                        self.fail('second lock')
        self.assertEqual(api.CloseHandle.call_count,2)

    def test_real_local_lease(self):
        with link.lease('android','sample'):
            with self.assertRaises(Rejected):
                with link.lease('android','sample'):
                    self.fail('duplicate lease')
        with link.lease('android','sample'):
            pass

    def test_only_requested_device_and_no_extra_arguments(self):
        with Desktop() as desktop, patch.object(link,'tools') as tools:
            for change in [{'device':'8.8.8.8:5037'},{'mode':'usb'}, {'target':'ios'}, {'isolated':1},
                           {'app':'bad;id'}, {'ability':'x\\y'}, {'artifact':'bad.apk'},
                           {'device':'192.168.1.1'}, {'device':'hostname:9000'}]:
                with self.assertRaises(Rejected):
                    desktop.call('open',{**request(),**change})
            tools.assert_not_called()

    def test_stop_then_cleanup_even_on_exception(self):
        driver = Mock()
        driver.devices.return_value = {ADDRESS:'ready'}
        cleanup = []
        @contextmanager
        def transport(*args):
            try:
                yield ADDRESS
            finally:
                cleanup.append(True)
        with patch.object(link,'tools',return_value=(driver,Mock(),Mock())), \
             patch.object(wireless,'connection',side_effect=transport):
            with self.assertRaises(ValueError):
                with Desktop() as desktop:
                    desktop.call('open',request())
                    self.assertEqual(desktop.call('status',{})['mode'],'wifi')
                    for cmd in ('devices','open','pair'):
                        with self.assertRaises(Rejected):
                            desktop.call(cmd,{})
                    raise ValueError
        self.assertEqual(cleanup,[True])

    def test_no_pair_retry_or_sensitive_error(self):
        run = Mock(side_effect=RuntimeError('private data'))
        with patch.object(link,'tools',return_value=(Mock(),Mock(),run)), Desktop() as desktop:
            for i in range(4):
                req = {'address':ADDRESS,'code':'654321'}
                with self.assertRaises(Rejected) as caught:
                    desktop.call('pair',req)
                self.assertNotIn('private data',str(caught.exception))
                self.assertNotIn('654321',str(caught.exception))
            self.assertEqual(run.call_count,3)
            self.assertNotIn('654321',str(run.call_args.args))

    def test_wizard_http(self):
        driver, adapter, run = Mock(), Mock(), Mock()
        driver.devices.return_value = {'USB001':'ready',ADDRESS:'ready'}
        with patch.object(link,'tools',return_value=(driver,adapter,run)), Desktop() as desktop, LabServer(desktop) as srv:
            thread = threading.Thread(target=srv.run)
            thread.start()
            try:
                def query(op,body=None,origin=srv.origin):
                    conn = http.client.HTTPConnection(srv.host,timeout=2)
                    if body is None:
                        conn.request('GET','/'+op)
                    else:
                        headers = {'Origin':origin,'Authorization':'Bearer '+srv.token,'Content-Type':'application/json'}
                        conn.request('POST','/api/'+op,json.dumps(body),headers)
                    response = conn.getresponse()
                    data = response.read()
                    conn.close()
                    return response.status,data
                for name in ('connect.html','connect.css','connect.js'):
                    self.assertEqual(query(name)[0],200)
                driver.devices.assert_not_called()
                self.assertEqual(query('pair',{'address':ADDRESS,'code':'123456'},'null')[0],403)
                self.assertEqual(query('open',request(),'https://remote.invalid')[0],403)
                run.assert_not_called()
                self.assertEqual(query('frame',{})[0],409)
                rows=json.loads(query('devices',{'target':'android'})[1])['devices']
                self.assertEqual(rows,[{'id':'USB001','state':'ready'}])
                self.assertEqual(query('open',request(mode='usb',device='USB001'))[0],200)
                state=json.loads(query('status',{})[1])
                self.assertFalse(state['control'])
                self.assertEqual(state['mode'],'usb')
                self.assertNotIn('USB001',str(state))
                self.assertEqual(query('stop',{})[0],200)
            finally:
                desktop.stopped=True
                thread.join(3)
                self.assertFalse(thread.is_alive())

    def test_isolated_entry_without_pythonpath_or_argv_pairing_code(self):
        entry=Path(__file__).resolve().parent/'__main__.py'
        args=[sys.executable,'-I','-B',str(entry)]
        p=subprocess.run([*args,'--help'],capture_output=True,timeout=10)
        self.assertEqual(p.returncode,0)
        self.assertIn(b'desktop',p.stdout)
        p=subprocess.run([*args,'pair','--target','android','--address',ADDRESS],
                         capture_output=True,stdin=subprocess.DEVNULL,timeout=10)
        self.assertNotEqual(p.returncode,0)
