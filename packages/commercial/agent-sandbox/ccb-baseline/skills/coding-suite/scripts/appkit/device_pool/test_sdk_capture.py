"""High-rate SDK sessions take visual evidence before the stream, never from video."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch,Mock

sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'device_lab'))
from avd import _Stop
import cast_sdk


class NativePNG(unittest.TestCase):
    def setUp(self):
        self.job=SimpleNamespace(live=SimpleNamespace(sdk=True,fps=24),accel='kvm',
            capture=Path('unused.png'),server=object(),private=5193,emu=object(),
            ports=(5554,5555),check_time=Mock(),home='.',env={})
        self.stack=[]
        for attr,value in [('connect_info',(8080,'token-never-in-argv')),('_owns',True),
                           ('shutil.which','/usr/bin/node'),('subprocess.run',SimpleNamespace(returncode=0,stdout=b'losslessCLV1'))]:
            mock=patch('cast_sdk.'+attr,return_value=value)
            self.addCleanup(mock.stop)
            self.stack.append(mock.start())

    def test_only_approved_foreground_png_may_be_saved(self):
        from first_frame import capture
        from test_avd import AvdTest
        from tempfile import TemporaryDirectory
        before=('512','focused','drawn')
        job=self.job
        job.deadline=float('inf')
        job.api=29
        job.cancel=Mock()
        job.adb=Mock(side_effect=AssertionError('unexpected guest screencap'))
        job.verify_foreground=Mock(return_value=before)
        png=AvdTest.screen(True)
        with TemporaryDirectory() as tmp:
            job.capture=Path(tmp)/'frame.png'
            with patch('cast_sdk.capture_png',side_effect=[AvdTest.screen(),AvdTest.screen(),png]):
                capture(job,before)
            self.assertEqual(job.first_frame['blanks'],2)
            self.assertEqual(job.capture.read_bytes(),png)
            job.capture=Path(tmp)/'other.png'
            job.verify_foreground.return_value=('513','focused','drawn')
            with patch('cast_sdk.capture_png',return_value=png), self.assertRaises(_Stop) as denied:
                capture(job,before)
            self.assertEqual(denied.exception.code,'foreground_unconfirmed')
            self.assertFalse(job.capture.exists())
            job.adb.assert_not_called()

    def test_no_sdk_without_explicit_permissions(self):
        for field,level in [('live',None),('accel','off'),('capture',None),
                            ('live',SimpleNamespace(sdk=False,fps=24)),('live',SimpleNamespace(sdk=True,fps=0)),
                            ('live',SimpleNamespace(sdk=True,fps=25)),('live',SimpleNamespace(sdk=1,fps=24))]:
            with patch.object(self.job,field,level), self.assertRaises(_Stop):
                cast_sdk.capture_png(self.job,2)
        self.stack[-1].assert_not_called()

    def test_frame_only_private_pipe_and_ownership_after_read(self):
        self.assertEqual(cast_sdk.capture_png(self.job,2),b'lossless')
        cmd=self.stack[-1].call_args
        self.assertNotIn('token-never-in-argv',str(cmd.args))
        self.assertTrue(cmd.kwargs['input'].endswith(b'\nframe\n'))
        self.stack[1].side_effect=[True,True,True,True,True,False]
        with self.assertRaises(_Stop):
            cast_sdk.capture_png(self.job,2)

    def test_reject_queue_truncation_and_timeout(self):
        import subprocess
        for out in (b'',b'short',b'CLV1',b'badCLV1x',b'x'*(4*1024**2+1)+b'CLV1'):
            self.stack[-1].return_value=SimpleNamespace(returncode=0,stdout=out)
            with self.assertRaises(_Stop):
                cast_sdk.capture_png(self.job,5)
        self.stack[-1].side_effect=subprocess.TimeoutExpired('node',1)
        with self.assertRaises(_Stop):
            cast_sdk.capture_png(self.job,5)


@unittest.skipUnless(sys.platform=='linux','private Linux AVD worker')
class Guard(unittest.TestCase):
    def test_clocked_focus_one_probe_per_empty_line(self):
        import subprocess
        def output(window,acks):
            # Fixed dumpsys fixture; no device, Android runtime or input event.
            cmd='dumpsys() { echo "' + window + '"; }; '+cast_sdk.guarded('com.example',True)
            proc=subprocess.run(['/bin/sh','-c',cmd],input=acks,stdout=subprocess.PIPE,timeout=2)
            return proc.stdout
        row="name='Window{123 u0 com.example/.Home}', displayId=0, owner hasFocus=true,"
        self.assertEqual(output(row,b''),b'Y')
        self.assertEqual(output(row,b'\n\n'),b'YYY')
        self.assertEqual(output(row,b'foo\n\n'),b'Y')
        for old,new in [('u0','u1'),('example/','examplex/'),('com.','comX'),
                        ('displayId=0','displayId=1'),('true','false')]:
            self.assertEqual(output(row.replace(old,new),b'\n'),b'')
        with self.assertRaises(_Stop):
            cast_sdk.guarded('com.example;bad',True)

    def test_clocked_probe_rejects_ambiguous_failed_or_broken_snapshot(self):
        import subprocess
        cmd='dumpsys() { echo "$ROW"; return "$RC"; }; '+cast_sdk.guarded('com.example',True)
        valid="0: name='Window{ab42 u0 com.example/.Home$Nested}', displayId=0, paused=false, hasFocus=true,"
        other=valid.replace("com.example", "com.other")
        def sample(row,rc=0):
            return subprocess.run(['/bin/sh','-c',cmd],env=dict(ROW=row,RC=str(rc)),
                                  input=b'',stdout=subprocess.PIPE,timeout=3).stdout
        self.assertEqual(sample(valid),b'Y')
        self.assertEqual(sample(valid,1),b'')
        self.assertEqual(sample(valid+'\n'+other),b'')
        self.assertEqual(sample(valid+'\n'+valid),b'')
        self.assertEqual(sample(other.replace('true','false')+'\n'+valid),b'Y')
        self.assertEqual(sample(valid.replace(' u0 ',' u1 ')),b'')
        self.assertEqual(sample(valid.replace("Window{ab42","Window{abx")),b'')
        self.assertEqual(sample(valid.replace('/.Home','/../ bad')),b'')
        self.assertEqual(sample(valid.replace('hasFocus=', 'nothasFocus=')),b'')
        self.assertEqual(sample("other\n"+valid.replace('hasFocus=', '\nhasFocus=')),b'')
        self.assertNotIn('grep',cmd)

    def test_shared_listener_scan_keeps_emulator_and_server_ownership_separate(self):
        import avd
        emu=Mock()
        adb=Mock()
        emu.poll.return_value=adb.poll.return_value=None
        seen={5554:{'A'},5555:{'B'},8999:{'C'},5193:{'D'}}
        owners={emu:{'A','B','C'},adb:{'D'}}
        def check():
            return avd._owns_all((emu,(5554,5555,8999)),(adb,(5193,)))
        with (patch.object(avd,'_listeners',return_value=seen) as scan,
              patch.object(avd,'_owned_fds',side_effect=owners.get)):
            self.assertTrue(check())
            scan.assert_called_once_with((5554,5555,8999,5193))
            with patch.dict(seen,{5193:{'A'}}),self.assertRaises(_Stop):
                check()
            with patch.dict(seen,{8999:{'C','D'}}),self.assertRaises(_Stop):
                check()
            del seen[5555]
            self.assertFalse(check())
            adb.poll.return_value=1
            with self.assertRaises(_Stop):
                check()
