"""Exercise the actual isolated entrypoint without invoking SDK or HDC."""
import os
from pathlib import Path
import runpy
import sys
import unittest
from unittest.mock import Mock, patch


sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'packages/commercial/agent-sandbox/ccb-baseline/skills/coding-suite/scripts/appkit'))
import worker as device


class ProjectEntry(unittest.TestCase):
    def test_timeout_only_before_completion_of_a_bound_api20_project(self):
        for project, api, count in [('a'*64, b'20', 1), ('a'*64, b'19', 0), (None, b'20', 0)]:
            calls = []
            def shell(*args):
                calls.append(args)
                if args[-1]=='bootevent.boot.completed':
                    return b'0'
                return api
            proc = Mock()
            proc.poll.return_value = None
            with patch.object(device, 'PROJECT_DIGEST', project), patch.object(device, 'command', side_effect=shell), \
                    patch.object(device, 'receive', side_effect=[None, None, b"stop"]), \
                    patch.object(device, 'kvm', return_value=True), \
                    patch.object(device.harmony, 'devices', return_value={device.TARGET:'ready'}), \
                    self.assertRaises(SystemExit):
                device.wait_boot(proc)
            self.assertEqual([args for args in calls if args[1]=='power-shell'],
                             [('shell','power-shell','timeout','-o','900000')]*count)

    def run_entry(self, mode, admit=True):
        engine = Mock()
        video = Mock()
        digest = 'c' * 64
        if not admit:
            engine.project.side_effect = ValueError('rejected')
        with patch.dict(sys.modules, worker=engine, video_worker=video), \
                patch.dict(os.environ, PREVIEW_MODE=mode, PREVIEW_DIGEST=digest), \
                patch.object(sys, 'path', list(sys.path)):
            try:
                runpy.run_path(str(Path(__file__).with_name('project_entry.py')), run_name='__main__')
            except ValueError:
                engine.main.assert_not_called()
                raise
        engine.project.assert_called_once_with(digest, 0)
        return engine, video

    def test_both_modes_prepare_disposable_display(self):
        for mode in ('project-start', 'project-video'):
            with self.subTest(mode=mode):
                engine, video = self.run_entry(mode)
                if mode == 'project-start':
                    engine.main.assert_called_once_with(prepare=video.wake)
                else:
                    engine.main.assert_called_once_with(video.stream, video.wake)

    def test_rejected_receipt_does_not_start_device(self):
        for mode in ('project-start', 'project-video'):
            with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, 'rejected'):
                self.run_entry(mode, admit=False)

    def test_warm_mode_starts_clean_standby_without_preloading_project(self):
        engine = Mock()
        video = Mock()
        with patch.dict(sys.modules, worker=engine, video_worker=video), \
                patch.dict(os.environ, PREVIEW_MODE='warm', clear=False), \
                patch.object(sys, 'path', list(sys.path)):
            runpy.run_path(str(Path(__file__).with_name('project_entry.py')), run_name='__main__')
        engine.project.assert_not_called()
        engine.main.assert_not_called()
        engine.warm_serve.assert_called_once_with(prepare=video.wake)

    def test_wms_focus_state_distinguishes_screen_lock_from_home(self):
        locked_dump = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
