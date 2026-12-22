"""Offline command/parser tests using synthetic HDC output, no attached device."""
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import harmony

WINDOW = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
demo0                 0 10733 11 1 1 1 1 0 [ 0 72 720 1136 ]
SystemUi_StatusBar    0  1274  4 2111 102 1 2 0 [ 0 0 720 72 ]
--------------------------------------------------------------
Focus window: 11
total window num: 2
"""


class TestHarmony(unittest.TestCase):
    def setUp(self):
        self.run = Mock(return_value=b'')
        self.device = harmony.Harmony(self.run, 'USB001', 'org.example.demo', 'EntryAbility')

    def commands(self):
        for call in self.run.call_args_list:
            self.assertEqual(call.args[0][:2], ['-t', 'USB001'])
        return [call.args[0][2:] for call in self.run.call_args_list]

    def test_target_status(self):
        self.run.return_value = (b'USB001 USB Connected localhost hdc\n'
                                 b'192.168.1.2:123 TCP Offline localhost hdc\n'
                                 b'USB002 USB Unauthorized localhost hdc\n'
                                 b'USB003 Unauthorized\nUSB004 USB Ready\n'
                                 b'USB005 USB Connected\nUSB005 USB Offline\n[Empty]\n'
                                 b'-x USB Connected\n')
        self.assertEqual(harmony.devices(self.run),
                         {'USB001':'ready', '192.168.1.2:123':'offline', 'USB002':'unauthorized',
                          'USB003':'unauthorized', 'USB004':'offline', 'USB005':'offline'})
        self.assertEqual(self.run.call_args.args[0], ['list', 'targets', '-v'])

    def test_focus_pid_and_input(self):
        self.run.side_effect = [b'10733\n', WINDOW, b'', b'', b'']
        self.assertTrue(self.device.foreground())
        self.device.tap(0, 72)
        self.device.swipe(719, 1207, 500, 300)
        self.device.back()
        self.assertEqual(self.commands(), [
            ['shell', 'pidof', 'org.example.demo'],
            ['shell', 'hidumper', '-s', 'WindowManagerService', '-a', '-a'],
            ['shell', 'uitest', 'uiInput', 'click', '0', '72'],
            ['shell', 'uitest', 'uiInput', 'swipe', '719', '1207', '500', '300'],
            ['shell', 'uitest', 'uiInput', 'keyEvent', 'Back']])
        for x, y in [(0,71), (-1,76), (720,72), (1,1208), (True,100), ('3',120)]:
            with self.assertRaises(RuntimeError):
                self.device.tap(x,y)
        with self.assertRaises(RuntimeError):
            self.device.swipe(300, 300, 1, 1)
        self.assertEqual(len(self.commands()), 5)

    def test_no_matching_window(self):
        for dump in [WINDOW.replace(b'10733', b'107331'), WINDOW.replace(b'window: 11', b'window: 4'),
                     WINDOW.replace(b'0 10733', b'1 10733'), WINDOW.replace(b'11 1', b'11 2110'),
                     WINDOW + b'Focus window: 11', WINDOW.replace(b'11 1', b'4 1'), b'']:
            self.run.side_effect = [b'10733', dump]
            self.assertFalse(self.device.foreground())
        self.run.side_effect = [b'10733 10734']
        self.assertFalse(self.device.foreground())
        with self.assertRaises(RuntimeError):
            self.device.tap(1,100)

    def test_same_app_subwindow_and_ime_keep_foreground_while_other_apps_rejected(self):
        dialog_dump = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
demo0                 0 10733 11 1 1 1 1 0 [ 0 72 720 1136 ]
demoDialog            0 10733 25 1003 1 1 5 0 [ 60 400 600 420 ]
--------------------------------------------------------------
Focus window: 25
"""
        ime_dump = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
