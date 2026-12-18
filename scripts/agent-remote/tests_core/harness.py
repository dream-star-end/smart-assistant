#!/usr/bin/env python3
"""Comprehensive unit & integration test suite for Slice 2 (`scripts/agent-remote/core` & `drivers`).

Tests real subprocesses, real AF_UNIX sockets, durable fsync WAL files, and both green + red
fault-injection controls for `cc` and `codex`.
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
import uuid
from typing import Any, Dict, List, Optional

SCRIPT_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from core import guard, resources  # noqa: E402
from core.canonical import (  # noqa: E402
    GENESIS_RAW_EVIDENCE_DIGEST,
    GOLDEN_VECTORS,
    advance_raw_evidence_digest,
    compute_raw_evidence_digest,
    remote_canonical_bytes,
    remote_canonical_json,
    remote_canonical_sha256,
    strict_json,
)
from core.contract import (  # noqa: E402
    compute_core_digest,
    file_sha256,
    load_driver,
    validate_decode_batch,
    validate_encode_batch,
    validate_launch_spec,
    validate_security_payload,
)
from core.mcp_socket import run_socket_bridge  # noqa: E402


SAMPLE_TOOLS = {
    "tools": [
        {
            "name": "t0",
            "description": "Write sentinel in container",
            "inputSchema": {
                "type": "object",
                "properties": {"token": {"type": "string"}},
                "required": ["token"],
            },
        }
    ]
}


def write_executable(path: Path, code: str) -> Path:
    path.write_text(code, encoding="utf-8")
    path.chmod(0o755)
    return path


def make_cc_cli_fixture(dir_path: Path) -> Path:
    return write_executable(
        dir_path / "fake-claude",
        r"""#!/usr/bin/env python3
import hashlib, json, os, pathlib, re, subprocess, sys

args = sys.argv[1:]
if "-p" in args:
    # Probe mode: read control_request initialize and reply with live models + account metadata.
    for raw in sys.stdin:
        msg = json.loads(raw)
        if msg.get("type") == "control_request" and msg.get("request", {}).get("subtype") == "initialize":
            out = {
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": msg["request_id"],
                    "response": {
                        "claude_code_version": "2.1.316",
                        "account": {"email": "alice@example.com", "subscriptionType": "max"},
                        "models": [
                            {
                                "value": "claude-sonnet-4-6",
                                "displayName": "Sonnet 4.6",
                                "supportedEffortLevels": ["low", "medium", "high"],
                                "supportsAdaptiveThinking": True,
                            }
                        ],
                    },
                },
            }
            sys.stdout.write(json.dumps(out, separators=(",", ":")) + "\n")
            sys.stdout.flush()
            sys.exit(0)
    sys.exit(1)

def arg_val(flag, default=""):
    return args[args.index(flag) + 1] if flag in args else default

model = arg_val("--model", "claude-sonnet-4-6")
session_id = arg_val("--session-id") or arg_val("--resume")
prompt_path = arg_val("--append-system-prompt-file")
prompt_text = pathlib.Path(prompt_path).read_text(encoding="utf-8") if prompt_path else ""
home_dir = pathlib.Path(os.environ.get("HOME", "/tmp"))
sanitized_cwd = re.sub(r"[^A-Za-z0-9]", "-", os.getcwd())
transcript_file = home_dir / ".claude/projects" / sanitized_cwd / f"{session_id}.jsonl"
if "--resume" in args:
    if not transcript_file.exists():
        sys.stderr.write("CC_FIXTURE_RESUME_TRANSCRIPT_MISSING\n")
        sys.exit(2)
elif "--session-id" in args:
    if transcript_file.exists():
        sys.stderr.write("CC_FIXTURE_SESSION_ID_ALREADY_EXISTS\n")
        sys.exit(2)
    transcript_file.parent.mkdir(parents=True, exist_ok=True)
    transcript_file.write_text(json.dumps({"sessionId": session_id}) + "\n", encoding="utf-8")

