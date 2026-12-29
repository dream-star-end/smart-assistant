"""Only synthetic local volumes, identity fixtures and a fake internal bridge."""
from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


SOURCE = (Path(__file__).resolve().parents[2] / "packages/commercial/agent-sandbox"
          / "platform-runtime/bin/oc-archive.py")
SPEC = importlib.util.spec_from_file_location("archive_client", SOURCE)
cli = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cli)
FILE = "/home/agent/.openclaude/generated/sub/合成 文件.bin"
TOKEN = "synthetic-archive-fixture-only"
BASE = "http://10.23.45.1:18892"


class Recall(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.target = self.home / "generated/sub/合成 文件.bin"
        self.target.parent.mkdir(parents=True)
        self.auth = self.home / "container-auth.json"
        self.route = self.home / "routes"
        self.route.write_text("header\neth0 00000000 012D170A 0003 0 0 0 00000000 0 0 0\n")
        self.start(patch.object(cli, "HOME", self.home))
        self.start(patch.object(cli, "ROUTES", self.route))
        self.start(patch("socket.getaddrinfo", side_effect=AssertionError("offline")))
        self.connect = self.start(patch.object(cli.http.client, "HTTPConnection"))
        self.conn = self.connect.return_value
        self.response = self.conn.getresponse.return_value
        self.response.status = 200
        self.response.read.return_value = b'{"ok":true,"status":"rehydrated"}'

    def start(self, p):
        self.addCleanup(p.stop)
        return p.start()

    def provision(self, base=BASE):
        self.auth.write_text(json.dumps({"masterBaseUrl": base, "containerToken": TOKEN}))
        self.auth.chmod(0o600)

    def call(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = cli.main(args)
        self.assertNotIn(TOKEN, out.getvalue() + err.getvalue())
        if rc:
            self.assertEqual(out.getvalue(), "")
        else:
            self.assertEqual(out.getvalue(), FILE + "\n")
        return rc

    def call_with_stderr(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = cli.main(args)
        self.assertNotIn(TOKEN, out.getvalue() + err.getvalue())
        if rc:
            self.assertEqual(out.getvalue(), "")
        else:
            self.assertEqual(out.getvalue(), FILE + "\n")
        return rc, err.getvalue()

    def test_existing_file_needs_neither_auth_nor_body_read(self):
        self.target.touch()
        with patch.object(cli.os, "fdopen", side_effect=AssertionError("no read")):
            self.assertEqual(self.call("recall", FILE), 0)
        self.connect.assert_not_called()

    def test_hardlinked_generated_file_allowed_while_hardlinked_auth_still_refused(self):
        self.provision()
        sibling = self.target.parent / "source.bin"
        sibling.write_bytes(b"ok")
        self.target.hardlink_to(sibling)
        self.assertEqual(self.call("recall", FILE), 0)
        self.connect.assert_not_called()
        self.target.unlink()
        # Hardlinked container-auth.json must still be refused when calling bridge
        auth_link = self.home / "auth-link.json"
        auth_link.hardlink_to(self.auth)
        self.assertEqual(self.call("recall", FILE), 1)
        self.connect.assert_not_called()

    def test_distinct_error_messages_for_busy_disabled_forbidden_and_missing(self):
        self.provision()
        for status, expected in [
            (429, "繁忙"),
            (503, "暂不可用"),
            (403, "不允许"),
            (404, "未能确认文件可用"),
        ]:
            self.response.status = status
            rc, stderr = self.call_with_stderr("recall", FILE)
            self.assertEqual(rc, 1)
            self.assertIn(expected, stderr)

    def test_canonical_single_path_only(self):
        self.provision()
        for args in [(), ("recall",), ("recall", FILE, FILE), ("list", FILE),
                     ("recall", "generated/file"), ("recall", "/home/agent/.openclaude/uploads/x")]:
            self.assertEqual(self.call(*args), 2)
        for bad in ["", "/x", "x/", "a//b", "../a", "a/../b", "a/./b", ".hidden",
                    "a/.hidden/b", ".x/a", "x\\y", "x\n", "x\0y", "x\u202e", "*", "x"*256,
                    "a/"*31 + "x", "/".join(["字"*80]*15)]:
            self.assertEqual(self.call("recall", cli.PREFIX + bad), 2)
        self.connect.assert_not_called()

    def test_symlinks_special_and_unreadable_files_refused_before_request(self):
        self.provision()
        self.target.symlink_to("missing")
        self.assertEqual(self.call("recall", FILE), 1)
        self.target.unlink()
        os.mkfifo(self.target)
        self.assertEqual(self.call("recall", FILE), 1)
        self.target.unlink()
        self.target.touch(mode=0)
        self.assertEqual(self.call("recall", FILE), 1)
        self.target.unlink()
        self.target.parent.rmdir()
        self.target.parent.symlink_to(self.home)
        self.assertEqual(self.call("recall", FILE), 1)
        self.connect.assert_not_called()

    def test_fixed_private_bridge_and_post_body_ignore_shell_overrides(self):
        self.provision()
        self.response.read.side_effect = lambda _: self.target.touch() or b'{"ok":true,"status":"already_present"}'
        with patch.object(cli.os, "environ", {"OPENCLAUDE_V3_MASTER_BASE_URL": "http://invalid.invalid",
                                              "OPENCLAUDE_V3_CONTAINER_TOKEN": "ignored",
                                              "HTTP_PROXY": "http://invalid.invalid"}):
            self.assertEqual(self.call("recall", FILE), 0)
        self.connect.assert_called_once_with("10.23.45.1", 18892, timeout=125)
        args, kwargs = self.conn.request.call_args
        self.assertEqual(args, ("POST", "/internal/v3/artifact-blobs/recall-generated"))
        self.assertEqual(json.loads(kwargs["body"]), {"containerPath": FILE})
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer " + TOKEN)
        self.response.read.assert_called_once_with(4097)
        self.conn.close.assert_called_once()

    def test_missing_or_unsafe_managed_identity_or_nonbridge_destination_fails_closed(self):
        self.assertEqual(self.call("recall", FILE), 1)
        for base in ("http://example.invalid:18892", "http://10.23.45.1:80",
                     BASE + "/elsewhere", "http://10.23.45.2:18892"):
            self.provision(base)
            self.assertEqual(self.call("recall", FILE), 1)
        self.provision()
        self.auth.chmod(0o644)
        self.assertEqual(self.call("recall", FILE), 1)
        self.auth.chmod(0o600)
        self.route.write_text("no default route\n")
        self.assertEqual(self.call("recall", FILE), 1)
        self.connect.assert_not_called()

    def test_no_redirect_no_raw_errors_and_no_retry(self):
        self.provision()
        self.response.status = 307
        self.assertEqual(self.call("recall", FILE), 1)
        self.conn.request.assert_called_once()
        self.response.read.assert_not_called()
        self.conn.getresponse.side_effect = TimeoutError(TOKEN)
        self.assertEqual(self.call("recall", FILE), 1)
        self.assertEqual(self.conn.request.call_count, 2)
        self.assertEqual(self.conn.close.call_count, 2)

    def test_requires_exact_bounded_success_and_safe_local_file_after_response(self):
        self.provision()
        self.assertEqual(self.call("recall", FILE), 1)  # Master OK, still missing.
        def wrong_file(_):
            self.target.symlink_to(self.auth)
            return b'{"ok":true,"status":"rehydrated"}'
        self.response.read.side_effect = wrong_file
        self.assertEqual(self.call("recall", FILE), 1)
        self.target.unlink()
        for body in [b'{"ok":1,"status":"rehydrated"}', b'{"ok":true,"status":"miss"}',
                     b'{"ok":true,"status":"rehydrated"}' + b" "*4096, TOKEN.encode()]:
            self.response.read.side_effect = lambda _, value=body: self.target.touch() or value
            self.assertEqual(self.call("recall", FILE), 1)
            self.target.unlink()
        self.response.read.side_effect = lambda _: self.target.touch() or b'{"ok":true,"status":"rehydrated"}'
        self.assertEqual(self.call("recall", FILE), 0)


if __name__ == "__main__":
    unittest.main()
