#!/usr/bin/env python3
"""End-to-end tests for flow_bridge.py using stdlib unittest, a loopback mock
HTTP server aligned with packages/commercial/src/flow/{protocol,bridgeHttp,hub}.ts,
and an executable fake gflow CLI matching local gflow-cli 0.117.0 JSON schemas.

No external network access and no real Google Flow generations are performed.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import queue
import re
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = Path(__file__).resolve().parent
BRIDGE_PATH = Path(os.environ.get("FLOW_BRIDGE_PATH") or (HERE.parent / "flow_bridge.py")).resolve()

API_PREFIX = "/api/flow-bridge/v1"
TOKEN = "fbr_" + uuid.uuid4().hex  # local mock credential only
JOB_ID_RE = re.compile(r"^fj_[0-9a-f-]{36}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$", re.IGNORECASE)
CHUNK_MAX_BYTES = 4 * 1024 * 1024
PROFILES = ("default", "acct2")


def _png_bytes(size: int = 4096, seed: bytes = b"png") -> bytes:
    header = b"\x89PNG\r\n\x1a\n"
    assert size >= len(header)
    body = (seed * ((size - len(header)) // len(seed) + 1))[: size - len(header)]
    return header + body


def _mp4_bytes(size: int = 16384, seed: bytes = b"mp4data!") -> bytes:
    header = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"
    assert size >= len(header)
    body = (seed * ((size - len(header)) // len(seed) + 1))[: size - len(header)]
    return header + body


def _sniff_mime(head: bytes) -> str | None:
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:8] == b"ftyp":
        return "video/mp4"
    if head.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm"
    return None


def _pid_is_gone(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    try:
        stat_text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        state = stat_text.rsplit(")", 1)[1].split()[0]
        return state == "Z"
    except FileNotFoundError:
        return True


def _make_fake_gflow(script_path: Path) -> None:
    """Write an executable fake gflow CLI matching gflow-cli 0.117.0 JSON output."""
    shebang = f"#!{sys.executable}" if len(sys.executable) < 100 else "#!/usr/bin/env python3"
    code = textwrap.dedent(
        """\
        import hashlib
        import json
        import os
        from pathlib import Path
        import subprocess
        import sys
        import time


        def parse_flag(argv, name):
            if name in argv:
                idx = argv.index(name)
                if idx + 1 < len(argv):
                    return argv[idx + 1]
            return None


        def parse_multi_flag(argv, name):
            vals = []
            for idx, tok in enumerate(argv):
                if tok == name and idx + 1 < len(argv):
                    vals.append(argv[idx + 1])
            return vals


        def make_png(size, seed):
            head = b"\\x89PNG\\r\\n\\x1a\\n"
            body = (seed * ((size - len(head)) // len(seed) + 1))[: size - len(head)]
            return head + body


        def make_mp4(size, seed):
            head = b"\\x00\\x00\\x00\\x18ftypmp42\\x00\\x00\\x00\\x00mp42isom"
            body = (seed * ((size - len(head)) // len(seed) + 1))[: size - len(head)]
            return head + body


        def append_log(record):
            log_path = os.environ.get("FAKE_GFLOW_LOG")
            if not log_path:
                return
            with open(log_path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(record, ensure_ascii=False) + "\\n")


        def main():
            argv = sys.argv[1:]
            if len(argv) < 2:
                print("Usage: gflow <group> <cmd> ...", file=sys.stderr)
                return 2

            has_dd = "--" in argv
            dd_idx = argv.index("--") if has_dd else -1
            opts = argv[:dd_idx] if has_dd else argv
            positional = argv[dd_idx + 1 :] if has_dd else []

            group, sub = argv[0], argv[1]
            profile = parse_flag(opts, "--profile")
            has_json = "--json" in opts
            out_file = parse_flag(opts, "--out-file")
            out_dir = parse_flag(opts, "--out")

            sources_seen = []
            for flag in ("--initial-frame", "--end-frame", "--ref"):
                for p in parse_multi_flag(opts, flag):
                    data = Path(p).read_bytes()
                    sources_seen.append(
                        {
                            "flag": flag,
                            "path": p,
                            "bytes": len(data),
                            "sha256": hashlib.sha256(data).hexdigest(),
                        }
                    )

            record = {
                "ts": time.monotonic(),
                "pid": os.getpid(),
                "argv": argv,
                "group": group,
                "sub": sub,
                "profile": profile,
                "has_json": has_json,
                "has_double_dash": has_dd,
                "out_file": out_file,
                "out_dir": out_dir,
                "positional": positional,
                "sources": sources_seen,
            }
            append_log(record)

            # ---- Free recovery: gflow data download --out DIR --profile P --json -- ID ----
            if group == "data" and sub == "download":
                if not (has_json and profile and out_dir and has_dd and len(positional) == 1):
                    print("Usage: gflow data download --out DIR --profile PROFILE --json -- MEDIA_ID", file=sys.stderr)
                    return 2
                media_id = positional[0]
                if "fail" in media_id:
                    payload = {
                        "status": "fail",
                        "error": {
                            "type": "https://gflow-cli.dev/errors/media-download",
                            "title": "Generated media could not be downloaded",
                            "status": 502,
                            "detail": f"recovery download failed for {media_id!r}",
                            "remediation_hint": "Retry recovery later.",
                            "route": "flow-content.google",
                            "charged": "no",
                            "next_action": "retry",
                            "operation_id": media_id,
                            "docs": "gflow docs errors/media-download",
                            "class": "MediaDownloadError",
                            "exit_code": 6,
                            "exit_code_legacy": 6,
                            "retryable": True,
                        },
                    }
                    print(json.dumps(payload))
                    return 6
                target = Path(out_dir) / f"{media_id}.mp4"
                data = make_mp4(24576, f"rec:{media_id}:".encode("utf-8"))
                target.write_bytes(data)
                # Real gflow_cli/cli_data.py _run_download --json shape:
                print(
                    json.dumps(
                        {
                            "media_id": media_id,
                            "workflow_id": f"wf_{media_id}",
                            "profile": profile,
                            "project_id": "proj_recover_01",
                            "path": str(target.resolve()),
                            "bytes": len(data),
                        }
                    )
                )
                return 0

            # ---- Generation: image/video <mode> --out-file PATH --profile P --json ... -- PROMPT ----
            if group not in ("image", "video"):
                print(f"Unsupported group {group}", file=sys.stderr)
                return 2
            if not (has_json and profile and out_file and has_dd and len(positional) == 1):
                print("Missing required flags (--out-file/--profile/--json/-- PROMPT)", file=sys.stderr)
                return 2

            prompt = positional[0]
            model = parse_flag(opts, "--model") or ("nano3" if group == "image" else "omni-1.2-flash")
            aspect = parse_flag(opts, "--aspect") or "16:9"
            duration = parse_flag(opts, "--duration")

            if "[CANCEL_SLEEP:" in prompt:
                marker_path = prompt.split("[CANCEL_SLEEP:", 1)[1].split("]", 1)[0]
                child = subprocess.Popen(
                    [sys.executable, "-c", "import time; time.sleep(60)"],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                tmp_marker = Path(marker_path + ".tmp")
                tmp_marker.write_text(
                    json.dumps({"pid": os.getpid(), "child_pid": child.pid}),
                    encoding="utf-8",
                )
                os.replace(tmp_marker, marker_path)
                try:
                    time.sleep(60)
                finally:
                    if child.poll() is None:
                        child.terminate()
                return 0

            if "[SLOW_HEARTBEAT]" in prompt:
                time.sleep(2.4)

            if "[EXIT6_RECOVER:" in prompt:
                mid = prompt.split("[EXIT6_RECOVER:", 1)[1].split("]", 1)[0]
                # Real gflow_cli/json_output.py error_payload(MediaDownloadError) shape:
                payload = {
                    "status": "fail",
                    "error": {
                        "type": "https://gflow-cli.dev/errors/media-download",
                        "title": "Generated media could not be downloaded",
                        "status": 502,
                        "detail": f"video download answered HTTP 502 for {mid!r}",
                        "remediation_hint": (
                            f"The clip was generated and is safe in Flow — recover it for free "
                            f"with `gflow data download {mid}`."
                        ),
                        "route": "flow-content.google",
                        "charged": "yes",
                        "next_action": "reconcile",
                        "operation_id": mid,
                        "completed_media_ids": [mid],
                        "docs": "gflow docs errors/media-download",
                        "class": "MediaDownloadError",
                        "exit_code": 6,
                        "exit_code_legacy": 6,
                        "retryable": False,
                    },
                }
                print(json.dumps(payload))
                return 6

            out_path = Path(out_file)
            if group == "image":
                data = make_png(8192, f"img:{profile}:".encode("utf-8"))
                out_path.write_bytes(data)
                # Real gflow_cli/json_output.py image_result shape:
                payload = {
                    "status": "ok",
                    "command": f"image {sub}",
                    "project_id": "proj_img_01",
                    "model": model,
                    "count": 1,
                    "images": [
                        {
                            "media_name": "img_media_01",
                            "workflow_id": "wf_img_01",
                            "seed": 42,
                            "prompt": prompt,
                            "model_name_type": model.upper(),
                            "aspect_ratio": aspect,
                            "dimensions": {"width": 1024, "height": 576},
                            "fife_url": "https://example.invalid/fife",
                            "is_signed_url": True,
                            "local_path": str(out_path.resolve()),
                        }
                    ],
                    "route": "direct",
                    "visibility": None,
                    "retried": False,
                }
                if sources_seen:
                    payload["ref_count"] = len(sources_seen)
                print(json.dumps(payload))
                return 0

            # Video generation
            if "[MULTICHUNK]" in prompt:
                # 2 * 4 MiB + 12345 bytes -> 3 chunks (4 MiB, 4 MiB, 12345 bytes)
                size = 2 * 4 * 1024 * 1024 + 12345
                seed = b"VIDMULTI01234567"
            else:
                size = 16384
                seed = f"vid:{profile}:".encode("utf-8")
            data = make_mp4(size, seed)
            out_path.write_bytes(data)

            # Real gflow_cli/json_output.py video_result shape:
            payload = {
                "status": "ok",
                "command": f"video {sub}",
                "media_id": "vid_media_multi_01" if "[MULTICHUNK]" in prompt else "vid_media_01",
                "generation_status": "MEDIA_GENERATION_STATUS_COMPLETED",
                "succeeded": True,
                "local_path": str(out_path.resolve()),
                "failure_reasons": [],
                "error_message": None,
                "request": {
                    "model": model,
                    "mode": sub,
                    "aspect": aspect,
                    "duration": int(duration) if duration is not None else 5,
                    "resolution": None,
                    "count": 1,
                    "seed": None,
                },
                "route": "ui",
                "visibility": "headless",
                "retried": False,
            }
            if "[QUOTE_NULL]" in prompt:
                payload["quoted_credits"] = None
            elif "[QUOTE_OMIT]" in prompt:
                pass
            elif "[QUOTE_15]" in prompt:
                payload["quoted_credits"] = 15
            else:
                payload["quoted_credits"] = 15
            print(json.dumps(payload))
            return 0


        if __name__ == "__main__":
            sys.exit(main())
        """
    )
    script_path.write_text(shebang + "\n" + code, encoding="utf-8")
    script_path.chmod(0o755)


class MockFlowHubState:
    """In-memory mock of packages/commercial/src/flow/{bridgeHttp,hub}.ts."""

    def __init__(self, *, token: str = TOKEN, poll_hold_sec: int = 1, heartbeat_sec: int = 1):
        self.token = token
        self.poll_hold_sec = poll_hold_sec
        self.heartbeat_sec = heartbeat_sec
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)

        self.session_id: str | None = None
        self.superseded: set[str] = set()
        self.hellos: list[dict] = []
        self.polls: list[dict] = []
        self.poll_204_count = 0

        self.job_queue: queue.Queue[dict] = queue.Queue()
        self.jobs: dict[str, dict] = {}
        self.sources: dict[str, list[dict]] = {}
        self.source_interrupt_first: dict[tuple[str, int], int] = {}
        self.source_requests: dict[str, list[dict]] = {}

        self.heartbeats: dict[str, list[dict]] = {}
        self.cancel_after_hb: dict[str, int] = {}
        self.cancel_delivered: set[str] = set()

        self.chunks: dict[tuple[str, int], dict[int, bytes]] = {}
        self.chunk_events: dict[str, list[dict]] = {}
        self.results: dict[str, dict] = {}
        self.reassembled: dict[tuple[str, int], bytes] = {}
        self.protocol_errors: list[str] = []

    def enqueue_job(
        self,
        *,
        kind: str,
        mode: str,
        model: str,
        prompt: str,
        aspect: str = "16:9",
        duration_sec: int | None = None,
        max_flow_credits: int = 60,
        timeout_sec: int = 60,
        sources: list[dict] | None = None,
        interrupt_first_source_at: dict[int, int] | None = None,
        cancel_after_hb: int | None = None,
    ) -> dict:
        job_id = f"fj_{uuid.uuid4()}"
        job_nonce = uuid.uuid4().hex
        wire_refs = []
        stored_sources = []
        for idx, item in enumerate(sources or []):
            raw = item["bytes"]
            mime = item["mime"]
            sha = hashlib.sha256(raw).hexdigest()
            stored_sources.append({"bytes": raw, "mime": mime, "sha256": sha})
            ref = {"idx": idx, "mime": mime, "bytes": len(raw), "sha256": sha}
            if item.get("role"):
                ref["role"] = item["role"]
            wire_refs.append(ref)

        wire_job = {
            "job_id": job_id,
            "job_nonce": job_nonce,
            "kind": kind,
            "mode": mode,
            "model": model,
            "prompt": prompt,
            "aspect": aspect,
            "duration_sec": duration_sec,
            "max_flow_credits": max_flow_credits,
            "timeout_sec": timeout_sec,
            "source_refs": wire_refs,
        }
        with self.lock:
            self.jobs[job_id] = wire_job
            self.sources[job_id] = stored_sources
            if interrupt_first_source_at:
                for idx, cut in interrupt_first_source_at.items():
                    self.source_interrupt_first[(job_id, idx)] = cut
            if cancel_after_hb is not None:
                self.cancel_after_hb[job_id] = cancel_after_hb
        self.job_queue.put(wire_job)
        return wire_job

    def wait_for(self, predicate, timeout: float = 15.0) -> bool:
        deadline = time.monotonic() + timeout
        with self.cond:
            while not predicate():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self.cond.wait(timeout=min(remaining, 0.2))
            return True

    def wait_result(self, job_id: str, timeout: float = 20.0) -> dict | None:
        self.wait_for(lambda: job_id in self.results, timeout=timeout)
        with self.lock:
            return self.results.get(job_id)


def _start_mock_server(state: MockFlowHubState) -> tuple[ThreadingHTTPServer, str]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            return

        def _send_json(self, status: int, obj: dict):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True

        def _send_err(self, status: int, code: str, message: str):
            self._send_json(
                status,
                {"error": {"code": code, "message": message, "retryable": False, "request_id": "req-test"}},
            )

        def _read_body(self) -> bytes:
            length = int(self.headers.get("Content-Length") or 0)
            return self.rfile.read(length) if length > 0 else b""

        def _check_auth(self) -> bool:
            if self.headers.get("Authorization") != f"Bearer {state.token}":
                self._read_body()
                self._send_err(401, "UNAUTHORIZED", "invalid or revoked bridge token")
                return False
            return True

        def _check_session(self) -> bool:
            sid = (self.headers.get("X-Flow-Bridge-Session") or "").strip()
            with state.lock:
                if sid in state.superseded:
                    self._read_body()
                    self._send_err(409, "SUPERSEDED", "bridge session superseded")
                    return False
                if not sid or sid != state.session_id:
                    self._read_body()
                    self._send_err(400, "SESSION_UNKNOWN", "unknown bridge session")
                    return False
            return True

        def do_POST(self):
            if not self.path.startswith(API_PREFIX + "/"):
                self._read_body()
                return self._send_err(404, "NOT_FOUND", "not found")
            if not self._check_auth():
                return

            sub = self.path[len(API_PREFIX) :]
            raw = self._read_body()

            if sub == "/hello":
                body = json.loads(raw.decode("utf-8")) if raw else {}
                with state.cond:
                    if state.session_id:
                        state.superseded.add(state.session_id)
                    sid = f"fbs_{uuid.uuid4().hex}"
                    state.session_id = sid
                    state.hellos.append(body)
                    state.cond.notify_all()
                return self._send_json(
                    200,
                    {
                        "session_id": sid,
                        "poll_hold_sec": state.poll_hold_sec,
                        "heartbeat_sec": state.heartbeat_sec,
                        "max_concurrency": 1,
                        "limits": {
                            "prompt_max_chars": 4000,
                            "max_source_images": 7,
                            "source_max_bytes": 10 * 1024 * 1024,
                            "chunk_max_bytes": CHUNK_MAX_BYTES,
                            "result_max_bytes": 120 * 1024 * 1024,
                            "max_result_files": 4,
                            "poll_hold_sec": state.poll_hold_sec,
                            "heartbeat_sec": state.heartbeat_sec,
                            "default_timeout_sec": 420,
                            "max_timeout_sec": 600,
                        },
                    },
                )

            if not self._check_session():
                return

            if sub == "/poll":
                with state.lock:
                    state.polls.append({"method": "POST", "session": self.headers.get("X-Flow-Bridge-Session")})
                try:
                    job = state.job_queue.get(timeout=0.25)
                except queue.Empty:
                    with state.cond:
                        state.poll_204_count += 1
                        state.cond.notify_all()
                    self.send_response(204)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.close_connection = True
                    return
                return self._send_json(200, {"job": job})

            hb_match = re.fullmatch(r"/jobs/([^/]+)/heartbeat", sub)
            if hb_match:
                job_id = hb_match.group(1)
                if not JOB_ID_RE.fullmatch(job_id):
                    return self._send_err(400, "INVALID_JOB_ID", "invalid job id")
                body = json.loads(raw.decode("utf-8")) if raw else {}
                body_nonce = (body.get("job_nonce") or "").strip() if isinstance(body, dict) else ""
                header_nonce = (self.headers.get("X-Job-Nonce") or "").strip()
                nonce = body_nonce or header_nonce
                with state.cond:
                    job = state.jobs.get(job_id)
                    if not job or nonce != job["job_nonce"]:
                        return self._send_json(200, {"cancel": True})
                    events = state.heartbeats.setdefault(job_id, [])
                    seq = len(events) + 1
                    events.append(
                        {
                            "seq": seq,
                            "ts": time.monotonic(),
                            "body_nonce": body_nonce,
                            "header_nonce": header_nonce,
                        }
                    )
                    cancel_after = state.cancel_after_hb.get(job_id)
                    cancel = cancel_after is not None and seq >= cancel_after
                    if cancel:
                        state.cancel_delivered.add(job_id)
                    state.cond.notify_all()
                return self._send_json(200, {"cancel": cancel})

            res_match = re.fullmatch(r"/jobs/([^/]+)/result", sub)
            if res_match:
                job_id = res_match.group(1)
                if not JOB_ID_RE.fullmatch(job_id):
                    return self._send_err(400, "INVALID_JOB_ID", "invalid job id")
                body = json.loads(raw.decode("utf-8"))
                with state.cond:
                    job = state.jobs.get(job_id)
                    if not job or body.get("job_nonce") != job["job_nonce"]:
                        return self._send_err(410, "JOB_GONE", "job nonce mismatch")
                    if body.get("ok"):
                        declared = body.get("files") or []
                        if not declared:
                            return self._send_err(400, "FLOW_RESULT_INVALID", "missing result files")
                        for spec in declared:
                            fidx = spec["idx"]
                            cmap = state.chunks.get((job_id, fidx))
                            if not cmap or len(cmap) != spec["chunks"]:
                                return self._send_err(400, "FLOW_RESULT_INCOMPLETE", "missing chunks")
                            parts = []
                            for cidx in range(spec["chunks"]):
                                if cidx not in cmap:
                                    return self._send_err(400, "FLOW_RESULT_INCOMPLETE", f"missing chunk {cidx}")
                                parts.append(cmap[cidx])
                            full = b"".join(parts)
                            if len(full) != spec["bytes"] or hashlib.sha256(full).hexdigest() != spec["sha256"].lower():
                                return self._send_err(400, "FLOW_RESULT_CORRUPT", "full file sha256 mismatch")
                            detected = _sniff_mime(full[:16])
                            if not detected or not detected.startswith(job["kind"] + "/"):
                                return self._send_err(400, "FLOW_RESULT_CORRUPT", f"bad mime {detected}")
                            state.reassembled[(job_id, fidx)] = full
                    state.results[job_id] = body
                    state.cond.notify_all()
                return self._send_json(200, {"ok": True})

            return self._send_err(404, "NOT_FOUND", "not found")

        def do_GET(self):
            if not self.path.startswith(API_PREFIX + "/"):
                return self._send_err(404, "NOT_FOUND", "not found")
            if not self._check_auth():
                return
            if not self._check_session():
                return

            sub = self.path[len(API_PREFIX) :]
            src_match = re.fullmatch(r"/jobs/([^/]+)/sources/(\d+)", sub)
            if not src_match:
                return self._send_err(404, "NOT_FOUND", "not found")

            job_id, idx = src_match.group(1), int(src_match.group(2))
            if not JOB_ID_RE.fullmatch(job_id):
                return self._send_err(400, "INVALID_JOB_ID", "invalid job id")
            nonce = (self.headers.get("X-Job-Nonce") or "").strip()
            range_hdr = self.headers.get("Range")

            with state.lock:
                job = state.jobs.get(job_id)
                if not job or nonce != job["job_nonce"]:
                    return self._send_err(410, "JOB_GONE", "invalid nonce")
                src_list = state.sources.get(job_id) or []
                if idx < 0 or idx >= len(src_list):
                    return self._send_err(404, "SOURCE_NOT_FOUND", "source not found")
                src = src_list[idx]
                cut = state.source_interrupt_first.pop((job_id, idx), None)

            data = src["bytes"]
            total = len(data)

            if cut is not None:
                # Simulate mid-stream connection drop on first response (HTTP 200 with full Content-Length).
                with state.lock:
                    state.source_requests.setdefault(job_id, []).append(
                        {"idx": idx, "range": range_hdr, "status": 200, "sent_bytes": cut, "interrupted": True}
                    )
                self.send_response(200)
                self.send_header("Content-Type", src["mime"])
                self.send_header("X-Source-Sha256", src["sha256"])
                self.send_header("X-Source-Bytes", str(total))
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(total))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(data[:cut])
                self.wfile.flush()
                self.close_connection = True
                return

            if range_hdr:
                m = re.fullmatch(r"bytes=(\d+)-(\d*)", range_hdr.strip())
                if not m:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{total}")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.close_connection = True
                    return
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else total - 1
                if start >= total or end < start:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{total}")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.close_connection = True
                    return
                end = min(end, total - 1)
                part = data[start : end + 1]
                cr = f"bytes {start}-{end}/{total}"
                with state.lock:
                    state.source_requests.setdefault(job_id, []).append(
                        {
                            "idx": idx,
                            "range": range_hdr,
                            "status": 206,
                            "content_range": cr,
                            "sent_bytes": len(part),
                            "interrupted": False,
                        }
                    )
                self.send_response(206)
                self.send_header("Content-Type", src["mime"])
                self.send_header("X-Source-Sha256", src["sha256"])
                self.send_header("X-Source-Bytes", str(total))
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Range", cr)
                self.send_header("Content-Length", str(len(part)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(part)
                self.close_connection = True
                return

            with state.lock:
                state.source_requests.setdefault(job_id, []).append(
                    {"idx": idx, "range": None, "status": 200, "sent_bytes": total, "interrupted": False}
                )
            self.send_response(200)
            self.send_header("Content-Type", src["mime"])
            self.send_header("X-Source-Sha256", src["sha256"])
            self.send_header("X-Source-Bytes", str(total))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(total))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)
            self.close_connection = True

        def do_PUT(self):
            if not self.path.startswith(API_PREFIX + "/"):
                self._read_body()
                return self._send_err(404, "NOT_FOUND", "not found")
            if not self._check_auth():
                return
            if not self._check_session():
                return

            sub = self.path[len(API_PREFIX) :]
            chunk_match = re.fullmatch(r"/jobs/([^/]+)/files/(\d+)/chunks/(\d+)", sub)
            if not chunk_match:
                self._read_body()
                return self._send_err(404, "NOT_FOUND", "not found")

            job_id = chunk_match.group(1)
            file_idx = int(chunk_match.group(2))
            chunk_idx = int(chunk_match.group(3))
            if not JOB_ID_RE.fullmatch(job_id):
                self._read_body()
                return self._send_err(400, "INVALID_JOB_ID", "invalid job id")

            nonce = (self.headers.get("X-Job-Nonce") or "").strip()
            sha_hdr = (self.headers.get("X-Chunk-Sha256") or "").strip()
            data = self._read_body()

            if not SHA256_RE.fullmatch(sha_hdr):
                return self._send_err(400, "FLOW_INVALID_CHUNK", "missing or invalid X-Chunk-Sha256")
            if len(data) == 0 or len(data) > CHUNK_MAX_BYTES:
                return self._send_err(400, "FLOW_INVALID_CHUNK", "chunk size out of range")
            actual_sha = hashlib.sha256(data).hexdigest()
            if actual_sha != sha_hdr.lower():
                return self._send_err(400, "FLOW_CHUNK_CORRUPT", "chunk sha256 mismatch")

            with state.lock:
                job = state.jobs.get(job_id)
                if not job or nonce != job["job_nonce"]:
                    return self._send_err(410, "JOB_GONE", "job nonce mismatch")
                state.chunks.setdefault((job_id, file_idx), {})[chunk_idx] = data
                state.chunk_events.setdefault(job_id, []).append(
                    {
                        "file_idx": file_idx,
                        "chunk_idx": chunk_idx,
                        "bytes": len(data),
                        "sha256": actual_sha,
                        "header_sha256": sha_hdr.lower(),
                        "nonce": nonce,
                    }
                )
            return self._send_json(200, {"ok": True})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    srv.daemon_threads = True
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, f"http://127.0.0.1:{srv.server_port}"


def _run_set_token(state_dir: Path, token: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(BRIDGE_PATH), "set-token", "--state-dir", str(state_dir)],
        input=token + "\n",
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=15,
    )


def _read_gflow_log(log_path: Path) -> list[dict]:
    if not log_path.exists():
        return []
    lines = [line for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    return [json.loads(line) for line in lines]


class TestSetTokenAndLifecycle(unittest.TestCase):
    def test_set_token_via_stdin_rejects_bad_and_writes_private_file(self):
        with tempfile.TemporaryDirectory(prefix="flow-bridge-tok-") as tmp:
            state_dir = Path(tmp) / "state"
            bad = _run_set_token(state_dir, "not_a_valid_token")
            self.assertNotEqual(bad.returncode, 0)
            self.assertFalse((state_dir / "token").exists())

            ok = _run_set_token(state_dir, TOKEN)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            tok_path = state_dir / "token"
            self.assertTrue(tok_path.is_file())
            self.assertEqual(tok_path.read_text(encoding="utf-8").strip(), TOKEN)
            self.assertEqual(stat.S_IMODE(tok_path.stat().st_mode) & 0o077, 0)
            self.assertEqual(stat.S_IMODE(state_dir.stat().st_mode) & 0o077, 0)

    def test_background_start_stop_and_offline_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state"
            self.assertEqual(_run_set_token(state, TOKEN).returncode, 0)
            hub = MockFlowHubState()
            srv, url = _start_mock_server(hub)

            def command(name, *args):
                return subprocess.run([sys.executable, str(BRIDGE_PATH), name, "--state-dir", str(state), *args],
                                      capture_output=True, text=True, timeout=10)

            try:
                cfg = ("--server", url, "--flow-cli", sys.executable, "--profiles", ",".join(PROFILES))
                self.assertEqual(command("check", *cfg).returncode, 0)
                self.assertFalse(hub.hellos)
                started = command("start", *cfg)
                self.assertEqual(started.returncode, 0, started.stderr)
                self.assertTrue(hub.wait_for(lambda: bool(hub.hellos), timeout=5))
                self.assertEqual(command("status").returncode, 0)
                self.assertNotEqual(command("start", *cfg).returncode, 0)
            finally:
                stopped = command("stop")
                srv.shutdown()
                srv.server_close()
            self.assertEqual(stopped.returncode, 0, stopped.stderr)
            self.assertNotEqual(command("status").returncode, 0)

    def test_foreground_hello_poll_204_and_clean_sigterm(self):
        with tempfile.TemporaryDirectory(prefix="flow-bridge-life-") as tmp:
            tmp_path = Path(tmp)
            state_dir = tmp_path / "state"
            fake_cli = tmp_path / "fake-gflow"
            _make_fake_gflow(fake_cli)
            self.assertEqual(_run_set_token(state_dir, TOKEN).returncode, 0)

            hub = MockFlowHubState(poll_hold_sec=1, heartbeat_sec=1)
            srv, url = _start_mock_server(hub)
            proc = subprocess.Popen(
                [
                    sys.executable,
                    str(BRIDGE_PATH),
                    "run",
                    "--server",
                    url,
                    "--state-dir",
                    str(state_dir),
                    "--profiles",
                    ",".join(PROFILES),
                    "--flow-cli",
                    str(fake_cli),
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            try:
                self.assertTrue(hub.wait_for(lambda: hub.poll_204_count >= 2, timeout=10.0))
                with hub.lock:
                    self.assertEqual(len(hub.hellos), 1)
                    self.assertEqual(hub.hellos[0].get("profiles"), list(PROFILES))
                    self.assertEqual(hub.hellos[0].get("max_concurrency"), 1)
                    self.assertGreaterEqual(hub.poll_204_count, 2)
                    self.assertTrue(all(p["method"] == "POST" for p in hub.polls))
            finally:
                proc.send_signal(signal.SIGTERM)
                rc = proc.wait(timeout=10)
                out, err = proc.communicate(timeout=5)
                srv.shutdown()
                srv.server_close()

            self.assertEqual(rc, 0, f"stderr={err.decode('utf-8', 'replace')}\nstdout={out.decode('utf-8', 'replace')}")
            self.assertFalse((state_dir / "pid").exists())


class TestFlowBridgeE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp_ctx = tempfile.TemporaryDirectory(prefix="flow-bridge-e2e-")
        cls.tmp = Path(cls._tmp_ctx.name)
        cls.state_dir = cls.tmp / "state"
        cls.fake_cli = cls.tmp / "fake-gflow"
        cls.gflow_log = cls.tmp / "gflow-invocations.jsonl"
        _make_fake_gflow(cls.fake_cli)

        tok_res = _run_set_token(cls.state_dir, TOKEN)
        if tok_res.returncode != 0:
            raise RuntimeError(f"set-token failed: {tok_res.stderr}")

        cls.hub = MockFlowHubState(poll_hold_sec=1, heartbeat_sec=1)
        cls.srv, cls.url = _start_mock_server(cls.hub)

        env = dict(os.environ, FAKE_GFLOW_LOG=str(cls.gflow_log))
        cls.proc = subprocess.Popen(
            [
                sys.executable,
                str(BRIDGE_PATH),
                "run",
                "--server",
                cls.url,
                "--state-dir",
                str(cls.state_dir),
                "--profiles",
                ",".join(PROFILES),
                "--flow-cli",
                str(cls.fake_cli),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        if not cls.hub.wait_for(lambda: cls.hub.session_id is not None and cls.hub.poll_204_count >= 1, timeout=10.0):
            cls.proc.terminate()
            out, err = cls.proc.communicate(timeout=5)
            raise RuntimeError(f"bridge did not register/poll: {err.decode('utf-8', 'replace')}\n{out.decode('utf-8', 'replace')}")

    @classmethod
    def tearDownClass(cls):
        if cls.proc.poll() is None:
            cls.proc.send_signal(signal.SIGTERM)
            rc = cls.proc.wait(timeout=10)
            out, err = cls.proc.communicate(timeout=5)
            cls.srv.shutdown()
            cls.srv.server_close()
            cls._tmp_ctx.cleanup()
            if rc != 0:
                raise AssertionError(f"bridge exited {rc} on SIGTERM: {err.decode('utf-8', 'replace')}")
        else:
            cls.srv.shutdown()
            cls.srv.server_close()
            cls._tmp_ctx.cleanup()

    def _log_snapshot(self) -> int:
        return len(_read_gflow_log(self.gflow_log))

    def _new_calls(self, start_idx: int) -> list[dict]:
        return _read_gflow_log(self.gflow_log)[start_idx:]

    def test_01_hello_and_idle_poll_204(self):
        self.assertTrue(self.hub.wait_for(lambda: self.hub.poll_204_count >= 2, timeout=5.0))
        with self.hub.lock:
            self.assertEqual(len(self.hub.hellos), 1)
            hello = self.hub.hellos[0]
            self.assertEqual(hello.get("profiles"), list(PROFILES))
            self.assertTrue(isinstance(hello.get("bridge_version"), str) and hello["bridge_version"])
            self.assertTrue(isinstance(hello.get("hostname_hash"), str) and len(hello["hostname_hash"]) >= 16)
            self.assertGreaterEqual(self.hub.poll_204_count, 2)

    def test_02_normal_image_success_and_double_dash_prompt(self):
        n0 = self._log_snapshot()
        prompt = "--help red fox in snow"
        job = self.hub.enqueue_job(
            kind="image",
            mode="t2i",
            model="nano3",
            prompt=prompt,
            aspect="16:9",
            duration_sec=None,
        )
        res = self.hub.wait_result(job["job_id"], timeout=15.0)
        self.assertIsNotNone(res)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["job_nonce"], job["job_nonce"])
        self.assertEqual(res["flow_credits"], 0)
        self.assertEqual(res["flow_media_ids"], ["img_media_01"])
        self.assertEqual(res["flow_project_id"], "proj_img_01")

        calls = self._new_calls(n0)
        self.assertEqual(len(calls), 1)
        call = calls[0]
        self.assertEqual((call["group"], call["sub"]), ("image", "t2i"))
        self.assertTrue(call["has_json"])
        self.assertTrue(call["has_double_dash"])
        self.assertTrue(call["out_file"])
        self.assertEqual(call["positional"], [prompt])
        self.assertIn(call["profile"], PROFILES)

        # Synchronous heartbeat fence ran before gflow started.
        hbs = self.hub.heartbeats.get(job["job_id"], [])
        self.assertGreaterEqual(len(hbs), 1)
        self.assertEqual(hbs[0]["body_nonce"], job["job_nonce"])
        self.assertLessEqual(hbs[0]["ts"], call["ts"])

        # Chunk PUT + full file verification.
        file_meta = res["files"][0]
        full = self.hub.reassembled[(job["job_id"], 0)]
        self.assertEqual(file_meta["mime"], "image/png")
        self.assertEqual(file_meta["chunks"], 1)
        self.assertEqual(file_meta["bytes"], len(full))
        self.assertEqual(file_meta["sha256"], hashlib.sha256(full).hexdigest())
        self.assertTrue(full.startswith(b"\x89PNG\r\n\x1a\n"))

    def test_03_large_video_multichunk_put_4mib_sha_and_quote_15(self):
        n0 = self._log_snapshot()
        job = self.hub.enqueue_job(
            kind="video",
            mode="t2v",
            model="omni-1.2-flash",
            prompt="[MULTICHUNK][QUOTE_15] ocean waves at dawn",
            aspect="16:9",
            duration_sec=5,
            max_flow_credits=60,
        )
        res = self.hub.wait_result(job["job_id"], timeout=25.0)
        self.assertIsNotNone(res)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["job_nonce"], job["job_nonce"])
        self.assertEqual(res["flow_credits"], 15)
        self.assertEqual(res["flow_media_ids"], ["vid_media_multi_01"])

        calls = self._new_calls(n0)
        self.assertEqual(len(calls), 1)
        self.assertEqual((calls[0]["group"], calls[0]["sub"]), ("video", "t2v"))
        self.assertTrue(calls[0]["has_json"])
        self.assertTrue(calls[0]["out_file"])

        # Every PUT chunk must be <= 4 MiB with matching X-Chunk-Sha256 and X-Job-Nonce.
        chunk_evs = self.hub.chunk_events.get(job["job_id"], [])
        self.assertEqual(len(chunk_evs), 3)
        self.assertEqual([ev["chunk_idx"] for ev in chunk_evs], [0, 1, 2])
        for ev in chunk_evs:
            self.assertGreater(ev["bytes"], 0)
            self.assertLessEqual(ev["bytes"], CHUNK_MAX_BYTES)
            self.assertEqual(ev["header_sha256"], ev["sha256"])
            self.assertEqual(ev["nonce"], job["job_nonce"])
        self.assertEqual(chunk_evs[0]["bytes"], CHUNK_MAX_BYTES)
        self.assertEqual(chunk_evs[1]["bytes"], CHUNK_MAX_BYTES)
        self.assertEqual(chunk_evs[2]["bytes"], 12345)

        # Reassembled full file matches result metadata.
        expected_size = 2 * CHUNK_MAX_BYTES + 12345
        full = self.hub.reassembled[(job["job_id"], 0)]
        file_meta = res["files"][0]
        self.assertEqual(file_meta["chunks"], 3)
        self.assertEqual(file_meta["mime"], "video/mp4")
        self.assertEqual(file_meta["bytes"], expected_size)
        self.assertEqual(len(full), expected_size)
        self.assertEqual(file_meta["sha256"], hashlib.sha256(full).hexdigest())

    def test_04_video_quote_null_and_omitted(self):
        for tag in ("[QUOTE_NULL]", "[QUOTE_OMIT]"):
            with self.subTest(tag=tag):
                job = self.hub.enqueue_job(
                    kind="video",
                    mode="t2v",
                    model="omni-1.2-flash",
                    prompt=f"{tag} calm forest rain",
                    aspect="16:9",
                    duration_sec=5,
                )
                res = self.hub.wait_result(job["job_id"], timeout=15.0)
                self.assertIsNotNone(res)
                self.assertTrue(res["ok"], res)
                self.assertIn("flow_credits", res)
                self.assertIsNone(res["flow_credits"])

    def test_05_dual_profile_rotation(self):
        n0 = self._log_snapshot()
        for i in range(4):
            job = self.hub.enqueue_job(
                kind="image",
                mode="t2i",
                model="nano3",
                prompt=f"rotation check {i}",
                aspect="16:9",
            )
            res = self.hub.wait_result(job["job_id"], timeout=15.0)
            self.assertIsNotNone(res)
            self.assertTrue(res["ok"], res)

        profiles_used = [c["profile"] for c in self._new_calls(n0)]
        self.assertEqual(len(profiles_used), 4)
        self.assertEqual(set(profiles_used), set(PROFILES))
        self.assertNotEqual(profiles_used[0], profiles_used[1])
        self.assertEqual(profiles_used[0], profiles_used[2])
        self.assertEqual(profiles_used[1], profiles_used[3])

    def test_06_nonce_heartbeat_during_slow_job(self):
        n0 = self._log_snapshot()
        job = self.hub.enqueue_job(
            kind="image",
            mode="t2i",
            model="nano3",
            prompt="[SLOW_HEARTBEAT] misty lake",
            aspect="16:9",
        )
        res = self.hub.wait_result(job["job_id"], timeout=15.0)
        self.assertIsNotNone(res)
        self.assertTrue(res["ok"], res)

        calls = self._new_calls(n0)
        self.assertEqual(len(calls), 1)
        hbs = self.hub.heartbeats.get(job["job_id"], [])
        self.assertGreaterEqual(len(hbs), 2, f"expected periodic heartbeats, got {hbs}")
        for hb in hbs:
            self.assertEqual(hb["body_nonce"], job["job_nonce"])
        self.assertLessEqual(hbs[0]["ts"], calls[0]["ts"])

    def test_07_source_image_first_response_interrupted_triggers_range_206(self):
        n0 = self._log_snapshot()
        src_bytes = _png_bytes(size=200_000, seed=b"RANGE206SRC!")
        src_sha = hashlib.sha256(src_bytes).hexdigest()
        cut_at = 81_920

        job = self.hub.enqueue_job(
            kind="video",
            mode="i2v",
            model="omni-1.2-flash",
            prompt="animate this frame smoothly",
            aspect="16:9",
            duration_sec=5,
            sources=[{"bytes": src_bytes, "mime": "image/png", "role": "initial_frame"}],
            interrupt_first_source_at={0: cut_at},
        )
        res = self.hub.wait_result(job["job_id"], timeout=20.0)
        self.assertIsNotNone(res)
        self.assertTrue(res["ok"], res)

        reqs = self.hub.source_requests.get(job["job_id"], [])
        self.assertEqual(len(reqs), 2, f"expected interrupted 200 then Range 206, got {reqs}")
        self.assertEqual(reqs[0]["status"], 200)
        self.assertTrue(reqs[0]["interrupted"])
        self.assertIsNone(reqs[0]["range"])
        self.assertEqual(reqs[1]["status"], 206)
        self.assertEqual(reqs[1]["range"], f"bytes={cut_at}-")
        self.assertEqual(reqs[1]["content_range"], f"bytes {cut_at}-{len(src_bytes) - 1}/{len(src_bytes)}")

        # Confirm fake gflow received the complete, intact reassembled source image.
        calls = self._new_calls(n0)
        self.assertEqual(len(calls), 1)
        self.assertEqual((calls[0]["group"], calls[0]["sub"]), ("video", "i2v"))
        self.assertEqual(len(calls[0]["sources"]), 1)
        self.assertEqual(calls[0]["sources"][0]["flag"], "--initial-frame")
        self.assertEqual(calls[0]["sources"][0]["bytes"], len(src_bytes))
        self.assertEqual(calls[0]["sources"][0]["sha256"], src_sha)

    def test_08_exit6_completed_media_ids_free_recovery_succeeds(self):
        n0 = self._log_snapshot()
        media_id = "vid_recover_ok_01"
        job = self.hub.enqueue_job(
            kind="video",
            mode="t2v",
            model="omni-1.2-flash",
            prompt=f"[EXIT6_RECOVER:{media_id}] flying lantern over river",
            aspect="16:9",
            duration_sec=5,
        )
        res = self.hub.wait_result(job["job_id"], timeout=20.0)
        self.assertIsNotNone(res)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["flow_media_ids"], [media_id])
        self.assertEqual(res["flow_project_id"], "proj_recover_01")

        calls = self._new_calls(n0)
        gen_calls = [c for c in calls if c["group"] == "video"]
        dl_calls = [c for c in calls if (c["group"], c["sub"]) == ("data", "download")]
        self.assertEqual(len(gen_calls), 1, f"must generate strictly once, got {calls}")
        self.assertEqual(len(dl_calls), 1, f"must run data download once, got {calls}")

        dl = dl_calls[0]
        self.assertEqual(dl["profile"], gen_calls[0]["profile"], "recovery must use same profile as generation")
        self.assertTrue(dl["has_json"])
        self.assertTrue(dl["has_double_dash"])
        self.assertTrue(dl["out_dir"])
        self.assertEqual(dl["positional"], [media_id])

        # Recovered MP4 was uploaded and verified.
        full = self.hub.reassembled[(job["job_id"], 0)]
        expected = _mp4_bytes(24576, f"rec:{media_id}:".encode("utf-8"))
        self.assertEqual(full, expected)
        self.assertEqual(res["files"][0]["bytes"], len(expected))
        self.assertEqual(res["files"][0]["sha256"], hashlib.sha256(expected).hexdigest())
        self.assertEqual(res["files"][0]["mime"], "video/mp4")

    def test_09_exit6_free_recovery_failure_never_regenerates(self):
        n0 = self._log_snapshot()
        media_id = "vid_recover_fail_01"
        job = self.hub.enqueue_job(
            kind="video",
            mode="t2v",
            model="omni-1.2-flash",
            prompt=f"[EXIT6_RECOVER:{media_id}] desert dunes at dusk",
            aspect="16:9",
            duration_sec=5,
        )
        res = self.hub.wait_result(job["job_id"], timeout=20.0)
        self.assertIsNotNone(res)
        self.assertFalse(res["ok"], res)
        self.assertEqual(res["job_nonce"], job["job_nonce"])
        self.assertEqual(res.get("error_code"), "FLOW_FREE_DOWNLOAD_FAILED")

        calls = self._new_calls(n0)
        gen_calls = [c for c in calls if c["group"] == "video"]
        dl_calls = [c for c in calls if (c["group"], c["sub"]) == ("data", "download")]
        self.assertEqual(len(gen_calls), 1, f"must NEVER re-generate after failed recovery: {calls}")
        self.assertEqual(len(dl_calls), 1, f"expected single data download attempt: {calls}")
        self.assertEqual(dl_calls[0]["profile"], gen_calls[0]["profile"])
        self.assertEqual(dl_calls[0]["positional"], [media_id])
        self.assertNotIn(job["job_id"], self.hub.chunk_events)

    def test_10_cancel_via_heartbeat_kills_subprocess_group_and_bridge_continues(self):
        marker = self.tmp / f"cancel-pids-{uuid.uuid4().hex}.json"
        job = self.hub.enqueue_job(
            kind="video",
            mode="t2v",
            model="omni-1.2-flash",
            prompt=f"[CANCEL_SLEEP:{marker}] long running scene",
            aspect="16:9",
            duration_sec=5,
            cancel_after_hb=2,
        )

        # Wait until fake gflow has started and written its PID + grandchild PID.
        deadline = time.monotonic() + 10.0
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(marker.exists(), "fake gflow never started for cancel test")
        pids = json.loads(marker.read_text(encoding="utf-8"))
        proc_pid, child_pid = pids["pid"], pids["child_pid"]

        # Wait for the 2nd heartbeat to deliver cancel=True.
        self.assertTrue(
            self.hub.wait_for(lambda: job["job_id"] in self.hub.cancel_delivered, timeout=10.0),
            "heartbeat cancel was not delivered",
        )

        # Both fake gflow and its child process must be killed promptly (well below the 60s sleep).
        kill_deadline = time.monotonic() + 6.0
        while time.monotonic() < kill_deadline:
            if _pid_is_gone(proc_pid) and _pid_is_gone(child_pid):
                break
            time.sleep(0.05)
        self.assertTrue(_pid_is_gone(proc_pid), f"gflow pid {proc_pid} still alive after cancel")
        self.assertTrue(_pid_is_gone(child_pid), f"grandchild pid {child_pid} still alive after cancel")
        self.assertNotIn(job["job_id"], self.hub.results)
        self.assertNotIn(job["job_id"], self.hub.chunk_events)

        # Bridge stays alive and processes the next job cleanly.
        followup = self.hub.enqueue_job(
            kind="image",
            mode="t2i",
            model="nano3",
            prompt="post cancel recovery check",
            aspect="16:9",
        )
        res = self.hub.wait_result(followup["job_id"], timeout=15.0)
        self.assertIsNotNone(res)
        self.assertTrue(res["ok"], res)

    def test_reference_modes_and_end_frame(self):
        for mode, expected in (("i2i", ["--ref", "--ref"]), ("r2v", ["--ref", "--ref"]),
                               ("i2v", ["--initial-frame", "--end-frame"])):
            with self.subTest(mode=mode):
                n = self._log_snapshot()
                roles = ["initial_frame", "end_frame"] if mode == "i2v" else ["ref", "ref"]
                src = [{"bytes": _png_bytes(seed=b), "mime": "image/png", "role": role}
                       for b, role in zip((b"A", b"B"), roles)]
                job = self.hub.enqueue_job(kind="image" if mode=="i2i" else "video", mode=mode,
                                           model="nano3" if mode=="i2i" else "omni-1.2-flash",
                                           duration_sec=None if mode=="i2i" else 5, sources=src,
                                           prompt="match both input images")
                result = self.hub.wait_result(job["job_id"], timeout=10)
                self.assertTrue(result["ok"], result)
                calls = self._new_calls(n)
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0]["sub"], mode)
                seen = calls[0]["sources"]
                self.assertEqual([r["flag"] for r in seen], expected)
                self.assertEqual([r["sha256"] for r in seen], [hashlib.sha256(x["bytes"]).hexdigest() for x in src])


class TestContainerCLI(unittest.TestCase):
    def test_submit_fetch_checksums_and_actual_debit(self):
        cli = HERE.parents[1] / "agent-sandbox/platform-runtime/bin/oc-flow.py"
        prefix = "/internal/v3/flow-media"
        jid = "fj_" + str(uuid.uuid4())
        blob = _mp4_bytes()
        checksum = hashlib.sha256(blob).hexdigest()
        submissions = []
        auth_headers = []
        damaged = False

        class Gateway(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send(self, body, status=200):
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                auth_headers.append(self.headers.get("Authorization"))
                if self.path == prefix + "/status":
                    return self.send({"enabled": True, "bridge_online": True})
                if self.path == prefix + "/jobs/" + jid + "/files/0":
                    return self.send(blob if not damaged else b"short")
                if self.path.startswith(prefix + "/jobs/" + jid + "?wait="):
                    return self.send({"status": "succeeded", "debited_credits": 125, "cost_credits": 150,
                                      "flow_credits": 15, "files": [{"idx": 0, "mime": "video/mp4",
                                      "bytes": len(blob), "sha256": checksum}]})
                self.send_error(404)

            def do_POST(self):
                auth_headers.append(self.headers.get("Authorization"))
                if self.path != prefix + "/jobs":
                    return self.send_error(404)
                submissions.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send({"job_id": jid, "price_credits": 150}, 202)

        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as srv:
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            def cmd(*args):
                return subprocess.run([sys.executable, str(cli), *args], timeout=5, text=True, capture_output=True,
                                      env={**os.environ, "OPENCLAUDE_V3_MASTER_BASE_URL": f"http://127.0.0.1:{srv.server_port}",
                                           "OPENCLAUDE_V3_CONTAINER_TOKEN": "mock-container", "OC_FLOW_OUT_DIR": tmp})
            try:
                generated = cmd("video", "hello", "--model", "omni-1.2-flash", "--aspect", "9:16", "--duration", "5")
                self.assertEqual(generated.returncode, 0, generated.stderr)
                self.assertIn("# charged: 125 credits (Flow: 15)", generated.stderr)
                file = Path(generated.stdout.strip())
                self.assertEqual(file.parent, Path(tmp))
                self.assertEqual(file.read_bytes(), blob)
                self.assertEqual(cmd("fetch", jid).returncode, 0)
                damaged = True
                bad = cmd("fetch", jid)
                self.assertNotEqual(bad.returncode, 0)
                self.assertIn("FLOW_DOWNLOAD_CORRUPT", bad.stderr)
                self.assertEqual(file.read_bytes(), blob)
                self.assertFalse(list(Path(tmp).glob("*.part")))
                self.assertEqual(len(submissions), 1)
                self.assertEqual(submissions[0]["duration_sec"], 5)
                self.assertEqual(submissions[0]["aspect"], "9:16")
                self.assertTrue(all(h == "Bearer mock-container" for h in auth_headers))
            finally:
                srv.shutdown()
                t.join()


class TestGflowCompatParsing(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import importlib.util
        spec = importlib.util.spec_from_file_location("flow_bridge_under_test", BRIDGE_PATH)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        cls.bridge = mod

    def test_parse_cli_json_skips_structlog_warning_prefix(self):
        raw = (
            '{"event":"browser_manager.chrome_marker_but_unavailable","level":"warning"}\n'
            '{"event":"migrated.image_status_url_without_ids","level":"warning"}\n'
            '{\n  "status": "ok",\n  "command": "image t2i",\n  "images": [{"local_path": "/tmp/a/result.jpg"}]\n}\n'
        ).encode()
        parsed = self.bridge.parse_cli_json(raw)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["status"], "ok")
        self.assertEqual(parsed["images"][0]["local_path"], "/tmp/a/result.jpg")

    def test_generate_image_accepts_gflow_rewritten_jpeg_extension(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cli = root / "fake-gflow.py"
            cli.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "from pathlib import Path\n"
                "out = Path(sys.argv[sys.argv.index('--out-file') + 1]).with_suffix('.jpg')\n"
                "out.write_bytes(b'\\xff\\xd8\\xff\\xe0' + b'0' * 32)\n"
                "print(json.dumps({'event': 'browser_manager.warn', 'level': 'warning'}))\n"
                "print(json.dumps({'status': 'ok', 'project_id': 'p1', 'images': [{'media_name': 'm1', 'local_path': str(out)}]}))\n"
            )
            cli.chmod(0o755)

            bridge_mod = self.bridge

            class StubRunner(bridge_mod.Assignment):
                def __init__(self, job):
                    self.job = job
                    self.limits = dict(bridge_mod.LIMITS)
                    self.cancel = threading.Event()
                    self.stop = threading.Event()
                    self.deadline = time.monotonic() + 30
                def upload(self, idx, path, kind):
                    return {"idx": idx, "path": str(path), "kind": kind}

            runner = StubRunner({
                "job_id": "fj_00000000-0000-4000-8000-000000000099",
                "kind": "image",
                "mode": "t2i",
                "model": "nano3",
                "aspect": "16:9",
                "prompt": "test cube",
                "source_refs": [],
            })
            res = runner.generate(str(cli), "default", root)
            self.assertTrue(res["ok"])
            self.assertEqual(res["flow_credits"], 0)
            self.assertTrue(res["files"][0]["path"].endswith("result.jpg"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
