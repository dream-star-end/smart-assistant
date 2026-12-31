#!/usr/bin/env python3
"""Unified AF_UNIX `tool.sock` SSH stdio bridge (`remote-driver-v4`).

Persists durable `tool-attempts/<sha256(callId)>.attempt.json` (`O_CREAT|O_EXCL` + fsync)
BEFORE emitting the first SSH byte to master, so disconnects never replay side effects.
Supports concurrent in-flight `/roundtrip` connections (bounded, with out-of-order
`tool-response` routing by `seq`) and `POST /cancel` -> `tool-cancel` propagation.
"""
from __future__ import annotations

import base64
import calendar
import ctypes
import gc
import hashlib
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import re
import select
import socket
import stat
import struct
import subprocess
import sys
import threading
import time
from typing import Any, BinaryIO, Dict, List, Optional, Set, Tuple

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from core.canonical import (  # noqa: E402
    remote_canonical_bytes,
    remote_canonical_sha256,
    remote_schema_filtered_sha256,
    strict_json,
)
from core.contract import IDENT_RE, TOOL_BRIDGE_SERVER, is_sandbox_path, need  # noqa: E402
from core.mcp_client import (  # noqa: E402
    MAX_BODY,
    MAX_CANCEL_REASON_CHARS,
    MAX_CONCURRENT_TOOLS,
    MAX_REPLY,
    TOOL_TIMEOUT,
    read_catalog,
    read_config,
    read_private,
    validate_wire_response,
)

MAX_FRAME = 16 * 1024 * 1024
MAX_CONCURRENT_ROUNDTRIPS = MAX_CONCURRENT_TOOLS
MAX_TOTAL_CONNECTIONS = MAX_CONCURRENT_ROUNDTRIPS * 2
MAX_CANCEL_BODY = 16384
MAX_EARLY_CANCELS = 256
_SOL_LOCAL = 0
_LOCAL_PEERPID = 0x002
_LIBC: Any = None


def _is_darwin_mode(root: Optional[Path] = None) -> bool:
    if sys.platform == "darwin":
        return True
    if os.environ.get("OC_REMOTE_TEST_FAKE_DARWIN") == "1":
        if root is not None and is_sandbox_path(root):
            return True
        if is_sandbox_path(os.environ.get("OC_REMOTE_RESOURCE_ROOT", "")):
            return True
    return False


def max_unix_socket_path_bytes(*, darwin: Optional[bool] = None, root: Optional[Path] = None) -> int:
    use_darwin = _is_darwin_mode(root) if darwin is None else darwin
    return 103 if use_darwin else 104


def parse_darwin_lstart_ticks(raw: str) -> Optional[str]:
    text = raw.strip()
    if not text:
        return None
    try:
        parsed = time.strptime(text, "%a %b %d %H:%M:%S %Y")
        epoch = int(calendar.timegm(parsed))
        if epoch > 0:
            return str(epoch * 100)
    except (ValueError, OverflowError):
        return None
    return None


def parse_darwin_etime_seconds(raw: str) -> Optional[int]:
    """Parse BSD/POSIX `ps -o etime=` (`[[dd-]hh:]mm:ss`) into elapsed seconds."""
    text = raw.strip()
    if not text:
        return None
    days = 0
    if "-" in text:
        day_part, rest = text.split("-", 1)
        if not day_part.isdigit():
            return None
        days = int(day_part)
    else:
        rest = text
    parts = rest.split(":")
    if len(parts) not in (2, 3) or not all(p.isdigit() for p in parts):
        return None
    if len(parts) == 2:
        hours, mins, secs = 0, int(parts[0]), int(parts[1])
    else:
        hours, mins, secs = int(parts[0]), int(parts[1]), int(parts[2])
    if mins >= 60 or secs >= 60:
        return None
    return ((days * 24 + hours) * 60 + mins) * 60 + secs