demo0                 0 10733 11 1 1 1 1 0 [ 0 72 720 1136 ]
SCBKeyboardPanel      0  3136 44 2134 1 0 2100 0 [ 0 900 720 660 ]
--------------------------------------------------------------
Focus window: 44
"""
        ime_float_dump = ime_dump.replace(b'SCBKeyboardPanel      0  3136 44 2134', b'InputMethod           0  4100 44 2105')
        launcher_dump = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
demo0                 0 10733 11 1 1 1 1 0 [ 0 72 720 1136 ]
SCBDesktop5           0  3136 12 2001 1 0 2 0 [ 0 0 720 1560 ]
--------------------------------------------------------------
Focus window: 12
"""
        other_app_dump = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
demo0                 0 10733 11 1 1 1 1 0 [ 0 72 720 1136 ]
settings0             0 20999 30 1 1 1 2 0 [ 0 0 720 1560 ]
--------------------------------------------------------------
Focus window: 30
"""
        hidden_main_ime_dump = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
SCBKeyboardPanel      0  3136 44 2134 1 0 2100 0 [ 0 900 720 660 ]
--------------------------------------------------------------
demo0                 0 10733 11 1 1 1 -1 0 [ 0 72 720 1136 ]
Focus window: 44
"""
        same_app_toast_dump = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
