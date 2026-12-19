#!/usr/bin/env python3
"""Unit and loopback end-to-end tests for Nano Banana 3 layers & SVG support (OCV5-1398).

Covers:
  - flow_bridge.py SVG sanitizer (XSS/XXE/external URL/SMIL/CSS stripping)
  - flow_bridge.py layers & svg CLI argv construction, JSON parsing, multi-file upload
  - oc-flow.py layers & svg subcommands against a local loopback mock master
"""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = Path(__file__).resolve().parent
BRIDGE_PATH = (HERE.parent / "flow_bridge.py").resolve()
OC_FLOW_PATH = (HERE.parents[1] / "agent-sandbox" / "platform-runtime" / "bin" / "oc-flow.py").resolve()

SPEC = importlib.util.spec_from_file_location("flow_bridge_under_test", BRIDGE_PATH)
assert SPEC and SPEC.loader
flow_bridge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(flow_bridge)

TINY_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\x0f\x00"
    b"\x00\x01\x01\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82"
)


class SvgSanitizerTests(unittest.TestCase):
    def test_mime_of_detects_svg_and_rejects_plain_text(self) -> None:
        self.assertEqual(flow_bridge.mime_of(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"), "image/svg+xml")
        self.assertEqual(
            flow_bridge.mime_of(b"\xef\xbb\xbf<?xml version='1.0'?><!-- c --><svg width='10'></svg>"),
            "image/svg+xml",
        )
        self.assertIsNone(flow_bridge.mime_of(b"<html><body>hello</body></html>"))
        self.assertIsNone(flow_bridge.mime_of(b"plain text not svg"))

    def test_strips_xss_xxe_active_elements_and_unsafe_urls(self) -> None:
        png_b64 = base64.b64encode(TINY_PNG).decode("ascii")
        dirty_svg = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
]>
<?xml-stylesheet type="text/xsl" href="https://evil.example/a.xsl"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
     width="512" height="512" onload="alert(1)">
  <script>alert('xss')</script>
  <iframe src="https://evil.example"></iframe>
  <foreignObject width="100" height="100"><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(2)"/></body></foreignObject>
  <object data="https://evil.example/obj"></object>
  <embed src="https://evil.example/emb"/>
  <animate attributeName="href" to="javascript:alert(3)"/>
  <style>@import url('https://evil.example/x.css'); .t {{ fill: red; background: url(https://evil.example/bg.png); }}</style>
  <g id="layer-bg" onclick="alert(4)">
    <image href="data:image/png;base64,{png_b64}" width="512" height="512"/>
    <image xlink:href="layer_01.png" width="512" height="512"/>
    <image href="javascript:alert(5)" width="10" height="10"/>
    <image href="vbscript:msgbox(1)" width="10" height="10"/>
    <image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" width="10" height="10"/>
    <image href="https://evil.example/leak.png" width="10" height="10"/>
    <text x="10" y="20" style="fill: url(#grad1); behavior: url(evil.htc);">&xxe;Hello</text>
  </g>
</svg>
""".encode("utf-8")

        clean = flow_bridge.sanitize_svg_bytes(dirty_svg).decode("utf-8")
        lower = clean.lower()
        for forbidden in (
            "<script",
            "<iframe",
            "foreignobject",
            "<object",
            "<embed",
            "<animate",
            "onload",
            "onclick",
            "onerror",
            "javascript:",
            "vbscript:",
            "<!doctype",
            "<!entity",
            "xml-stylesheet",
            "data:image/svg+xml",
            "https://evil.example",
            "@import",
            "behavior:",
            "&xxe;",
        ):
            self.assertNotIn(forbidden, lower, f"forbidden token remained: {forbidden}")

        self.assertIn(f"data:image/png;base64,{png_b64}", clean)
        self.assertIn("layer_01.png", clean)
        self.assertIn("url(#grad1)", clean)
        self.assertIn("Hello", clean)

    def test_rejects_non_svg_root_and_nul_bytes(self) -> None:
        with self.assertRaises(flow_bridge.Failure):
            flow_bridge.sanitize_svg_bytes(b"<html><body>hi</body></html>")
        with self.assertRaises(flow_bridge.Failure):
            flow_bridge.sanitize_svg_bytes(b"<svg>\x00</svg>")


class FakeClient:
    def __init__(self, sources: dict[int, bytes]) -> None:
        self.sources = sources
        self.uploads: dict[tuple[int, int], tuple[bytes, str]] = {}
        self.studio = None

    def open(self, method: str, path: str, data=None, headers=None, timeout=25):
        import io

        assert method == "GET"
        idx = int(path.rsplit("/", 1)[1])
        raw = self.sources[idx]

        class Resp:
            status = 200
            headers = {}

            def __init__(self, payload: bytes) -> None:
                self._buf = io.BytesIO(payload)

            def read1(self, n: int) -> bytes:
                return self._buf.read(n)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        return Resp(raw)

    def call(self, method: str, path: str, data=None, headers=None, timeout=25):
        if method == "PUT":
            # /jobs/<id>/files/<idx>/chunks/<n>
            parts = path.strip("/").split("/")
            f_idx = int(parts[3])
            c_idx = int(parts[5])
            self.uploads[(f_idx, c_idx)] = (data, headers["X-Chunk-Sha256"])
            return {"ok": True}
        return {"cancel": False}


class BridgeLayersAndSvgGenerationTests(unittest.TestCase):
    def _make_fake_gflow(self, root: Path, argv_log: Path) -> Path:
        script = root / "fake-gflow"
        png_b64 = base64.b64encode(TINY_PNG).decode("ascii")
        script.write_text(
            textwrap.dedent(
                f"""\
                #!/usr/bin/env python3
                import base64, json, sys
                from pathlib import Path

                argv = sys.argv[1:]
                Path({str(argv_log)!r}).write_text(json.dumps(argv), encoding="utf-8")
                out_dir = Path(argv[argv.index("--out-dir") + 1])
                out_dir.mkdir(parents=True, exist_ok=True)
                png = base64.b64decode({png_b64!r})

                if argv[:2] == ["image", "layers"]:
                    p0 = out_dir / "layer_00_bg.png"
                    p1 = out_dir / "layer_01_fg.png"
                    p2 = out_dir / "layer_02_fx.png"
                    p0.write_bytes(png + b"bg")
                    p1.write_bytes(png + b"fg")
                    p2.write_bytes(png + b"fx")
                    print(json.dumps({{
                        "status": "ok",
                        "project_id": "proj-layers-1",
                        "source_media_id": "src-mid-1",
                        "workflow_id": "wf-1",
                        "collection_id": "col-1",
                        "out_dir": str(out_dir),
                        "layers": [
                            {{"index": 1, "media_id": "m1", "workflow_id": "wf-1", "mime_type": "image/png", "dimensions": [1, 1], "path": str(p1)}},
                            {{"index": 0, "media_id": "m0", "workflow_id": "wf-1", "mime_type": "image/png", "dimensions": [1, 1], "path": str(p0)}},
                            {{"index": 2, "media_id": "m2", "workflow_id": "wf-1", "mime_type": "image/png", "dimensions": [1, 1], "path": str(p2)}},
                        ],
                    }}))
                elif argv[:2] == ["image", "svg"]:
                    svg_file = out_dir / "poster.svg"
                    l0 = out_dir / "layer_00.png"
                    l1 = out_dir / "layer_01.png"
                    l0.write_bytes(png + b"s0")
                    l1.write_bytes(png + b"s1")
                    svg_file.write_text(
                        '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>'
                        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">'
                        '<script>alert(2)</script>'
                        '<image href="data:image/png;base64,{png_b64}" width="1" height="1"/>'
                        '<text x="0" y="10">&x;TOKYO</text></svg>',
                        encoding="utf-8",
                    )
                    print(json.dumps({{
                        "status": "ok",
                        "project_id": "proj-svg-1",
                        "media_id": "svg-mid-0",
                        "svg_path": str(svg_file),
                        "embedded": "--embed" in argv,
                        "out_dir": str(out_dir),
                        "layers": [
                            {{"filename": "layer_00.png", "media_id": "sm0", "mime_type": "image/png", "path": str(l0)}},
                            {{"filename": "layer_01.png", "media_id": "sm1", "mime_type": "image/png", "path": str(l1)}},
                        ],
                    }}))
                else:
                    sys.exit(2)
                """
            ),
            encoding="utf-8",
        )
        script.chmod(script.stat().st_mode | stat.S_IXUSR)
        return script

    def test_generate_layers_cli_args_ordering_and_uploads(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td).resolve()
            argv_log = tmp / "argv.json"
            cli = self._make_fake_gflow(tmp, argv_log)
            client = FakeClient({0: TINY_PNG})
            job = {
                "job_id": f"fj_{uuid.uuid4()}",
                "job_nonce": "nonce-1",
                "kind": "image",
                "mode": "layers",
                "model": "nano3",
                "prompt": "Split background and subject",
                "aspect": "16:9",
                "timeout_sec": 60,
                "source_refs": [
                    {
                        "idx": 0,
                        "mime": "image/png",
                        "bytes": len(TINY_PNG),
                        "sha256": hashlib.sha256(TINY_PNG).hexdigest(),
                        "role": "base",
                    }
                ],
            }
            asgn = flow_bridge.Assignment(client, job, threading.Event(), 15, dict(flow_bridge.LIMITS))
            work_root = tmp / "job"
            work_root.mkdir()
            res = asgn.generate(str(cli), "acct1", work_root)
            argv = json.loads(argv_log.read_text(encoding="utf-8"))
            self.assertEqual(argv[:4], ["image", "layers", "--profile", "acct1"])
            self.assertIn("--prompt", argv)
            self.assertIn("Split background and subject", argv)
            self.assertEqual(res["ok"], True)
            self.assertEqual(res["flow_credits"], 0)
            self.assertEqual(res["flow_project_id"], "proj-layers-1")
            self.assertEqual(res["flow_media_ids"], ["m0", "m1", "m2"])
            self.assertEqual(len(res["files"]), 3)
            self.assertEqual([f["layer_index"] for f in res["files"]], [0, 1, 2])
            self.assertEqual([f["name"] for f in res["files"]], ["layer_00_bg.png", "layer_01_fg.png", "layer_02_fx.png"])

    def test_generate_svg_sanitizes_before_upload_and_supports_14_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td).resolve()
            argv_log = tmp / "argv.json"
            cli = self._make_fake_gflow(tmp, argv_log)
            sources = {i: TINY_PNG + bytes([i]) for i in range(14)}
            client = FakeClient(sources)
            refs = [
                {
                    "idx": i,
                    "mime": "image/png",
                    "bytes": len(sources[i]),
                    "sha256": hashlib.sha256(sources[i]).hexdigest(),
                    "role": "base" if i == 0 else "ref",
                }
                for i in range(14)
            ]
            job = {
                "job_id": f"fj_{uuid.uuid4()}",
                "job_nonce": "nonce-2",
                "kind": "image",
                "mode": "svg",
                "model": "nano3",
                "prompt": "TOKYO COFFEE poster",
                "aspect": "3:4",
                "embed_svg": True,
                "timeout_sec": 60,
                "source_refs": refs,
            }
            asgn = flow_bridge.Assignment(client, job, threading.Event(), 15, dict(flow_bridge.LIMITS))
            work_root = tmp / "job"
            work_root.mkdir()
            res = asgn.generate(str(cli), "acct1", work_root)
            argv = json.loads(argv_log.read_text(encoding="utf-8"))
            self.assertEqual(argv[:4], ["image", "svg", "--profile", "acct1"])
            self.assertIn("--aspect", argv)
            self.assertIn("3:4", argv)
            self.assertIn("--embed", argv)
            self.assertEqual(argv.count("--image"), 1)
            self.assertEqual(argv.count("--ref"), 13)
            self.assertEqual(res["ok"], True)
            self.assertEqual(len(res["files"]), 3)
            self.assertEqual(res["files"][0]["mime"], "image/svg+xml")
            self.assertEqual(res["files"][0]["name"], "poster.svg")
            self.assertEqual(res["files"][0]["layer_index"], 0)
            uploaded_svg, uploaded_sha = client.uploads[(0, 0)]
            self.assertEqual(uploaded_sha, res["files"][0]["sha256"])
            self.assertNotIn(b"<script", uploaded_svg.lower())
            self.assertNotIn(b"onload", uploaded_svg.lower())
            self.assertNotIn(b"<!doctype", uploaded_svg.lower())
            self.assertIn(b"TOKYO", uploaded_svg)

    def test_rejects_studio_browser_for_layers_and_svg(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td).resolve()
            client = FakeClient({0: TINY_PNG})
            job = {
                "job_id": f"fj_{uuid.uuid4()}",
                "job_nonce": "nonce-3",
                "studio_browser": True,
                "kind": "image",
                "mode": "layers",
                "model": "nano3",
                "prompt": "",
                "aspect": "16:9",
                "timeout_sec": 60,
                "source_refs": [
                    {
                        "idx": 0,
                        "mime": "image/png",
                        "bytes": len(TINY_PNG),
                        "sha256": hashlib.sha256(TINY_PNG).hexdigest(),
                    }
                ],
            }
            asgn = flow_bridge.Assignment(client, job, threading.Event(), 15, dict(flow_bridge.LIMITS))
            with self.assertRaises(flow_bridge.Failure) as ctx:
                asgn.generate("/bin/true", "acct1", tmp)
            self.assertEqual(str(ctx.exception), "FLOW_INVALID_INPUT")


class OcFlowCliLayersSvgTests(unittest.TestCase):
    def test_oc_flow_layers_and_svg_subcommands(self) -> None:
        received_posts: list[dict] = []
        job_id = f"fj_{uuid.uuid4()}"
        clean_svg = b'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><text>OK</text></svg>'
        file_map = {
            0: (clean_svg, "image/svg+xml", "poster.svg", 0),
            1: (TINY_PNG, "image/png", "layer_01.png", 1),
        }

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def _send(self, code: int, body: bytes, content_type: str = "application/json"):
                self.send_response(code)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if self.path == "/internal/v3/flow-media/status":
                    self._send(200, json.dumps({"enabled": True, "bridge_online": True}).encode())
                    return
                if self.path.startswith(f"/internal/v3/flow-media/jobs/{job_id}/files/"):
                    idx = int(self.path.rsplit("/", 1)[1])
                    raw, mime, _, _ = file_map[idx]
                    self._send(200, raw, mime)
                    return
                if self.path.startswith(f"/internal/v3/flow-media/jobs/{job_id}"):
                    files = [
                        {
                            "idx": idx,
                            "mime": mime,
                            "bytes": len(raw),
                            "sha256": hashlib.sha256(raw).hexdigest(),
                            "name": name,
                            "layer_index": lidx,
                        }
                        for idx, (raw, mime, name, lidx) in file_map.items()
                    ]
                    self._send(
                        200,
                        json.dumps({
                            "job_id": job_id,
                            "kind": "image",
                            "mode": received_posts[-1]["mode"],
                            "model": "nano3",
                            "aspect": "3:4",
                            "status": "succeeded",
                            "files": files,
                            "cost_credits": 10,
                            "debited_credits": 10,
                            "flow_credits": 0,
                            "flow_media_ids": ["m0", "m1"],
                            "flow_project_id": "p1",
                        }).encode(),
                    )
                    return
                self._send(404, b"{}")

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                received_posts.append(body)
                self._send(202, json.dumps({"job_id": job_id, "status": "queued", "price_credits": 10}).encode())

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as td:
                tmp = Path(td)
                src_img = tmp / "input.png"
                src_img.write_bytes(TINY_PNG)
                out_dir = tmp / "out"
                env = {
                    **os.environ,
                    "OPENCLAUDE_V3_MASTER_BASE_URL": f"http://127.0.0.1:{port}",
                    "OPENCLAUDE_V3_CONTAINER_TOKEN": "tok-test",
                }

                # Test `oc-flow layers`
                proc_layers = subprocess.run(
                    [sys.executable, str(OC_FLOW_PATH), "layers", str(src_img), "--prompt", "Split bg", "--out-dir", str(out_dir), "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc_layers.returncode, 0, proc_layers.stderr)
                self.assertEqual(received_posts[-1]["mode"], "layers")
                self.assertEqual(received_posts[-1]["model"], "nano3")
                self.assertEqual(len(received_posts[-1]["sources"]), 1)
                self.assertEqual(received_posts[-1]["sources"][0]["role"], "base")

                # Test `oc-flow svg`
                proc_svg = subprocess.run(
                    [
                        sys.executable,
                        str(OC_FLOW_PATH),
                        "svg",
                        "Poster",
                        "--image",
                        str(src_img),
                        "--ref",
                        str(src_img),
                        "--aspect",
                        "3:4",
                        "--no-embed",
                        "--out-dir",
                        str(out_dir),
                        "--json",
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc_svg.returncode, 0, proc_svg.stderr)
                self.assertEqual(received_posts[-1]["mode"], "svg")
                self.assertEqual(received_posts[-1]["embed_svg"], False)
                self.assertEqual(received_posts[-1]["aspect"], "3:4")
                self.assertEqual([s["role"] for s in received_posts[-1]["sources"]], ["base", "ref"])
                out_json = json.loads(proc_svg.stdout)
                self.assertTrue(out_json["ok"])
                self.assertTrue(out_json["svg_file"].endswith(".svg"))
                self.assertEqual(len(out_json["files"]), 2)
                self.assertEqual(Path(out_json["svg_file"]).read_bytes(), clean_svg)
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
