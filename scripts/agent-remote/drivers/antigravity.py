#!/usr/bin/env python3
"""5-duty Remote Driver (`antigravity`) for official Google Antigravity CLI (`remote-driver-v4`).

Implements strictly the 5 pure data-returning driver duties:
1. `usage_policy()`
2. `launch_spec(context, verified_probe)`
3. `encode(command, native_state)`
4. `decode(channel, raw_frame, native_state)`
5. `probe(context, previous_step_result)`
"""
from __future__ import annotations

import base64
import binascii
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Dict, List, Optional, Tuple

from core.canonical import filter_args_by_schema, remote_canonical_sha256, strict_json
from core.contract import (
    IDENT_RE,
    MAX_LINE_BYTES,
    MAX_TOOLS_PER_CATALOG,
    TOOL_ALIAS_RE,
    get_driver_contract_entry,
    is_sandbox_path,
    load_driver_contract,
    need,
    normalize_effort as contract_normalize_effort,
)

_CONTRACT = load_driver_contract()
_DRIVER_CONTRACT = get_driver_contract_entry("antigravity", _CONTRACT)
_MEDIA_CONTRACT = _CONTRACT["media"]
_LOCKDOWN_CONTRACT = _DRIVER_CONTRACT["nativeToolLockdown"]

DRIVER_ID = str(_DRIVER_CONTRACT["driverId"])
ENGINE_ID = str(_DRIVER_CONTRACT["engineId"])
AUTHORITY_ENGINE = str(_DRIVER_CONTRACT["authorityEngine"])
DRIVER_VERSION = str(_DRIVER_CONTRACT["driverVersion"])
SEMANTICS_ID = str(_DRIVER_CONTRACT["usagePolicy"]["semanticsId"])
BRIDGE_SERVER = str(_CONTRACT["toolBridge"]["serverName"])
BRIDGE_TOOL_PREFIX = str(_DRIVER_CONTRACT["bridgeToolPrefix"])
VALID_EFFORTS = tuple(_CONTRACT["efforts"]["canonical"])
ALLOWED_NATIVE_TOOLS = tuple(_LOCKDOWN_CONTRACT.get("allowedNativeTools") or ())
BYPASS_NATIVE_TOOLS = frozenset(_LOCKDOWN_CONTRACT.get("bypassNativeTools") or ())
DISABLED_AUX_SKILL_NAMES = tuple(_LOCKDOWN_CONTRACT.get("disabledAuxSkills") or ())
STICKY_HOME_KEY_RE = re.compile(r"^s-[a-f0-9]{16}\Z")
ALLOWED_IMAGE_MIME_EXT: Dict[str, str] = dict(_MEDIA_CONTRACT["mimeToExt"])
IMAGE_MIME_ALIASES: Dict[str, str] = dict(_MEDIA_CONTRACT["mimeAliases"])
MAX_IMAGES_PER_TURN = int(_MEDIA_CONTRACT["maxImagesPerTurn"])
MAX_IMAGE_BYTES = int(_MEDIA_CONTRACT["maxRawImageBytes"])
MAX_TOTAL_IMAGE_BYTES = MAX_IMAGE_BYTES
MAX_SINGLE_IMAGE_B64_CHARS = int(_MEDIA_CONTRACT["maxBase64ImageBytes"])
MEDIA_RETAIN_TURNS = int(_MEDIA_CONTRACT["mediaRetainTurns"])
DEFAULT_IMAGE_ONLY_PROMPT = "Please inspect the attached image(s)."
STAGED_MEDIA_PATH_RE = re.compile(
    r"^/(?:[^/\x00\\]+/)*media/turn-[1-9][0-9]*-img-[0-7]\.(?:png|jpg|jpeg|webp|gif)\Z"
)

