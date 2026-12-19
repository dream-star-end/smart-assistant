"""Synthetic SDK boundary; never start a server, emulator or hardware device."""
import os
from pathlib import Path
import tempfile
import struct
import sys
import zlib
from unittest import TestCase, skipUnless
from unittest.mock import Mock, patch

import avd
sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'device_lab'))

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
        self.emu.poll.return_value=None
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
        if key=='exec-out screencap' and kwargs.get('optional'): return b''
        if key=='shell pidof '+APP: return '512'
        self.fail(key)

    def run_worker(self):
        report,clean=avd.run_avd(self.slot,self.apk,APP,60,self.event,self.work)
        self.assertNotIn(APP,str(report))
        self.assertNotIn(NAME,str(report))
        self.assertNotIn('private',str(report))
        self.assertFalse(any(self.work.iterdir()))
        return report['state'],report['code'],clean

    def test_waits_for_stable_window_before_single_launch(self):
        samples=iter(['mCurrentFocus=null', 'mCurrentFocus=Window{ffc u0 org.boot/.Splash}',
                      'mCurrentFocus=Window{aac u0 org.home/.Launcher}',
                      'mCurrentFocus=Window{aac u0 org.home/.Launcher}'])
        def reply(args,**kw):
            if args==['shell','dumpsys','window'] and not any(c[:3]==['shell','am','start'] for c in self.commands):
                self.commands.append(args)
                return next(samples)
            return self.reply(args,**kw)
        self.adb.side_effect=reply
        self.assertEqual(self.run_worker(),('passed','ok',True))
        self.assertEqual(sum(c[:3]==['shell','am','start'] for c in self.commands),1)
        self.assertEqual(sum(c==['shell','dumpsys','window'] for c in self.commands),5)

    def test_cold_launcher_never_ready_no_start(self):
        self.overrides['shell dumpsys window']='mCurrentFocus=null'
        self.assertEqual(self.run_worker(),('blocked','avd_window_not_ready',True))
        self.assertFalse(any(c[:3]==['shell','am','start'] for c in self.commands))

    def test_cancel_before_launch_never_dispatches(self):
        self.event.wait.side_effect=lambda *_: setattr(self.event.is_set,'return_value',True)
        self.assertEqual(self.run_worker(),('blocked','cancelled',True))
        self.assertFalse(any(c[:3]==['shell','am','start'] for c in self.commands))

    def test_timeout_does_not_replay_or_enter_stream(self):
        def reply(args,**kw):
            if args[:3]==['shell','am','start']:
                self.commands.append(args)
                return 'Status: timeout'
            return self.reply(args,**kw)
        self.adb.side_effect=reply
        self.assertEqual(self.run_worker(),('failed','launch_timeout',True))
        self.assertEqual(sum(c[:3]==['shell','am','start'] for c in self.commands),1)
        self.assertFalse(any(c[:2]==['shell','pidof'] for c in self.commands))

    def inject_timeout(self, activity, pids=('512','512'), output='Status: timeout'):
        pids=iter(pids)
        def reply(args,**kw):
            if args[:3]==['shell','am','start']:
                self.commands.append(args)
                return output
            if args==['shell','dumpsys','activity','activities']:
                self.commands.append(args)
                return activity
            if args==['shell','pidof',APP]:
                self.commands.append(args)
                return next(pids,'512')
            if args==['shell','dumpsys','window'] and not any(c[:3]==['shell','am','start'] for c in self.commands):
                self.commands.append(args)
                return 'mCurrentFocus=Window{aac u0 org.home/.Launcher}'
            return self.reply(args,**kw)
        self.adb.side_effect=reply

    def test_late_launch_needs_two_stable_observations(self):
        self.inject_timeout('mResumedActivity: ActivityRecord{abc u0 '+APP+'/'+APP+'.Home t23}',('50','51','51'))
        report,clean=avd.run_avd(self.slot,self.apk,APP,60,self.event,self.work)
        self.assertTrue(clean)
        self.assertTrue(report['lateLaunchVerified'])
        from pool import checked
        self.assertIs(checked(report)['lateLaunchVerified'],True)
        self.assertEqual(report['state'],'passed')
        self.assertEqual(self.commands.count(['shell','dumpsys','activity','activities']),3)
        self.assertEqual(sum(c[:3]==['shell','am','start'] for c in self.commands),1)
        self.assertNotIn(APP,str(report))

    def test_wrong_resumed_activity_and_focus_refused(self):
        self.inject_timeout('mResumedActivity: ActivityRecord{abc u0 '+APP+'/.Other t3}')
        self.assertEqual(self.run_worker(),('failed','launch_timeout',True))
        self.commands.clear()
        self.inject_timeout('mResumedActivity: ActivityRecord{abc u0 '+APP+'/.Home t3}')
        self.overrides['shell dumpsys window']='mCurrentFocus=Window{aac u0 org.foreign/.Window}'
        self.assertEqual(self.run_worker(),('failed','launch_timeout',True))

    def test_errors_never_use_late_confirmation(self):
        for output in ('Status: timeout\nError: broken','Status: timeout\nStatus: ok','', 'Status: ok\nError: denied'):
            self.commands.clear()
            self.inject_timeout('',output=output)
            self.assertEqual(self.run_worker(),('failed','launch_unconfirmed',True))
            self.assertFalse(any(c[:3]==['shell','dumpsys','activity'] for c in self.commands))

    def test_boot_and_teardown(self):
        self.assertEqual(self.run_worker(),('passed','ok',True))
        self.assertEqual([c.args[0] for c in self.stop.call_args_list],[self.emu,self.server])
        self.assertEqual(sum(c[0]=='install' for c in self.commands),1)
        self.assertEqual((self.template/'userdata.img').read_bytes(),b'private')

    def test_kvm_unavailable_no_server(self):
        self.slot['accel']='kvm'
        with patch.object(os,'open',side_effect=self.deny_kvm(os.open)):
            self.assertEqual(self.run_worker(),('blocked','kvm_unavailable',True))
        self.spawn.assert_not_called()

    @staticmethod
    def deny_kvm(original):
        def checked(path,*args,**kwargs):
            if str(path)=='/dev/kvm':
                raise PermissionError()
            return original(path,*args,**kwargs)
        return checked

    def test_strict_kvm_mode_runs_without_tcg(self):
        self.slot['accel']='kvm'
        with patch.object(avd,'_check_kvm_api'), patch.object(avd,'_owned_fds',
                return_value={'anon_inode:kvm-vm','anon_inode:kvm-vcpu:0'}) as owned:
            report,clean=avd.run_avd(self.slot,self.apk,APP,60,self.event,self.work)
        self.assertEqual((report['state'],clean),('passed',True))
        self.assertEqual([c['id'] for c in report['checks']],['preflight','kvm_api','adb_server',
                         'avd_boot','kvm_active','install','launch','foreground','cleanup'])
        owned.assert_called_with(self.emu)
        spawn=self.spawn.call_args_list[1]
        args=spawn.args[0]
        self.assertEqual(args[args.index('-accel')+1],'on')
        self.assertNotIn('ANDROID_I_WANT_MY_TCG',spawn.kwargs['env'])

    def test_boot_alone_does_not_prove_acceleration(self):
        self.slot['accel']='kvm'
        for fds in ({'/dev/kvm'}, {'anon_inode:kvm-vm'}, {'anon_inode:kvm-vcpu:0'},
                    {'anon_inode:kvm-vm','/tmp/kvm-vcpu:0'}):
            with patch.object(avd,'_check_kvm_api'),patch.object(avd,'_owned_fds',return_value=fds):
                self.assertEqual(self.run_worker(),('blocked','kvm_unconfirmed',True))
        self.assertFalse(any(c[0]=='install' for c in self.commands))
        self.assertEqual(self.stop.call_count,8)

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

    @staticmethod
    def screen(content=False):
        def chunk(tag,data):
            return struct.pack('>I',len(data))+tag+data+struct.pack('>I',zlib.crc32(tag+data))
        row=b'\xff\xfe\xfd\xff'*100
        bar=row[:164]+b'\x00\x00\x00\xff'*16+row[228:]
        image=b''.join(b'\x00'+(bar if (y<10 or y>90 or content and 40<y<50) else row)
                       for y in range(100))
        return (b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',100,100,8,6,0,0,0))
                +chunk(b'IDAT',zlib.compress(image))+chunk(b'IEND',b''))

    def delayed_capture(self, hook):
        self.adb.side_effect=hook
        target=self.base/'screen.png'
        report,clean=avd.run_avd(self.slot,self.apk,APP,60,self.event,self.work,target)
        self.assertTrue(clean)
        return report,target

    def test_blank_then_raw_recovery_is_lossless_and_audited(self):
        plain=b'\xff\xfe\xfd\xff'*100
        row=plain[:164]+b'\0\0\0\xff'*16+plain[228:]
        raw=struct.pack('<4I',100,100,1,0)+b''.join(row if 40<y<50 else plain for y in range(100))
        def reply(args,**kw):
            if args==['exec-out','screencap','-p']:return self.screen()
            if args==['exec-out','screencap']:return raw
            return self.reply(args,**kw)
        report,target=self.delayed_capture(reply)
        self.assertEqual(report['state'],'passed')
        self.assertTrue(avd._has_content(target.read_bytes()))
        self.assertEqual(report['firstFrame']['source'],'raw')
        self.assertGreaterEqual(report['firstFrame']['blanks'],1)
        self.assertNotIn(APP,str(report))
        self.assertEqual(sum(c[:3]==['shell','am','start'] for c in self.commands),1)

    def test_pid_change_during_capture_rejects_valid_image(self):
        changed=False
        def reply(args,**kw):
            nonlocal changed
            if args[0]=='exec-out':
                changed=True
                return self.screen(True)
            if changed and args[:2]==['shell','pidof']:return '777'
            return self.reply(args,**kw)
        report,target=self.delayed_capture(reply)
        self.assertEqual(report['code'],'foreground_unconfirmed')
        self.assertFalse(target.exists())

    def test_off_display_never_captured(self):
        def reply(args,**kw):
            if args==['shell','dumpsys','window'] and any(c[:3]==['shell','am','start'] for c in self.commands):
                return 'mCurrentFocus=Window{abc u0 '+APP+'/.Home}\nmScreenOnFully=false\nmAwake=false'
            if args[0]=='exec-out':return self.screen(True)
            return self.reply(args,**kw)
        report,target=self.delayed_capture(reply)
        self.assertEqual(report['code'],'avd_display_not_ready')
        self.assertFalse(target.exists())
        self.assertEqual(report['firstFrame']['attempts'],0)

    def test_rejects_undrawn_and_then_accepts_drawn_same_window(self):
        states=iter(('DRAW_PENDING','HAS_DRAWN','HAS_DRAWN'))
        def reply(args,**kw):
            if args==['shell','dumpsys','window'] and any(c[:3]==['shell','am','start'] for c in self.commands):
                focus='Window{abc u0 '+APP+'/.Home}'
                return ('mCurrentFocus='+focus+'\n  Window #2 '+focus+':\n    mDrawState='
                        +next(states,'HAS_DRAWN')+'\n  Window #3 Window{ef u0 Other}:\n    mDrawState=NO_SURFACE')
            if args[0]=='exec-out':return self.screen(True)
            return self.reply(args,**kw)
        report,target=self.delayed_capture(reply)
        self.assertEqual(report['state'],'passed')
        self.assertEqual(report['firstFrame']['waits'],1)
        self.assertEqual(target.read_bytes(),self.screen(True))

    def test_cancelled_after_frame_drops_bytes(self):
        def reply(args,**kw):
            if args[0]=='exec-out':
                self.event.is_set.return_value=True
                return self.screen(True)
            return self.reply(args,**kw)
        report,target=self.delayed_capture(reply)
        self.assertEqual(report['code'],'cancelled')
        self.assertFalse(target.exists())

    def test_raw_length_and_dimensions_are_fail_closed(self):
        for width,count in [(101,10100),(100,9999),(100,10001)]:
            with self.subTest(width=width,count=count):
                def reply(args,**kw):
                    if args==['exec-out','screencap','-p']:return self.screen()
                    if args==['exec-out','screencap']:return struct.pack('<4I',width,100,1,0)+bytes(count*4)
                    return self.reply(args,**kw)
                report,target=self.delayed_capture(reply)
                self.assertEqual(report['code'],'avd_capture_format')
                self.assertFalse(target.exists())

    def test_wrong_surface_during_capture_rejects_even_same_pid(self):
        changed=False
        def reply(args,**kw):
            nonlocal changed
            if args[0]=='exec-out':
                changed=True
                return self.screen(True)
            if changed and args==['shell','dumpsys','window']:
                return 'mCurrentFocus=Window{ddd u0 '+APP+'/.Home}'
            return self.reply(args,**kw)
        report,target=self.delayed_capture(reply)
        self.assertEqual(report['code'],'foreground_unconfirmed')
        self.assertFalse(target.exists())

    def test_old_api_and_large_resolutions_skip_raw(self):
        from first_frame import capture
        for api,big in [(28,False),(29,True)]:
            job=Mock()
            job.deadline=float('inf')
            job.api=api
            before=('512','focused','drawn')
            job.verify_foreground.return_value=before
            job.adb.return_value=self.screen()
            if big:
                import cast_frames
                job.adb.return_value=cast_frames.encode_rgba(bytes(4*1200*1000),1200,1000,2)
            with self.assertRaises(avd._Stop) as ctx:
                capture(job,before)
            self.assertEqual(ctx.exception.code,'avd_capture_blank')
            self.assertEqual(job.adb.call_count,6)
            self.assertTrue(all(c.args[0][-1]=='-p' for c in job.adb.call_args_list))
            self.assertEqual(job.first_frame['blanks'],6)

    def test_capture_waits_for_nonblank_content(self):
        frames=iter((self.screen(),self.screen(True)))
        self.adb.side_effect=lambda args,**kw: next(frames) if args[0]=='exec-out' else self.reply(args,**kw)
        target=self.base/'screen.png'
        report,clean=avd.run_avd(self.slot,self.apk,APP,60,self.event,self.work,target)
        self.assertEqual((report['state'],clean),('passed',True))
        self.assertEqual(target.read_bytes(),self.screen(True))

    def test_blank_or_damaged_frame_is_never_published(self):
        target=self.base/'screen.png'
        for data,code in [(self.screen(),'avd_capture_blank'),(b'broken','avd_capture_format')]:
            self.overrides['exec-out screencap -p']=data
            report,clean=avd.run_avd(self.slot,self.apk,APP,60,self.event,self.work,target)
            self.assertEqual((report['state'],report['code'],clean),('blocked',code,True))
            self.assertFalse(target.exists())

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

    def test_cleanup_problem_preserves_first_error(self):
        self.overrides['emu avd name']='foreign\nOK'
        self.stop.side_effect=[False,True]
        self.assertEqual(self.run_worker(),('blocked','avd_identity',False))

    def test_cleanup_diagnostic_is_separate_and_allowlisted(self):
        from pool import checked
        self.overrides['emu avd name']='foreign\nOK'
        self.stop.side_effect=[False,True]
        report,clean=avd.run_avd(self.slot,self.apk,APP,60,self.event,self.work)
        self.assertFalse(clean)
        self.assertEqual(report['code'],'avd_identity')
        self.assertEqual(report['checks'][-1],dict(id='cleanup',passed=False))
        self.assertEqual(checked(report)['cleanupIssue'],'avd_exit')
        self.assertNotIn('cleanupIssue',checked(dict(report,cleanupIssue='/unknown/name')))
        self.assertNotIn('cleanupIssue',checked(dict(report,checks=report['checks'][:-1])))
        self.assertNotIn('cleanupIssue',checked(dict(report,state='failed')))

    def test_boot_deadline(self):
        with patch.object(avd.time,'monotonic',side_effect=[0,1,2,3,4,5,1000]):
            self.assertEqual(self.run_worker(),('blocked','timeout',True))
        self.assertEqual(self.stop.call_count,2)