def process_start_ticks(pid: Optional[int] = None, *, darwin: Optional[bool] = None, root: Optional[Path] = None) -> str:
    use_darwin = _is_darwin_mode(root) if darwin is None else darwin
    if not use_darwin:
        fields = Path("/proc/self/stat").read_text().rsplit(")", 1)[1].split()
        return fields[19]
    target_pid = os.getpid() if pid is None else pid
    ps_bin = "/bin/ps" if os.path.isfile("/bin/ps") else "ps"
    ps_env = {"PATH": "/bin:/usr/bin", "LC_ALL": "C", "TZ": "UTC"}
    try:
        res = subprocess.run(
            [ps_bin, "-o", "lstart=", "-p", str(target_pid)],
            env=ps_env,
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if res.returncode == 0:
            parsed = parse_darwin_lstart_ticks(res.stdout)
            if parsed is not None:
                return parsed
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        res = subprocess.run(
            [ps_bin, "-o", "etime=", "-p", str(target_pid)],
            env=ps_env,
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if res.returncode == 0:
            elapsed = parse_darwin_etime_seconds(res.stdout)
            if elapsed is not None:
                start_epoch = max(1, int(time.time()) - elapsed)
                return str(start_epoch * 100)
    except (OSError, subprocess.SubprocessError):
        pass
    return str(max(1, int(time.time() * 100)))


def _load_libc() -> Any:
    global _LIBC
    if _LIBC is None:
        _LIBC = ctypes.CDLL(None)
    return _LIBC


def verify_peer_uid(conn: Any, *, darwin: Optional[bool] = None, libc: Any = None) -> bool:
    use_darwin = (sys.platform == "darwin") if darwin is None else darwin
    expected_uid = os.getuid()
    if not use_darwin:
        _pid, uid, _gid = struct.unpack(
            "3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        )
        return uid == expected_uid
    raw_pid = conn.getsockopt(_SOL_LOCAL, _LOCAL_PEERPID, struct.calcsize("i"))
    peer_pid = struct.unpack("i", raw_pid)[0]
    if peer_pid <= 0:
        return False
    c_lib = _load_libc() if libc is None else libc
    euid = ctypes.c_uint32(0xFFFFFFFF)
    egid = ctypes.c_uint32(0xFFFFFFFF)
    rc = c_lib.getpeereid(conn.fileno(), ctypes.byref(euid), ctypes.byref(egid))
    return rc == 0 and euid.value == expected_uid


class _InflightRequest:
    __slots__ = (
        "seq",
        "call_id",
        "call_key",
        "body_bytes",
        "event",
        "done_event",
        "response_frame",
        "error_code",
        "cancelled",
    )

    def __init__(self, seq: int, call_id: str, call_key: str, body_bytes: bytes) -> None:
        self.seq = seq
        self.call_id = call_id
        self.call_key = call_key
        self.body_bytes = body_bytes
        self.event = threading.Event()
        self.done_event = threading.Event()
        self.response_frame: Optional[Dict[str, Any]] = None
        self.error_code: Optional[str] = None
        self.cancelled = False


def sync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def durable_record(path: Path, data: bytes) -> None:
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "wb") as target:
        target.write(data)
        target.flush()
        os.fsync(target.fileno())
    sync_dir(path.parent)


def emit_frame(sink: BinaryIO, value: Dict[str, Any]) -> None:
    data = json.dumps(value, separators=(",", ":")).encode("utf-8") + b"\n"
    need(len(data) <= MAX_FRAME, "REMOTE_SOCKET_FRAME_TOO_LARGE")
    sink.write(data)
    sink.flush()


def remote_cause(exc: Exception) -> Optional[str]:
    # Only local protocol codes, never arbitrary exception text or tool data.
    if isinstance(exc, (ValueError, RuntimeError)) and len(exc.args) == 1:
        code = exc.args[0]
        if isinstance(code, str) and re.fullmatch(r"REMOTE_(?:SOCKET|MCP|STRICT_JSON|CANONICAL)_[A-Z0-9_]{1,72}", code):
            return code
    return None


def failure_evidence(code: str, stage: str, exc: Optional[Exception], call_key: Optional[str]) -> Dict[str, Any]:
    info: Dict[str, Any] = {"code": code, "stage": stage, "timestampMs": time.time_ns() // 1_000_000}
    if call_key:
        info["callSha256"] = call_key
    if exc is not None:
        info["exception"] = type(exc).__name__
        info["cause"] = remote_cause(exc)
        if isinstance(exc, OSError):
            info["errno"] = exc.errno
        frames = []
        tb = exc.__traceback__
        while tb is not None:
            frame = tb.tb_frame.f_code
            frames.append([Path(frame.co_filename).name, frame.co_name, tb.tb_lineno])
            tb = tb.tb_next
        info["frames"] = frames[-8:]
    return info


def _sanitize_reason(raw: Any, default: str = "client_cancelled") -> str:
    if isinstance(raw, str):
        cleaned = raw.replace("\x00", "").strip()
        if cleaned:
            return cleaned[:MAX_CANCEL_REASON_CHARS]
    return default


def run_socket_bridge(root: Path, source: BinaryIO, sink: BinaryIO) -> int:
    config = read_config(root)
    use_darwin = _is_darwin_mode(root)
    sock_path = root / "tool.sock"
    need(
        len(os.fsencode(sock_path)) <= max_unix_socket_path_bytes(darwin=use_darwin, root=root)
        and not sock_path.exists()
        and not sock_path.is_symlink(),
        "REMOTE_SOCKET_PATH_INVALID",
    )
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    socket_identity: Optional[Tuple[int, int]] = None
    attempts = root / "tool-attempts"

    state_lock = threading.Lock()
    sink_lock = threading.Lock()
    shutdown_event = threading.Event()
    conn_sem = threading.BoundedSemaphore(MAX_TOTAL_CONNECTIONS)

    sequence = 0
    roundtrip_count = 0
    seen_calls: Set[str] = set()
    pending_by_seq: Dict[int, _InflightRequest] = {}
    inflight_by_call_key: Dict[str, _InflightRequest] = {}
    inflight_by_call_id: Dict[str, _InflightRequest] = {}
    cancelled_call_ids: Set[str] = set()
    early_cancelled_calls: Dict[str, str] = {}
    failed = False
    error_emitted = False
    worker_threads: List[threading.Thread] = []

    def safe_emit_frame(value: Dict[str, Any]) -> None:
        with sink_lock:
            emit_frame(sink, value)

    def fail_bridge(err_code: str, stage: str = "socket", exc: Optional[Exception] = None,
                    call_key: Optional[str] = None, observation: Optional[Dict[str, Any]] = None) -> None:
        nonlocal failed, error_emitted
        emit_now = False
        waiters: List[_InflightRequest] = []
        with state_lock:
            failed = True
            shutdown_event.set()
            if not error_emitted:
                error_emitted = True
                emit_now = True
            waiters = list(pending_by_seq.values())
            pending_by_seq.clear()
            for w in waiters:
                if w.error_code is None:
                    w.error_code = err_code
                w.event.set()
        if emit_now:
            # First cause survives even if the relay pipe is closed by a fence.
            # Diagnostic I/O must never mask the original error.
            try:
                evidence = failure_evidence(err_code, stage, exc, call_key)
                evidence.update({k: config[k] for k in ("operationId", "generation", "runId")})
                if observation is not None:
                    evidence["observation"] = observation
                durable_record(root / "SOCKET-ERROR.json", remote_canonical_bytes(evidence))
            except Exception as write_error:  # noqa: BLE001
                try:
                    sys.stderr.write(f"{err_code} evidence unavailable: {type(write_error).__name__}\n")
                except (OSError, ValueError):
                    pass
            try:
                safe_emit_frame(
                    {
                        "version": 4,
                        "driverId": config["driverId"],
                        "engineId": config["engineId"],
                        "kind": "socket-error",
                        "code": err_code,
                    }
                )
            except Exception:  # noqa: BLE001
                pass

    def source_reader() -> None:
        buf = bytearray()
        source_fd = source.fileno()
        try:
            while not shutdown_event.is_set():
                if b"\n" not in buf:
                    readable, _, _ = select.select([source_fd], [], [], 0.05)
                    if not readable:
                        continue
                    chunk = os.read(source_fd, 65536)
                    if not chunk:
                        if buf:
                            fail_bridge("REMOTE_SOCKET_REPLY_INVALID")
                            return
                        with state_lock:
                            shutdown_event.set()
                            waiters = list(pending_by_seq.values())
                            pending_by_seq.clear()
                            for w in waiters:
                                if w.error_code is None:
                                    w.error_code = "REMOTE_SOCKET_EOF"
                                w.event.set()
                        return
                    buf.extend(chunk)
                    if len(buf) > MAX_FRAME + 1:
                        fail_bridge("REMOTE_SOCKET_REPLY_INVALID")
                        return
                while b"\n" in buf:
                    nl_idx = buf.index(b"\n")
                    line = bytes(buf[: nl_idx + 1])
                    del buf[: nl_idx + 1]
                    if len(line) > MAX_FRAME:
                        fail_bridge("REMOTE_SOCKET_REPLY_INVALID")
                        return
                    with state_lock:
                        has_pending = bool(pending_by_seq)
                    if not has_pending:
                        fail_bridge("REMOTE_SOCKET_UNSOLICITED_STDIN")
                        return
                    try:
                        resp = strict_json(line)
                        # The reader can idle for the rest of the turn. Drop
                        # both encoded copies before the handler reserializes
                        # a potentially wide-Unicode result for validation.
                        del line
                    except Exception as exc:  # noqa: BLE001
                        fail_bridge("REMOTE_SOCKET_REPLY_INVALID", "decode_reply", exc)
                        return
                    if not (
                        isinstance(resp, dict)
                        and set(resp.keys()) == {"version", "driverId", "engineId", "kind", "seq", "status", "body"}
                        and resp["version"] == 4
                        and resp["driverId"] == config["driverId"]
                        and resp["engineId"] == config["engineId"]
                        and resp["kind"] == "tool-response"
                        and type(resp["seq"]) is int
                        and resp["status"] == 200
                        and isinstance(resp["body"], str)
                    ):
                        fail_bridge("REMOTE_SOCKET_REPLY_MISMATCH")
                        return
                    with state_lock:
                        entry = pending_by_seq.pop(resp["seq"], None)
                    if entry is None:
                        fail_bridge("REMOTE_SOCKET_REPLY_MISMATCH")
                        return
                    entry.response_frame = resp
                    del resp
                    entry.event.set()
                    del entry
        except Exception as exc:  # noqa: BLE001
            if not shutdown_event.is_set():
                fail_bridge("REMOTE_SOCKET_REPLY_INVALID", "read_reply", exc)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def _write_json_reply(self, status: int, payload: bytes) -> None:
            try:
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass

        def send_error(self, *args: Any, **kwargs: Any) -> None:
            self._write_json_reply(403, b'{"ok":false}')

        def _handle_cancel(self) -> None:
            try:
                need(self.headers.get("Transfer-Encoding") is None, "REMOTE_SOCKET_HTTP_INVALID")
                lengths = self.headers.get_all("Content-Length") or []
                need(
                    len(lengths) == 1 and lengths[0].isdecimal() and 0 < int(lengths[0]) <= MAX_CANCEL_BODY,
                    "REMOTE_SOCKET_LENGTH_INVALID",
                )
                data = self.rfile.read(int(lengths[0]))
                need(len(data) == int(lengths[0]), "REMOTE_SOCKET_SHORT_READ")
                body = strict_json(data)
                need(isinstance(body, dict) and body.get("version") == 4, "REMOTE_SOCKET_BODY_INVALID")
                cur_cfg = read_config(root)
                for k in ("driverId", "engineId", "operationId", "runId", "generation", "profileId", "authEpoch"):
                    need(body.get(k) == cur_cfg[k], "REMOTE_SOCKET_BINDING_MISMATCH")
                call_id = body.get("callId")
                need(isinstance(call_id, str) and IDENT_RE.fullmatch(call_id), "REMOTE_SOCKET_BODY_INVALID")
                reason = _sanitize_reason(body.get("reason"), default="client_cancelled")
            except Exception:  # noqa: BLE001
                self.send_error()
                return

            matched = False
            cancel_frame: Optional[Dict[str, Any]] = None
            with state_lock:
                if failed or shutdown_event.is_set():
                    self._write_json_reply(200, json.dumps({"ok": True, "matched": False, "callId": call_id}, separators=(",", ":")).encode("utf-8"))
                    return
                entry = inflight_by_call_id.get(call_id)
                if entry is not None:
                    matched = True
                    entry.cancelled = True
                    if call_id not in cancelled_call_ids:
                        cancelled_call_ids.add(call_id)
                        cancel_frame = {
                            "version": 4,
                            "driverId": cur_cfg["driverId"],
                            "engineId": cur_cfg["engineId"],
                            "kind": "tool-cancel",
                            "targetSeq": entry.seq,
                            "callId": call_id,
                            "reason": reason,
                        }
                else:
                    call_key = hashlib.sha256(call_id.encode("utf-8")).hexdigest()
                    if call_key not in seen_calls and not (attempts / (call_key + ".result.json")).exists():
                        if len(early_cancelled_calls) >= MAX_EARLY_CANCELS:
                            oldest = next(iter(early_cancelled_calls))
                            early_cancelled_calls.pop(oldest, None)
                        early_cancelled_calls[call_id] = reason

            if cancel_frame is not None:
                try:
                    safe_emit_frame(cancel_frame)
                except Exception:  # noqa: BLE001
                    pass

            reply = json.dumps(
                {"ok": True, "matched": matched, "callId": call_id},
                separators=(",", ":"),
            ).encode("utf-8")
            self._write_json_reply(200, reply)

        def _handle_roundtrip(self) -> None:
            nonlocal sequence, roundtrip_count
            entry: Optional[_InflightRequest] = None
            acquired_slot = False
            call_key: Optional[str] = None
            observation: Optional[Dict[str, Any]] = None
            stage = "read_request"
            try:
                need(self.headers.get("Transfer-Encoding") is None, "REMOTE_SOCKET_HTTP_INVALID")
                lengths = self.headers.get_all("Content-Length") or []
                need(
                    len(lengths) == 1 and lengths[0].isdecimal() and 0 < int(lengths[0]) <= MAX_BODY,
                    "REMOTE_SOCKET_LENGTH_INVALID",
                )
                data = self.rfile.read(int(lengths[0]))
                need(len(data) == int(lengths[0]), "REMOTE_SOCKET_SHORT_READ")
                body = strict_json(data)
                del data
                need(isinstance(body, dict) and body.get("version") == 4, "REMOTE_SOCKET_BODY_INVALID")

                stage = "validate_binding"
                cur_cfg = read_config(root)
                catalog = read_catalog(root, cur_cfg)
                tools_by_name = {t["name"]: t for t in catalog["tools"]}
                allowed_tools = set(tools_by_name.keys())
                for k in ("driverId", "engineId", "operationId", "runId", "generation", "profileId", "authEpoch"):
                    need(body.get(k) == cur_cfg[k], "REMOTE_SOCKET_BINDING_MISMATCH")
                need(
                    body.get("server") == TOOL_BRIDGE_SERVER and body.get("name") in allowed_tools,
                    "REMOTE_SOCKET_TOOL_REJECTED",
                )
                need(isinstance(body.get("callId"), str) and IDENT_RE.fullmatch(body["callId"]), "REMOTE_SOCKET_BODY_INVALID")
                need(not (root / "STOPPING.json").exists(), "REMOTE_SOCKET_FENCED")

                call_id = body["callId"]
                call_key = hashlib.sha256(call_id.encode("utf-8")).hexdigest()
                if cur_cfg.get("requireNodeObservation", False):
                    stage = "read_observation"
                    obs_path = root / "observations" / (call_key + ".json")
                    started = time.monotonic()
                    deadline = started + 2.0
                    stopped = False
                    while not obs_path.exists() and time.monotonic() < deadline:
                        if shutdown_event.is_set() or (root / "STOPPING.json").exists():
                            stopped = True
                            break
                        time.sleep(0.01)
                    present = obs_path.exists()
                    # Only the validated catalog alias, never a raw call ID,
                    # arguments, native session or tool output.
                    observation = {
                        "tool": body["name"],
                        "waitMs": int((time.monotonic() - started) * 1000),
                        "state": "present" if present else "stopped" if stopped else "missing",
                    }
                    need(present, "REMOTE_SOCKET_OBSERVATION_MISSING")
                    obs = strict_json(read_private(obs_path.parent, obs_path.name, 65536))
                    stage = "validate_observation"
                    need(
                        type(body.get("arguments")) is dict
                        and remote_canonical_sha256(body["arguments"]) == body.get("argsHash"),
                        "REMOTE_SOCKET_OBSERVATION_MISMATCH",
                    )
                    for obs_field in ("operationId", "runId", "generation", "nativeSessionId", "callId", "name"):
                        need(obs.get(obs_field) == body.get(obs_field), "REMOTE_SOCKET_OBSERVATION_MISMATCH")
                    if "nativeTurnId" in body:
                        need(obs.get("nativeTurnId") == body["nativeTurnId"], "REMOTE_SOCKET_TURN_MISMATCH")
                    tool_entry = tools_by_name.get(body["name"])
                    tool_schema = tool_entry.get("inputSchema") if isinstance(tool_entry, dict) else None
                    schema_props = (
                        tool_schema.get("properties")
                        if isinstance(tool_schema, dict)
                        and isinstance(tool_schema.get("properties"), dict)
                        and len(tool_schema["properties"]) > 0
                        else None
                    )
                    if "argsSchemaSha256" in obs and obs["argsSchemaSha256"] is not None:
                        obs_schema_sha = obs["argsSchemaSha256"]
                        need(
                            isinstance(obs_schema_sha, str)
                            and len(obs_schema_sha) == 64
                            and all(ch in "0123456789abcdef" for ch in obs_schema_sha),
                            "REMOTE_SOCKET_OBSERVATION_MISMATCH",
                        )
                        if schema_props is not None:
                            need(
                                set(body["arguments"].keys()) <= set(schema_props.keys()),
                                "REMOTE_SOCKET_OBSERVATION_MISMATCH",
                            )
                            computed_schema_sha = remote_schema_filtered_sha256(body["arguments"], tool_schema)
                            need(
                                obs_schema_sha == computed_schema_sha,
                                "REMOTE_SOCKET_OBSERVATION_MISMATCH",
                            )
                        else:
                            need(
                                obs.get("argsHash") == body.get("argsHash")
                                and obs_schema_sha == body.get("argsHash"),
                                "REMOTE_SOCKET_OBSERVATION_MISMATCH",
                            )
                    else:
                        need(
                            obs.get("argsHash") == body.get("argsHash"),
                            "REMOTE_SOCKET_OBSERVATION_MISMATCH",
                        )

                stage = "admit_attempt"
                attempt_file = attempts / (call_key + ".attempt.json")
                result_file = attempts / (call_key + ".result.json")
                disable_wal = cur_cfg.get("testFaultDisableAttemptWal") is True
                if disable_wal:
                    need(is_sandbox_path(root), "REMOTE_FAULT_INJECTION_SANDBOX_ONLY")

                body_bytes = remote_canonical_bytes(body)
                coalesced_target: Optional[_InflightRequest] = None
                saved_reply: Optional[bytes] = None
                concurrency_rejected = False

                with state_lock:
                    need(not failed and not shutdown_event.is_set() and not (root / "STOPPING.json").exists(), "REMOTE_SOCKET_FENCED")
                    # Result files too can be visible before flush. Coalesce
                    # with the owner before considering replay from disk.
                    if not disable_wal and call_key in inflight_by_call_key:
                        existing = inflight_by_call_key[call_key]
                        need(existing.body_bytes == body_bytes, "REMOTE_SOCKET_ATTEMPT_EXISTS")
                        coalesced_target = existing
                    elif not disable_wal and result_file.exists():
                        saved_reply = read_private(attempts, result_file.name, MAX_REPLY)
                    elif roundtrip_count >= MAX_CONCURRENT_ROUNDTRIPS:
                        concurrency_rejected = True
                    else:
                        need(
                            sequence < 10000
                            and (disable_wal or (call_key not in seen_calls and not attempt_file.exists())),
                            "REMOTE_SOCKET_ATTEMPT_EXISTS",
                        )
                        sequence += 1
                        my_seq = sequence
                        roundtrip_count += 1
                        acquired_slot = True
                        if not disable_wal:
                            seen_calls.add(call_key)
                        if not disable_wal:
                            durable_record(attempt_file, body_bytes)
                        entry = _InflightRequest(
                            seq=my_seq,
                            call_id=call_id,
                            call_key=call_key,
                            body_bytes=body_bytes,
                        )
                        pending_by_seq[my_seq] = entry
                        inflight_by_call_key[call_key] = entry
                        inflight_by_call_id[call_id] = entry
                        stage = "dispatch"
                        early_reason = early_cancelled_calls.pop(call_id, None)
                        body_b64_req = base64.b64encode(body_bytes).decode("ascii")
                        # Emit under state_lock+sink_lock to guarantee strict monotonic seq ordering (1, 2, 3...)
                        # and guarantee any early tool-cancel is emitted strictly AFTER its tool-request.
                        safe_emit_frame(
                            {
                                "version": 4,
                                "driverId": cur_cfg["driverId"],
                                "engineId": cur_cfg["engineId"],
                                "kind": "tool-request",
                                "seq": my_seq,
                                "body": body_b64_req,
                            }
                        )
                        del body_b64_req
                        if early_reason is not None and call_id not in cancelled_call_ids:
                            cancelled_call_ids.add(call_id)
                            entry.cancelled = True
                            safe_emit_frame(
                                {
                                    "version": 4,
                                    "driverId": cur_cfg["driverId"],
                                    "engineId": cur_cfg["engineId"],
                                    "kind": "tool-cancel",
                                    "targetSeq": my_seq,
                                    "callId": call_id,
                                    "reason": early_reason,
                                }
                            )

                del body_bytes

                if concurrency_rejected:
                    self._write_json_reply(429, b'{"ok":false,"error":"REMOTE_SOCKET_CONCURRENCY_LIMIT"}')
                    return

                stage = "replay_result"
                if saved_reply is not None:
                    validate_wire_response(strict_json(saved_reply), body)
                    self._write_json_reply(200, saved_reply)
                    return

                if coalesced_target is not None:
                    finished = coalesced_target.done_event.wait(timeout=TOOL_TIMEOUT)
                    need(finished and not failed and result_file.exists(), "REMOTE_SOCKET_ATTEMPT_EXISTS")
                    saved = read_private(attempts, result_file.name, MAX_REPLY)
                    validate_wire_response(strict_json(saved), body)
                    self._write_json_reply(200, saved)
                    return

                assert entry is not None
                stage = "wait_reply"
                gc.collect()
                signaled = entry.event.wait(timeout=TOOL_TIMEOUT)
                need(signaled and entry.error_code is None and entry.response_frame is not None, entry.error_code or "REMOTE_SOCKET_REPLY_INVALID")
                stage = "validate_reply"
                body_b64_resp = entry.response_frame["body"]
                entry.response_frame = None
                receipt_bytes = base64.b64decode(body_b64_resp, validate=True)
                del body_b64_resp
                need(len(receipt_bytes) <= MAX_REPLY, "REMOTE_SOCKET_RECEIPT_TOO_LARGE")
                validate_wire_response(strict_json(receipt_bytes), body)
                del body
                gc.collect()
                if not disable_wal:
                    stage = "persist_result"
                    durable_record(result_file, receipt_bytes)

                with state_lock:
                    if inflight_by_call_key.get(entry.call_key) is entry:
                        inflight_by_call_key.pop(entry.call_key, None)
                    if inflight_by_call_id.get(entry.call_id) is entry:
                        inflight_by_call_id.pop(entry.call_id, None)
                    cancelled_call_ids.discard(entry.call_id)
                    if acquired_slot:
                        roundtrip_count = max(0, roundtrip_count - 1)
                        acquired_slot = False
                    entry.done_event.set()

                # Client may have disconnected after sending /cancel or stdin EOF;
                # WAL is already durably closed, so BrokenPipe/ConnectionReset is non-fatal.
                self._write_json_reply(200, receipt_bytes)
            except Exception as exc:  # noqa: BLE001
                cause = remote_cause(exc)
                if cause:
                    err_code = cause if cause.startswith("REMOTE_SOCKET_") else "REMOTE_SOCKET_" + cause.removeprefix("REMOTE_")
                else:
                    # The durable turn tape also keeps a bounded cause even
                    # after the per-generation diagnostic directory is GC'd.
                    err_code = "REMOTE_SOCKET_REJECTED_" + stage.upper()
                    if isinstance(exc, OSError) and exc.errno is not None:
                        err_code += f"_ERRNO_{abs(exc.errno)}"
                with state_lock:
                    if entry is not None:
                        pending_by_seq.pop(entry.seq, None)
                        if inflight_by_call_key.get(entry.call_key) is entry:
                            inflight_by_call_key.pop(entry.call_key, None)
                        if inflight_by_call_id.get(entry.call_id) is entry:
                            inflight_by_call_id.pop(entry.call_id, None)
                        cancelled_call_ids.discard(entry.call_id)
                        entry.done_event.set()
                    if acquired_slot:
                        roundtrip_count = max(0, roundtrip_count - 1)
                        acquired_slot = False
                if err_code != "REMOTE_SOCKET_EOF":
                    fail_bridge(err_code, stage, exc, call_key, observation)
                self.send_error()

        def do_POST(self) -> None:  # noqa: N802
            if self.path == "/roundtrip":
                self._handle_roundtrip()
                return
            if self.path == "/cancel":
                self._handle_cancel()
                return
            fail_bridge("REMOTE_SOCKET_HTTP_INVALID")
            self.send_error()

    def handle_connection(conn: socket.socket) -> None:
        try:
            conn.settimeout(TOOL_TIMEOUT)
            Handler(conn, ("local-unix", 0), None)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass
            conn_sem.release()

    reader_thread: Optional[threading.Thread] = None
    try:
        if not attempts.exists() and not attempts.is_symlink():
            attempts.mkdir(mode=0o700)
            sync_dir(root)
        st = attempts.lstat()
        need(
            stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == 0o700,
            "REMOTE_SOCKET_ATTEMPTS_UNSAFE",
        )
        listener.bind(str(sock_path))
        os.chmod(sock_path, 0o600)
        listener.listen(32)
        st = sock_path.lstat()
        socket_identity = (st.st_dev, st.st_ino)
        start_ticks = process_start_ticks(os.getpid(), darwin=use_darwin, root=root)
        durable_record(
            root / "MCP-SOCKET.json",
            remote_canonical_bytes(
                {
                    "version": 4,
                    "root": str(root),
                    "driverId": config["driverId"],
                    "engineId": config["engineId"],
                    "runId": config["runId"],
                    "operationId": config["operationId"],
                    "generation": config["generation"],
                    "pid": os.getpid(),
                    "startTicks": start_ticks,
                }
            ),
        )
        safe_emit_frame(
            {
                "version": 4,
                "driverId": config["driverId"],
                "engineId": config["engineId"],
                "generation": config["generation"],
                "kind": "socket-ready",
                "runId": config["runId"],
                "operationId": config["operationId"],
                "pid": os.getpid(),
                "startTicks": start_ticks,
            }
        )
        reader_thread = threading.Thread(target=source_reader, daemon=True)
        reader_thread.start()

        while not failed and not shutdown_event.is_set():
            if (root / "STOPPING.json").exists():
                shutdown_event.set()
                break
            readable, _, _ = select.select([listener], [], [], 0.05)
            if listener in readable:
                conn, _ = listener.accept()
                try:
                    if not verify_peer_uid(conn, darwin=(sys.platform == "darwin")):
                        conn.close()
                        fail_bridge("REMOTE_SOCKET_PEER_UID_MISMATCH")
                        break
                except Exception:  # noqa: BLE001
                    conn.close()
                    fail_bridge("REMOTE_SOCKET_PEER_UID_MISMATCH")
                    break
                if not conn_sem.acquire(blocking=False):
                    try:
                        conn.sendall(
                            b"HTTP/1.0 429 Too Many Requests\r\nContent-Type: application/json\r\n"
                            b'Content-Length: 53\r\n\r\n{"ok":false,"error":"REMOTE_SOCKET_CONCURRENCY_LIMIT"}'
                        )
                    except OSError:
                        pass
                    conn.close()
                    continue
                t = threading.Thread(target=handle_connection, args=(conn,), daemon=True)
                worker_threads[:] = [wt for wt in worker_threads if wt.is_alive()]
                worker_threads.append(t)
                t.start()
        return 1 if failed else 0
    finally:
        shutdown_event.set()
        with state_lock:
            for w in pending_by_seq.values():
                if w.error_code is None:
                    w.error_code = "REMOTE_SOCKET_EOF"
                w.event.set()
                w.done_event.set()
            pending_by_seq.clear()
        listener.close()
        if reader_thread is not None:
            reader_thread.join(timeout=1.0)
        for wt in worker_threads:
            wt.join(timeout=1.0)
        if socket_identity is not None and sock_path.exists():
            st = sock_path.lstat()
            if stat.S_ISSOCK(st.st_mode) and st.st_uid == os.getuid() and (st.st_dev, st.st_ino) == socket_identity:
                sock_path.unlink()


if __name__ == "__main__":
    try:
        need(len(sys.argv) == 2, "REMOTE_SOCKET_ARGS_INVALID")
        sys.exit(run_socket_bridge(Path(sys.argv[1]).resolve(), sys.stdin.buffer, sys.stdout.buffer))
    except Exception:  # noqa: BLE001
        sys.stderr.write("REMOTE_MCP_SOCKET_FAILED_OR_UNKNOWN\n")
        sys.exit(1)