demo0                 0 10733 11 1 1 1 100 0 [ 0 72 720 1136 ]
ToastWindow           0 10733 31 2107 1 1 200 0 [ 80 1200 560 96 ]
Focus window: 31
"""
        for ok_dump in (dialog_dump, same_app_toast_dump, ime_dump, ime_float_dump):
            self.run.side_effect = [b'10733', ok_dump]
            self.assertTrue(self.device.foreground())
            self.assertEqual(self.device.bounds, (0, 72, 720, 1208))
        for bad_dump in (launcher_dump, other_app_dump, hidden_main_ime_dump):
            self.run.side_effect = [b'10733', bad_dump]
            self.assertFalse(self.device.foreground())

    def test_capture_unique_and_clean(self):
        contents = b'P' * 80

        def run(args, **kwargs):
            if args[2:4] == ['file', 'recv']:
                p = Path(args[-1])
                self.assertFalse(p.exists())
                p.write_bytes(contents)
            return b''
        self.run.side_effect = run
        for _ in range(2):
            self.assertEqual(self.device.frame(),contents)
        commands = self.commands()
        self.assertNotEqual(commands[0][-1], commands[3][-1])
        remote = commands[0][-1]
        self.assertRegex(remote, r'^/data/local/tmp/clarvy-[0-9a-f]{32}\.png$')
        self.assertEqual(commands[1][2], remote)
        self.assertEqual(commands[2], ['shell','rm','-f',remote])
        self.assertFalse(Path(commands[1][-1]).exists())

    def test_capture_failure_cleans_only_current_frame(self):
        self.run.side_effect = [b'', b'[Fail]recv error', b'']
        with self.assertRaises(RuntimeError):
            self.device.frame()
        commands = self.commands()
        self.assertEqual(commands[-1], ['shell','rm','-f',commands[0][-1]])

    def test_launch_and_block_install(self):
        self.run.return_value = b'start ability successfully.\n'
        self.device.launch()
        self.assertEqual(self.commands(), [
            ['shell','aa','start','-a','EntryAbility','-b','org.example.demo']])
        self.run.return_value = b'error: failed to start ability.\n'
        with self.assertRaises(RuntimeError):
            self.device.launch()
        with self.assertRaises(RuntimeError):
            self.device.install(Path('any.hap'))
        self.assertEqual(len(self.commands()),2)

    def test_diagnostics_only_target_counts(self):
        raw = (b'08-28 10:19:16.872   618 17729 F C0/user: AppFreeze\n'
               b'08-28 10:19:16.872  1618 17729 F C0/user: crash contains private text\n'
               b'08-28 10:19:16.872   618 17729 E C0/user: uncaught exception\n')
        self.run.side_effect = [b'618',raw,b'618']
        self.assertEqual(self.device.diagnostics(), dict(fatal=1,crash=0,exception=1,anr=1))
        self.assertEqual(self.commands()[1], ['shell','hilog','-x','-P','618'])
        self.run.side_effect = [b'618',raw,b'619']
        with self.assertRaises(RuntimeError):
            self.device.diagnostics()

    def test_invalid_inputs(self):
        for key in ('--all', 'bad ID', 'bad;'):
            with self.assertRaises(RuntimeError):
                harmony.Harmony(self.run,key,'org.example.demo','EntryAbility')
        for app in ('com.demo;', '-com.example', 'com.foo &'):
            with self.assertRaises(RuntimeError):
                harmony.Harmony(self.run,'USB001',app,'EntryAbility')
        self.run.assert_not_called()

    def test_system_permission_dialog_tolerated_while_main_visible(self):
        perm_dump = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
demo0                 0 10733 11 1 1 1 1 0 [ 0 72 720 1136 ]
com.ohos.permissionmanager 0 2200 55 1 1 1 50 0 [ 40 500 640 400 ]
--------------------------------------------------------------
Focus window: 55
"""
        grant_dump = perm_dump.replace(b'com.ohos.permissionmanager', b'GrantAbility0')
        sys_dialog_dump = perm_dump.replace(b'com.ohos.permissionmanager', b'SCBSystemDialog1')
        for dump in (perm_dump, grant_dump, sys_dialog_dump):
            self.run.side_effect = [b'10733', dump]
            self.assertTrue(self.device.foreground())
            self.assertEqual(self.device.bounds, (0, 72, 720, 1208))

    def test_longpress_text_key_and_relaunch(self):
        self.run.side_effect = [
            b'10733\n', WINDOW,
            b'', b'', b'', b'', b'', b'', b'',
            b'start ability successfully.\n',
            b'force stop process successfully.\n',
            b'start ability successfully.\n',
        ]
        self.assertTrue(self.device.foreground())
        self.device.longpress(100, 200)
        self.device.text("hello; rm -rf /\n中文")
        self.device.key('enter')
        self.device.key('backspace')
        self.device.key('home')
        self.device.key('relaunch')
        cmds = self.commands()
        self.assertIn(['shell', 'uitest', 'uiInput', 'longClick', '100', '200'], cmds)
        self.assertIn(['shell', 'uitest', 'uiInput', 'text', "'hello; rm -rf /'"], cmds)
        self.assertIn(['shell', 'uitest', 'uiInput', 'keyEvent', '2054'], cmds)
        self.assertIn(['shell', 'uitest', 'uiInput', 'text', "'中文'"], cmds)
        self.assertIn(['shell', 'uitest', 'uiInput', 'keyEvent', '2055'], cmds)
        self.assertIn(['shell', 'uitest', 'uiInput', 'keyEvent', 'Home'], cmds)
        self.assertIn(['shell', 'aa', 'force-stop', 'org.example.demo'], cmds)
        for bad_text in ('', 'x' * 501, 'bad\x00x', 'bad\rx', 123):
            with self.assertRaises(RuntimeError):
                self.device.text(bad_text)
        with self.assertRaises(RuntimeError):
            self.device.key('power')

    def test_recent_logs_filters_sanitizes_and_falls_back_to_last_pid(self):
        raw = (
            b'08-28 10:19:16.872   618 17729 I C0/user: normal info\n'
            b'08-28 10:19:16.873   618 17729 E C0/user: JS Error at /home/dev/secret.ets token=abcd123456\n'
            b'08-28 10:19:16.874  9999 17729 F C0/user: other pid fatal\n'
            b'08-28 10:19:16.875   618 17729 F C0/user: ' + b'A' * 300 + b'\n'
        )
        self.run.side_effect = [b'618', raw]
        logs = self.device.recent_logs(25)
        self.assertEqual(len(logs), 2)
        self.assertNotIn('/home/dev/', logs[0])
        self.assertNotIn('abcd123456', logs[0])
        self.assertLessEqual(len(logs[1]), 220)
        # After app crash (pidof empty), falls back to cached _last_pid.
        self.run.side_effect = [b'', raw]
        logs_after_crash = self.device.recent_logs(25)
        self.assertEqual(len(logs_after_crash), 2)
