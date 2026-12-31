import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from contextlib import redirect_stdout

import studio


class BundleChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name).resolve()

    def test_adapters_match_fixed_market_and_have_no_startup_services(self):
        root = studio.SOURCE / "market"
        self.assertEqual(studio.digest(root), studio.MARKET_DIGEST)
        meta = json.loads((root / ".agents/plugins/marketplace.json").read_bytes())
        self.assertEqual({entry["name"] for entry in meta["plugins"]}, set(studio.PINS) | {"clarvy-svg-3d"})
        for entry in meta["plugins"]:
            plugin = root / "plugins" / entry["name"]
            self.assertEqual(set(p.relative_to(plugin).as_posix() for p in plugin.rglob("*") if p.is_file()),
                             {"skills/index/SKILL.md", ".codex-plugin/plugin.json"})

    def test_reject_archive_traversal_links_and_missing_files(self):
        for filename, kind in [("../../../../outside", tarfile.REGTYPE), ("link", tarfile.SYMTYPE),
                               ("hard", tarfile.LNKTYPE), ("empty", tarfile.REGTYPE)]:
            with self.subTest(filename=filename):
                path = self.dir / "sample.tgz"
                with tarfile.open(path, "w:gz") as stream:
                    info = tarfile.TarInfo(f"plugins-{studio.COMMIT}/plugins/product-design/{filename}")
                    info.type = kind
                    stream.addfile(info)
                with self.assertRaises((ValueError, FileNotFoundError)):
                    studio.extract(path, self.dir / "stage")
                self.assertFalse((self.dir / "outside").exists())

    def test_digest_covers_name_content_and_links(self):
        path = self.dir / "a"
        path.write_bytes(b"x")
        digest = studio.digest(self.dir)
        path.write_bytes(b"y")
        self.assertNotEqual(studio.digest(self.dir), digest)
        path.write_bytes(b"x")
        path.rename(self.dir / "b")
        self.assertNotEqual(studio.digest(self.dir), digest)
        os.symlink(self.dir / "b", path)
        with self.assertRaises(ValueError):
            studio.digest(self.dir)

    def test_catalog_diff_is_metadata_only(self):
        file = self.dir / "catalog.json"
        file.write_text(json.dumps({"name": "openai-curated", "plugins": [
            {"name": "product-design"}, {"name": "new-entry"}, {"name": "../bad"}]}))
        stream = io.StringIO()
        with redirect_stdout(stream):
            studio.compare(file)
        report = json.loads(stream.getvalue())
        self.assertEqual(report["reviewOnly"], ["new-entry"])
        self.assertEqual(report["inPublicIndex"], ["product-design"])
        with self.assertRaises(ValueError):
            studio.guide("product-design", "../etc")


if __name__ == "__main__":
    unittest.main()
