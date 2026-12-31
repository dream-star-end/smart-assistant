"""python3 -B test_bridge.py [--upstream /absolute/path/to/verified/plugins]"""
import base64
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import bridge

HERE = Path(__file__).resolve().parent
BOARD_ID = "fe753064-9eb0-4cb0-a301-7f973401c403"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")


def cli(home, command, payload):
    return subprocess.run([sys.executable, "-I", "-B", str(HERE / "bridge.py"), command],
                          env={"HOME": str(home)}, text=True, capture_output=True,
                          input=payload if isinstance(payload, str) else json.dumps(payload), timeout=24)


class BridgeChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.root = self.home / ".openclaude" / "codex-studio"
        self.upstream = self.root / "upstream"
        self.upstream.mkdir(parents=True)
        self.addCleanup(setattr, bridge, "ROOT", bridge.ROOT)
        bridge.ROOT = self.root

    def test_no_dynamic_tool_or_file_access(self):
        for command, args in [("resources/read", {}), ("board", {"action": "delete_items"}),
                              ("board", {"action": "read", "boardId": "../../x"}),
                              ("board", {"action": "open", "imagePath": "whatever"}),
                              ("board", {"action": "open", "title": "see https://example.org"}),
                              ("board", {"action": "begin_generation", "boardId": BOARD_ID,
                                         "items": [{"id": "../file"}]}),
                              ("board", {"action": "begin_generation", "boardId": BOARD_ID,
                                         "items": [{"id": "same"}, {"id": "same"}]})]:
            with self.subTest(args=args), self.assertRaises(bridge.Rejected):
                bridge.validate(command, args)

    def test_chart_table_require_sql_and_bounded_inline_rows(self):
        base = {"title": "A", "source": {"query": {"sql": "SELECT 1 AS n"}}, "rows": [{"n": 1}]}
        for patch in [{"rows": [{"n": float("nan")}]}, {"source": {}}, {"rows": [1]},
                      {"rows": [{"n": 1}] * 501}, {"source": {"query": {"sql": "SELECT 1", "url": "/etc"}}},
                      {"rows": [{"__proto__": 123}]}, {"path": "x"}, {"rows": [{"n": 2**60}]}]:
            with self.subTest(patch=list(patch)), self.assertRaises(bridge.Rejected):
                bridge.validate("table", {**base, **patch})

    def test_no_unpinned_execution_or_path_leaks(self):
        package = self.upstream / "creative-production" / "mcp"
        package.mkdir(parents=True)
        (package / "server.bundle.mjs").write_text("throw new Error('sensitive')")
        bad = cli(self.home, "board", {"action": "open", "title": "private"})
        self.assertNotEqual(bad.returncode, 0)
        self.assertEqual(json.loads(bad.stdout), {"ok": False, "error": "PIN_MISMATCH"})
        self.assertEqual(bad.stderr, "")
        oversized = cli(self.home, "board", "x" * (bridge.LIMIT + 1))
        self.assertNotEqual(oversized.returncode, 0)
        self.assertEqual(json.loads(oversized.stdout)["error"], "INPUT_LIMIT")

    def test_no_symlink_or_hardlink_to_private_files(self):
        generated = self.root.parent / "generated"
        generated.mkdir()
        original = self.home / "private.png"
        original.write_bytes(PNG)
        (generated / "symlink.png").symlink_to(original)
        os.link(original, generated / "hardlink.png")
        with self.assertRaises(bridge.Rejected):
            bridge.secure_tree(generated, [50])
        for path in [original, generated / "symlink.png", generated / "hardlink.png"]:
            with self.subTest(name=path.name), self.assertRaises((OSError, bridge.Rejected)):
                bridge.stage_image(str(path), self.root)
        self.assertEqual(original.read_bytes(), PNG)

    def test_cross_board_receipt_and_debug_metadata(self):
        data = {"action": "read", "boardId": BOARD_ID, "revision": 4, "itemCount": 1}
        board = {"boardId": BOARD_ID, "revision": 4, "items": [{"id": "ok", "asset": "sensitive"}]}
        ret = {"structuredContent": data, "_meta": {"widgetData": {"board": board, "trace": ["sensitive"]}}}
        with self.assertRaises(bridge.Rejected):
            bridge.receipt("board", {"action": "read", "boardId": "another"}, ret)
        self.assertNotIn("sensitive", json.dumps(bridge.receipt("board", data, ret)))


def real_mcp(self):
    for name in bridge.SERVERS:
        source = UPSTREAM / name
        shutil.copytree(source, self.upstream / name, symlinks=True)

    def run(mode, args):
        result = cli(self.home, mode, args)
        self.assertEqual(result.returncode, 0, result.stdout)
        payload = json.loads(result.stdout)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["tool"], bridge.TOOLS[mode])
        return payload["data"]

    sql = "SELECT 'a' AS category, 1 AS n UNION ALL SELECT 'b', 2"
    database = sqlite3.connect(":memory:")
    self.addCleanup(database.close)
    rows = [dict(zip(("category", "n"), row)) for row in database.execute(sql)]
    base = {"title": "Sample", "source": {"query": {"sql": sql}}}
    table = run("table", {**base, "rows": rows})
    self.assertEqual(table["result_table"]["rows"], rows)
    chart = run("chart", {**base, "table": {"rows": rows},
                          "chart": {"type": "bar", "fields": {"x": {"field": "category"}, "y": {"field": "n"}}}})
    self.assertEqual([(item["x"], item["y"]) for item in chart["data"]], [("a", 1), ("b", 2)])
    opened = run("board", {"action": "open", "title": "Test"})
    board = {"boardId": opened["boardId"]}
    self.assertEqual(run("board", {**board, "action": "read"})["revision"], 1)
    started = run("board", {**board, "action": "begin_generation", "items": [{"id": "test", "title": "Test"}]})
    self.assertEqual(started["revision"], 2)
    image = self.root.parent / "generated" / "sample.png"
    image.parent.mkdir()
    image.write_bytes(PNG)
    completed = run("board", {**board, "action": "complete_generation", "itemId": "test", "imagePath": str(image)})
    self.assertEqual(completed["revision"], 3)
    self.assertEqual(completed["items"][0]["generationState"], "ready")
    self.assertEqual(completed["items"], run("board", {**board, "action": "read"})["items"])


if __name__ == "__main__":
    if sys.argv[1:2] == ["--upstream"]:
        UPSTREAM = Path(sys.argv[2]).resolve(strict=True)
        del sys.argv[1:3]
        BridgeChecks.test_real_pinned_mcp = real_mcp
    unittest.main()
