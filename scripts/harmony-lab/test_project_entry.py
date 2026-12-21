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


if __name__ == '__main__':
    unittest.main()
