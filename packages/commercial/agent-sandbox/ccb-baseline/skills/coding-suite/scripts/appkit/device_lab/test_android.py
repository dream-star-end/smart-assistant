"""Offline ADB contract fixtures. No server, SDK or handset needed."""
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

from android import Android, devices


APP = 'org.example.demo'
ID = 'emulator-5554'
WINDOW = b"""
  mCurrentFocus=Window{abc u0 org.example.demo/.MainActivity}
  Window #3 Window{abc u0 org.example.demo/.MainActivity}:
    mDisplayId=0 taskId=12 mSession=Session{abcd}
    mOwnerUid=10235 showForAllUsers=false package=org.example.demo appop=NONE
"""
VERIFIED = b'Verified using v2 scheme (APK Signature Scheme v2): true\nNumber of signers: 1'
BADGING = b"package: name='org.example.demo' versionCode='2'"


class TestAndroid(unittest.TestCase):
    def setUp(self):
        self.run = Mock(return_value=b'')
        self.d = Android(self.run, ID, APP, '')

    def test_list_status_and_ambiguity(self):
        self.run.return_value = (b'List of devices attached\na\tdevice\nb\tunauthorized\n'
                                 b'c\toffline\nd\trecovery\n$bad\tdevice\n')
        self.assertEqual(devices(self.run), {'a': 'ready', 'b': 'unauthorized',
                                             'c': 'offline', 'd': 'offline'})
        self.run.assert_called_once_with(['devices'])
        self.run.return_value += b'a\tdevice\n'
        with self.assertRaises(RuntimeError):
            devices(self.run)

    def test_owner_and_focus(self):
        self.run.return_value = WINDOW
        self.assertTrue(self.d.foreground())
        for invalid in [WINDOW.replace(b'package=org', b'package=other'),
                        WINDOW.replace(b'demo/', b'demo.foreign/'), WINDOW + WINDOW,
                        WINDOW.replace(b'mDisplayId=0', b'mDisplayId=1'), b'mCurrentFocus=null']:
            self.run.return_value = invalid
            self.assertFalse(self.d.foreground())

    def test_controls_locked_to_serial(self):
        self.run.return_value = b'png'
        self.assertEqual(self.d.frame(), b'png')
        self.d.tap(3, 12)
        self.d.swipe(15, 300, 15, 50)
        self.d.back()
        expected = [['exec-out', 'screencap', '-p'], ['shell', 'input', 'tap', '3', '12'],
                    ['shell', 'input', 'swipe', '15', '300', '15', '50', '350'],
                    ['shell', 'input', 'keyevent', 'KEYCODE_BACK']]
        self.assertEqual([c.args[0] for c in self.run.call_args_list],
                         [['-s', ID, *tail] for tail in expected])
        for bad in ['0; reboot', -1, 5.3, False, 99999]:
            with self.assertRaises(RuntimeError):
                self.d.tap(bad, 0)
        self.assertEqual(self.run.call_count, 4)
        with self.assertRaises(RuntimeError):
            Android(self.run, '-d', APP, '')
        with self.assertRaises(RuntimeError):
            Android(self.run, ID, 'org.example;id', '')

    def test_launcher_only(self):
        self.run.side_effect = [b'0', b'org.example.demo/.Main', b'Status: ok\n']
        self.d.launch()
        self.assertEqual(self.run.call_args.args[0][-2:], ['-n', APP+'/.Main'])
        for bad in [b'org.example.other/.Main', b'org.example.demo/.Main;am', b'No activity found']:
            self.run.side_effect = [b'0', bad]
            with self.assertRaises(RuntimeError):
                self.d.launch()

    def test_uid_log_counts_and_no_cross_app(self):
        packages = b'package:android uid:1000\npackage:org.example.demo uid:10123\n'
        self.run.side_effect = [b'0', packages, b'FATAL EXCEPTION: hidden\nANR in hidden\n']
        result = self.d.diagnostics()
        self.assertEqual(result, {'fatal': 1, 'exception': 1, 'anr': 1, 'crash': 1})
        args = self.run.call_args.args[0]
        self.assertIn('--uid=10123', args)
        self.assertNotIn('-c', args)
        for rows in [packages+b'package:foreign uid:10123', b'', packages.replace(b'10123', b'1000')]:
            self.run.side_effect = [b'0', rows]
            with self.assertRaises(RuntimeError):
                self.d.diagnostics()

    def test_install_requires_verified_match_and_no_replacement(self):
        apk = tempfile.NamedTemporaryFile(suffix='.apk')
        self.addCleanup(apk.close)
        path = Path(apk.name).resolve()
        fake = types.SimpleNamespace(run_tool=Mock())
        with patch.dict(sys.modules, {'runner': fake}):
            for responses in [[b'INVALID'], [VERIFIED, b"package: name='org.example.foreign'"]]:
                fake.run_tool.side_effect = responses
                with self.assertRaises(RuntimeError):
                    self.d.install(path)
            self.run.assert_not_called()
            for listing in [b'', b'package:android\npackage:org.example.demo\n']:
                self.run.side_effect = [b'0', listing]
                fake.run_tool.side_effect = [VERIFIED, BADGING]
                with self.assertRaises(RuntimeError):
                    self.d.install(path)
            for out in [b'Failure [blocked]', b'Performing Streamed Install\nSuccess\n']:
                fake.run_tool.side_effect = [VERIFIED, BADGING]
                self.run.side_effect = [b'0', b'package:android\n', out]
                if out.startswith(b'Failure'):
                    with self.assertRaises(RuntimeError):
                        self.d.install(path)
                else:
                    self.d.install(path)
                self.assertEqual(self.run.call_args.args[0], ['-s', ID, 'install', '--streaming',
                                                              '-R', '--user', '0', str(path)])