class EndpointTest(TestCase):
    @skipUnless(avd.sys.platform=='linux','Linux process groups')
    def test_cleanup_observes_group_without_signalling_reaped_leader(self):
        proc=Mock(pid=294)
        proc.poll.return_value=0
        with patch.object(os,'killpg',side_effect=[None,ProcessLookupError()]) as probe:
            self.assertTrue(avd._terminate(proc))
            self.assertEqual([c.args for c in probe.call_args_list],[(294,0),(294,0)])
        with patch.object(os,'killpg'), patch.object(avd.time,'sleep'):
            self.assertFalse(avd._terminate(proc))

    def test_exit_race_requires_wait_and_independent_group_probe(self):
        proc=Mock(pid=294)
        proc.poll.return_value=None
        for error in (None,ProcessLookupError()):
            with patch.object(os,'getpgid',side_effect=error,return_value=294), \
                 patch.object(os,'killpg',side_effect=([ProcessLookupError()]*2)):
                proc.wait.reset_mock()
                self.assertTrue(avd._terminate(proc))
                proc.wait.assert_called_once()
        with patch.object(os,'getpgid',side_effect=ProcessLookupError()), \
             patch.object(os,'killpg',side_effect=PermissionError()):
            self.assertFalse(avd._terminate(proc))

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