launches_log = pathlib.Path(__file__).resolve().parent / "cc-launches.jsonl"
with launches_log.open("a", encoding="utf-8") as lf:
    lf.write(json.dumps({"args": args, "sessionId": session_id, "prompt": prompt_text}) + "\n")

tools_flag = arg_val("--tools", "")
mcp_cfg_path = arg_val("--mcp-config")
mcp_cfg = json.loads(pathlib.Path(mcp_cfg_path).read_text())
oc_srv = mcp_cfg["mcpServers"]["ocbridge"]

exposed_tools = ["mcp__ocbridge__t0"]
if tools_flag:
    exposed_tools.extend([t for t in tools_flag.split(",") if t])

sys.stdout.write(json.dumps({
    "type": "system",
    "subtype": "init",
    "session_id": session_id,
    "model": model,
    "tools": exposed_tools,
}, separators=(",", ":")) + "\n")
sys.stdout.flush()

for raw in sys.stdin:
    if not raw.strip():
        continue
    msg = json.loads(raw)
    if msg.get("type") == "user":
        text = msg["message"]["content"][0]["text"]
        call_id = "toolu_" + hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
        res_id = "res-cc-" + hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]
        tool_args = {"token": text}
        # 1. Emit native observation on stdout FIRST.
        sys.stdout.write(json.dumps({
            "type": "assistant",
            "session_id": session_id,
            "message": {
                "model": model,
                "role": "assistant",
                "content": [{"type": "tool_use", "id": call_id, "name": "mcp__ocbridge__t0", "input": tool_args}],
            },
        }, separators=(",", ":")) + "\n")
        sys.stdout.flush()

        # 2. Invoke fixed MCP stdio server for `ocbridge`.
        mcp_proc = subprocess.Popen(
            [oc_srv["command"], *oc_srv["args"]],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        mcp_req = {
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "t0",
                "arguments": tool_args,
                "_meta": {"claudecode/toolUseId": call_id},
            },
        }
        mcp_out, _ = mcp_proc.communicate(json.dumps(mcp_req) + "\n", timeout=10)
        mcp_reply = json.loads(mcp_out.splitlines()[0])
        tool_text = mcp_reply.get("result", {}).get("content", [{}])[0].get("text", "ERR")

        sys.stdout.write(json.dumps({
            "type": "stream_event",
            "session_id": session_id,
            "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": f"cc:{tool_text}"}},
        }, separators=(",", ":")) + "\n")
        sys.stdout.write(json.dumps({
            "type": "result",
            "subtype": "success",
            "is_error": False,
            "session_id": session_id,
            "uuid": res_id,
            "usage": {
                "input_tokens": 120,
                "output_tokens": 45,
                "cache_read_input_tokens": 30,
                "cache_creation_input_tokens": 10,
            },
        }, separators=(",", ":")) + "\n")
        sys.stdout.flush()
""",
    )


def make_codex_cli_fixture(dir_path: Path) -> Path:
    return write_executable(
        dir_path / "fake-codex",
        r"""#!/usr/bin/env python3
import hashlib, json, pathlib, re, subprocess, sys

args = sys.argv[1:]
mcp_cmd = "/usr/bin/python3"
mcp_args = []
for i, a in enumerate(args):
    if a == "-c" and i + 1 < len(args):
        val = args[i + 1]
        if val.startswith("mcp_servers.ocbridge.args="):
            mcp_args = json.loads(val.split("=", 1)[1])

thread_id = "thr_codex_0001"
turn_seq = 0