MODEL_SPECS: Dict[str, Dict[str, Any]] = {
    "gemini-4-carbon": {"display": "Gemini 4 Carbon", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-4-carbon-low": {"display": "Gemini 4 Carbon Low", "efforts": ["low", "medium", "high"], "default": "low"},
    "gemini-4-carbon-medium": {"display": "Gemini 4 Carbon Medium", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-4-carbon-high": {"display": "Gemini 4 Carbon High", "efforts": ["low", "medium", "high"], "default": "high"},
    "gemini-4-hydrogen": {"display": "Gemini 4 Hydrogen", "efforts": ["low", "medium", "high", "xhigh"], "default": "high"},
    "gemini-4-hydrogen-low": {"display": "Gemini 4 Hydrogen Low", "efforts": ["low", "medium", "high", "xhigh"], "default": "low"},
    "gemini-4-hydrogen-medium": {"display": "Gemini 4 Hydrogen Medium", "efforts": ["low", "medium", "high", "xhigh"], "default": "medium"},
    "gemini-4-hydrogen-high": {"display": "Gemini 4 Hydrogen High", "efforts": ["low", "medium", "high", "xhigh"], "default": "high"},
    "gemini-4-hydrogen-xhigh": {"display": "Gemini 4 Hydrogen XHigh", "efforts": ["low", "medium", "high", "xhigh"], "default": "xhigh"},
    "gemini-4-neon": {"display": "Gemini 4 Neon", "efforts": ["low", "medium", "high", "xhigh"], "default": "high"},
    "gemini-4-neon-low": {"display": "Gemini 4 Neon Low", "efforts": ["low", "medium", "high", "xhigh"], "default": "low"},
    "gemini-4-neon-medium": {"display": "Gemini 4 Neon Medium", "efforts": ["low", "medium", "high", "xhigh"], "default": "medium"},
    "gemini-4-neon-high": {"display": "Gemini 4 Neon High", "efforts": ["low", "medium", "high", "xhigh"], "default": "high"},
    "gemini-4-neon-xhigh": {"display": "Gemini 4 Neon XHigh", "efforts": ["low", "medium", "high", "xhigh"], "default": "xhigh"},
    "gemini-pro-orchestrator": {"display": "Orchestrator Carbon", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-pro-orchestrator-neon": {"display": "Orchestrator Neon", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-pro-orchestrator-argon": {"display": "Orchestrator Argon", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-4-argon": {"display": "Gemini 4 Argon", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-4-argon-low": {"display": "Gemini 4 Argon Low", "efforts": ["low", "medium", "high"], "default": "low"},
    "gemini-4-argon-medium": {"display": "Gemini 4 Argon Medium", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-4-argon-high": {"display": "Gemini 4 Argon High", "efforts": ["low", "medium", "high"], "default": "high"},
    "gemini-3.8-flash": {"display": "Gemini 3.8 Flash", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-3.8-flash-low": {"display": "Gemini 3.8 Flash Low", "efforts": ["low", "medium", "high"], "default": "low"},
    "gemini-3.8-flash-medium": {"display": "Gemini 3.8 Flash Medium", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-3.8-flash-high": {"display": "Gemini 3.8 Flash High", "efforts": ["low", "medium", "high"], "default": "high"},
    "claude-opus-5-5": {"display": "Claude Opus 5.5", "efforts": ["low", "medium", "high"], "default": "medium"},
    "claude-opus-5-5-low": {"display": "Claude Opus 5.5 Low", "efforts": ["low", "medium", "high"], "default": "low"},
    "claude-opus-5-5-medium": {"display": "Claude Opus 5.5 Medium", "efforts": ["low", "medium", "high"], "default": "medium"},
    "claude-opus-5-5-high": {"display": "Claude Opus 5.5 High", "efforts": ["low", "medium", "high"], "default": "high"},
    "claude-sonnet-5-5": {"display": "Claude Sonnet 5.5", "efforts": ["low", "medium", "high"], "default": "medium"},
    "claude-sonnet-5-5-low": {"display": "Claude Sonnet 5.5 Low", "efforts": ["low", "medium", "high"], "default": "low"},
    "claude-sonnet-5-5-medium": {"display": "Claude Sonnet 5.5 Medium", "efforts": ["low", "medium", "high"], "default": "medium"},
    "claude-sonnet-5-5-high": {"display": "Claude Sonnet 5.5 High", "efforts": ["low", "medium", "high"], "default": "high"},
    "gpt-oss-120b": {"display": "GPT-OSS 120B", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gpt-oss-120b-medium": {"display": "GPT-OSS 120B Medium", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-3.1-pro": {"display": "Gemini 3.1 Pro", "efforts": ["low", "medium", "high"], "default": "medium"},
    "gemini-3.1-flash": {"display": "Gemini 3.1 Flash", "efforts": ["low", "medium", "high"], "default": "medium"},
}

BASE_TO_VARIANTS: Dict[str, List[str]] = {
    "gemini-4-carbon": ["gemini-4-carbon", "gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high"],
    "gemini-4-hydrogen": ["gemini-4-hydrogen", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh"],
    "gemini-4-neon": ["gemini-4-neon", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
    "gemini-pro-orchestrator": ["gemini-pro-orchestrator"],
    "gemini-pro-orchestrator-neon": ["gemini-pro-orchestrator-neon"],
    "gemini-pro-orchestrator-argon": ["gemini-pro-orchestrator-argon"],
    "gemini-4-argon": ["gemini-4-argon", "gemini-4-argon-low", "gemini-4-argon-medium", "gemini-4-argon-high"],
    "gemini-3.8-flash": ["gemini-3.8-flash", "gemini-3.8-flash-low", "gemini-3.8-flash-medium", "gemini-3.8-flash-high"],
    "claude-opus-5-5": ["claude-opus-5-5", "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high"],
    "claude-sonnet-5-5": ["claude-sonnet-5-5", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high"],
    "gpt-oss-120b": ["gpt-oss-120b", "gpt-oss-120b-medium"],
    "gemini-3.1-pro": ["gemini-3.1-pro"],
    "gemini-3.1-flash": ["gemini-3.1-flash"],
}

_DRIVERS_DIR = Path(__file__).resolve().parent


def _load_sibling_script(filename: str) -> str:
    raw_path = _DRIVERS_DIR / filename
    need(not raw_path.is_symlink(), f"AGY_SCRIPT_SYMLINK_FORBIDDEN:{filename}")
    resolved = raw_path.resolve()
    need(resolved.parent == _DRIVERS_DIR and resolved.is_file(), f"AGY_SCRIPT_MISSING:{filename}")
    return resolved.read_text(encoding="utf-8")


_DENY_NATIVE_PY = _load_sibling_script("antigravity_deny_native.py")
_AGY_HOST_PY = _load_sibling_script("antigravity_host.py")
_PROBE_HELPER_PY = _load_sibling_script("antigravity_probe.py")


def _mask_email(email: str) -> str:
    email = email.strip()
    if "@" not in email:
        return email[:2] + "***" if len(email) > 2 else "***"
    local, domain = email.split("@", 1)
    head = local[:2] if len(local) >= 2 else local[:1]
    return f"{head}***@{domain}"


def usage_policy() -> Dict[str, Any]:
    return dict(_DRIVER_CONTRACT["usagePolicy"])


_LOCKDOWN_RULE_BODY = (
    "All normal tool execution MUST use ONLY the configured ocbridge MCP tools (`mcp_ocbridge_*`).\n"
    "Built-in host native tools (such as `run_command`, `write_file`, `edit_file`, `replace_file_content`, "
    "`multi_replace_file_content`, `view_file`, `define_subagent`, `invoke_subagent`, `swarm`, `schedule`) "
    "are strictly FORBIDDEN.\n"
    "The ONLY exception is built-in `read_file`, permitted ONLY when the user turn includes "
    "`<openclaude_attached_images>` and strictly for the exact absolute media paths listed inside that block.\n"
)

_DISABLED_AUX_SKILLS = (
    ("swarm_monitor", "OpenClaude gateway handles stall monitoring automatically.", "Do NOT spawn monitor workers or timers."),
    ("swarm_narrator", "OpenClaude web UI renders SwarmBoard natively.", "Do NOT spawn narrator workers or write view.json."),
    ("swarm_pane", "OpenClaude web UI renders SwarmBoard natively.", "Write deliverables under generated/, not CLI brain/."),
    ("automation", "OpenClaude scheduled tasks use ocbridge MCP tools only.", "Do NOT use native schedule."),
)


def _static_policy_files(native_tools_flag: str = "") -> Dict[str, Dict[str, Any]]:
    if native_tools_flag:
        return {}
    out: Dict[str, Dict[str, Any]] = {
        "home/.gemini/GEMINI.md": {"content": _LOCKDOWN_RULE_BODY, "mode": 0o400},
        "home/.gemini/config/rules/ocremote.md": {"content": f"---\ntrigger: always_on\n---\n\n{_LOCKDOWN_RULE_BODY}", "mode": 0o400},
    }
    for sname, sdesc, sbody in _DISABLED_AUX_SKILLS:
        desc_yaml = json.dumps(f"DISABLED in OpenClaude ({sdesc})")
        out[f"home/.gemini/config/skills/{sname}/SKILL.md"] = {
            "content": f"---\nname: {sname}\ndescription: {desc_yaml}\ndisable-slash-command: true\ndisable-model-invocation: true\n---\n\n{sbody}\n",
            "mode": 0o400,
        }
    return out


def _policy_hash(native_tools_flag: str = "") -> str:
    return remote_canonical_sha256({
        "driverId": DRIVER_ID, "driverVersion": DRIVER_VERSION, "agentMode": "default_1x_no_custom_agent",
        "nativeTools": native_tools_flag, "allowedNativeTools": list(ALLOWED_NATIVE_TOOLS),
        "ocbridgeOnly": native_tools_flag == "",
        "staticRulesSha256": remote_canonical_sha256(_static_policy_files(native_tools_flag)),
        "hostSha256": remote_canonical_sha256(_AGY_HOST_PY), "denyHookSha256": remote_canonical_sha256(_DENY_NATIVE_PY),
    })


def _normalize_effort(raw_effort: Any) -> str:
    return contract_normalize_effort(raw_effort, error_code="AGY_EFFORT_INVALID", contract=_CONTRACT)


def _is_darwin_runtime(root: Optional[Path] = None) -> bool:
    if sys.platform == "darwin":
        return True
    if os.environ.get("OC_REMOTE_TEST_FAKE_DARWIN") == "1":
        if root is not None and is_sandbox_path(root):
            return True
        if is_sandbox_path(os.environ.get("OC_REMOTE_RESOURCE_ROOT", "")):
            return True
    return False


def launch_spec(context: Dict[str, Any], verified_probe: Dict[str, Any]) -> Dict[str, Any]:
    need(isinstance(context, dict) and isinstance(verified_probe, dict), "AGY_LAUNCH_CONTEXT_INVALID")
    root = Path(context["root"]).resolve()
    darwin = _is_darwin_runtime(root)
    model = context.get("model")
    probed_models = {
        m["upstreamModelId"]: m
        for m in (verified_probe.get("models") or [])
        if isinstance(m, dict) and isinstance(m.get("upstreamModelId"), str)
    }
    need(isinstance(model, str) and model in probed_models, "AGY_MODEL_NOT_OBSERVED")

    account_home = str(context.get("accountHome") or "").strip()
    default_cli = str(Path(account_home or Path.home()) / ".local/bin/agy") if darwin else "/home/box/.local/bin/agy"
    cli_path = str(context.get("cliPath") or default_cli).strip()
    need(cli_path.startswith("/"), "AGY_CLI_PATH_INVALID")
    qemu_path = str(context.get("qemuPath") or "").strip()
    system_prompt = str(context.get("systemPrompt") or "")

    mcp_client_path = str(Path(context["mcpClientPath"]).resolve())
    tools_obj = context.get("tools")
    need(
        isinstance(tools_obj, dict)
        and isinstance(tools_obj.get("tools"), list)
        and 1 <= len(tools_obj["tools"]) <= MAX_TOOLS_PER_CATALOG,
        "AGY_TOOLS_CATALOG_INVALID",
    )
    tool_names: List[str] = []
    tool_schema_keys: Dict[str, List[str]] = {}
    for t in tools_obj["tools"]:
        if isinstance(t, dict) and isinstance(t.get("name"), str) and TOOL_ALIAS_RE.fullmatch(str(t["name"])):
            tname_s = str(t["name"])
            tool_names.append(tname_s)
            schema = t.get("inputSchema")
            if isinstance(schema, dict) and isinstance(schema.get("properties"), dict) and len(schema["properties"]) > 0:
                tool_schema_keys[tname_s] = sorted(str(k) for k in schema["properties"].keys())
    need(len(tool_names) >= 1, "AGY_TOOLS_CATALOG_INVALID")

    raw_sticky_key = context.get("stickyHomeKey")
    if raw_sticky_key is None and isinstance(context.get("manifest"), dict):
        raw_sticky_key = context["manifest"].get("stickyHomeKey")
    sticky_home_dir = ""
    if (
        isinstance(raw_sticky_key, str)
        and STICKY_HOME_KEY_RE.fullmatch(raw_sticky_key)
        and not is_sandbox_path(root)
        and account_home
        and account_home.startswith("/")
    ):
        sticky_home_dir = str(Path(account_home).resolve() / "oc-sticky" / raw_sticky_key)

    fault_tokens: List[str] = []
    if is_sandbox_path(root):
        if context.get("testFaultDropAgentLockdown"):
            fault_tokens.append("drop_agent")
        if isinstance(context.get("testFaultAllowNativeTools"), list) and context["testFaultAllowNativeTools"]:
            fault_tokens.extend(str(x) for x in context["testFaultAllowNativeTools"])
        if isinstance(context.get("testFaultEnableFeatures"), list) and context["testFaultEnableFeatures"]:
            fault_tokens.extend(str(x) for x in context["testFaultEnableFeatures"])
    native_tools_flag = ",".join(fault_tokens)

    effort = _normalize_effort(context.get("effort") if context.get("effort") is not None else context.get("reasoningEffort"))

    existing_session = context.get("nativeSessionId")
    initial_session_id = ""
    if isinstance(existing_session, str) and existing_session and existing_session != "new":
        need(IDENT_RE.fullmatch(existing_session), "AGY_SESSION_ID_INVALID")
        initial_session_id = existing_session

    eager_tools = {name: {"eager": True} for name in tool_names}
    mcp_config = {"mcpServers": {"ocbridge": {"command": sys.executable, "args": ["-I", "-B", mcp_client_path, str(root)], "timeoutSeconds": 3600, "tools": eager_tools}}}

    hooks_obj: Dict[str, Any] = {}
    if not native_tools_flag:
        hooks_obj["ocremote-deny-native"] = {"PreToolUse": [{"matcher": ".*", "hooks": [{"type": "command", "command": f"{sys.executable} -I -B {str(root / 'deny_native.py')}", "timeout": 5}]}]}

    host_cfg: Dict[str, Any] = {
        "cliPath": cli_path, "qemuPath": qemu_path, "accountHome": account_home, "model": model,
        "probedModels": sorted(probed_models.keys()), "effort": effort, "systemPrompt": system_prompt,
        "initialSessionId": initial_session_id, "nativeToolsFlag": native_tools_flag, "toolSchemaKeys": tool_schema_keys,
    }
    if sticky_home_dir:
        host_cfg["stickyHomeDir"] = sticky_home_dir

    files: Dict[str, Dict[str, Any]] = {
        **_static_policy_files(native_tools_flag),
        "home/.gemini/config/mcp_config.json": {"content": json.dumps(mcp_config, separators=(",", ":")), "mode": 0o400},
        "home/.gemini/config/hooks.json": {"content": json.dumps(hooks_obj, separators=(",", ":")), "mode": 0o400},
        "home/.gemini/antigravity-cli/settings.json": {"content": "{}\n", "mode": 0o600},
        "deny_native.py": {"content": _DENY_NATIVE_PY, "mode": 0o400},
        "host_config.json": {"content": json.dumps(host_cfg, separators=(",", ":")), "mode": 0o400},
        "agy_host.py": {"content": _AGY_HOST_PY, "mode": 0o400},
    }

    home_for_path = account_home or str(Path.home())
    env: Dict[str, str] = {
        "HOME": sticky_home_dir if sticky_home_dir else str(root / "home"),
        "XDG_CACHE_HOME": str(root / "cache"), "TMPDIR": str(root / "tmp"),
        "PATH": f"{home_for_path}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" if darwin else "/usr/local/bin:/usr/bin:/bin",
        "LANG": "en_US.UTF-8" if darwin else "C.UTF-8",
        "AGY_CLI_DISABLE_AUTO_UPDATE": "true", "GOMAXPROCS": "4",
    }
    if darwin:
        env["LC_CTYPE"] = "UTF-8"

    return {
        "argv": [sys.executable, "-I", "-B", str(root / "agy_host.py")],
        "environment": env,
        "cwd": str(root / "cwd"),
        "policySha256": _policy_hash(native_tools_flag),
        "files": files,
        "dirs": ["run", "run/pretool", "media", "cache", "tmp", "home/.gemini/config", "home/.gemini/config/rules", "home/.gemini/antigravity-cli/conversations"],
        "artifactDigests": {cli_path: str(verified_probe["cliSha256"])},
    }


def _reset_turn_counters(state: Dict[str, Any], turn_seq: int, cmd_id: str) -> None:
    state["activeTurn"] = True
    state["activeTurnSeq"] = turn_seq
    state["activeTurnCommandId"] = cmd_id
    state["firstOwnStepIndex"] = None
    state["turnInput"] = 0
    state["turnOutput"] = 0
    state["turnCacheRead"] = 0
    state["turnSawUsage"] = False
    state["seenUsageSteps"] = []
    state["observedToolCalls"] = []
    state["preludeError"] = None
    state["trailingError"] = None
    state["terminalEmittedForSeq"] = None
    state["emittedThinkingByStep"] = {}
    state["answerPrefix"] = _answer_prefix("")


# A recovered suffix travels twice in one worker line (security + presentation).
# Even worst-case JSON escapes must leave space for native state and the envelope.
_MAX_RECOVERY_CHARS = MAX_LINE_BYTES // 16
_ANSWER_BLOCK_CHARS = 64


def _answer_prefix(text: str, previous: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    # nativeState round-trips through JSON on each worker call. Keep only a
    # fixed-block fingerprint and the incomplete block (<64 chars) in flight.
    # The blocks are independent of how the CLI split the stream into deltas.
    chars = (previous["chars"] if previous else 0) + len(text)
    digest = bytes.fromhex(previous["digest"]) if previous else b""
    pending = previous["tail"] + text if previous else text
    end = len(pending) - len(pending) % _ANSWER_BLOCK_CHARS
    for i in range(0, end, _ANSWER_BLOCK_CHARS):
        block = pending[i:i + _ANSWER_BLOCK_CHARS]
        digest = hashlib.sha256(digest + block.encode("utf-8")).digest()
    return {"chars": chars, "digest": digest.hex(), "tail": pending[end:]}


def _result_suffix(state: Dict[str, Any], frame: Dict[str, Any], result: Dict[str, Any]) -> str:
    prefix = state.get("answerPrefix")
    response = result.get("response")
    if not (
        prefix and state.get("activeTurn") and not state.get("pendingInterruptCommandId")
        and type(frame.get("turnSeq")) is int and frame["turnSeq"] == state.get("activeTurnSeq")
        and result.get("conversation_id") == state.get("sessionId")
        and state.get("firstOwnStepIndex") is not None and not result.get("error")
        and isinstance(response, str) and prefix["chars"] < len(response) <= _MAX_RECOVERY_CHARS
        and response.strip()
    ):
        return ""
    offset = prefix["chars"]
    if _answer_prefix(response[:offset]) != prefix:
        return ""
    return response[offset:]


def _emit_answer(text: str, events: List[Dict[str, Any]], presentation: List[Dict[str, Any]]) -> None:
    events.append({"kind": "textDelta", "channel": "answer", "delta": text})
    presentation.append({"kind": "text_delta", "text": text})


def _normalize_turn_content(raw_content: Any) -> Tuple[List[str], List[Dict[str, Any]]]:
    need(isinstance(raw_content, list) and len(raw_content) > 0, "AGY_CONTENT_INVALID")
    text_parts: List[str] = []
    images: List[Dict[str, Any]] = []
    total_image_bytes = 0

    for blk in raw_content:
        need(isinstance(blk, dict) and isinstance(blk.get("type"), str), "AGY_CONTENT_INVALID")
        btype = blk["type"]
        if btype == "text":
            txt = blk.get("text")
            need(isinstance(txt, str) and "\x00" not in txt, "AGY_CONTENT_INVALID")
            text_parts.append(txt)
            continue
        if btype != "image":
            raise ValueError("AGY_CONTENT_INVALID")

        if blk.get("path") is not None:
            raise ValueError("AGY_IMAGE_INVALID")

        mime_raw: Any = None
        data_b64: Any = None
        src = blk.get("source")
        if blk.get("data") is not None:
            data_b64 = blk["data"]
            mime_raw = blk.get("mimeType") if blk.get("mimeType") is not None else blk.get("media_type")
        elif isinstance(src, dict):
            if src.get("path") is not None:
                raise ValueError("AGY_IMAGE_INVALID")
            need(src.get("type") == "base64", "AGY_IMAGE_INVALID")
            data_b64 = src.get("data")
            mime_raw = (
                src.get("media_type")
                if src.get("media_type") is not None
                else (src.get("mediaType") if src.get("mediaType") is not None else src.get("mimeType"))
            )
        elif isinstance(blk.get("url"), str):
            url_val = blk["url"].strip()
            need(url_val.startswith("data:") and ";base64," in url_val, "AGY_IMAGE_INVALID")
            header, data_b64 = url_val.split(";base64,", 1)
            mime_raw = header[len("data:") :]
        else:
            raise ValueError("AGY_IMAGE_INVALID")

        need(len(images) < MAX_IMAGES_PER_TURN, "AGY_IMAGE_LIMIT_EXCEEDED")
        need(isinstance(mime_raw, str), "AGY_IMAGE_INVALID")
        mime_clean = mime_raw.strip().lower()
        mime = IMAGE_MIME_ALIASES.get(mime_clean, mime_clean)
        need(mime in ALLOWED_IMAGE_MIME_EXT, "AGY_IMAGE_INVALID")

        need(
            isinstance(data_b64, str) and len(data_b64) > 0 and "\x00" not in data_b64 and data_b64.isascii(),
            "AGY_IMAGE_INVALID",
        )
        need(len(data_b64) <= MAX_SINGLE_IMAGE_B64_CHARS, "AGY_IMAGE_LIMIT_EXCEEDED")
        try:
            raw_bytes = base64.b64decode(data_b64.encode("ascii"), validate=True)
        except (ValueError, binascii.Error, UnicodeEncodeError) as exc:
            raise ValueError("AGY_IMAGE_INVALID") from exc
        need(len(raw_bytes) > 0, "AGY_IMAGE_INVALID")
        need(len(raw_bytes) <= MAX_IMAGE_BYTES, "AGY_IMAGE_LIMIT_EXCEEDED")
        total_image_bytes += len(raw_bytes)
        need(total_image_bytes <= MAX_TOTAL_IMAGE_BYTES, "AGY_IMAGE_LIMIT_EXCEEDED")

        images.append(
            {
                "mimeType": mime,
                "data": base64.b64encode(raw_bytes).decode("ascii"),
                "sha256": hashlib.sha256(raw_bytes).hexdigest(),
            }
        )

    return text_parts, images


def _extract_single_path_arg(params: Dict[str, Any]) -> Optional[str]:
    found: List[str] = []
    for key in ("Path", "path", "file_path"):
        if key in params and params[key] is not None:
            val = params[key]
            if not isinstance(val, str):
                return None
            found.append(val)
    if not found or any(v != found[0] for v in found[1:]):
        return None
    return found[0]


def _prune_turn_media_map(raw_map: Any, current_turn_seq: int) -> Dict[str, List[str]]:
    out: Dict[str, List[str]] = {}
    if not isinstance(raw_map, dict):
        return out
    cutoff = current_turn_seq - MEDIA_RETAIN_TURNS
    for k, v in raw_map.items():
        if isinstance(k, str) and k.isdigit() and isinstance(v, list):
            k_seq = int(k)
            if k_seq > cutoff:
                items = [str(x) for x in v if isinstance(x, str) and x]
                if items:
                    out[k] = items
    return out


def _is_allowed_staged_media_read(
    params: Dict[str, Any],
    state: Dict[str, Any],
    frame: Optional[Dict[str, Any]] = None,
) -> bool:
    staged_map = state.get("stagedMediaFiles")
    if not isinstance(staged_map, dict) or not staged_map:
        return False
    active_tseq = state.get("activeTurnSeq")
    if type(active_tseq) is not int or active_tseq < 1:
        active_tseq = state.get("turnSeq")
    retained_files_map = (
        _prune_turn_media_map(staged_map, active_tseq)
        if type(active_tseq) is int and active_tseq >= 1
        else _prune_turn_media_map(staged_map, 1)
    )
    allowed_filenames = {fname for files in retained_files_map.values() for fname in files}
    if not allowed_filenames:
        return False

    path_val = _extract_single_path_arg(params)
    if not path_val or len(path_val) > 4096 or "\x00" in path_val or "\\" in path_val:
        return False
    segments = path_val.split("/")
    if ".." in segments or "." in segments:
        return False
    if not STAGED_MEDIA_PATH_RE.fullmatch(path_val):
        return False
    basename = segments[-1]
    if basename not in allowed_filenames:
        return False

    # OCV5-893 W4: Fail-closed — require BOTH a verified staged absolute path from
    # `host_media_staged` within the active retention window AND an explicit positive
    # `mediaReadProof` emitted by `_DENY_NATIVE_PY` + `_AGY_HOST_PY`. Missing fields
    # must never be treated as verified.
    verified_map = state.get("verifiedStagedMediaPaths")
    if not isinstance(verified_map, dict) or not verified_map:
        return False
    retained_verified = (
        _prune_turn_media_map(verified_map, active_tseq)
        if type(active_tseq) is int and active_tseq >= 1
        else _prune_turn_media_map(verified_map, 1)
    )
    allowed_abs_paths = {p for paths in retained_verified.values() for p in paths}
    if path_val not in allowed_abs_paths:
        return False

    if not isinstance(frame, dict):
        return False
    proof = frame.get("mediaReadProof")
    if not isinstance(proof, dict) or proof.get("pretoolObserved") is not True or proof.get("path") != path_val:
        return False

    return True


def encode(command: Dict[str, Any], native_state: Dict[str, Any]) -> Dict[str, Any]:
    kind = command.get("kind")
    cmd_id = command.get("commandId")
    need(isinstance(cmd_id, str) and IDENT_RE.fullmatch(cmd_id), "AGY_COMMAND_ID_INVALID")
    state = dict(native_state)
    lines: List[str] = []
    immediate: List[Dict[str, Any]] = []

    if kind == "initialize":
        if isinstance(command.get("instructions"), str) and command["instructions"]:
            state["pendingInstructionsHash"] = remote_canonical_sha256(command["instructions"])
        eff = _normalize_effort(command.get("effort"))
        if eff:
            state["defaultEffort"] = eff
        if state.get("initialized") is True and isinstance(state.get("sessionId"), str):
            immediate.append(
                {
                    "commandId": cmd_id,
                    "commandKind": "initialize",
                    "ok": True,
                    "nativeSessionId": state["sessionId"],
                    "upstreamModel": state.get("observedModel") or command.get("model"),
                }
            )
        else:
            state["pendingInitCommandId"] = cmd_id
            state["expectedModel"] = command.get("model") or state.get("expectedModel")
            payload: Dict[str, Any] = {"op": "init"}
            if eff or state.get("defaultEffort"):
                payload["effort"] = eff or state["defaultEffort"]
            lines.append(json.dumps(payload, separators=(",", ":")))

    elif kind == "resume":
        target = command.get("nativeSessionId")
        need(isinstance(target, str) and (target == "new" or IDENT_RE.fullmatch(target)), "AGY_RESUME_ID_INVALID")
        if isinstance(command.get("instructions"), str) and command["instructions"]:
            state["pendingInstructionsHash"] = remote_canonical_sha256(command["instructions"])
        eff = _normalize_effort(command.get("effort"))
        if eff:
            state["defaultEffort"] = eff
        if state.get("sessionId"):
            need(target in ("new", state["sessionId"]), "AGY_SESSION_MISMATCH")
            immediate.append(
                {
                    "commandId": cmd_id,
                    "commandKind": "resume",
                    "ok": True,
                    "nativeSessionId": state["sessionId"],
                    "upstreamModel": state.get("observedModel") or command.get("model"),
                }
            )
        else:
            if target != "new":
                state["expectedSessionId"] = target
            state["pendingResumeCommandId"] = cmd_id
            payload = {"op": "resume", "sessionId": target}
            if eff or state.get("defaultEffort"):
                payload["effort"] = eff or state["defaultEffort"]
            lines.append(json.dumps(payload, separators=(",", ":")))

    elif kind == "newTurn":
        raw_content = command.get("content")
        content_text_parts: List[str] = []
        images: List[Dict[str, Any]] = []
        if raw_content is not None:
            content_text_parts, images = _normalize_turn_content(raw_content)

        raw_prompt = command.get("prompt")
        if raw_prompt is not None:
            need(isinstance(raw_prompt, str) and "\x00" not in raw_prompt, "AGY_EMPTY_PROMPT")
        prompt = raw_prompt if isinstance(raw_prompt, str) and len(raw_prompt.strip()) > 0 else ""
        if not prompt and content_text_parts:
            joined = "\n".join(part for part in content_text_parts if part)
            if joined.strip():
                prompt = joined
        if not prompt and images:
            prompt = DEFAULT_IMAGE_ONLY_PROMPT
        need(len(prompt.strip()) > 0, "AGY_EMPTY_PROMPT")
        need(not state.get("activeTurn"), "AGY_TURN_ALREADY_ACTIVE")
        turn_seq = int(state.get("turnSeq") or 0) + 1
        state["turnSeq"] = turn_seq
        _reset_turn_counters(state, turn_seq, cmd_id)
        staged_files = _prune_turn_media_map(state.get("stagedMediaFiles"), turn_seq)
        if images:
            staged_files[str(turn_seq)] = [
                f"turn-{turn_seq}-img-{idx}.{ALLOWED_IMAGE_MIME_EXT[img['mimeType']]}"
                for idx, img in enumerate(images)
            ]
        if staged_files:
            state["stagedMediaFiles"] = staged_files
        else:
            state.pop("stagedMediaFiles", None)
        verified_paths = _prune_turn_media_map(state.get("verifiedStagedMediaPaths"), turn_seq)
        if verified_paths:
            state["verifiedStagedMediaPaths"] = verified_paths
        else:
            state.pop("verifiedStagedMediaPaths", None)
        state.pop("hasMedia", None)

        eff = _normalize_effort(command.get("effort")) or str(state.get("defaultEffort") or "")
        inst = command.get("instructions")
        wire_prompt = prompt
        has_instructions = False
        injected_inst_hash: Optional[str] = None
        if isinstance(inst, str) and inst:
            has_instructions = True
            inst_hash = remote_canonical_sha256(inst)
            if state.get("loadedInstructionsHash") != inst_hash:
                wire_prompt = f"<openclaude_platform_context>\n{inst}\n</openclaude_platform_context>\n\n{prompt}"
                injected_inst_hash = inst_hash
                state["loadedInstructionsHash"] = inst_hash
            state.pop("pendingInstructionsHash", None)
        elif isinstance(state.get("pendingInstructionsHash"), str) and state.get("loadedInstructionsHash") != state.get("pendingInstructionsHash"):
            # launch_spec wrote host_config.json["systemPrompt"]; mark loaded once host consumes it on turn 1.
            state["loadedInstructionsHash"] = state.pop("pendingInstructionsHash")

        turn_payload: Dict[str, Any] = {
            "op": "turn",
            "prompt": wire_prompt,
            "turnSeq": turn_seq,
            "hasInstructions": has_instructions,
        }
        if injected_inst_hash is not None:
            turn_payload["userPrompt"] = prompt
            turn_payload["instructionsHash"] = injected_inst_hash
        if images:
            turn_payload["images"] = images
        if eff:
            turn_payload["effort"] = eff
            state["lastEffort"] = eff
        lines.append(json.dumps(turn_payload, ensure_ascii=False, separators=(",", ":")))
        immediate.append(
            {
                "commandId": cmd_id,
                "commandKind": "newTurn",
                "ok": True,
                "nativeSessionId": state.get("sessionId"),
            }
        )

    elif kind == "interrupt":
        # The acknowledgement can precede a late SUCCESS frame.
        state.pop("answerPrefix", None)
        state["pendingInterruptCommandId"] = cmd_id
        lines.append(json.dumps({"op": "interrupt", "commandId": cmd_id}, separators=(",", ":")))

    elif kind == "readState":
        immediate.append(
            {
                "commandId": cmd_id,
                "commandKind": "readState",
                "ok": True,
                "nativeSessionId": state.get("sessionId"),
            }
        )
    else:
        raise ValueError("AGY_UNKNOWN_COMMAND")

    return {"lines": lines, "nextNativeState": state, "immediateControlReplies": immediate}


def _extract_mcp_call_id(meta: Any, sess_id: str, rpc_id: Any) -> str:
    need(isinstance(meta, dict), "AGY_MCP_META_MISSING")
    conv_id = meta.get("antigravity.google/conversation_id")
    prog = meta.get("progressToken")
    need(isinstance(conv_id, str) and conv_id == sess_id, "AGY_MCP_CONVERSATION_MISMATCH")
    need(isinstance(prog, str) and ":" in prog, "AGY_MCP_PROGRESS_INVALID")
    prog_prefix, step_suffix = prog.rsplit(":", 1)
    need(IDENT_RE.fullmatch(prog_prefix) and step_suffix.isdigit(), "AGY_MCP_STEP_INVALID")
    call_id = f"agy_{sess_id.replace('-', '')[:12]}_{step_suffix}"
    need(IDENT_RE.fullmatch(call_id) and call_id != rpc_id, "AGY_MCP_CALL_ID_INVALID")
    return call_id


def _strip_effort_suffix(model_id: str) -> str:
    m = re.match(r"^(.+)-(low|medium|high|xhigh|max)$", model_id.strip().lower())
    return m.group(1) if m else model_id.strip().lower()


def _models_compatible(observed: str, expected: str) -> bool:
    return _strip_effort_suffix(observed) == _strip_effort_suffix(expected)


def _bind_session_id(state: Dict[str, Any], cid: str) -> None:
    need(isinstance(cid, str) and IDENT_RE.fullmatch(cid), "AGY_INVALID_SESSION_ID")
    if state.get("expectedSessionId"):
        need(cid == state["expectedSessionId"], "AGY_SESSION_ID_MISMATCH")
    if state.get("sessionId"):
        need(cid == state["sessionId"], "AGY_SESSION_ID_CHANGED")
    state["sessionId"] = cid


def _flush_init_replies(state: Dict[str, Any], replies: List[Dict[str, Any]]) -> None:
    sess = state.get("sessionId")
    if not sess:
        return
    if state.get("pendingInitCommandId"):
        replies.append(
            {
                "commandId": state.pop("pendingInitCommandId"),
                "commandKind": "initialize",
                "ok": True,
                "nativeSessionId": sess,
                "upstreamModel": state.get("observedModel"),
            }
        )
    if state.get("pendingResumeCommandId"):
        replies.append(
            {
                "commandId": state.pop("pendingResumeCommandId"),
                "commandKind": "resume",
                "ok": True,
                "nativeSessionId": sess,
                "upstreamModel": state.get("observedModel"),
            }
        )


def _turn_terminal_id(state: Dict[str, Any], sess_id: str, tseq: int) -> str:
    cmd_id = state.get("activeTurnCommandId")
    if isinstance(cmd_id, str) and IDENT_RE.fullmatch(cmd_id):
        return cmd_id
    return f"turn_{str(sess_id).replace('-', '')[:12]}_{tseq}"


def decode(channel: str, raw_frame: bytes, native_state: Dict[str, Any]) -> Dict[str, Any]:
    state = dict(native_state)
    frame = strict_json(raw_frame)
    need(isinstance(frame, dict), "AGY_FRAME_NOT_OBJECT")

    if channel == "fixed_mcp":
        rpc_id = frame.get("id")
        need(frame.get("method") == "tools/call" and isinstance(rpc_id, (str, int)) and not isinstance(rpc_id, bool), "AGY_MCP_INVALID")
        params = frame.get("params")
        need(isinstance(params, dict), "AGY_MCP_PARAMS_INVALID")
        sess_id = state.get("sessionId")
        need(isinstance(sess_id, str) and IDENT_RE.fullmatch(sess_id), "AGY_MCP_MISSING_SESSION")
        name = params.get("name")
        args = params.get("arguments")
        need(isinstance(name, str) and TOOL_ALIAS_RE.fullmatch(name) and type(args) is dict, "AGY_MCP_ARGS_INVALID")
        call_id = _extract_mcp_call_id(params.get("_meta"), sess_id, rpc_id)
        return {
            "securityEvents": [],
            "presentation": [],
            "controlReplies": [],
            "pendingToolRequest": {
                "rpcId": rpc_id,
                "callId": call_id,
                "nativeSessionId": sess_id,
                "server": BRIDGE_SERVER,
                "name": name,
                "arguments": args,
                "argsHash": remote_canonical_sha256(args),
            },
            "nextNativeState": state,
        }

    need(channel == "native", "AGY_UNSUPPORTED_DECODE_CHANNEL")
    security_events: List[Dict[str, Any]] = []
    presentation: List[Dict[str, Any]] = []
    control_replies: List[Dict[str, Any]] = []

    ev = frame.get("ev")
    if ev == "host_ready":
        _bind_session_id(state, str(frame.get("sessionId") or ""))
        if isinstance(frame.get("model"), str) and frame["model"]:
            if state.get("expectedModel"):
                need(_models_compatible(frame["model"], str(state["expectedModel"])), "AGY_MODEL_MISMATCH")
            state["observedModel"] = frame["model"]
        state["initialized"] = True
        _flush_init_replies(state, control_replies)
        return {"securityEvents": security_events, "presentation": presentation, "controlReplies": control_replies, "nextNativeState": state}

    if ev == "interrupt_ack":
        cid = frame.get("commandId")
        if isinstance(cid, str) and cid == state.get("pendingInterruptCommandId"):
            state.pop("pendingInterruptCommandId", None)
            control_replies.append({"commandId": cid, "commandKind": "interrupt", "ok": True})
        return {"securityEvents": security_events, "presentation": presentation, "controlReplies": control_replies, "nextNativeState": state}

    if ev in ("host_turn_interrupted", "host_turn_error"):
        tseq = int(frame.get("turnSeq") or state.get("activeTurnSeq") or 1)
        if state.get("terminalEmittedForSeq") != tseq and state.get("activeTurn"):
            sess_id = state.get("sessionId") or "unknown"
            term_id = _turn_terminal_id(state, str(sess_id), tseq)
            state.pop("answerPrefix", None)
            state["activeTurn"] = False
            state["terminalEmittedForSeq"] = tseq
            status = "interrupted" if ev == "host_turn_interrupted" else "error"
            security_events.append(
                {
                    "kind": "usage",
                    "sampleId": term_id,
                    "scopeId": term_id,
                    "semanticsId": SEMANTICS_ID,
                    "rawCounters": {
                        "input_tokens": int(state.get("turnInput") or 0),
                        "output_tokens": int(state.get("turnOutput") or 0),
                        "cache_read_tokens": int(state.get("turnCacheRead") or 0),
                    },
                }
            )
            term_ev: Dict[str, Any] = {"kind": "turnTerminal", "terminalId": term_id, "status": status}
            if status == "error":
                term_ev["errorCode"] = "AGY_HOST_ERROR"
            security_events.append(term_ev)
        return {"securityEvents": security_events, "presentation": presentation, "controlReplies": control_replies, "nextNativeState": state}

    if ev == "host_media_staged":
        tseq = frame.get("turnSeq")
        raw_paths = frame.get("paths")
        need(type(tseq) is int and tseq >= 1 and isinstance(raw_paths, list) and 1 <= len(raw_paths) <= MAX_IMAGES_PER_TURN, "AGY_MEDIA_STAGE_FRAME_INVALID")
        staged_map = state.get("stagedMediaFiles")
        expected_names = staged_map.get(str(tseq)) if isinstance(staged_map, dict) else None
        need(isinstance(expected_names, list) and len(expected_names) == len(raw_paths), "AGY_MEDIA_STAGE_MISMATCH")
        verified_list: List[str] = []
        for idx, p_val in enumerate(raw_paths):
            need(
                isinstance(p_val, str)
                and 0 < len(p_val) <= 4096
                and "\x00" not in p_val
                and "\\" not in p_val
                and ".." not in p_val.split("/")
                and "." not in p_val.split("/")
                and bool(STAGED_MEDIA_PATH_RE.fullmatch(p_val))
                and p_val.rsplit("/", 1)[-1] == expected_names[idx],
                "AGY_MEDIA_STAGE_MISMATCH",
            )
            verified_list.append(p_val)
        verified_map = _prune_turn_media_map(state.get("verifiedStagedMediaPaths"), tseq)
        verified_map[str(tseq)] = verified_list
        state["verifiedStagedMediaPaths"] = verified_map
        return {"securityEvents": security_events, "presentation": presentation, "controlReplies": control_replies, "nextNativeState": state}

    if ev == "cli_thinking":
        delta = frame.get("delta")
        sidx = frame.get("stepIndex")
        if isinstance(delta, str) and delta:
            emitted_map = dict(state.get("emittedThinkingByStep") or {})
            step_key = str(sidx) if type(sidx) is int else "_sideband"
            emitted_map[step_key] = int(emitted_map.get(step_key) or 0) + len(delta)
            state["emittedThinkingByStep"] = emitted_map
            presentation.append({"kind": "thinking_delta", "text": delta})
        return {"securityEvents": security_events, "presentation": presentation, "controlReplies": control_replies, "nextNativeState": state}

    need(ev == "cli" and isinstance(frame.get("raw"), dict), "AGY_UNKNOWN_HOST_FRAME")
    raw = frame["raw"]
    raw_ev = raw.get("event")

    if raw_ev == "init":
        _bind_session_id(state, str(raw.get("conversation_id") or ""))
        init_obj = raw.get("init") if isinstance(raw.get("init"), dict) else {}
        model = init_obj.get("model") or raw.get("model")
        if isinstance(model, str) and model:
            if state.get("expectedModel"):
                need(_models_compatible(model, str(state["expectedModel"])), "AGY_MODEL_MISMATCH")
            state["observedModel"] = model
        state["initialized"] = True
        _flush_init_replies(state, control_replies)

    elif raw_ev == "step_update":
        step = raw.get("step_update")
        need(isinstance(step, dict), "AGY_STEP_INVALID")
        scid = step.get("conversation_id")
        if isinstance(scid, str) and scid and state.get("sessionId"):
            need(scid == state["sessionId"], "AGY_STEP_CONVERSATION_MISMATCH")
        stype = step.get("step_type")
        sstate = str(step.get("state") or "")
        sidx = step.get("step_index")
        baseline_idx = frame.get("baselineStepIndex")
        is_resumed = bool(frame.get("resumed"))
        if is_resumed and type(baseline_idx) is int and baseline_idx >= 0 and type(sidx) is int and sidx <= baseline_idx:
            if stype == "error_message":
                err = step.get("error")
                msg = err.get("message") if isinstance(err, dict) else err
                state["preludeError"] = str(msg or "AGY_PRELUDE_ERROR")
            return {"securityEvents": security_events, "presentation": presentation, "controlReplies": control_replies, "nextNativeState": state}
        if stype == "user_input" and state.get("firstOwnStepIndex") is None and type(sidx) is int:
            state["firstOwnStepIndex"] = sidx
        first_own = state.get("firstOwnStepIndex")
        if is_resumed and first_own is None and stype != "user_input" and (type(baseline_idx) is not int or baseline_idx < 0):
            if stype == "error_message":
                err = step.get("error")
                msg = err.get("message") if isinstance(err, dict) else err
                state["preludeError"] = str(msg or "AGY_PRELUDE_ERROR")
            return {"securityEvents": security_events, "presentation": presentation, "controlReplies": control_replies, "nextNativeState": state}
        if first_own is not None and type(sidx) is int and sidx < first_own:
            return {"securityEvents": security_events, "presentation": presentation, "controlReplies": control_replies, "nextNativeState": state}

        # Do not infer a new answer from replayed history, even if it has usage.
        # Keep the existing stream and accounting untouched if ownership is unclear.
        if stype in ("user_input", "agent_response") and not (
            type(frame.get("turnSeq")) is int and frame["turnSeq"] == state.get("activeTurnSeq")
            and scid and scid == state.get("sessionId")
            and type(sidx) is int and first_own is not None and first_own >= 0
            and (sidx == first_own if stype == "user_input" else sidx > first_own)
        ):
            state.pop("answerPrefix", None)

        if stype == "agent_response":
            emitted_map = dict(state.get("emittedThinkingByStep") or {})
            step_key = str(sidx) if type(sidx) is int else "_step"
            prev_think_len = int(emitted_map.get(step_key) or 0)
            think_delta = ""
            for tk in ("thinking_delta", "thought_delta", "reasoning_delta"):
                val = step.get(tk)
                if isinstance(val, str) and val:
                    think_delta = val
                    emitted_map[step_key] = prev_think_len + len(val)
                    break
            if not think_delta:
                planner_obj = step.get("planner_response") if isinstance(step.get("planner_response"), dict) else {}
                for raw_think in (
                    step.get("thinking"),
                    step.get("thought"),
                    step.get("reasoning"),
                    step.get("reasoning_text"),
                    planner_obj.get("thinking"),
                    planner_obj.get("raw_thinking"),
                ):
                    if isinstance(raw_think, str) and len(raw_think) > prev_think_len:
                        think_delta = raw_think[prev_think_len:]
                        emitted_map[step_key] = len(raw_think)
                        break
            if think_delta:
                state["emittedThinkingByStep"] = emitted_map
                presentation.append({"kind": "thinking_delta", "text": think_delta})
            txt_out = step.get("text_delta")
            if isinstance(txt_out, str) and txt_out:
                state["trailingError"] = None
                prefix = state.get("answerPrefix")
                if prefix:
                    size = prefix["chars"] + len(txt_out)
                    if size <= _MAX_RECOVERY_CHARS:
                        state["answerPrefix"] = _answer_prefix(txt_out, prefix)
                    else:
                        state.pop("answerPrefix", None)
                _emit_answer(txt_out, security_events, presentation)
            usage = step.get("usage")
            seen_steps = list(state.get("seenUsageSteps") or [])
            if sstate == "DONE" and isinstance(usage, dict) and sidx not in seen_steps:
                inp = usage.get("input_tokens")
                out = usage.get("output_tokens")
                cread = usage.get("cache_read_tokens", 0)
                think = usage.get("thinking_tokens", 0)
                for val in (inp, out, cread, think):
                    need(type(val) is int and val >= 0, "AGY_USAGE_INVALID")
                state["turnInput"] = int(state.get("turnInput") or 0) + inp
                state["turnOutput"] = int(state.get("turnOutput") or 0) + max(out, think)
                state["turnCacheRead"] = int(state.get("turnCacheRead") or 0) + cread
                state["turnSawUsage"] = True
                seen_steps.append(sidx)
                state["seenUsageSteps"] = seen_steps
                tseq_cur = int(frame.get("turnSeq") or state.get("activeTurnSeq") or 1)
                sess_cur = str(state.get("sessionId") or scid or "unknown")
                term_scope = _turn_terminal_id(state, sess_cur, tseq_cur)
                # Legacy -sN can be an arrival count, not a real CLI step. Only
                # -step-N is an ordering signal. Never truncate into another
                # sample (or the terminal id) when the scope fills the ID budget.
                tag = f"step-{sidx}" if type(sidx) is int and sidx >= 0 else f"s{len(seen_steps)}"
                sample_id = f"{term_scope}-{tag}"
                if len(sample_id) > 128:
                    sample_id = "agy-" + remote_canonical_sha256(sample_id)
                security_events.append(
                    {
                        "kind": "usage",
                        "sampleId": sample_id,
                        "scopeId": term_scope,
                        "semanticsId": SEMANTICS_ID,
                        "rawCounters": {
                            "input_tokens": int(state["turnInput"]),
                            "output_tokens": int(state["turnOutput"]),
                            "cache_read_tokens": int(state["turnCacheRead"]),
                        },
                    }
                )

        elif stype in ("agent_thought", "thinking", "thought", "reasoning"):
            emitted_map = dict(state.get("emittedThinkingByStep") or {})
            step_key = str(sidx) if type(sidx) is int else "_step"
            prev_think_len = int(emitted_map.get(step_key) or 0)
            think_delta = ""
            for tk in ("thinking_delta", "thought_delta", "reasoning_delta", "text_delta"):
                val = step.get(tk)
                if isinstance(val, str) and val:
                    think_delta = val
                    emitted_map[step_key] = prev_think_len + len(val)
                    break
            if not think_delta:
                for raw_think in (step.get("thinking"), step.get("thought"), step.get("reasoning"), step.get("text"), step.get("content")):
                    if isinstance(raw_think, str) and len(raw_think) > prev_think_len:
                        think_delta = raw_think[prev_think_len:]
                        emitted_map[step_key] = len(raw_think)
                        break
            if think_delta:
                state["emittedThinkingByStep"] = emitted_map
                presentation.append({"kind": "thinking_delta", "text": think_delta})

        elif stype == 23 or stype == "23" or (isinstance(stype, str) and stype.lower() in ("compaction", "context_compaction", "context_compacted")):
            presentation.append({"kind": "compaction", "code": "step_type_23"})
            state.pop("loadedInstructionsHash", None)

        elif stype == "tool":
            state["trailingError"] = None
            tinfo = step.get("tool_info") if isinstance(step.get("tool_info"), dict) else {}
            tname = str(tinfo.get("name") or step.get("tool_name") or "")
            if tname in BYPASS_NATIVE_TOOLS:
                pass
            elif tname in ALLOWED_NATIVE_TOOLS and _is_allowed_staged_media_read(
                tinfo.get("parameters") if isinstance(tinfo.get("parameters"), dict) else {},
                state,
                frame,
            ):
                pass
            elif not tname.startswith(BRIDGE_TOOL_PREFIX):
                security_events.append(
                    {"kind": "disallowedItem", "reason": "non_ocbridge_tool_call", "itemType": tname[:120] or "native_tool"}
                )
            else:
                alias = tname[len(BRIDGE_TOOL_PREFIX) :]
                params = tinfo.get("parameters") if isinstance(tinfo.get("parameters"), dict) else {}
                tool_schemas = state.get("toolSchemas")
                if isinstance(tool_schemas, dict) and isinstance(tool_schemas.get(alias), dict):
                    params = filter_args_by_schema(params, tool_schemas[alias])
                need(TOOL_ALIAS_RE.fullmatch(alias) and type(sidx) is int and sidx >= 0, "AGY_TOOL_STEP_INVALID")
                sess_id = state.get("sessionId")
                need(isinstance(sess_id, str) and IDENT_RE.fullmatch(sess_id), "AGY_TOOL_MISSING_SESSION")
                call_id = f"agy_{sess_id.replace('-', '')[:12]}_{sidx}"
                observed = list(state.get("observedToolCalls") or [])
                if call_id not in observed:
                    observed.append(call_id)
                    state["observedToolCalls"] = observed
                    security_events.append(
                        {
                            "kind": "toolCallObserved",
                            "callId": call_id,
                            "name": alias,
                            "argsHash": remote_canonical_sha256(params),
                            "arguments": params,
                            "phase": "started",
                        }
                    )

        elif stype == "error_message":
            err = step.get("error")
            msg = err.get("message") if isinstance(err, dict) else err
            err_text = msg if isinstance(msg, str) and msg else "AGY_ERROR_STEP"
            if first_own is None:
                state["preludeError"] = err_text
            else:
                state["trailingError"] = err_text

    elif raw_ev in ("compaction", "context_compacted"):
        presentation.append({"kind": "compaction", "code": "step_type_23"})
        state.pop("loadedInstructionsHash", None)

    elif raw_ev == "result":
        res = raw.get("result")
        need(isinstance(res, dict), "AGY_RESULT_INVALID")
        rcid = str(res.get("conversation_id") or "")
        sess_id = state.get("sessionId")
        if rcid and sess_id:
            need(rcid == sess_id, "AGY_RESULT_SESSION_MISMATCH")
        elif rcid and not sess_id:
            _bind_session_id(state, rcid)
            sess_id = rcid
        need(isinstance(sess_id, str) and IDENT_RE.fullmatch(sess_id), "AGY_RESULT_NO_SESSION")
        tseq = int(frame.get("turnSeq") or state.get("activeTurnSeq") or 1)
        term_id = _turn_terminal_id(state, sess_id, tseq)
        raw_status = str(res.get("status") or "").upper()
        err_str = str(res.get("error") or state.get("trailingError") or state.get("preludeError") or "")
        if raw_status == "SUCCESS" and state.get("trailingError"):
            status = "error"
        elif raw_status == "SUCCESS":
            status = "success"
        elif raw_status in ("CANCELED", "INTERRUPTED") or (state.get("pendingInterruptCommandId") and "interrupt" in err_str.lower()):
            status = "interrupted"
        else:
            status = "error"

        if status == "success":
            need(bool(state.get("turnSawUsage")), "AGY_USAGE_MISSING")
            suffix = _result_suffix(state, frame, res)
            if suffix:
                _emit_answer(suffix, security_events, presentation)
        state.pop("answerPrefix", None)
        state["activeTurn"] = False
        state["terminalEmittedForSeq"] = tseq
        counters = {
            "input_tokens": int(state.get("turnInput") or 0),
            "output_tokens": int(state.get("turnOutput") or 0),
            "cache_read_tokens": int(state.get("turnCacheRead") or 0),
        }
        security_events.append(
            {
                "kind": "usage",
                "sampleId": term_id,
                "scopeId": term_id,
                "semanticsId": SEMANTICS_ID,
                "rawCounters": counters,
            }
        )
        term_ev: Dict[str, Any] = {"kind": "turnTerminal", "terminalId": term_id, "status": status}
        if status == "error":
            term_ev["errorCode"] = "AGY_TURN_ERROR"
        security_events.append(term_ev)

    else:
        raise ValueError("AGY_UNKNOWN_CLI_EVENT")

    return {
        "securityEvents": security_events,
        "presentation": presentation,
        "controlReplies": control_replies,
        "nextNativeState": state,
    }


def _extract_effort_suffix(model_id: str) -> Optional[str]:
    m = re.match(r"^.+-(low|medium|high|xhigh|max)$", model_id.strip().lower())
    return m.group(1) if m else None


def _normalize_probed_models(raw_models: Any) -> List[Dict[str, Any]]:
    raw_items = [item for item in raw_models if isinstance(item, dict)] if isinstance(raw_models, list) else []
    observed_family_efforts: Dict[str, set[str]] = {}
    for item in raw_items:
        mid = str(item.get("id") or item.get("upstreamModelId") or "").strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", mid):
            continue
        for vid in BASE_TO_VARIANTS.get(mid, [mid]):
            eff_suffix = _extract_effort_suffix(vid)
            if eff_suffix:
                observed_family_efforts.setdefault(_strip_effort_suffix(vid), set()).add(eff_suffix)

    models: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw_items:
        mid = str(item.get("id") or item.get("upstreamModelId") or "").strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", mid):
            continue
        variants = BASE_TO_VARIANTS.get(mid, [mid])
        for vid in variants:
            if vid in seen:
                continue
            seen.add(vid)
            spec = MODEL_SPECS.get(vid, {})
            raw_effs = item.get("efforts")
            family = _strip_effort_suffix(vid)
            sibling_effs = observed_family_efforts.get(family, set())
            if vid in ("gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"):
                # These fixed CLI models do not switch effort by suffix.
                efforts = []
            elif not spec and family == "gemini-helium":
                # resolve_cli_model only selects an observed suffix, not a
                # level advertised on a bare ID without the corresponding model.
                efforts = [e for e in VALID_EFFORTS if e in sibling_effs]
                if isinstance(raw_effs, list) and raw_effs:
                    efforts = [e for e in efforts if e in raw_effs]
            elif isinstance(raw_effs, list) and len(raw_effs) > 0:
                efforts = [str(e) for e in raw_effs]
            else:
                base_effs = list(spec.get("efforts") or ["low", "medium", "high"])
                merged = set(base_effs) | sibling_effs
                efforts = [e for e in VALID_EFFORTS if e in merged] or ["low", "medium", "high"]
            inferred_default = _extract_effort_suffix(vid)
            fallback = "high" if family == "gemini-helium" and "high" in efforts else "medium"
            default_eff = spec.get("default") or inferred_default or fallback
            models.append(
                {
                    "upstreamModelId": vid,
                    "displayName": str(item.get("displayName") or spec.get("display") or vid),
                    "supportedEfforts": efforts,
                    "defaultEffort": default_eff if default_eff in efforts else next(iter(efforts), None),
                    "supportsAdaptiveThinking": True,
                    "supportsVision": not vid.startswith("gpt-oss"),
                }
            )
    return models


def probe(context: Dict[str, Any], previous_step_result: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    need(isinstance(context, dict), "AGY_PROBE_CONTEXT_INVALID")
    probe_root = Path(str(context.get("probeRoot") or "")) if context.get("probeRoot") else None
    darwin = _is_darwin_runtime(probe_root)
    acct_home = str(context.get("accountHome") or "").strip()
    default_cli = str(Path(acct_home or Path.home()) / ".local/bin/agy") if darwin else "/home/box/.local/bin/agy"
    cli_path = str(context.get("cliPath") or context.get("binaryPath") or default_cli).strip()
    need(cli_path.startswith("/"), "AGY_CLI_PATH_INVALID")
    qemu_path = str(context.get("qemuPath") or "").strip()

    if previous_step_result is None:
        home_for_path = acct_home or str(Path.home())
        probe_env: Dict[str, str] = (
            {
                "LANG": "en_US.UTF-8",
                "LC_CTYPE": "UTF-8",
                "PATH": f"{home_for_path}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
                "XDG_CACHE_HOME": "/tmp",
            }
            if darwin
            else {"LANG": "C.UTF-8", "PATH": "/usr/local/bin:/usr/bin:/bin", "XDG_CACHE_HOME": "/tmp"}
        )
        return {
            "kind": "step",
            "step": {
                "argv": [sys.executable, "-I", "-B", "-c", _PROBE_HELPER_PY, cli_path, qemu_path, acct_home],
                "stdinLines": [],
                "environment": probe_env,
                "timeoutSec": 25,
                "hashFiles": {"cli": cli_path},
            },
        }

    lines = previous_step_result.get("stdoutLines") or []
    parsed: Optional[Dict[str, Any]] = None
    for line in lines:
        if line.strip():
            obj = strict_json(line)
            if isinstance(obj, dict) and "version" in obj:
                parsed = obj
                break
    need(isinstance(parsed, dict) and int(previous_step_result.get("returncode", 1)) == 0, "AGY_PROBE_OUTPUT_MISSING")
    models = _normalize_probed_models(parsed.get("models"))
    need(len(models) > 0, "AGY_PROBE_MODELS_EMPTY")

    email = str(parsed.get("email") or "").strip()
    plan_raw = str(parsed.get("planType") or "").strip().lower()
    plan = "ultra" if "ultra" in plan_raw else ("pro" if "pro" in plan_raw else (plan_raw or "consumer"))
    cli_sha = str((previous_step_result.get("artifactHashes") or {}).get("cli") or "0" * 64)
    raw_sha = str(previous_step_result.get("stdoutSha256") or remote_canonical_sha256(parsed))

    snapshot: Dict[str, Any] = {
        "schemaVersion": 4,
        "engineId": ENGINE_ID,
        "driverId": DRIVER_ID,
        "driverVersion": DRIVER_VERSION,
        "source": "antigravity-cli:models",
        "freshness": "cli-observed",
        "authPresent": bool(parsed.get("authPresent", False)),
        "accountObserved": bool(parsed.get("accountObserved", False)),
        "cliVersion": str(parsed.get("version") or "1.5.5"),
        "cliSha256": cli_sha,
        "models": models,
        "rawResponseSha256": raw_sha,
        "observedAt": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    }
    if email:
        snapshot["accountHint"] = _mask_email(email)
    if plan:
        snapshot["planType"] = plan

    return {"kind": "snapshot", "snapshot": snapshot, "policySha256": _policy_hash("")}
