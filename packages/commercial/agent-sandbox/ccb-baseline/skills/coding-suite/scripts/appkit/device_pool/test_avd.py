"""Synthetic SDK boundary; never start a server, emulator or hardware device."""
import os
from pathlib import Path
import tempfile
from unittest import TestCase, skipUnless
from unittest.mock import Mock, patch

import avd

APP='org.example.pool'
NAME='Fake29'
PORT=5572


@skipUnless(avd.sys.platform=='linux','AVD worker requires an isolated Linux node')
class AvdTest(TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base=base=Path(tmp.name).resolve()
        sdk=base/'sdk'
        self.work=base/'work'
        self.work.mkdir()
        self.apk=base/'test.apk'
        self.apk.write_bytes(b'fixture')
        for file in ('emulator/emulator','platform-tools/adb','system-images/android-29/default/x86/system.img'):
            p=sdk/file
            p.parent.mkdir(parents=True,exist_ok=True)
            p.touch(mode=0o700)
        self.template=base/'avds'/(NAME+'.avd')
        self.template.mkdir(parents=True)
        (self.template/'config.ini').write_text('image.sysdir.1=system-images/android-29/default/x86/\n'
                                              'disk.dataPartition.path=/secret\n')
        (self.template/'userdata.img').write_bytes(b'private')
        self.start(patch.dict(os.environ,{'ANDROID_I_WANT_MY_TCG':'yes','ANDROID_HOME':str(sdk),'ANDROID_AVD_HOME':str(base/'avds'),
                                          'ADB_SERVER_SOCKET':'bad','SECRET_TOKEN':'private'}))
        self.slot=dict(kind='android-avd',avd=NAME,port=PORT,accel='off')
        self.event=Mock()
        self.event.is_set.return_value=False
        self.start(patch.object(avd,'_unused_port',return_value=44009))
        self.listeners=self.start(patch.object(avd,'_listeners',return_value={}))
        self.owns=self.start(patch.object(avd,'_owns',return_value=True))
        self.stop=self.start(patch.object(avd,'_terminate',return_value=True))
        self.spawn=self.start(patch.object(avd.subprocess,'Popen',side_effect=self.popen))
        self.adb=self.start(patch.object(avd._Job,'adb',side_effect=self.reply))
        self.server,self.emu=Mock(),Mock()
        self.commands=[]
        self.overrides={}

    def start(self,context):
        value=context.start()
        self.addCleanup(context.stop)
        return value

    def popen(self,args,**kwargs):
        env=kwargs['env']
        self.assertNotIn('ADB_SERVER_SOCKET',env)
        self.assertNotIn('SECRET_TOKEN',env)
        self.assertNotIn('shell',kwargs)
        self.assertEqual(env['ANDROID_ADB_SERVER_PORT'],'44009')
        self.assertTrue(kwargs['start_new_session'])
        if args[0].name=='adb':
            self.assertEqual(args[1:3],['-P','44009'])
            return self.server
        self.assertIn('-no-snapshot',args)
        self.assertIn('-read-only',args)
        self.assertNotIn('-wipe-data',args)
        self.assertIn('5572,5573',args)
        config=Path(env['ANDROID_AVD_HOME'])/(NAME+'.avd')
        self.assertTrue(config.is_relative_to(self.work))
        self.assertNotIn('secret',(config/'config.ini').read_text())
        self.assertFalse((config/'userdata.img').exists())
        return self.emu

    def reply(self,args,**kwargs):
        self.commands.append(args)
        key=' '.join(args)
        if key in self.overrides:
            return self.overrides[key]
        if key=='get-state': return 'device'
        if key=='shell getprop sys.boot_completed': return '1'
        if key=='shell getprop ro.kernel.qemu': return '1'
        if key=='shell getprop ro.build.version.sdk': return '29'
        if key=='shell getprop ro.product.cpu.abi': return 'x86'
        if key=='emu avd name': return NAME+'\nOK'
        if key=='shell am get-current-user': return '0'
        if key=='shell cmd package list packages -u': return 'package:android'
        if args[0]=='install':
            self.assertEqual(args,['install','--streaming','-R','--user','0',str(self.apk)])
            return 'Success'
        if key.startswith('shell cmd package resolve-activity '): return APP+'/.Home'
        if key.startswith('shell am start '): return 'Status: ok'
        if key=='shell dumpsys window': return 'mCurrentFocus=Window{abc u0 '+APP+'/.Home}'
        if key=='shell pidof '+APP: return '512'
        self.fail(key)

    def run_worker(self):
        report,clean=avd.run_avd(self.slot,self.apk,APP,60,self.event,self.work)
        self.assertNotIn(APP,str(report))
        self.assertNotIn(NAME,str(report))
        self.assertNotIn('private',str(report))
        self.assertFalse(any(self.work.iterdir()))
        return report['state'],report['code'],clean

    def test_boot_and_teardown(self):
        self.assertEqual(self.run_worker(),('passed','ok',True))
        self.assertEqual([c.args[0] for c in self.stop.call_args_list],[self.emu,self.server])
        self.assertEqual(sum(c[0]=='install' for c in self.commands),1)
        self.assertEqual((self.template/'userdata.img').read_bytes(),b'private')

    def test_tcg_requires_opt_in(self):
        del os.environ['ANDROID_I_WANT_MY_TCG']
        self.assertEqual(self.run_worker(),('blocked','avd_tcg_opt_in',True))
        self.spawn.assert_not_called()

    def test_busy_no_attach(self):
        self.listeners.return_value={PORT:{'socket:[1]'}}
        self.assertEqual(self.run_worker()[:2],('blocked','avd_port_busy'))
        self.spawn.assert_not_called()
        self.adb.assert_not_called()

    def test_reserved_template_and_invalid_port(self):
        self.slot.update(port=5555)
        self.assertEqual(self.run_worker()[0],'blocked')
        self.slot.update(port=PORT,avd='../other')
        self.assertEqual(self.run_worker()[0],'blocked')
        self.spawn.assert_not_called()

    def test_wrong_identity_no_install(self):
        self.overrides['emu avd name']='foreign\nOK'
        self.assertEqual(self.run_worker(),('blocked','avd_identity',True))
        self.assertFalse(any(c[0]=='install' for c in self.commands))
        self.assertEqual(self.stop.call_count,2)

    def test_wrong_image_rejected(self):
        self.overrides['shell getprop ro.product.cpu.abi']='arm64-v8a'
        self.assertEqual(self.run_worker(),('blocked','avd_image_mismatch',True))
        self.assertFalse(any(c[0]=='install' for c in self.commands))

    def test_no_overwrite(self):
        self.overrides['shell cmd package list packages -u']='package:android\npackage:'+APP
        self.assertEqual(self.run_worker(),('blocked','avd_dirty',True))
        self.assertFalse(any(c[0]=='install' for c in self.commands))

    def test_wrong_focus_is_not_success(self):
        self.overrides['shell dumpsys window']='mCurrentFocus=Window{abc u0 org.example.other/.Home}'
        self.assertEqual(self.run_worker(),('failed','foreground_unconfirmed',True))

    def test_cancel_during_boot(self):
        self.owns.side_effect=[True,False]
        self.event.wait.side_effect=lambda _:setattr(self.event.is_set,'return_value',True)
        self.assertEqual(self.run_worker(),('blocked','cancelled',True))
        self.assertEqual(self.stop.call_count,2)
        self.adb.assert_not_called()

    def test_daemon_ownership_failure(self):
        self.owns.side_effect=avd._Stop('avd_port_busy')
        self.assertEqual(self.run_worker()[0],'blocked')
        self.stop.assert_called_once_with(self.server)
        self.adb.assert_not_called()

    def test_unconfirmed_cleanup(self):
        self.stop.side_effect=[False,True]
        self.assertEqual(self.run_worker(),('blocked','cleanup_unconfirmed',False))
        self.assertEqual(self.stop.call_count,2)

    def test_boot_deadline(self):
        with patch.object(avd.time,'monotonic',side_effect=[0,1,2,3,4,5,1000]):
            self.assertEqual(self.run_worker(),('blocked','timeout',True))
        self.assertEqual(self.stop.call_count,2)


class EndpointTest(TestCase):
    def test_loopback_listeners_only(self):
        header='slot local remote st ignored\n'
        tcp='1: 0100007F:15B2 00000000:0000 0A 0:0 0:0 0 1000 0 1901\n'
        with patch.object(Path,'read_text',return_value=header+tcp), patch.object(Path,'exists',return_value=False):
            self.assertEqual(avd._listeners([5554]),{5554:{'socket:[1901]'}})
        with patch.object(Path,'read_text',return_value=header+tcp.replace('0100007F','00000000')):
            with self.assertRaises(avd._Stop):
                avd._listeners([5554])

    def test_wrong_owner_not_allowed(self):
        process=Mock(pid=123456)
        process.poll.return_value=None
        with patch.object(avd,'_listeners',return_value={PORT:{'socket:[1]'}}), \
             patch.object(Path,'iterdir',return_value=[Path('/fixture')]), \
             patch.object(os,'readlink',return_value='socket:[2]'):
            with self.assertRaises(avd._Stop):
                avd._owns(process,[PORT])
