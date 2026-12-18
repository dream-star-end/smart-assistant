import json
from pathlib import Path
import tempfile
import unittest
from selfhost_appkit import publish, SKILL, REQUIRED


class Publication(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.rel = self.root / "release"
        self.live = self.root / "live"
        self.platform = self.root / "platform"
        self.platform.mkdir()
        self.live.symlink_to(self.rel)
        self.ptr = self.platform / "appkit-skills/current"
        for name in REQUIRED:
            f = self.rel / SKILL / name
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text("one")
        (self.rel / ".complete").write_text(json.dumps({"sourceCommit":"a"*40}))

    def send(self):
        return publish(self.rel, self.platform, self.live)

    def test_switch_pin_and_rollback(self):
        rev = self.send()
        old = self.ptr.resolve()
        self.assertEqual(old.name, rev)
        self.assertEqual(rev, self.send())
        doc = self.rel / SKILL / "SKILL.md"
        doc.write_text("two")
        self.assertNotEqual(self.send(), rev)
        self.assertEqual((old / "coding-suite/SKILL.md").read_text(), "one")
        self.assertEqual((self.ptr / "coding-suite/SKILL.md").read_text(), "two")
        doc.write_text("one")
        self.assertEqual(self.send(), rev)
        (self.rel / SKILL / "scripts").rename(self.rel / "removed")
        self.assertEqual(self.send(), "baseline")
        self.assertFalse(self.ptr.is_symlink())
        self.assertTrue(old.is_dir())

    def test_rejects_bad_source_and_inactive_release(self):
        self.send()
        old = self.ptr.resolve()
        (self.rel / SKILL / "unsafe").symlink_to(self.root)
        with self.assertRaises(ValueError):
            self.send()
        self.assertEqual(old, self.ptr.resolve())
        self.live.unlink()
        self.live.symlink_to(self.platform)
        with self.assertRaises(ValueError):
            self.send()

    def test_refuses_altered_snapshot(self):
        self.send()
        p = self.ptr / "coding-suite/SKILL.md"
        p.chmod(0o644)
        p.write_text("tampered")
        with self.assertRaises(ValueError):
            self.send()

    def test_no_writable_or_linked_parent(self):
        (self.platform / "appkit-skills").symlink_to(self.rel)
        with self.assertRaises(ValueError):
            self.send()
