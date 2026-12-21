import contextlib
import importlib.util
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    'image_space', Path(__file__).parents[1] / 'v5-selfhost-image-space.py')
space = importlib.util.module_from_spec(spec)
spec.loader.exec_module(space)
A, B = ('sha256:' + digit * 64 for digit in 'ab')


def history(*layers):
    return '\n'.join(json.dumps(dict(CreatedBy=cmd, Size=size)) for cmd, size in layers)


class ImageSpace(unittest.TestCase):
    def test_exact_bytes_redaction_and_non_additive_size(self):
        rows = history(('COPY cursor-agent.tar.gz /tmp/token', '171000001'),
                       ('COPY antigravity-cli.tgz /tmp/token', '117000000'),
                       ('RUN rm -f cursor-agent.tar.gz', '32'), ('ENV secret', '0'))
        with patch.object(space, 'docker', side_effect=[A + ' 3 50', rows]):
            out = space.measure(A)
        self.assertEqual(out['layer_bytes'], 288000033)
        self.assertEqual(out['cli_archive_layers'], 2)
        self.assertEqual(out['cli_archive_layer_bytes'], 288000001)
        self.assertNotRegex(json.dumps(out), 'secret|token|COPY')

    def test_incomplete_mismatched_or_rounded_evidence_fails_closed(self):
        for tag, n, size in [(A, 1, '1MB'), (A, 2, '1'), (B, 1, '1'), (A, 1, '-2')]:
            with patch.object(space, 'docker', side_effect=[
                    f'{tag} {n} 100', history(('RUN command', size))]), self.assertRaises(ValueError):
                space.measure(A)
        with patch.object(space, 'docker') as cli, self.assertRaises(ValueError):
            space.measure('mutable:latest')
        cli.assert_not_called()

    @patch.object(space.socket, 'gethostname', return_value='v3-dev-sg')
    def test_space_floor_and_candidate(self, _):
        with patch.object(space.os, 'statvfs', return_value=SimpleNamespace(
                f_bavail=space.RESERVE + 99, f_frsize=1)), contextlib.redirect_stdout(io.StringIO()):
            for args, rows, rc in [
                    ([], [], 0), (['--check-rebuild'], [], 75),
                    (['--candidate', B], [B + ' 1 10', history(('RUN tar', '80'))], 0),
                    (['--candidate', B], [B + ' 1 10', history(('RUN foo', '100'))], 1),
                    (['--candidate', B], [B + ' 1 10', history(('COPY cursor.tar /x', '80'))], 1)]:
                with patch.object(space, 'docker', side_effect=[
                        A, A + ' 1 20', history(('RUN install', '100')), *rows, A]):
                    self.assertEqual(space.main(args), rc)
            with patch.object(space, 'docker', side_effect=[
                    A, A + ' 1 20', history(('RUN install', '100')), B]), self.assertRaises(ValueError):
                space.main([])

    def test_personal_only(self):
        with patch.object(space.socket, 'gethostname', return_value='other'), \
                patch.object(space, 'docker') as cli, self.assertRaises(ValueError):
            space.main([])
        cli.assert_not_called()


if __name__ == '__main__':
    unittest.main()
