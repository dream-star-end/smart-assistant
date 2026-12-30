#!/usr/bin/env python3
"""Unified Fixed MCP stdio server (`remote-driver-v4`).

Spawned by any native CLI (`cc`, `codex`, `antigravity`, or 3rd driver) as MCP server `ocbridge`.
Never executes tools locally; extracts correlation keys via `driver.decode('fixed_mcp', ...)`
and bridges over AF_UNIX `root/tool.sock`. Supports concurrent in-flight `tools/call` requests
and propagates MCP `notifications/cancelled` (and client disconnect/EOF) via `POST /cancel`.
Never retries unknown deliveries.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import stat
import sys
import threading
import time
from typing import Any, Dict, List, Optional, Set, Tuple

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from core.canonical import (  # noqa: E402
    SAFE_INTEGER,
    remote_canonical_bytes,
    strict_json,
)
from core.contract import TOOL_BRIDGE_SERVER, is_sandbox_path, load_driver, need, validate_decode_batch  # noqa: E402

MAX_FRAME = 16 * 1024 * 1024
MAX_REPLY = 6 * 1024 * 1024
MAX_RESULT = 4 * 1024 * 1024
MAX_ARGUMENTS = 4 * 1024 * 1024
MAX_BODY = 6 * 1024 * 1024
MAX_CATALOG = 2 * 1024 * 1024
TOOL_TIMEOUT = 3600
CANCEL_TIMEOUT = 5.0
MAX_CONCURRENT_TOOLS = 16
MAX_CANCEL_REASON_CHARS = 256
SERVER = TOOL_BRIDGE_SERVER
IDENTITY_KEYS = (
    "operationId",
    "runId",
    "generation",
    "profileId",
    "authEpoch",
    "nativeSessionId",
    "callId",
    "rpcId",
    "server",
    "name",
    "argsHash",
)

_STDOUT_LOCK = threading.Lock()


class _ClientTerminated(BaseException):
    """Internal control-flow signal raised on SIGTERM/SIGINT inside main()."""


class _InflightCall:
    __slots__ = ("rpc_key", "rpc_id", "call_id", "wire_req", "cancelled", "cancel_sent", "done_event", "thread")

    def __init__(
        self,
        rpc_key: Tuple[type, Any],
        rpc_id: Any,
        call_id: str,
        wire_req: Dict[str, Any],
    ) -> None:
        self.rpc_key = rpc_key
        self.rpc_id = rpc_id
        self.call_id = call_id
        self.wire_req = wire_req
        self.cancelled = False
        self.cancel_sent = False
        self.done_event = threading.Event()
        self.thread: Optional[threading.Thread] = None


def emit(value: Dict[str, Any]) -> None:
    line = json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n"
    with _STDOUT_LOCK:
        try:
            sys.stdout.write(line)
            sys.stdout.flush()
        except BrokenPipeError:
            pass


def failure(ident: Any, code: int, message: str) -> None:
    emit({"jsonrpc": "2.0", "id": ident, "error": {"code": code, "message": message}})


def _sanitize_cancel_reason(raw: Any, default: str = "client_cancelled") -> str:
    if isinstance(raw, str):
        cleaned = raw.replace("\x00", "").strip()
        if cleaned:
            return cleaned[:MAX_CANCEL_REASON_CHARS]
    return default


def _is_stdout_closed() -> bool:
    try:
        fd = sys.stdout.fileno()
        st = os.fstat(fd)
        if not (stat.S_ISFIFO(st.st_mode) or stat.S_ISSOCK(st.st_mode)):
            return False
        poller = select.poll()
        poller.register(fd, select.POLLERR | select.POLLHUP)
        events = poller.poll(0)
        return bool(events and (events[0][1] & (select.POLLERR | select.POLLHUP)))
    except (OSError, ValueError):
        return False


def read_private(parent: Path, name: str, limit: int) -> bytes:
    fd = os.open(parent / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_nlink != 1
            or info.st_mode & 0o077
            or not 0 < info.st_size <= limit
        ):
            raise ValueError("REMOTE_MCP_FILE_MODE_INVALID")
        with os.fdopen(fd, "rb", closefd=False) as source:
            data = source.read(limit + 1)
        if len(data) != info.st_size:
            raise ValueError("REMOTE_MCP_FILE_CHANGED")
        return data
    finally:
        os.close(fd)


def private_dir(path: Path) -> None:
    info = path.lstat()
    resolved = path.resolve()
    abs_path = path.absolute()
    path_ok = resolved == abs_path or (
        sys.platform == "darwin"
        and is_sandbox_path(abs_path)
        and str(abs_path).startswith("/tmp/")
        and resolved == Path("/private" + str(abs_path))
    )
    need(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == os.getuid()
        and not (info.st_mode & 0o077)
        and path_ok,
        "REMOTE_MCP_DIR_UNSAFE",
    )


def read_config(root: Path) -> Dict[str, Any]:
    private_dir(root)
    config = strict_json(read_private(root, "client.json", 16384))
    need(isinstance(config, dict) and config.get("version") == 4, "REMOTE_MCP_CONFIG_INVALID")
    for key in (
        "driverId",
        "engineId",
        "operationId",
        "runId",
        "generation",
        "profileId",
        "authEpoch",
        "catalogSha256",
    ):
        need(isinstance(config.get(key), str) and 0 < len(config[key]) <= 128, "REMOTE_MCP_CONFIG_INVALID")
    need(
        isinstance(config.get("driverDigest"), str)
        and re.fullmatch(r"[a-f0-9]{64}", config["driverDigest"]) is not None,
        "REMOTE_MCP_CONFIG_INVALID",
    )
    return config


def read_catalog(root: Path, config: Dict[str, Any]) -> Dict[str, Any]:
    data = read_private(root, "tools.json", MAX_CATALOG)
    need(hashlib.sha256(data).hexdigest() == config["catalogSha256"], "REMOTE_MCP_CATALOG_HASH_MISMATCH")
    catalog = strict_json(data)
    need(
        isinstance(catalog, dict)
        and set(catalog.keys()) == {"tools"}
        and isinstance(catalog["tools"], list)
        and 1 <= len(catalog["tools"]) <= 128,
        "REMOTE_MCP_CATALOG_INVALID",
    )
    names: Set[str] = set()
    for tool in catalog["tools"]:
        need(
            isinstance(tool, dict)
            and set(tool.keys()) == {"name", "description", "inputSchema"}
            and isinstance(tool["name"], str)
            and re.fullmatch(r"[A-Za-z0-9_-]{1,48}", tool["name"])
            and tool["name"] not in names
            and isinstance(tool["description"], str)
            and isinstance(tool["inputSchema"], dict),
            "REMOTE_MCP_CATALOG_INVALID",
        )
        names.add(tool["name"])
    return catalog


def build_wire_request(
    root: Path,
    config: Dict[str, Any],
    catalog: Dict[str, Any],
    raw_line: bytes,
    driver_mod: Any,
) -> Dict[str, Any]:
    native_state: Dict[str, Any] = {}
    if isinstance(config.get("nativeSessionId"), str):
        native_state["sessionId"] = config["nativeSessionId"]
    # Also allow reading session state written by launch controller if nativeSessionId wasn't known pre-launch.
    session_hint_path = root / "NATIVE-SESSION.json"
    if "sessionId" not in native_state and session_hint_path.exists():
        hint = strict_json(read_private(root, "NATIVE-SESSION.json", 4096))
        if isinstance(hint, dict) and isinstance(hint.get("nativeSessionId"), str):
            native_state["sessionId"] = hint["nativeSessionId"]

    decoded = validate_decode_batch(
        driver_mod.decode("fixed_mcp", raw_line, native_state),
        channel="fixed_mcp",
        raw_frame_bytes=raw_line,
        frame_seq=1,
    )
    pending = decoded.get("pendingToolRequest")
    need(isinstance(pending, dict), "REMOTE_MCP_NO_TOOL_REQUEST")

    allowed_names = {tool["name"] for tool in catalog["tools"]}
    need(pending["name"] in allowed_names, "REMOTE_MCP_UNKNOWN_TOOL")
    arg_bytes = remote_canonical_bytes(pending["arguments"])
    need(len(arg_bytes) <= MAX_ARGUMENTS, "REMOTE_MCP_ARGUMENTS_TOO_LARGE")
    expected_hash = hashlib.sha256(arg_bytes).hexdigest()
    need(expected_hash == pending["argsHash"], "REMOTE_MCP_ARGS_HASH_MISMATCH")

    body: Dict[str, Any] = {
        "version": 4,
        "driverId": config["driverId"],
        "engineId": config["engineId"],
        "operationId": config["operationId"],
        "runId": config["runId"],
        "generation": config["generation"],
        "profileId": config["profileId"],
        "authEpoch": config["authEpoch"],
        "nativeSessionId": pending["nativeSessionId"],
        "callId": pending["callId"],
        "rpcId": pending["rpcId"],
        "server": SERVER,
        "name": pending["name"],
        "arguments": pending["arguments"],
        "argsHash": expected_hash,
    }
    if "nativeTurnId" in pending and pending["nativeTurnId"] is not None:
        body["nativeTurnId"] = pending["nativeTurnId"]
    return body


def validate_wire_response(value: Any, body: Dict[str, Any]) -> Dict[str, Any]:
    need(isinstance(value, dict) and value.get("version") == 4 and value.get("ok") is True, "REMOTE_MCP_RECEIPT_INVALID")
    for key in IDENTITY_KEYS:
        need(
            key in value and type(value[key]) is type(body[key]) and value[key] == body[key],
            "REMOTE_MCP_RECEIPT_IDENTITY_MISMATCH",
        )
    if "nativeTurnId" in body:
        need(value.get("nativeTurnId") == body["nativeTurnId"], "REMOTE_MCP_RECEIPT_TURN_MISMATCH")
    result = value.get("result")
    need(
        isinstance(result, dict)
        and set(result.keys()) == {"content", "isError"}
        and type(result["isError"]) is bool
        and isinstance(result["content"], list)
        and all(isinstance(x, dict) and isinstance(x.get("type"), str) for x in result["content"])
        and len(remote_canonical_bytes(result)) <= MAX_RESULT,
        "REMOTE_MCP_RESULT_INVALID",
    )
    return result


def _open_tool_socket(root: Path, timeout: float) -> http.client.HTTPConnection:
    sock_path = root / "tool.sock"
    info = sock_path.lstat()
    need(
        stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid() and not (info.st_mode & 0o077),
        "REMOTE_MCP_SOCKET_UNSAFE",
    )
    conn = http.client.HTTPConnection("localhost", timeout=timeout)
    conn.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    conn.sock.settimeout(timeout)
    try:
        conn.sock.connect(str(sock_path))
    except BaseException:
        conn.close()
        raise
    return conn


def call_tool_socket(root: Path, body: Dict[str, Any]) -> Dict[str, Any]:
    need(not (root / "STOPPING.json").exists(), "REMOTE_MCP_FENCED")
    payload = remote_canonical_bytes(body)
    need(len(payload) <= MAX_BODY, "REMOTE_MCP_BODY_TOO_LARGE")

    conn = _open_tool_socket(root, TOOL_TIMEOUT)
    try:
        conn.request(
            "POST",
            "/roundtrip",
            body=payload,
            headers={"Content-Type": "application/json", "Connection": "close"},
        )
        resp = conn.getresponse()
        raw = resp.read(MAX_REPLY + 1)
        need(resp.status == 200 and len(raw) <= MAX_REPLY, "REMOTE_MCP_DELIVERY_UNKNOWN")
        return validate_wire_response(strict_json(raw), body)
    finally:
        conn.close()


def cancel_tool_socket(
    root: Path,
    config: Dict[str, Any],
    call_id: str,
    rpc_id: Any = None,
    reason: str = "client_cancelled",
) -> bool:
    """Best-effort cancellation notice over AF_UNIX `tool.sock` (`POST /cancel`)."""
    body: Dict[str, Any] = {
        "version": 4,
        "driverId": config["driverId"],
        "engineId": config["engineId"],
        "operationId": config["operationId"],
        "runId": config["runId"],
        "generation": config["generation"],
        "profileId": config["profileId"],
        "authEpoch": config["authEpoch"],
        "callId": call_id,
        "reason": _sanitize_cancel_reason(reason),
    }
    if rpc_id is not None and isinstance(rpc_id, (str, int)) and not isinstance(rpc_id, bool):
        body["rpcId"] = rpc_id
    try:
        payload = remote_canonical_bytes(body)
        conn = _open_tool_socket(root, CANCEL_TIMEOUT)
    except Exception:  # noqa: BLE001
        return False
    try:
        conn.request(
            "POST",
            "/cancel",
            body=payload,
            headers={"Content-Type": "application/json", "Connection": "close"},
        )
        resp = conn.getresponse()
        resp.read(4096)
        return resp.status == 200
    except Exception:  # noqa: BLE001
        return False
    finally:
        conn.close()


def main() -> int:
    need(len(sys.argv) == 2, "REMOTE_MCP_ARGS_INVALID")
    root = Path(sys.argv[1]).resolve()
    config = read_config(root)
    catalog = read_catalog(root, config)
    driver_mod, _, _ = load_driver(
        config["driverId"],
        registry_path=config.get("registryPath"),
        expected_digest=config["driverDigest"],
        allow_sandbox_override=is_sandbox_path(root),
    )

    state_lock = threading.Lock()
    seen_rpc: Set[Tuple[type, Any]] = set()
    seen_calls: Set[str] = set()
    inflight: Dict[Tuple[type, Any], _InflightCall] = {}
    cancel_threads: List[threading.Thread] = []
    fatal_error = False
    initialized_session = False

    def _dispatch_cancel(entry: _InflightCall, reason: str) -> None:
        with state_lock:
            entry.cancelled = True
            if entry.cancel_sent:
                return
            entry.cancel_sent = True
            call_id = entry.call_id
            rpc_id = entry.rpc_id

        def _send() -> None:
            cancel_tool_socket(root, config, call_id, rpc_id=rpc_id, reason=reason)

        ct = threading.Thread(target=_send, daemon=True)
        with state_lock:
            cancel_threads[:] = [t for t in cancel_threads if t.is_alive()]
            cancel_threads.append(ct)
        ct.start()

    def _cancel_all_inflight(reason: str) -> None:
        with state_lock:
            entries = list(inflight.values())
        for entry in entries:
            _dispatch_cancel(entry, reason)
        with state_lock:
            pending_cancels = list(cancel_threads)
        deadline = time.monotonic() + 2.0
        for ct in pending_cancels:
            rem = max(0.0, deadline - time.monotonic())
            if rem <= 0:
                break
            ct.join(timeout=rem)

    def _handle_cancel_notification(params: Any) -> None:
        if not isinstance(params, dict):
            return
        req_id = params.get("requestId")
        if not isinstance(req_id, (str, int)) or isinstance(req_id, bool):
            return
        rpc_key = (type(req_id), req_id)
        reason = _sanitize_cancel_reason(params.get("reason"), default="client_cancelled")
        with state_lock:
            entry = inflight.get(rpc_key)
        if entry is not None:
            _dispatch_cancel(entry, reason)

    def _run_tool_call(entry: _InflightCall) -> None:
        nonlocal fatal_error
        try:
            result = call_tool_socket(root, entry.wire_req)
        except Exception:  # noqa: BLE001
            with state_lock:
                inflight.pop(entry.rpc_key, None)
                was_cancelled = entry.cancelled
                if not was_cancelled:
                    fatal_error = True
            if not was_cancelled:
                failure(entry.rpc_id, -32000, "Tool delivery unknown or rejected; never retry")
            entry.done_event.set()
            return
        with state_lock:
            inflight.pop(entry.rpc_key, None)
            was_cancelled = entry.cancelled
        if not was_cancelled:
            emit({"jsonrpc": "2.0", "id": entry.rpc_id, "result": result})
        entry.done_event.set()

    def _on_term_signal(_signum: int, _frame: Any) -> None:
        raise _ClientTerminated()

    prev_sigterm = signal.signal(signal.SIGTERM, _on_term_signal)
    prev_sigint = signal.signal(signal.SIGINT, _on_term_signal)

    try:
        while True:
            line = sys.stdin.buffer.readline(MAX_FRAME + 1)
            if not line:
                with state_lock:
                    remaining = list(inflight.values())
                if remaining:
                    if initialized_session or _is_stdout_closed() or (root / "STOPPING.json").exists():
                        _cancel_all_inflight("stdin_eof")
                        return 0
                    # Compatibility with one-shot non-initialized stdin fixtures (`Popen.communicate(req)`):
                    # wait for in-flight calls while stdout remains open, but immediately cancel if stdout closes.
                    while True:
                        with state_lock:
                            active = [e for e in inflight.values() if not e.done_event.is_set()]
                        if not active:
                            break
                        if _is_stdout_closed() or (root / "STOPPING.json").exists():
                            _cancel_all_inflight("stdin_eof")
                            return 0
                        active[0].done_event.wait(timeout=0.05)
                with state_lock:
                    pending_cancels = list(cancel_threads)
                    has_fatal = fatal_error
                for ct in pending_cancels:
                    ct.join(timeout=2.0)
                return 1 if has_fatal else 0

            need(len(line) <= MAX_FRAME and line.endswith(b"\n"), "REMOTE_MCP_FRAME_INVALID")
            request = strict_json(line)
            need(isinstance(request, dict), "REMOTE_MCP_REQUEST_INVALID")
            ident = request.get("id")
            method = request.get("method")
            if ident is None:
                if method == "notifications/cancelled":
                    _handle_cancel_notification(request.get("params"))
                continue
            need(
                isinstance(ident, (str, int))
                and not isinstance(ident, bool)
                and isinstance(method, str)
                and (
                    (isinstance(ident, str) and 0 < len(ident) <= 256)
                    or (type(ident) is int and abs(ident) <= SAFE_INTEGER)
                ),
                "REMOTE_MCP_ID_INVALID",
            )
            rpc_key = (type(ident), ident)
            with state_lock:
                need(rpc_key not in seen_rpc and len(seen_rpc) < 10000, "REMOTE_MCP_DUPLICATE_RPC")
                seen_rpc.add(rpc_key)

            if method == "initialize":
                initialized_session = True
                params = request.get("params")
                proto = params.get("protocolVersion", "2025-06-18") if isinstance(params, dict) else "2025-06-18"
                result: Dict[str, Any] = {
                    "protocolVersion": proto,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "oc-remote-fixed-v4", "version": "4.0.0"},
                }
                emit({"jsonrpc": "2.0", "id": ident, "result": result})
            elif method == "tools/list":
                emit({"jsonrpc": "2.0", "id": ident, "result": catalog})
            elif method in ("ping", "resources/list", "resources/templates/list"):
                result = (
                    {"resources": []}
                    if method == "resources/list"
                    else {"resourceTemplates": []}
                    if method == "resources/templates/list"
                    else {}
                )
                emit({"jsonrpc": "2.0", "id": ident, "result": result})
            elif method == "tools/call":
                try:
                    wire_req = build_wire_request(root, config, catalog, line, driver_mod)
                    with state_lock:
                        need(wire_req["callId"] not in seen_calls, "REMOTE_MCP_DUPLICATE_CALL")
                        if len(inflight) >= MAX_CONCURRENT_TOOLS:
                            raise RuntimeError("REMOTE_MCP_CONCURRENCY_LIMIT")
                        seen_calls.add(wire_req["callId"])
                        entry = _InflightCall(
                            rpc_key=rpc_key,
                            rpc_id=ident,
                            call_id=wire_req["callId"],
                            wire_req=wire_req,
                        )
                        inflight[rpc_key] = entry
                except RuntimeError as exc:
                    if str(exc) == "REMOTE_MCP_CONCURRENCY_LIMIT":
                        failure(ident, -32000, "Too many concurrent tool calls")
                        continue
                    failure(ident, -32000, "Tool delivery unknown or rejected; never retry")
                    return 1
                except Exception:  # noqa: BLE001
                    failure(ident, -32000, "Tool delivery unknown or rejected; never retry")
                    return 1

                worker = threading.Thread(target=_run_tool_call, args=(entry,), daemon=True)
                entry.thread = worker
                worker.start()
            else:
                failure(ident, -32601, "Method not found")
                continue
    except _ClientTerminated:
        _cancel_all_inflight("signal_terminated")
        return 0
    finally:
        signal.signal(signal.SIGTERM, prev_sigterm)
        signal.signal(signal.SIGINT, prev_sigint)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:  # noqa: BLE001
        sys.stderr.write("REMOTE_FIXED_MCP_REJECTED\n")
        sys.exit(126)
