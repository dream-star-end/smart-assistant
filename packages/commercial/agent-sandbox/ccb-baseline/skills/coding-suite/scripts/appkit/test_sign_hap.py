"""Behavior tests without Java, SDK, private keys or network."""
import base64
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest import mock
import zipfile

import sign_hap as hap


class TestHap(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.source, self.target = self.base / "input.hap", self.base / "out.hap"
        with zipfile.ZipFile(self.source, "w") as z:
            z.writestr("module.json", json.dumps({"app": {
                "minAPIVersion": 60002022, "bundleName": "org.example.test"}}))
        self.profile = {"verifiedPassed": True, "content": {
            "type": "debug", "validity": {"not-before": 1, "not-after": 4000000000},
            "bundle-info": {"bundle-name": "org.example.test",
                            "development-certificate": base64.b64encode(b"fixture").decode()}}}

    def test_require_explicit_private_files(self):
        with self.assertRaisesRegex(RuntimeError, "blocked"):
            hap.sign(self.source, self.target, self.base / "missing")
        self.assertFalse(self.target.exists())
        (self.base / "unsafe").symlink_to(self.source)
        with self.assertRaises(RuntimeError):
            hap._private(self.base / "unsafe")
        self.source.chmod(0o644)
        with self.assertRaises(RuntimeError):
            hap._private(self.source)

    def test_require_debug_bundle_cert_validity_and_signature(self):
        p = self.profile
        hap._debug_profile(p, "org.example.test", b"fixture")
        for section, patch in [(p, {"verifiedPassed": False}), (p["content"], {"type": "release"}),
                               (p["content"]["validity"], {"not-after": 2}),
                               (p["content"]["bundle-info"], {"bundle-name": "other"})]:
            with mock.patch.dict(section, patch), self.assertRaises(RuntimeError):
                hap._debug_profile(p, "org.example.test", b"fixture")
        with self.assertRaises(RuntimeError):
            hap._debug_profile(p, "org.example.test", b"other")

    def test_api_and_already_signed(self):
        self.assertEqual(hap._inspect(self.source), ("org.example.test", "22"))
        with zipfile.ZipFile(self.source) as z:
            start = z.start_dir
        data = self.source.read_bytes()
        modified = bytearray(data[:start] + b"<hap sign block>" + data[start:])
        struct.pack_into("<I", modified, len(modified) - 6, start + 16)
        self.source.write_bytes(modified)
        with self.assertRaisesRegex(RuntimeError, "unsigned"):
            hap._inspect(self.source)

    def test_pipe_only_and_sanitized_failure(self):
        phrase = b"dummy_123"
        with mock.patch.object(hap.subprocess, "run", return_value=mock.Mock(returncode=2)) as run:
            with self.assertRaisesRegex(RuntimeError, "sign-app") as caught:
                hap._run("/trusted/java", self.base, "sign-app", [], phrase)
            self.assertNotIn(phrase.decode(), str(caught.exception))
            self.assertNotIn(phrase.decode(), repr(run.call_args.args))
            self.assertNotIn(phrase.decode(), repr(run.call_args.kwargs["env"]))
            self.assertEqual(run.call_args.kwargs["input"], phrase)
