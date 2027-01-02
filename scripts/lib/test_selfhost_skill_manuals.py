"""Offline: publish the real platform baseline inside a disposable volume."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import selfhost_skill_manuals as manuals

ROOT = Path(__file__).resolve().parents[2]
SKILLS = manuals.SKILLS
REF = Path("media-studio/references/cast.md")


class ManualPublication(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.platform = self.root / "platform"
        self.platform.mkdir()
        self.base = self.platform / "skill-manuals"
        self.ptr = self.base / "current"
        self.live = self.root / "live"
        self.rel = self.release("a")
        self.live.symlink_to(self.rel)

    def release(self, rev):
        release = self.root / ("rel-" + rev)
        shutil.copytree(ROOT / SKILLS.parent, release / SKILLS.parent, symlinks=True)
        # Git checkouts can be group-writable; model sealed release permissions.
        for f in [release, *release.rglob("*")]:
            f.chmod(0o755 if f.is_dir() else 0o644)
        (release / ".complete").write_text(json.dumps(
            {"sourceCommit": rev * 40, "schemaVersion": 2, "artifactSha256": rev * 64}))
        return release

    def send(self, rollback=False):
        return manuals.publish(self.rel, self.platform, self.live, self.rel.name[-1] * 40, rollback)

    def test_real_baseline_switch_rollback_and_no_writes_to_pinned_snapshots(self):
        first = self.send()
        old = self.ptr.resolve()
        self.assertRegex(first, "^[0-9a-f]{64}$")
        self.assertEqual(os.readlink(self.ptr), first)
        self.assertEqual((old / ".complete").read_bytes(), (first + "\n").encode())
        self.assertEqual(first, self.send())
        self.assertEqual({p.relative_to(old) for p in old.rglob("*") if p.name != ".complete"},
                         {p.relative_to(self.rel / SKILLS) for p in (self.rel / SKILLS).rglob("*")})
        for f in old.rglob("*"):
            self.assertEqual(f.stat().st_mode & 0o777, 0o555 if f.is_dir() else 0o444)
            if f.is_file() and f.name != ".complete":
                self.assertEqual(f.read_bytes(), (self.rel / SKILLS / f.relative_to(old)).read_bytes())

        previous, self.rel = self.rel, self.release("b")
        (self.rel / SKILLS / REF).write_text("new chapter")
        self.live.unlink()
        self.live.symlink_to(self.rel)
        self.assertNotEqual(first, self.send())
        self.assertEqual((self.ptr / REF).read_text(), "new chapter")
        self.assertEqual((old / REF).read_bytes(), (previous / SKILLS / REF).read_bytes())
        self.live.unlink()
        self.live.symlink_to(previous)
        self.rel = previous
        self.assertEqual(first, self.send(rollback=True))
        self.assertEqual(self.ptr.resolve(), old)
        self.assertEqual(len(list(self.base.iterdir())), 3)

    def test_bad_release_and_unapproved_or_missing_skill(self):
        first = self.send()
        with self.assertRaises(ValueError):
            manuals.publish(self.rel, self.platform, self.live, "e" * 40)
        skill = self.rel / SKILLS / "media-studio"
        other = skill.with_name("not-on-platform")
        skill.rename(other)
        with self.assertRaises(subprocess.CalledProcessError):
            self.send()
        self.assertEqual(os.readlink(self.ptr), first)
        other.rename(skill)
        (skill / "SKILL.md").write_text("")
        with self.assertRaisesRegex(ValueError, "empty skill manual"):
            self.send()
        self.assertEqual(os.readlink(self.ptr), first)
        self.live.unlink()
        self.live.symlink_to(self.platform)
        with self.assertRaisesRegex(ValueError, "not the serving release"):
            self.send(rollback=True)
        self.assertEqual(os.readlink(self.ptr), first)

    def test_untrusted_source_and_parent_do_not_escape(self):
        original = self.send()
        file = self.rel / SKILLS / REF
        file.chmod(0o666)
        with self.assertRaisesRegex(ValueError, "permissions"):
            self.send()
        file.unlink()
        file.symlink_to(self.root)
        with self.assertRaises(subprocess.CalledProcessError):
            self.send()
        self.assertEqual(os.readlink(self.ptr), original)
        folder = self.root / "elsewhere"
        self.base.rename(folder)
        self.base.symlink_to(folder)
        with self.assertRaises(ValueError):
            self.send()
        self.assertEqual(os.readlink(self.ptr), original)

    def test_corrupt_existing_snapshot_is_not_reused(self):
        self.send()
        version = self.ptr.resolve()
        self.ptr.unlink()
        marker = version / ".complete"
        marker.chmod(0o644)
        marker.write_text("a" * 64 + "\n")
        marker.chmod(0o444)
        with self.assertRaisesRegex(ValueError, "invalid snapshot marker"):
            self.send()
        self.assertFalse(self.ptr.is_symlink())
        (version / REF).chmod(0o555)
        with self.assertRaisesRegex(ValueError, "snapshot permissions"):
            self.send()

    def test_failed_copy_or_intervening_switch_never_exposes_half_tree(self):
        first = self.send()
        (self.rel / SKILLS / REF).write_text("different")
        with patch.object(Path, "write_bytes", side_effect=OSError("full")), self.assertRaises(OSError):
            self.send()
        self.assertEqual(os.readlink(self.ptr), first)
        self.assertEqual(len(list(self.base.iterdir())), 2)
        with patch.object(manuals, "check_live", side_effect=[None, ValueError("moved")]), self.assertRaisesRegex(ValueError, "moved"):
            self.send()
        self.assertEqual(os.readlink(self.ptr), first)

    def test_incompatible_rollback_detaches_future_manuals(self):
        first = self.send()
        shutil.rmtree(self.rel / SKILLS)
        with self.assertRaises(FileNotFoundError):
            self.send(rollback=True)
        self.assertFalse(self.ptr.is_symlink())
        self.assertTrue((self.base / first).exists())

    def test_budget_and_special_files(self):
        probe = self.root / "probe"
        probe.mkdir()
        special = probe / "special"
        os.mkfifo(special)
        with self.assertRaises(ValueError):
            manuals.snapshot(probe)
        special.unlink()
        with open(special, "wb") as f:
            f.truncate(8 * 1024**2 + 1)
        with self.assertRaisesRegex(ValueError, "size limit"):
            manuals.snapshot(probe)

    def test_postcommit_hook_and_cli_use_expected_live_sha(self):
        deploy = (ROOT / "scripts/deploy-v5-selfhost.sh").read_text()
        cutover = deploy.split("\ncmd_cutover() {", 1)[1]
        line = 'selfhost_publish_skill_manuals "$rel" "$head"'
        self.assertEqual(cutover.count(line), 1)
        self.assertLess(cutover.index("cutover_disarm_survivor"), cutover.index(line))
        self.assertLess(cutover.index("release_policy_finalize_forward"), cutover.index(line))
        self.assertLess(cutover.index(line), cutover.index("selfhost_turn_publish"))
        run = subprocess.run(["python3", "-I", "-B", str(manuals.__file__), str(self.rel),
                              str(self.platform), str(self.live), "a" * 40, "0"],
                             check=True, capture_output=True, text=True)
        self.assertIn(os.readlink(self.ptr), run.stdout)