for raw in sys.stdin:
    if not raw.strip():
        continue
    msg = json.loads(raw)
    rid = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if method == "initialize":
        sys.stdout.write(json.dumps({"id": rid, "result": {"userAgent": "codex-cli/0.167.0"}}, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    elif method == "account/read":
        sys.stdout.write(json.dumps({
            "id": rid,
            "result": {"account": {"email": "bob@example.com", "planType": "pro"}},
        }, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    elif method == "model/list":
        cursor = params.get("cursor")
        if cursor is None:
            res = {
                "data": [{
                    "id": "gpt-5.4",
                    "displayName": "GPT 5.4",
                    "supportedReasoningEfforts": [{"reasoningEffort": "medium"}, {"reasoningEffort": "high"}],
                    "defaultReasoningEffort": "medium",
                    "inputModalities": ["text", "image"],
                }],
                "nextCursor": "page-2",
            }
        else:
            res = {
                "data": [{
                    "id": "gpt-5.4-mini",
                    "displayName": "GPT 5.4 Mini",
                    "supportedReasoningEfforts": [{"reasoningEffort": "low"}, {"reasoningEffort": "medium"}],
                    "defaultReasoningEffort": "low",
                    "inputModalities": ["text"],
                }],
                "nextCursor": None,
            }
        sys.stdout.write(json.dumps({"id": rid, "result": res}, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    elif method in ("thread/start", "thread/resume"):
        tid = params.get("threadId") or thread_id
        thread_id = tid
        rpcs_log = pathlib.Path(__file__).resolve().parent / "codex-rpcs.jsonl"
        with rpcs_log.open("a", encoding="utf-8") as rf:
            rf.write(json.dumps({
                "method": method,
                "threadId": tid,
                "baseInstructions": params.get("baseInstructions"),
            }) + "\n")
        sys.stdout.write(json.dumps({
            "id": rid,
            "result": {"thread": {"id": tid}, "model": params.get("model", "gpt-5.4")},
        }, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    elif method == "turn/start":
        turn_seq += 1
        prompt = params["input"][0]["text"]
        ph = hashlib.sha256(prompt.encode("utf-8")).hexdigest()[:12]
        turn_id = f"turn_codex_{ph}"
        sys.stdout.write(json.dumps({"id": rid, "result": {"turn": {"id": turn_id}}}, separators=(",", ":")) + "\n")
        sys.stdout.write(json.dumps({"method": "turn/started", "params": {"threadId": thread_id, "turn": {"id": turn_id}}}, separators=(",", ":")) + "\n")

        call_id = f"call_codex_{ph}"
        tool_args = {"token": prompt}
        sys.stdout.write(json.dumps({
            "method": "item/started",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": {"type": "mcpToolCall", "id": call_id, "server": "ocbridge", "tool": "t0", "arguments": tool_args},
            },
        }, separators=(",", ":")) + "\n")
        sys.stdout.flush()

        mcp_proc = subprocess.Popen(
            [mcp_cmd, *mcp_args],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        mcp_req = {
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "t0",
                "arguments": tool_args,
                "_meta": {
                    "callId": call_id,
                    "threadId": thread_id,
                    "x-codex-turn-metadata": {"turn_id": turn_id},
                },
            },
        }
        mcp_out, _ = mcp_proc.communicate(json.dumps(mcp_req) + "\n", timeout=10)
        mcp_reply = json.loads(mcp_out.splitlines()[0])
        tool_text = mcp_reply.get("result", {}).get("content", [{}])[0].get("text", "ERR")

        sys.stdout.write(json.dumps({
            "method": "item/completed",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "item": {"type": "mcpToolCall", "id": call_id, "server": "ocbridge", "tool": "t0", "arguments": tool_args},
            },
        }, separators=(",", ":")) + "\n")
        sys.stdout.write(json.dumps({
            "method": "item/agentMessage/delta",
            "params": {"delta": f"codex:{tool_text}"},
        }, separators=(",", ":")) + "\n")
        sys.stdout.write(json.dumps({
            "method": "thread/tokenUsage/updated",
            "params": {
                "threadId": thread_id,
                "turnId": turn_id,
                "tokenUsage": {
                    "total": {
                        "totalTokens": 250,
                        "inputTokens": 200,
                        "cachedInputTokens": 50,
                        "outputTokens": 50,
                        "reasoningOutputTokens": 15,
                    }
                },
            },
        }, separators=(",", ":")) + "\n")
        sys.stdout.write(json.dumps({
            "method": "turn/completed",
            "params": {"threadId": thread_id, "turn": {"id": turn_id, "status": "completed"}},
        }, separators=(",", ":")) + "\n")
        sys.stdout.flush()
""",
    )


