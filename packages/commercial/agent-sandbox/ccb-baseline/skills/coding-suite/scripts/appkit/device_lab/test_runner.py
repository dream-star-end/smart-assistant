"""Runner contracts: no handset, network, installed SDK or credentials required."""
from pathlib import Path
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

import runner


class TestRunner(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()/'本机 测试 & (Tools)'
        self.root.mkdir()
        clean = {k:' ' for k in ('ANDROID_HOME','ANDROID_SDK_ROOT','HDC_HOME','JAVA_HOME','PATH')}
        context = patch.dict(os.environ, clean)
        context.start()
        self.addCleanup(context.stop)

    def file(self, name):
        p = self.root/name
        p.parent.mkdir(parents=True,exist_ok=True)
        p.touch()
        p.chmod(0o700)
        return p

    def test_bounded_process(self):
        def run(code,**kw):
            return runner._spawn(sys.executable,['-I','-c',code],**kw)
        self.assertEqual(run("import sys; sys.stdout.buffer.write(b'\\x00x\\xff')"),b'\x00x\xff')
        with self.assertRaisesRegex(RuntimeError,'过大'):
            run("import sys;sys.stdout.buffer.write(b'x'*1000000)",limit=512)
        with self.assertRaisesRegex(RuntimeError,'超时'):
            run("import time;time.sleep(3)",timeout=.15)
        with self.assertRaisesRegex(RuntimeError,'工具返回错误'):
            run("import sys;sys.exit(4)")

    def test_stdin_only_and_no_environment_injection(self):
        code = ("import os,sys;assert not set(os.environ).intersection("
                "['ADB_SERVER_SOCKET','JAVA_TOOL_OPTIONS','CLASSPATH','HDC_SERVER']);"
                "assert os.environ['ADB_MDNS_AUTO_CONNECT']=='0';"
                "sys.stdout.buffer.write(sys.stdin.buffer.read()[::-1])")
        with patch.dict(os.environ,{'ADB_SERVER_SOCKET':'other','JAVA_TOOL_OPTIONS':'no',
                                    'CLASSPATH':'other','HDC_SERVER':'other'}):
            value = runner._spawn(sys.executable,['-I','-c',code],input_bytes=b'123456\n')
        self.assertEqual(value,b'\n654321')

    def test_reject_unknown_arbitrary_paths_and_current_directory(self):
        original = Path.cwd()
        bad = self.file('adb.exe' if runner.WINDOWS else 'adb')
        try:
            os.chdir(self.root)
            os.environ['PATH'] = os.pathsep.join(['.',str(self.root),'../relative',''])
            with self.assertRaises(RuntimeError):
                runner.executable('adb')
            with self.assertRaises(RuntimeError):
                runner.execute(bad,[])
        finally:
            os.chdir(original)
        for name in ('powershell','python','adb.exe','cmd','../adb','java'):
            with self.assertRaises(RuntimeError):
                runner.executable(name)
        with self.assertRaises(RuntimeError):
            runner.execute(sys.executable,[])

    def test_mock_windows_paths_and_jar(self):
        with patch.object(runner,'WINDOWS',True), patch.object(runner,'_spawn',return_value=b'ok') as spawn:
            os.environ['ANDROID_HOME']=str(self.root/'SDK')
            os.environ['JAVA_HOME']=str(self.root/'JDK')
            os.environ['PATH']=str(self.root/'cmd')
            jar=self.file('SDK/build-tools/37.0.0/lib/apksigner.jar')
            self.file('SDK/build-tools/9.0.0/lib/apksigner.jar')
            java=self.file('JDK/bin/java.exe')
            adb=self.file('SDK/platform-tools/adb.exe')
            self.file('cmd/hdc.cmd')
            self.file('cmd/hdc.bat')
            with self.assertRaises(RuntimeError):
                runner.executable('hdc')
            hdc=self.file('cmd/hdc.exe')
            self.assertEqual(runner.executable('adb'),str(adb))
            self.assertEqual(runner.executable('hdc'),str(hdc))
            apk=str(self.root/'测试 & (^ü) .apk')
            self.assertEqual(runner.run_tool('apksigner',['verify',apk]),b'ok')
            self.assertEqual(spawn.call_args.args,(str(java), ['-jar',str(jar),'verify',apk]))
            jar.unlink()
            self.assertIn('9.0.0',runner.executable('apksigner'))

    def test_pairing_does_not_pass_or_echo_code(self):
        adb=self.file('adb.exe' if runner.WINDOWS else 'adb')
        os.environ['PATH']=str(self.root)
        cmd=['pair','192.168.1.10:37423']
        with patch.object(runner,'_spawn',return_value=b'123456') as spawn:
            self.assertEqual(runner.execute(adb,cmd,input_bytes=b'123456\n'),b'******')
            self.assertEqual(spawn.call_args.args[1],cmd)
            self.assertEqual(spawn.call_args.kwargs['input_bytes'],b'123456\n')
            for args,data in [(cmd,None),(cmd,b'invalid'),(cmd+['123456'],None),(['devices'],b'123456')]:
                with self.assertRaises(RuntimeError):
                    runner.execute(adb,args,input_bytes=data)
            spawn.assert_called_once()

    @unittest.skipUnless(os.name=='posix','POSIX process group cleanup')
    def test_no_orphan_writer_on_timeout(self):
        marker=self.root/'unexpected'
        child="import pathlib,sys,time;time.sleep(.6);pathlib.Path(sys.argv[1]).touch()"
        code=("import subprocess,sys,time;subprocess.Popen([sys.executable,'-I','-c',sys.argv[1],"
              "sys.argv[2]]);time.sleep(2)")
        with self.assertRaises(RuntimeError):
            runner._spawn(sys.executable,['-I','-c',code,child,str(marker)],timeout=.2)
        import time
        time.sleep(.7)
        self.assertFalse(marker.exists())