SCBScreenLock11      0 2504 18 2110 1 0 2000 0 [ 0 0 720 1560 ]
SCBDesktop5          0 2504 12 2001 1 0 2 0 [ 0 0 720 1560 ]
--------------------------------------------------------------
Focus window: 18
"""
        unlocked_dump = locked_dump.replace(b'Focus window: 18', b'Focus window: 12')
        self.assertEqual(device._wms_focus_state(locked_dump), (b'18', True))
        self.assertEqual(device._wms_focus_state(unlocked_dump), (b'12', False))

    def test_wait_wms_stable_polls_on_tick(self):
        dump = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
SCBScreenLock11      0 2504 18 2110 1 0 2000 0 [ 0 0 720 1560 ]
--------------------------------------------------------------
Focus window: 18
"""
        dumps = iter([dump, dump, dump])
        ticks = []
        with patch.object(device, 'bound', return_value=True), \
                patch.object(device, 'command', side_effect=lambda *a, **k: next(dumps)):
            ok = device._wait_wms_stable(
                check_stdin=False,
                quick=False,
                on_tick=lambda step: ticks.append(step),
            )
        self.assertTrue(ok)
        self.assertEqual(len(ticks), 3)

    def test_launch_retries_once_on_initial_10106102_lock_race(self):
        unlocked = b"""WindowName DisplayId Pid WinId Type Mode Flag ZOrd Orientation [ x y w h ]
SCBDesktop5          0 2504 12 2001 1 0 2 0 [ 0 0 720 1560 ]
--------------------------------------------------------------
Focus window: 12
"""
        calls = []
        responses = iter([
            b'error: failed to start ability.\nError Code:10106102  Error Message:The device screen is locked\n',
            unlocked,
            b'start ability successfully.\n',
        ])
        def fake_cmd(*args, **kwargs):
            calls.append(args)
            return next(responses)
        fake_phone = Mock()
        fake_phone.foreground.return_value = True
        session = Mock()
        wakes = []
        with patch.object(device, 'PROJECT_DIGEST', 'a' * 64), \
                patch.object(device, 'stage'), \
                patch.object(device, '_wait_wms_stable', return_value=True), \
                patch.object(device, 'receive', return_value=None), \
                patch.object(device, 'bound', return_value=True), \
                patch.object(device, 'command', side_effect=fake_cmd), \
                patch.object(device.harmony, 'Harmony', return_value=fake_phone):
            device._launch_and_interact(session, prepare=lambda cmd: wakes.append(cmd), quick=True)
        aa_calls = [c for c in calls if len(c) >= 3 and c[1] == 'aa' and c[2] == 'start']
        self.assertEqual(len(aa_calls), 2)
        self.assertEqual(len(wakes), 1)
        session.assert_called_once()

    def test_install_retries_transient_bm_dump_miss(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / 'tried-install'
            responses = iter([
                b'com.ohos.systemui\ncom.huawei.hmos.settings\n',
                b'install bundle successfully.\n',
                b'error: failed to get bundle info.\n',
                b'{"bundleName":"com.clarvy.harmony","abilities":[{"name":"EntryAbility"}]}',
            ])
            with patch.object(device, 'APP', 'com.clarvy.harmony'), \
                    patch.object(device, 'ABILITY', 'EntryAbility'), \
                    patch.object(device, 'stage'), \
                    patch.object(device, 'bound', return_value=True), \
                    patch.object(device, 'approved'), \
                    patch.object(device, 'Path', side_effect=lambda p: marker if p == '/work/tried-install' else Path(p)), \
                    patch.object(device, 'command', side_effect=lambda *a, **k: next(responses)), \
                    patch.object(device.time, 'sleep'):
                device.install()
            self.assertTrue(marker.exists())

    def test_accept_warm_attach_supports_demo_video_and_project_modes(self):
        import array, socket
        with patch.object(device.os, 'dup2') as dup2:
            for payload, expected in [(b'demo-video', ('demo-video', None)), (b'demo-start', ('demo-start', None)),
                                      (b'project-start:' + b'a' * 64, ('project-start', 'a' * 64))]:
                srv, cli = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
                try:
                    r1, w1 = os.pipe()
                    try:
                        cli.sendmsg([payload], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [r1, w1]))])
                    finally:
                        os.close(r1)
                        os.close(w1)
                    fake_srv = Mock()
                    fake_srv.accept.return_value = (srv, None)
                    with patch.object(device.select, 'select', return_value=([fake_srv], [], [])):
                        mode, digest, conn = device._accept_warm_attach(fake_srv, 1.0)
                    self.assertEqual((mode, digest), expected)
                    self.assertEqual(cli.recv(1), b'A')
                    conn.close()
                finally:
                    cli.close()
            self.assertEqual(dup2.call_count, 6)


if __name__ == '__main__':
    unittest.main()
