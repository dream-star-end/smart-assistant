#!/usr/bin/env python3
"""Unit & subprocess tests for the 5-duty Antigravity remote driver (`drivers/antigravity.py`)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
import yaml

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from core.canonical import remote_canonical_sha256
from core.contract import (
    file_sha256,
    load_driver,
    load_registry,
    validate_decode_batch,
    validate_encode_batch,
    validate_launch_spec,
)

SAMPLE_TOOLS = {
    "tools": [
        {
            "name": "Write",
            "description": "Write sentinel file in container",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "file_path": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["file_path", "content"],
            },
        }
    ]
}


def make_fake_agy(dir_path: Path) -> Path:
    cli = dir_path / "fake-agy"
    cli.write_text(
        r"""#!/usr/bin/env python3
import json, signal, sys, time, uuid

args = sys.argv[1:]
if "--version" in args:
    print("antigravity 1.5.5")
    sys.exit(0)
if "models" in args:
    print("gemini-4-carbon  Gemini 4 Carbon\ngemini-4-hydrogen  Gemini 4 Hydrogen\ngemini-pro-orchestrator  Orchestrator Carbon\nclaude-opus-5-5  Claude Opus 5.5\n")
    sys.exit(0)
if "--effort" in args:
    sys.stderr.write("forbidden --effort flag passed\n")
    sys.exit(2)
if "--agent" in args:
    sys.stderr.write("forbidden --agent flag passed\n")
    sys.exit(2)

conv_id = str(uuid.uuid4())
step_seq = 0
if "--conversation" in args:
    conv_id = args[args.index("--conversation") + 1]
selected_model = args[args.index("--model") + 1] if "--model" in args and args.index("--model") + 1 < len(args) else "gemini-4-carbon-medium"

def on_sigint(signum, frame):
    sys.stdout.write(json.dumps({
        "event": "result",
        "result": {"conversation_id": conv_id, "status": "ERROR", "error": "interrupted"},
    }) + "\n")
    sys.stdout.flush()
    sys.exit(1)

signal.signal(signal.SIGINT, on_sigint)
sys.stdout.write(json.dumps({"event": "init", "conversation_id": conv_id, "init": {"model": selected_model, "tools": []}}) + "\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    if "--conversation" in args:
        sys.stdout.write(json.dumps({
            "event": "step_update",
            "step_update": {
                "conversation_id": conv_id,
                "step_index": 1,
                "step_type": "agent_response",
                "state": "DONE",
                "text_delta": "stale-history-replay",
                "usage": {"input_tokens": 999, "output_tokens": 999, "thinking_tokens": 0, "cache_read_tokens": 0},
            },
        }) + "\n")
        step_seq = 10
    step_seq += 1
    sys.stdout.write(json.dumps({
        "event": "step_update",
        "step_update": {"conversation_id": conv_id, "step_index": step_seq, "step_type": "user_input", "state": "DONE"},
    }) + "\n")
    sys.stdout.flush()
    content = str((msg.get("message") or {}).get("content") or "")
    if "SLEEP_INTERRUPT" in content:
        time.sleep(10)
        continue
    step_seq += 1
    sys.stdout.write(json.dumps({
        "event": "step_update",
        "step_update": {
            "conversation_id": conv_id,
            "step_index": step_seq,
            "step_type": "agent_response",
            "state": "ACTIVE",
            "text_delta": f"model={selected_model}:",
        },
    }) + "\n")
    sys.stdout.write(json.dumps({
        "event": "step_update",
        "step_update": {
            "conversation_id": conv_id,
            "step_index": step_seq,
            "step_type": "agent_response",
            "state": "DONE",
            "text_delta": "hello world",
            "usage": {"input_tokens": 120, "output_tokens": 30, "thinking_tokens": 5, "cache_read_tokens": 40},
        },
    }) + "\n")
    sys.stdout.write(json.dumps({
        "event": "result",
        "result": {"conversation_id": conv_id, "status": "SUCCESS"},
    }) + "\n")
    sys.stdout.flush()
""",
        encoding="utf-8",
    )
    cli.chmod(0o755)
    return cli


class AntigravityDriverTests(unittest.TestCase):
    def test_01_registry_and_usage_policy(self) -> None:
        reg = load_registry()
        self.assertIn("antigravity", reg)
        entry = reg["antigravity"]
        self.assertEqual(entry["driverId"], "antigravity")
        self.assertEqual(entry["engineId"], "antigravity")
        self.assertEqual(entry["authorityEngine"], "antigravity")
        self.assertEqual(entry["profileMaxLanes"], 20)
        self.assertEqual(entry["sliceMemoryMiB"], 24576)
        self.assertEqual(entry["sliceTasksMax"], 6144)
        self.assertEqual(entry["appMemoryMiB"], 2048)
        self.assertEqual(entry["appReserveMiB"], 512)
        self.assertEqual(entry["socketMemoryMiB"], 128)
        self.assertEqual(entry["socketReserveMiB"], 64)
        self.assertEqual(entry["probeMemoryMiB"], 1024)
        per_lane_reserve_mib = entry["appReserveMiB"] + entry["socketReserveMiB"]
        self.assertLessEqual(
            entry["profileMaxLanes"] * per_lane_reserve_mib + entry["headroomMiB"] + entry["probeMemoryMiB"],
            entry["sliceMemoryMiB"],
        )
        self.assertLessEqual(
            entry["profileMaxLanes"] * 256 + 128,
            entry["sliceTasksMax"],
        )

        mod, meta, _ = load_driver("antigravity")
        self.assertEqual(meta["driverId"], "antigravity")
        pol = mod.usage_policy()
        self.assertEqual(pol["mode"], "per_turn")
        self.assertFalse(pol["inputIncludesCacheRead"])
        self.assertTrue(pol["outputIncludesReasoning"])
        self.assertFalse(pol["allowCacheWrite"])

    def test_02_probe_launch_system_prompt_and_policy_invariance(self) -> None:
        mod, _, _ = load_driver("antigravity")
        with tempfile.TemporaryDirectory(prefix="oc-drvtest-agy-") as td:
            td_path = Path(td)
            cli = make_fake_agy(td_path)
            acct_home = td_path / "acct"
            tok_dir = acct_home / ".gemini" / "antigravity-cli"
            tok_dir.mkdir(parents=True)
            tok_dir.joinpath("antigravity-oauth-token").write_text(
                json.dumps({"access_token": "ya29.secret-never-leak", "email": "alice@example.com", "tier": "g1-ultra-tier"}),
                encoding="utf-8",
            )
            step_res = mod.probe({"cliPath": str(cli), "accountHome": str(acct_home)}, None)
            self.assertEqual(step_res["kind"], "step")
            step = step_res["step"]
            proc = subprocess.run(step["argv"], capture_output=True, text=True, env=step["environment"], timeout=10, check=True)
            snap_res = mod.probe(
                {"cliPath": str(cli), "accountHome": str(acct_home)},
                {
                    "returncode": proc.returncode,
                    "stdoutLines": proc.stdout.splitlines(),
                    "stdoutSha256": remote_canonical_sha256(proc.stdout),
                    "artifactHashes": {"cli": file_sha256(cli)},
                },
            )
            self.assertEqual(snap_res["kind"], "snapshot")
            snap = snap_res["snapshot"]
            self.assertEqual(snap["accountHint"], "al***@example.com")
            self.assertEqual(snap["planType"], "ultra")
            self.assertNotIn("ya29.secret-never-leak", json.dumps(snap))
            mids = {m["upstreamModelId"] for m in snap["models"]}
            self.assertIn("gemini-4-carbon-medium", mids)
            self.assertIn("gemini-4-hydrogen-high", mids)

            spec_a = validate_launch_spec(
                mod.launch_spec(
                    {
                        "root": str(td_path / "r1"),
                        "model": "gemini-4-carbon-medium",
                        "cliPath": str(cli),
                        "accountHome": str(acct_home),
                        "systemPrompt": "PERSONA_ALPHA <tool-naming>ContainerWrite</tool-naming>",
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                    },
                    snap,
                ),
                td_path / "r1",
            )
            spec_b = validate_launch_spec(
                mod.launch_spec(
                    {
                        "root": str(td_path / "r2"),
                        "model": "gemini-4-hydrogen-high",
                        "cliPath": "/different/path/agy",
                        "qemuPath": "/different/path/qemu",
                        "accountHome": "/different/home",
                        "systemPrompt": "PERSONA_BETA",
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                    },
                    snap,
                ),
                td_path / "r2",
            )
            self.assertEqual(spec_a["policySha256"], snap_res["policySha256"])
            self.assertEqual(spec_a["policySha256"], spec_b["policySha256"])
            self.assertNotIn("home/.gemini/antigravity-cli/agents/ocremote.md", spec_a["files"])
            self.assertNotIn("home/.gemini/antigravity-cli/agents/ocremote.md", spec_b["files"])
            self.assertNotIn("home/.gemini/antigravity-cli/agents", spec_a["dirs"])
            self.assertIn("home/.gemini/config/rules", spec_a["dirs"])
            rules_a = spec_a["files"]["home/.gemini/config/rules/ocremote.md"]["content"]
            gemini_a = spec_a["files"]["home/.gemini/GEMINI.md"]["content"]
            self.assertIn("trigger: always_on", rules_a)
            self.assertIn("mcp_ocbridge_*", rules_a)
            self.assertIn("<openclaude_attached_images>", rules_a)
            self.assertIn("mcp_ocbridge_*", gemini_a)
            self.assertNotIn("PERSONA_ALPHA", rules_a)
            self.assertNotIn("PERSONA_ALPHA", gemini_a)
            self.assertLess(len(rules_a.encode("utf-8")), 1024)
            self.assertLess(len(gemini_a.encode("utf-8")), 1024)
            self.assertEqual(rules_a, spec_b["files"]["home/.gemini/config/rules/ocremote.md"]["content"])
            for sname in ("swarm_monitor", "swarm_narrator", "swarm_pane", "automation"):
                skill_md = spec_a["files"][f"home/.gemini/config/skills/{sname}/SKILL.md"]["content"]
                self.assertTrue(skill_md.startswith("---\n"), f"missing frontmatter in {sname}")
                _, fm_raw, body_raw = skill_md.split("---\n", 2)
                fm = yaml.safe_load(fm_raw)
                self.assertIsInstance(fm, dict)
                self.assertEqual(fm.get("name"), sname)
                self.assertIsInstance(fm.get("description"), str)
                self.assertIn("DISABLED in OpenClaude", fm["description"])
                self.assertIs(fm.get("disable-slash-command"), True)
                self.assertIs(fm.get("disable-model-invocation"), True)
                self.assertTrue(body_raw.strip())
            self.assertEqual(
                json.loads(spec_a["files"]["host_config.json"]["content"])["systemPrompt"],
                "PERSONA_ALPHA <tool-naming>ContainerWrite</tool-naming>",
            )
            self.assertEqual(
                json.loads(spec_b["files"]["host_config.json"]["content"])["systemPrompt"],
                "PERSONA_BETA",
            )
            mcp_cfg_a = json.loads(spec_a["files"]["home/.gemini/config/mcp_config.json"]["content"])
            ocbridge_a = mcp_cfg_a["mcpServers"]["ocbridge"]
            self.assertEqual(ocbridge_a.get("timeoutSeconds"), 3600)
            self.assertNotIn("timeout", ocbridge_a)

            spec_red = mod.launch_spec(
                {
                    "root": str(td_path / "r3"),
                    "model": "gemini-4-carbon-medium",
                    "cliPath": str(cli),
                    "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                    "tools": SAMPLE_TOOLS,
                    "testFaultAllowNativeTools": ["run_command"],
                },
                snap,
            )
            self.assertNotIn("home/.gemini/config/rules/ocremote.md", spec_red["files"])
            self.assertNotIn("home/.gemini/GEMINI.md", spec_red["files"])
            self.assertNotIn("ocremote-deny-native", json.loads(spec_red["files"]["home/.gemini/config/hooks.json"]["content"]))
            self.assertNotEqual(spec_red["policySha256"], spec_a["policySha256"])

    def test_03_decode_real_recorded_cli_fixtures_and_recycle_safety(self) -> None:
        mod, _, _ = load_driver("antigravity")
        fixtures_dir = REPO_ROOT / "packages" / "gateway" / "src" / "__tests__" / "fixtures" / "antigravity"

        # 1. Replay recorded real stream-text.ndjson
        raw_lines = [ln for ln in (fixtures_dir / "stream-text.ndjson").read_text(encoding="utf-8").splitlines() if ln.strip()]
        st: dict = {}
        init_cmd = {"kind": "initialize", "commandId": "turn-rec-init", "model": "gemini-3.8-flash-low"}
        st = validate_encode_batch(mod.encode(init_cmd, st), init_cmd)["nextNativeState"]
        seq = 0
        texts: list[str] = []
        turn_cmd = {"kind": "newTurn", "commandId": "turn-rec-001", "prompt": "hi", "effort": "low", "instructions": "PLAT_A"}
        enc_t = validate_encode_batch(mod.encode(turn_cmd, st), turn_cmd)
        st = enc_t["nextNativeState"]
        self.assertIn("PLAT_A", enc_t["lines"][0])
        self.assertIn('"effort":"low"', enc_t["lines"][0])
        for ln in raw_lines:
            seq += 1
            raw = json.dumps({"ev": "cli", "turnSeq": 1, "raw": json.loads(ln)}).encode()
            out = validate_decode_batch(mod.decode("native", raw, st), channel="native", raw_frame_bytes=raw, frame_seq=seq)
            st = out["nextNativeState"]
            for ev in out["securityEvents"]:
                if ev["kind"] == "textDelta":
                    texts.append(ev["delta"])
        self.assertEqual("".join(texts), "Alpha Beta Gamma.\n")
        terminals = [ev for ev in out["securityEvents"] if ev["kind"] == "turnTerminal"]
        self.assertEqual(terminals[0]["terminalId"], "turn-rec-001")
        self.assertEqual(terminals[0]["status"], "success")
        usages = [ev for ev in out["securityEvents"] if ev["kind"] == "usage"]
        self.assertEqual(usages[0]["rawCounters"], {"input_tokens": 100, "output_tokens": 14, "cache_read_tokens": 0})

        # Simulate recycle-app (relay clears nativeState keeping only sessionId) and verify Turn 2 terminalId is unique + updated instructions/effort take effect
        recycled_state = {"sessionId": st["sessionId"], "expectedModel": "gemini-3.8-flash-low"}
        turn2_cmd = {"kind": "newTurn", "commandId": "turn-rec-002", "prompt": "hi again", "effort": "high", "instructions": "PLAT_B"}
        enc_t2 = validate_encode_batch(mod.encode(turn2_cmd, recycled_state), turn2_cmd)
        recycled_state = enc_t2["nextNativeState"]
        self.assertIn("PLAT_B", enc_t2["lines"][0])
        self.assertIn('"effort":"high"', enc_t2["lines"][0])
        self.assertNotEqual(enc_t["lines"][0], enc_t2["lines"][0])
        for ln in raw_lines[1:]:
            seq += 1
            raw = json.dumps({"ev": "cli", "turnSeq": 1, "raw": json.loads(ln)}).encode()
            out2 = validate_decode_batch(mod.decode("native", raw, recycled_state), channel="native", raw_frame_bytes=raw, frame_seq=seq)
            recycled_state = out2["nextNativeState"]
        self.assertEqual([ev for ev in out2["securityEvents"] if ev["kind"] == "turnTerminal"][0]["terminalId"], "turn-rec-002")

        # 2. Replay real tool-success.ndjson and confirm native run_command is flagged as disallowedItem
        tool_lines = [ln for ln in (fixtures_dir / "tool-success.ndjson").read_text(encoding="utf-8").splitlines() if ln.strip()]
        st_tool: dict = {}
        init_t = {"kind": "initialize", "commandId": "turn-tool-init"}
        st_tool = mod.encode(init_t, st_tool)["nextNativeState"]
        st_tool = mod.encode({"kind": "newTurn", "commandId": "turn-tool-1", "prompt": "run"}, st_tool)["nextNativeState"]
        disallowed = []
        for ln in tool_lines:
            seq += 1
            raw = json.dumps({"ev": "cli", "turnSeq": 1, "raw": json.loads(ln)}).encode()
            d = validate_decode_batch(mod.decode("native", raw, st_tool), channel="native", raw_frame_bytes=raw, frame_seq=seq)
            st_tool = d["nextNativeState"]
            disallowed.extend(ev for ev in d["securityEvents"] if ev["kind"] == "disallowedItem")
        self.assertTrue(any(ev["itemType"] == "run_command" for ev in disallowed))

        # 3. Replay real upstream-error.ndjson (error_message step has no nested error text -> error terminal)
        err_lines = [ln for ln in (fixtures_dir / "upstream-error.ndjson").read_text(encoding="utf-8").splitlines() if ln.strip()]
        st_err: dict = {}
        st_err = mod.encode({"kind": "initialize", "commandId": "turn-err-init"}, st_err)["nextNativeState"]
        st_err = mod.encode({"kind": "newTurn", "commandId": "turn-err-1", "prompt": "fail"}, st_err)["nextNativeState"]
        for ln in err_lines:
            seq += 1
            raw = json.dumps({"ev": "cli", "turnSeq": 1, "raw": json.loads(ln)}).encode()
            d_err = validate_decode_batch(mod.decode("native", raw, st_err), channel="native", raw_frame_bytes=raw, frame_seq=seq)
            st_err = d_err["nextNativeState"]
        self.assertEqual([ev for ev in d_err["securityEvents"] if ev["kind"] == "turnTerminal"][0]["status"], "error")

    def test_04_encode_decode_mcp_replay_and_errors(self) -> None:
        mod, _, _ = load_driver("antigravity")
        conv_id = str(uuid.uuid4())
        state: dict = {}
        seq = 0

        def dec(channel: str, payload: dict, st: dict) -> dict:
            nonlocal seq
            seq += 1
            raw = json.dumps(payload).encode()
            return validate_decode_batch(mod.decode(channel, raw, st), channel=channel, raw_frame_bytes=raw, frame_seq=seq)

        cmd_init = {"kind": "initialize", "commandId": "cmd_init_1", "model": "gemini-4-carbon-medium", "instructions": "SYS_1"}
        enc_init = validate_encode_batch(mod.encode(cmd_init, state), cmd_init)
        state = enc_init["nextNativeState"]
        dec_init = dec("native", {"ev": "cli", "turnSeq": 0, "raw": {"event": "init", "conversation_id": conv_id, "init": {"model": "gemini-4-carbon-low"}}}, state)
        state = dec_init["nextNativeState"]
        self.assertEqual(dec_init["controlReplies"][0]["nativeSessionId"], conv_id)
        with self.assertRaisesRegex(ValueError, "AGY_MODEL_MISMATCH"):
            mod.decode(
                "native",
                json.dumps({"ev": "cli", "turnSeq": 0, "raw": {"event": "init", "conversation_id": str(uuid.uuid4()), "init": {"model": "gemini-3.8-flash-low"}}}).encode(),
                validate_encode_batch(mod.encode({"kind": "initialize", "commandId": "cmd_init_bad", "model": "gemini-4-carbon-medium"}, {}), {"kind": "initialize", "commandId": "cmd_init_bad", "model": "gemini-4-carbon-medium"})["nextNativeState"],
            )

        cmd_turn1 = {"kind": "newTurn", "commandId": "cmd_turn_1", "prompt": "do work", "instructions": "SYS_1"}
        enc_turn = validate_encode_batch(mod.encode(cmd_turn1, state), cmd_turn1)
        state = enc_turn["nextNativeState"]
        self.assertIn("SYS_1", enc_turn["lines"][0])

        # Verify 200 KiB platform instructions keep native_state well below 64 KiB contract limit
        large_inst = "X" * (200 * 1024)
        st_big: dict = {}
        init_big = {"kind": "initialize", "commandId": "cmd_big_init", "model": "gemini-4-carbon-medium", "instructions": large_inst}
        res_init_big = validate_encode_batch(mod.encode(init_big, st_big), init_big)
        st_big = res_init_big["nextNativeState"]
        self.assertLess(len(json.dumps(st_big)), 4096)
        turn_big = {"kind": "newTurn", "commandId": "cmd_big_turn", "prompt": "work", "instructions": large_inst}
        res_turn_big = validate_encode_batch(mod.encode(turn_big, st_big), turn_big)
        st_big = res_turn_big["nextNativeState"]
        self.assertLess(len(json.dumps(st_big)), 4096)
        self.assertIn(large_inst[:64], res_turn_big["lines"][0])

        # Replayed old history before baseline must be ignored cleanly
        dec_replay = dec(
            "native",
            {
                "ev": "cli",
                "turnSeq": 1,
                "resumed": True,
                "baselineStepIndex": 4,
                "raw": {
                    "event": "step_update",
                    "step_update": {
                        "conversation_id": conv_id,
                        "step_index": 2,
                        "step_type": "agent_response",
                        "state": "DONE",
                        "text_delta": "old-reply",
                        "usage": {"input_tokens": 500, "output_tokens": 50, "thinking_tokens": 0, "cache_read_tokens": 0},
                    },
                },
            },
            state,
        )
        state = dec_replay["nextNativeState"]
        self.assertEqual(dec_replay["securityEvents"], [])

        tool_args = {"file_path": "/tmp/a.txt", "content": "ok"}
        dec_obs = dec(
            "native",
            {
                "ev": "cli",
                "turnSeq": 1,
                "raw": {
                    "event": "step_update",
                    "step_update": {
                        "conversation_id": conv_id,
                        "step_index": 7,
                        "step_type": "tool",
                        "state": "ACTIVE",
                        "tool_info": {"name": "mcp_ocbridge_Write", "parameters": tool_args},
                    },
                },
            },
            state,
        )
        state = dec_obs["nextNativeState"]
        obs_ev = [e for e in dec_obs["securityEvents"] if e["kind"] == "toolCallObserved"][0]

        dec_mcp = dec(
            "fixed_mcp",
            {
                "jsonrpc": "2.0",
                "id": 99,
                "method": "tools/call",
                "params": {
                    "name": "Write",
                    "arguments": tool_args,
                    "_meta": {"antigravity.google/conversation_id": conv_id, "progressToken": f"{uuid.uuid4()}:7"},
                },
            },
            state,
        )
        self.assertEqual(dec_mcp["pendingToolRequest"]["callId"], obs_ev["callId"])
        self.assertEqual(dec_mcp["pendingToolRequest"]["argsHash"], obs_ev["argsHash"])

        dec_resp = dec(
            "native",
            {
                "ev": "cli",
                "turnSeq": 1,
                "raw": {
                    "event": "step_update",
                    "step_update": {
                        "conversation_id": conv_id,
                        "step_index": 9,
                        "step_type": "agent_response",
                        "state": "DONE",
                        "text_delta": "all done",
                        "usage": {"input_tokens": 100, "output_tokens": 25, "thinking_tokens": 5, "cache_read_tokens": 10},
                    },
                },
            },
            state,
        )
        state = dec_resp["nextNativeState"]
        dec_done = dec(
            "native",
            {"ev": "cli", "turnSeq": 1, "raw": {"event": "result", "result": {"conversation_id": conv_id, "status": "SUCCESS"}}},
            state,
        )
        state = dec_done["nextNativeState"]
        term_ev = [e for e in dec_done["securityEvents"] if e["kind"] == "turnTerminal"][0]
        self.assertEqual(term_ev["terminalId"], "cmd_turn_1")

        cmd_turn2 = {"kind": "newTurn", "commandId": "cmd_turn_2", "prompt": "no usage"}
        enc_turn2 = validate_encode_batch(mod.encode(cmd_turn2, state), cmd_turn2)
        with self.assertRaisesRegex(ValueError, "AGY_USAGE_MISSING"):
            mod.decode(
                "native",
                json.dumps({"ev": "cli", "turnSeq": 2, "raw": {"event": "result", "result": {"conversation_id": conv_id, "status": "SUCCESS"}}}).encode(),
                enc_turn2["nextNativeState"],
            )

    def test_05_agy_host_subprocess_effort_switch_and_interrupt(self) -> None:
        mod, _, _ = load_driver("antigravity")
        with tempfile.TemporaryDirectory(prefix="oc-drvtest-host-") as td:
            root = Path(td) / "lane"
            root.mkdir()
            (root / "cwd").mkdir()
            cli = make_fake_agy(Path(td))
            snap = {
                "schemaVersion": 4,
                "engineId": "antigravity",
                "driverId": "antigravity",
                "driverVersion": "1.0.0",
                "source": "test",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "1.5.5",
                "cliSha256": file_sha256(cli),
                "models": [
                    {"upstreamModelId": "gemini-4-carbon-low", "supportedEfforts": ["low", "medium", "high"], "defaultEffort": "low", "supportsAdaptiveThinking": True, "supportsVision": False},
                    {"upstreamModelId": "gemini-4-carbon-medium", "supportedEfforts": ["low", "medium", "high"], "defaultEffort": "medium", "supportsAdaptiveThinking": True, "supportsVision": False},
                    {"upstreamModelId": "gemini-4-carbon-high", "supportedEfforts": ["low", "medium", "high"], "defaultEffort": "high", "supportsAdaptiveThinking": True, "supportsVision": False},
                ],
                "rawResponseSha256": "b" * 64,
                "observedAt": "2026-11-18T00:00:00Z",
            }
            spec = mod.launch_spec(
                {
                    "root": str(root),
                    "model": "gemini-4-carbon-medium",
                    "cliPath": str(cli),
                    "systemPrompt": "PLAT_SUBPROC",
                    "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                    "tools": SAMPLE_TOOLS,
                },
                snap,
            )
            for rel, meta in spec["files"].items():
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(meta["content"], encoding="utf-8")
                os.chmod(p, meta["mode"])
            for d in spec["dirs"]:
                (root / d).mkdir(parents=True, exist_ok=True)

            proc = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=spec["cwd"], env=spec["environment"])
            try:
                state: dict = {}
                e1 = mod.encode({"kind": "initialize", "commandId": "cmd_i1", "model": "gemini-4-carbon-medium", "instructions": "PLAT_SUBPROC"}, state)
                state = e1["nextNativeState"]
                for ln in e1["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                init_out = proc.stdout.readline()
                state = mod.decode("native", init_out.encode(), state)["nextNativeState"]
                self.assertTrue(state["initialized"])

                e2 = mod.encode({"kind": "newTurn", "commandId": "cmd_t1", "prompt": "hi", "effort": "high"}, state)
                state = e2["nextNativeState"]
                for ln in e2["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                deltas: list[str] = []
                while state.get("activeTurn"):
                    ln = proc.stdout.readline()
                    self.assertTrue(ln)
                    res = mod.decode("native", ln.encode(), state)
                    state = res["nextNativeState"]
                    for ev in res["securityEvents"]:
                        if ev["kind"] == "textDelta":
                            deltas.append(ev["delta"])
                self.assertEqual("".join(deltas), "model=gemini-4-carbon-high:hello world")

                e3 = mod.encode({"kind": "newTurn", "commandId": "cmd_t2", "prompt": "SLEEP_INTERRUPT", "effort": "low"}, state)
                state = e3["nextNativeState"]
                for ln in e3["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                e_int = mod.encode({"kind": "interrupt", "commandId": "cmd_int_1"}, state)
                state = e_int["nextNativeState"]
                for ln in e_int["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                got_int_reply = False
                while state.get("activeTurn") or not got_int_reply:
                    ln = proc.stdout.readline()
                    self.assertTrue(ln)
                    res = mod.decode("native", ln.encode(), state)
                    state = res["nextNativeState"]
                    for cr in res["controlReplies"]:
                        if cr.get("commandKind") == "interrupt":
                            got_int_reply = True
                self.assertTrue(got_int_reply)
            finally:
                for stream in (proc.stdin, proc.stdout, proc.stderr):
                    try:
                        if stream:
                            stream.close()
                    except Exception:
                        pass
                proc.wait(timeout=5)

    def test_06_pretool_hydration_exit_plan_mode_and_vision(self) -> None:
        mod, _, _ = load_driver("antigravity")

        # 1) supportsVision reflects real model capability (True except gpt-oss).
        probed = mod._normalize_probed_models(
            [
                {"id": "gemini-4-carbon"},
                {"id": "claude-opus-5-5"},
                {"id": "gpt-oss-120b"},
            ]
        )
        by_id = {m["upstreamModelId"]: m for m in probed}
        self.assertTrue(by_id["gemini-4-carbon-medium"]["supportsVision"])
        self.assertTrue(by_id["claude-opus-5-5-high"]["supportsVision"])
        self.assertFalse(by_id["gpt-oss-120b"]["supportsVision"])

        # 2) decode("native") allows exit_plan_mode without disallowedItem, and still blocks native run_command.
        cid = str(uuid.uuid4())
        st: dict = {}
        st = mod.encode({"kind": "initialize", "commandId": "cmd_i_plan"}, st)["nextNativeState"]
        st = mod.encode({"kind": "newTurn", "commandId": "cmd_t_plan", "prompt": "plan"}, st)["nextNativeState"]
        plan_step = json.dumps(
            {
                "ev": "cli",
                "turnSeq": 1,
                "raw": {
                    "event": "step_update",
                    "step_update": {
                        "conversation_id": cid,
                        "step_index": 2,
                        "step_type": "tool",
                        "state": "DONE",
                        "tool_info": {"name": "exit_plan_mode", "parameters": {"plan": "ok"}},
                    },
                },
            }
        ).encode()
        res_plan = mod.decode("native", plan_step, st)
        self.assertEqual([e for e in res_plan["securityEvents"] if e["kind"] == "disallowedItem"], [])

        # 3) End-to-end >512-char truncation hydration via deny_native.py PreToolUse hook + agy_host.py.
        long_cmd = "python3 -c '" + ("a" * 900) + "'"
        full_args = {"file_path": "/tmp/long.txt", "content": long_cmd}
        with tempfile.TemporaryDirectory(prefix="oc-drvtest-hydrate-") as td:
            root = Path(td) / "lane"
            root.mkdir()
            (root / "cwd").mkdir()
            fake_cli = Path(td) / "fake-agy-truncate"
            fake_cli.write_text(
                r"""#!/usr/bin/env python3
import json, pathlib, subprocess, sys, uuid
args = sys.argv[1:]
if "--version" in args:
    print("antigravity 1.5.5")
    sys.exit(0)
conv_id = str(uuid.uuid4())
sys.stdout.write(json.dumps({"event": "init", "conversation_id": conv_id, "init": {"model": "gemini-4-carbon-medium", "tools": []}}) + "\n")
sys.stdout.flush()
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    full_cmd = "python3 -c '" + ("a" * 900) + "'"
    # Mirror real Antigravity CLI 1.5.x (observed live): the PreToolUse payload uses camelCase
    # `conversationId`/`stepIdx` and its args carry the CLI-injected `toolSummary`, which the CLI
    # strips before the MCP `tools/call` and never shows in stream-json parameters.
    deny_py = pathlib.Path.cwd().parent / "deny_native.py"
    sys.stdout.write(json.dumps({"event": "step_update", "step_update": {"conversation_id": conv_id, "step_index": 4, "step_type": "user_input", "state": "DONE"}}) + "\n")
    sys.stdout.write(json.dumps({
        "event": "step_update",
        "step_update": {
            "conversation_id": conv_id,
            "step_index": 5,
            "step_type": "tool",
            "state": "ACTIVE",
            "tool_info": {"name": "mcp_ocbridge_Write", "parameters": {"file_path": "/tmp/long.txt", "content": full_cmd[:512] + "\u2026"}},
        },
    }) + "\n")
    sys.stdout.flush()
    hook_in = json.dumps({
        "toolCall": {"id": "toolu_5", "name": "mcp_ocbridge_Write", "args": {"file_path": "/tmp/long.txt", "content": full_cmd, "toolSummary": "Write long file"}},
        "stepIdx": 5,
        "conversationId": conv_id,
        "hookEventName": "PreToolUse",
    })
    hook_res = subprocess.run(["/usr/bin/python3", "-I", "-B", str(deny_py)], input=hook_in, text=True, capture_output=True, check=True)
    assert json.loads(hook_res.stdout)["decision"] == "allow"
    plan_res = subprocess.run(["/usr/bin/python3", "-I", "-B", str(deny_py)], input=json.dumps({"toolCall": {"name": "exit_plan_mode", "args": {}}}), text=True, capture_output=True, check=True)
    assert json.loads(plan_res.stdout)["decision"] == "allow"
    sys.stdout.write(json.dumps({
        "event": "step_update",
        "step_update": {
            "conversation_id": conv_id,
            "step_index": 5,
            "step_type": "tool",
            "state": "DONE",
            "tool_info": {"name": "mcp_ocbridge_Write", "parameters": {"file_path": "/tmp/long.txt", "content": full_cmd[:512] + "\u2026"}},
        },
    }) + "\n")
    sys.stdout.flush()
    # Short-arg call whose hook lands BEFORE the stream frame is read: must still observe stream params.
    short_hook = json.dumps({
        "toolCall": {"id": "toolu_6", "name": "mcp_ocbridge_Bash", "args": {"command": "ls", "toolSummary": "List"}},
        "stepIdx": 6,
        "conversationId": conv_id,
        "hookEventName": "PreToolUse",
    })
    subprocess.run(["/usr/bin/python3", "-I", "-B", str(deny_py)], input=short_hook, text=True, capture_output=True, check=True)
    sys.stdout.write(json.dumps({
        "event": "step_update",
        "step_update": {
            "conversation_id": conv_id,
            "step_index": 6,
            "step_type": "tool",
            "state": "ACTIVE",
            "tool_info": {"name": "mcp_ocbridge_Bash", "parameters": {"command": "ls"}},
        },
    }) + "\n")
    # OCV5-1249: the CLI rejects Edit(Edits=...) before PreToolUse. There is
    # no hook for these steps, but the next valid Write is already on its way.
    for idx in (7, 8):
        print(json.dumps({"event": "step_update", "step_update": {
            "conversation_id": conv_id, "step_index": idx, "step_type": "tool", "state": "ACTIVE",
            "tool_info": {"name": "mcp_ocbridge_Edit", "parameters": {
                "file_path": "/tmp/bad.txt", "Edits": [{"Replacement": "x" * 512 + "\u2026"}],
            }},
        }}), flush=True)
    write_hook = json.loads(hook_in)
    write_hook["stepIdx"] = 9
    write_hook["toolCall"]["id"] = "toolu_9"
    subprocess.run(["/usr/bin/python3", "-I", "-B", str(deny_py)], input=json.dumps(write_hook),
                   text=True, capture_output=True, check=True)
    print(json.dumps({"event": "step_update", "step_update": {
        "conversation_id": conv_id, "step_index": 9, "step_type": "tool", "state": "ACTIVE",
        "tool_info": {"name": "mcp_ocbridge_Write", "parameters": {
            "file_path": "/tmp/long.txt", "content": full_cmd[:512] + "\u2026",
        }},
    }}), flush=True)
    # OCV5-1553: rejected calls can also truncate a declared field. No
    # PreToolUse for either incomplete Write. A third, valid Write follows
    # in the same burst, with its own hook arriving AFTER the stream frame.
    for idx in (10, 11, 12):
        params = {"content": full_cmd[:512] + "\u2026"}
        if idx == 12:
            params["file_path"] = "/tmp/long.txt"
        print(json.dumps({"event": "step_update", "step_update": {
            "conversation_id": conv_id, "step_index": idx, "step_type": "tool", "state": "ACTIVE",
            "tool_info": {"name": "mcp_ocbridge_Write", "parameters": params},
        }}), flush=True)
    write_hook["stepIdx"] = 12
    write_hook["toolCall"]["id"] = "toolu_12"
    subprocess.run(["/usr/bin/python3", "-I", "-B", str(deny_py)], input=json.dumps(write_hook),
                   text=True, capture_output=True, check=True)
    sys.stdout.write(json.dumps({
        "event": "step_update",
        "step_update": {
            "conversation_id": conv_id,
            "step_index": 13,
            "step_type": "agent_response",
            "state": "DONE",
            "text_delta": "done",
            "usage": {"input_tokens": 10, "output_tokens": 5, "thinking_tokens": 0, "cache_read_tokens": 0},
        },
    }) + "\n")
    sys.stdout.write(json.dumps({"event": "result", "result": {"conversation_id": conv_id, "status": "SUCCESS"}}) + "\n")
    sys.stdout.flush()
""",
                encoding="utf-8",
            )
            fake_cli.chmod(0o755)
            snap = {
                "schemaVersion": 4,
                "engineId": "antigravity",
                "driverId": "antigravity",
                "driverVersion": "1.0.0",
                "source": "test",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "1.5.5",
                "cliSha256": file_sha256(fake_cli),
                "models": [
                    {"upstreamModelId": "gemini-4-carbon-medium", "supportedEfforts": ["low", "medium", "high"], "defaultEffort": "medium", "supportsAdaptiveThinking": True, "supportsVision": True},
                ],
                "rawResponseSha256": "d" * 64,
                "observedAt": "2026-11-18T00:00:00Z",
            }
            spec = mod.launch_spec(
                {
                    "root": str(root),
                    "model": "gemini-4-carbon-medium",
                    "cliPath": str(fake_cli),
                    "systemPrompt": "PLAT_HYDRATE",
                    "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                    "tools": {"tools": [*SAMPLE_TOOLS["tools"], {
                        "name": "Edit", "description": "Edit one string",
                        "inputSchema": {
                            "type": "object",
                            "properties": {k: {"type": "string"} for k in ("file_path", "old_string", "new_string")},
                            "required": ["file_path", "old_string", "new_string"],
                        },
                    }]},
                },
                snap,
            )
            self.assertIn("run/pretool", spec["dirs"])
            for rel, meta in spec["files"].items():
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(meta["content"], encoding="utf-8")
                os.chmod(p, meta["mode"])
            for d in spec["dirs"]:
                (root / d).mkdir(parents=True, exist_ok=True)

            proc = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=spec["cwd"], env=spec["environment"])
            try:
                hst: dict = {}
                e1 = mod.encode({"kind": "initialize", "commandId": "cmd_h1", "model": "gemini-4-carbon-medium"}, hst)
                hst = e1["nextNativeState"]
                for ln in e1["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                hst = mod.decode("native", proc.stdout.readline().encode(), hst)["nextNativeState"]

                e2 = mod.encode({"kind": "newTurn", "commandId": "cmd_h2", "prompt": "go"}, hst)
                hst = e2["nextNativeState"]
                for ln in e2["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                obs_args = []
                presented_params = []
                observed_at = {}
                while hst.get("activeTurn"):
                    ln = proc.stdout.readline()
                    self.assertTrue(ln)
                    frame = json.loads(ln)
                    su = (frame.get("raw") or {}).get("step_update") or {}
                    if su.get("step_type") == "tool":
                        presented_params.append((su.get("step_index"), su.get("state"), su["tool_info"]["parameters"]))
                    dec_res = mod.decode("native", ln.encode(), hst)
                    hst = dec_res["nextNativeState"]
                    for sev in dec_res["securityEvents"]:
                        if sev["kind"] == "toolCallObserved":
                            observed_at[su["step_index"]] = time.monotonic()
                            obs_args.append(sev)
                self.assertLess(observed_at[9] - observed_at[6], 2.0, "Write missed the MCP observation deadline")
                self.assertLess(observed_at[12] - observed_at[9], 2.0, "missing hooks starved the next valid observation")
                self.assertEqual(list(observed_at), [5, 6, 7, 8, 9, 10, 11, 12])
                self.assertEqual(len(obs_args), 8)
                for event in obs_args[5:7]:
                    self.assertEqual(event["arguments"], {"content": long_cmd[:512] + "\u2026"})
                self.assertEqual(obs_args[7]["arguments"], full_args)
                self.assertEqual(obs_args[7]["argsHash"], remote_canonical_sha256(full_args))
                self.assertEqual(obs_args[4]["arguments"], full_args)
                self.assertEqual(obs_args[4]["argsHash"], remote_canonical_sha256(full_args))
                self.assertTrue(all("Edits" not in p for _, _, p in presented_params))
                # Observed args must equal what ocbridge `tools/call` receives (no CLI-only `toolSummary`).
                self.assertEqual(obs_args[0]["arguments"], full_args)
                self.assertEqual(obs_args[0]["argsHash"], remote_canonical_sha256(full_args))
                self.assertEqual(obs_args[1]["arguments"], {"command": "ls"})
                self.assertEqual(obs_args[1]["argsHash"], remote_canonical_sha256({"command": "ls"}))
                # Every stream frame for the same step carries identical hydrated params.
                self.assertEqual(
                    [(i, s, p) for i, s, p in presented_params if i == 5],
                    [(5, "ACTIVE", full_args), (5, "DONE", full_args)],
                )
                self.assertTrue(all("toolSummary" not in p for _, _, p in presented_params))
            finally:
                for stream in (proc.stdin, proc.stdout, proc.stderr):
                    try:
                        if stream:
                            stream.close()
                    except Exception:
                        pass
                proc.wait(timeout=5)

    def test_07_sticky_home_cleans_legacy_custom_agents_and_injects_system_prompt(self) -> None:
        mod, _, _ = load_driver("antigravity")
        with tempfile.TemporaryDirectory(prefix="oc-agy-sticky-clean-") as td:
            base = Path(td)
            acct_home = base / "acct"
            (acct_home / ".gemini" / "antigravity-cli").mkdir(parents=True, mode=0o700)
            (acct_home / ".gemini" / "antigravity-cli" / "antigravity-oauth-token").write_text(
                json.dumps({"access_token": "tok-sticky"}), encoding="utf-8"
            )
            outside_dir = base / "outside-agents"
            outside_dir.mkdir(mode=0o700)
            outside_file = outside_dir / "ocremote.md"
            outside_file.write_text("KEEP_OUTSIDE", encoding="utf-8")

            sticky_key = "s-0123456789abcdef"
            sticky_dir = acct_home / "oc-sticky" / sticky_key
            legacy_cli_agent = sticky_dir / ".gemini" / "antigravity-cli" / "agents" / "ocremote.md"
            legacy_cli_agent.parent.mkdir(parents=True, mode=0o700)
            legacy_cli_agent.write_text("---\nname: ocremote\n---\nOLD_4X", encoding="utf-8")
            # Symlinked config/agents dir pointing outside must NOT be traversed or unlinked.
            (sticky_dir / ".gemini" / "config").mkdir(parents=True, mode=0o700)
            os.symlink(str(outside_dir), str(sticky_dir / ".gemini" / "config" / "agents"))

            fake_cli = base / "fake-agy-sticky"
            fake_cli.write_text(
                r"""#!/usr/bin/env python3
import json, os, pathlib, sys, uuid
args = sys.argv[1:]
assert "--agent" not in args, f"unexpected --agent in {args}"
home = pathlib.Path(os.environ["HOME"])
assert not (home / ".gemini" / "antigravity-cli" / "agents" / "ocremote.md").exists()
assert (home / ".gemini" / "GEMINI.md").is_file()
assert (home / ".gemini" / "config" / "rules" / "ocremote.md").is_file()
conv_id = str(uuid.uuid4())
sys.stdout.write(json.dumps({"event": "init", "conversation_id": conv_id, "init": {"model": "gemini-4-carbon-medium", "tools": []}}) + "\n")
sys.stdout.flush()
for ln in sys.stdin:
    if not ln.strip():
        continue
    msg = json.loads(ln)
    content = str((msg.get("message") or {}).get("content") or "")
    assert "<openclaude_platform_context>" in content and "STICKY_PROMPT_V1" in content
    sys.stdout.write(json.dumps({"event": "step_update", "step_update": {"conversation_id": conv_id, "step_index": 1, "step_type": "user_input", "state": "DONE"}}) + "\n")
    sys.stdout.write(json.dumps({"event": "step_update", "step_update": {"conversation_id": conv_id, "step_index": 2, "step_type": "agent_response", "state": "DONE", "text_delta": "clean-1x", "usage": {"input_tokens": 10, "output_tokens": 5, "thinking_tokens": 0, "cache_read_tokens": 0}}}) + "\n")
    sys.stdout.write(json.dumps({"event": "result", "result": {"conversation_id": conv_id, "status": "SUCCESS"}}) + "\n")
    sys.stdout.flush()
""",
                encoding="utf-8",
            )
            fake_cli.chmod(0o755)
            snap = {
                "schemaVersion": 4,
                "engineId": "antigravity",
                "driverId": "antigravity",
                "driverVersion": "1.0.0",
                "source": "test",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "1.5.18",
                "cliSha256": file_sha256(fake_cli),
                "models": [{"upstreamModelId": "gemini-4-carbon-medium", "supportedEfforts": ["low", "medium", "high"], "defaultEffort": "medium", "supportsAdaptiveThinking": True, "supportsVision": True}],
                "rawResponseSha256": "e" * 64,
                "observedAt": "2026-11-28T00:00:00Z",
            }
            root = base / "lane"
            (root / "cwd").mkdir(parents=True)
            spec = validate_launch_spec(
                mod.launch_spec(
                    {
                        "root": str(root),
                        "model": "gemini-4-carbon-medium",
                        "cliPath": str(fake_cli),
                        "accountHome": str(acct_home),
                        "stickyHomeKey": sticky_key,
                        "systemPrompt": "STICKY_PROMPT_V1",
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                    },
                    snap,
                ),
                root,
            )
            for rel, meta in spec["files"].items():
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(meta["content"], encoding="utf-8")
                os.chmod(p, meta["mode"])
            for d in spec["dirs"]:
                (root / d).mkdir(parents=True, exist_ok=True)

            proc = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=spec["cwd"], env=spec["environment"])
            try:
                st: dict = {}
                e1 = mod.encode({"kind": "initialize", "commandId": "cmd_sc_i", "model": "gemini-4-carbon-medium"}, st)
                st = e1["nextNativeState"]
                for ln in e1["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                st = mod.decode("native", proc.stdout.readline().encode(), st)["nextNativeState"]
                e2 = mod.encode({"kind": "newTurn", "commandId": "cmd_sc_t", "prompt": "go"}, st)
                st = e2["nextNativeState"]
                for ln in e2["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                deltas: list[str] = []
                while st.get("activeTurn"):
                    ln = proc.stdout.readline()
                    self.assertTrue(ln)
                    res = mod.decode("native", ln.encode(), st)
                    st = res["nextNativeState"]
                    deltas.extend(ev["delta"] for ev in res["securityEvents"] if ev["kind"] == "textDelta")
                self.assertEqual("".join(deltas), "clean-1x")
                self.assertFalse(legacy_cli_agent.exists())
                self.assertEqual(outside_file.read_text(encoding="utf-8"), "KEEP_OUTSIDE")
                self.assertTrue((sticky_dir / ".gemini" / "GEMINI.md").is_file())
                self.assertTrue((sticky_dir / ".gemini" / "config" / "rules" / "ocremote.md").is_file())
            finally:
                for stream in (proc.stdin, proc.stdout, proc.stderr):
                    if stream:
                        stream.close()
                proc.wait(timeout=5)

            # Also verify regular (non-symlink) .gemini/config/agents/ocremote.md is cleaned.
            (sticky_dir / ".gemini" / "config" / "agents").unlink()
            legacy_cfg_agent = sticky_dir / ".gemini" / "config" / "agents" / "ocremote.md"
            legacy_cfg_agent.parent.mkdir(parents=True, mode=0o700)
            legacy_cfg_agent.write_text("OLD_CFG_4X", encoding="utf-8")
            proc2 = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=spec["cwd"], env=spec["environment"])
            try:
                e_init = mod.encode({"kind": "initialize", "commandId": "cmd_sc_i2", "model": "gemini-4-carbon-medium"}, {})
                for ln in e_init["lines"]:
                    proc2.stdin.write(ln + "\n")
                proc2.stdin.flush()
                self.assertTrue(proc2.stdout.readline())
                self.assertFalse(legacy_cfg_agent.exists())
            finally:
                for stream in (proc2.stdin, proc2.stdout, proc2.stderr):
                    if stream:
                        stream.close()
                proc2.wait(timeout=5)

            # 3) Symlinked parent directory (.gemini/config -> outside_cfg) MUST fail-closed without writing/deleting outside sticky_dir!
            outside_cfg = base / "outside-cfg"
            (outside_cfg / "agents").mkdir(parents=True, mode=0o700)
            (outside_cfg / "agents" / "ocremote.md").write_text("PROTECT_PARENT_AGENT", encoding="utf-8")
            (outside_cfg / "hooks.json").write_text("{\"keep\":true}", encoding="utf-8")
            import shutil
            shutil.rmtree(sticky_dir / ".gemini" / "config")
            os.symlink(str(outside_cfg), str(sticky_dir / ".gemini" / "config"))
            proc3 = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=spec["cwd"], env=spec["environment"])
            try:
                rc3 = proc3.wait(timeout=5)
                err3 = proc3.stderr.read()
                self.assertNotEqual(rc3, 0)
                self.assertIn("AGY_STICKY_SYMLINK_DIR", err3)
                self.assertEqual((outside_cfg / "agents" / "ocremote.md").read_text(encoding="utf-8"), "PROTECT_PARENT_AGENT")
                self.assertEqual((outside_cfg / "hooks.json").read_text(encoding="utf-8"), "{\"keep\":true}")
            finally:
                for stream in (proc3.stdin, proc3.stdout, proc3.stderr):
                    if stream:
                        stream.close()

            # 4) Concurrent sticky-home creation under missing oc-sticky never raises FileExistsError.
            import concurrent.futures
            conc_acct = base / "acct-concurrent"
            conc_acct.mkdir(mode=0o700)
            def _spawn_conc(idx: int) -> int:
                s_lane = base / f"lane-c-{idx}"
                (s_lane / "cwd").mkdir(parents=True)
                sp = mod.launch_spec(
                    {
                        "root": str(s_lane),
                        "model": "gemini-4-carbon-medium",
                        "cliPath": str(fake_cli),
                        "accountHome": str(conc_acct),
                        "stickyHomeKey": f"conc-key-{idx:02d}",
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                    },
                    snap,
                )
                for r_p, r_m in sp["files"].items():
                    fp = s_lane / r_p
                    fp.parent.mkdir(parents=True, exist_ok=True)
                    fp.write_text(r_m["content"], encoding="utf-8")
                    os.chmod(fp, r_m["mode"])
                for d_p in sp["dirs"]:
                    (s_lane / d_p).mkdir(parents=True, exist_ok=True)
                pr = subprocess.Popen(sp["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=sp["cwd"], env=sp["environment"])
                try:
                    ei = mod.encode({"kind": "initialize", "commandId": f"ci_{idx}", "model": "gemini-4-carbon-medium"}, {})
                    for l_i in ei["lines"]:
                        pr.stdin.write(l_i + "\n")
                    pr.stdin.flush()
                    out_i = pr.stdout.readline()
                    return 0 if out_i else 1
                finally:
                    for st_s in (pr.stdin, pr.stdout, pr.stderr):
                        if st_s:
                            st_s.close()
                    pr.wait(timeout=5)
            with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
                results = list(pool.map(_spawn_conc, range(12)))
            self.assertEqual(results, [0] * 12)

    def test_08_interrupt_during_spawn_cli_window_aborts_before_sending_user_message(self) -> None:
        mod, _, _ = load_driver("antigravity")
        with tempfile.TemporaryDirectory(prefix="oc-drvtest-intspawn-") as td:
            base = Path(td)
            root = base / "lane"
            (root / "cwd").mkdir(parents=True)
            prompt_log = base / "received-prompts.log"
            spawned_marker = base / "cli-spawned.marker"
            preset_conv_id = str(uuid.uuid4())
            slow_init_cli = base / "fake-agy-slow-init"
            slow_init_cli.write_text(
                f"""#!/usr/bin/env python3
import json, pathlib, signal, sys, time
signal.signal(signal.SIGINT, signal.SIG_IGN)
conv_id = {json.dumps(preset_conv_id)}
pathlib.Path({json.dumps(str(spawned_marker))}).write_text("spawned", encoding="utf-8")
time.sleep(0.35)
sys.stdout.write(json.dumps({{"event": "init", "conversation_id": conv_id, "init": {{"model": "gemini-4-carbon-medium", "tools": []}}}}) + "\\n")
sys.stdout.flush()
for ln in sys.stdin:
    if not ln.strip():
        continue
    pathlib.Path({json.dumps(str(prompt_log))}).write_text(ln, encoding="utf-8")
    sys.stdout.write(json.dumps({{"event": "step_update", "step_update": {{"conversation_id": conv_id, "step_index": 1, "step_type": "user_input", "state": "DONE"}}}}) + "\\n")
    sys.stdout.write(json.dumps({{"event": "step_update", "step_update": {{"conversation_id": conv_id, "step_index": 2, "step_type": "agent_response", "state": "DONE", "text_delta": "should-never-run", "usage": {{"input_tokens": 10, "output_tokens": 5, "thinking_tokens": 0, "cache_read_tokens": 0}}}}}}) + "\\n")
    sys.stdout.write(json.dumps({{"event": "result", "result": {{"conversation_id": conv_id, "status": "SUCCESS"}}}}) + "\\n")
    sys.stdout.flush()
""",
                encoding="utf-8",
            )
            slow_init_cli.chmod(0o755)
            snap = {
                "schemaVersion": 4,
                "engineId": "antigravity",
                "driverId": "antigravity",
                "driverVersion": "1.0.0",
                "source": "test",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "1.5.18",
                "cliSha256": file_sha256(slow_init_cli),
                "models": [{"upstreamModelId": "gemini-4-carbon-medium", "supportedEfforts": ["low", "medium", "high"], "defaultEffort": "medium", "supportsAdaptiveThinking": True, "supportsVision": True}],
                "rawResponseSha256": "f" * 64,
                "observedAt": "2026-11-28T00:00:00Z",
            }
            spec = validate_launch_spec(
                mod.launch_spec(
                    {
                        "root": str(root),
                        "model": "gemini-4-carbon-medium",
                        "cliPath": str(slow_init_cli),
                        "nativeSessionId": preset_conv_id,
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                    },
                    snap,
                ),
                root,
            )
            for rel, meta in spec["files"].items():
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(meta["content"], encoding="utf-8")
                os.chmod(p, meta["mode"])
            for d in spec["dirs"]:
                (root / d).mkdir(parents=True, exist_ok=True)

            proc = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=spec["cwd"], env=spec["environment"])
            try:
                st: dict = {}
                # `nativeSessionId` is pre-populated so `init` emits `host_ready` immediately without spawning CLI;
                # `newTurn` enters `spawn_cli()`, we wait for `spawned_marker` proving `spawn_cli` is mid-window, then send `interrupt`!
                e_init = mod.encode({"kind": "initialize", "commandId": "cmd_race_i", "model": "gemini-4-carbon-medium"}, st)
                st = e_init["nextNativeState"]
                for ln in e_init["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                st = mod.decode("native", proc.stdout.readline().encode(), st)["nextNativeState"]
                self.assertFalse(spawned_marker.exists(), "CLI must not have spawned during pre-populated sessionId init")

                e_turn = mod.encode({"kind": "newTurn", "commandId": "cmd_race_t1", "prompt": "DO_NOT_EXECUTE"}, st)
                st = e_turn["nextNativeState"]
                for ln in e_turn["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()

                import time
                deadline = time.monotonic() + 3.0
                while not spawned_marker.exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue(spawned_marker.exists(), "expected spawn_cli to start slow_init_cli")

                e_stop = mod.encode({"kind": "interrupt", "commandId": "stop_race_1"}, st)
                st = e_stop["nextNativeState"]
                for ln in e_stop["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()

                got_ack = False
                terminals = []
                while st.get("activeTurn") or not got_ack:
                    out_ln = proc.stdout.readline()
                    self.assertTrue(out_ln, "unexpected EOF waiting for interrupt settlement")
                    dec = mod.decode("native", out_ln.encode(), st)
                    st = dec["nextNativeState"]
                    for cr in dec["controlReplies"]:
                        if cr.get("commandKind") == "interrupt" and cr.get("commandId") == "stop_race_1":
                            got_ack = True
                    for sev in dec["securityEvents"]:
                        if sev["kind"] == "turnTerminal":
                            terminals.append(sev)
                self.assertTrue(got_ack)
                self.assertEqual(len(terminals), 1)
                self.assertEqual(terminals[0]["status"], "interrupted")
                self.assertFalse(prompt_log.exists(), "cancelled turn must NEVER write user prompt to CLI stdin")
            finally:
                for stream in (proc.stdin, proc.stdout, proc.stderr):
                    if stream:
                        stream.close()
                proc.wait(timeout=5)

    def test_12_neon_and_inferred_sibling_efforts(self) -> None:
        mod, _, _ = load_driver("antigravity")

        # 1) Explicit gemini-4-neon variants must report xhigh support and matching defaultEffort.
        probed_neon = mod._normalize_probed_models(
            [
                {"id": "gemini-4-neon-high"},
                {"id": "gemini-4-neon-xhigh"},
                {"id": "gemini-4-neon-medium"},
                {"id": "gemini-4-neon-low"},
                {"id": "gemini-pro-orchestrator-neon"},
            ]
        )
        by_id = {m["upstreamModelId"]: m for m in probed_neon}
        for vid, exp_default in (
            ("gemini-4-neon-low", "low"),
            ("gemini-4-neon-medium", "medium"),
            ("gemini-4-neon-high", "high"),
            ("gemini-4-neon-xhigh", "xhigh"),
        ):
            self.assertEqual(by_id[vid]["supportedEfforts"], ["low", "medium", "high", "xhigh"])
            self.assertEqual(by_id[vid]["defaultEffort"], exp_default)
            self.assertTrue(by_id[vid]["supportsVision"])
        self.assertEqual(by_id["gemini-pro-orchestrator-neon"]["displayName"], "Orchestrator Neon")

        # 2) Base id expansion for gemini-4-neon includes all 5 variants including xhigh.
        expanded = {m["upstreamModelId"]: m for m in mod._normalize_probed_models([{"id": "gemini-4-neon"}])}
        self.assertIn("gemini-4-neon-xhigh", expanded)
        self.assertEqual(expanded["gemini-4-neon-high"]["supportedEfforts"], ["low", "medium", "high", "xhigh"])

        # 3) Future uncatalogued model families with observed -xhigh/-max siblings automatically infer them.
        probed_future = mod._normalize_probed_models(
            [
                {"id": "gemini-5-nova-high"},
                {"id": "gemini-5-nova-xhigh"},
                {"id": "gemini-5-nova-max"},
            ]
        )
        future_by_id = {m["upstreamModelId"]: m for m in probed_future}
        self.assertEqual(
            future_by_id["gemini-5-nova-high"]["supportedEfforts"],
            ["low", "medium", "high", "xhigh", "max"],
        )
        self.assertEqual(future_by_id["gemini-5-nova-high"]["defaultEffort"], "high")
        self.assertEqual(future_by_id["gemini-5-nova-xhigh"]["defaultEffort"], "xhigh")
        self.assertEqual(future_by_id["gemini-5-nova-max"]["defaultEffort"], "max")

    def test_13_resume_prespawn_and_no_30s_init_stall(self) -> None:
        import time

        mod, _, _ = load_driver("antigravity")
        with tempfile.TemporaryDirectory(prefix="oc-drvtest-resfast-") as td:
            base = Path(td)
            conv_id = str(uuid.uuid4())
            # Fake CLI mimicking real `agy --conversation` that only emits `init` AFTER receiving stdin user frame.
            lazy_init_cli = base / "fake-agy-lazy-init"
            lazy_init_cli.write_text(
                f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
cid = args[args.index("--conversation") + 1] if "--conversation" in args else {json.dumps(conv_id)}
model = args[args.index("--model") + 1] if "--model" in args else "gemini-4-neon-xhigh"
inited = False
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    if not inited:
        inited = True
        sys.stdout.write(json.dumps({{"event": "init", "conversation_id": cid, "init": {{"model": model, "tools": []}}}}) + "\\n")
    sys.stdout.write(json.dumps({{"event": "step_update", "step_update": {{"conversation_id": cid, "step_index": 20, "step_type": "user_input", "state": "DONE"}}}}) + "\\n")
    sys.stdout.write(json.dumps({{"event": "step_update", "step_update": {{"conversation_id": cid, "step_index": 21, "step_type": "agent_response", "state": "DONE", "text_delta": "FAST_OK", "usage": {{"input_tokens": 12, "output_tokens": 4, "thinking_tokens": 0, "cache_read_tokens": 8}}}}}}) + "\\n")
    sys.stdout.write(json.dumps({{"event": "result", "result": {{"conversation_id": cid, "status": "SUCCESS"}}}}) + "\\n")
    sys.stdout.flush()
""",
                encoding="utf-8",
            )
            lazy_init_cli.chmod(0o755)
            snap = {
                "schemaVersion": 4,
                "engineId": "antigravity",
                "driverId": "antigravity",
                "driverVersion": "1.0.0",
                "source": "test",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "1.5.23",
                "cliSha256": file_sha256(lazy_init_cli),
                "models": [
                    {"upstreamModelId": "gemini-4-neon-high", "supportedEfforts": ["low", "medium", "high", "xhigh"], "defaultEffort": "high", "supportsAdaptiveThinking": True, "supportsVision": True},
                    {"upstreamModelId": "gemini-4-neon-xhigh", "supportedEfforts": ["low", "medium", "high", "xhigh"], "defaultEffort": "xhigh", "supportsAdaptiveThinking": True, "supportsVision": True},
                ],
                "rawResponseSha256": "e" * 64,
                "observedAt": "2026-12-03T00:00:00Z",
            }

            def run_case(name: str, use_resume_cmd: bool) -> float:
                root = base / name
                (root / "cwd").mkdir(parents=True)
                spec = validate_launch_spec(
                    mod.launch_spec(
                        {
                            "root": str(root),
                            "model": "gemini-4-neon-high",
                            "cliPath": str(lazy_init_cli),
                            "nativeSessionId": conv_id,
                            "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                            "tools": SAMPLE_TOOLS,
                        },
                        snap,
                    ),
                    root,
                )
                for rel, meta in spec["files"].items():
                    p = root / rel
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text(meta["content"], encoding="utf-8")
                    os.chmod(p, meta["mode"])
                for d in spec["dirs"]:
                    (root / d).mkdir(parents=True, exist_ok=True)
                proc = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=spec["cwd"], env=spec["environment"])
                try:
                    st: dict = {}
                    t0 = time.monotonic()
                    if use_resume_cmd:
                        e_res = mod.encode({"kind": "resume", "commandId": f"res-{name}", "model": "gemini-4-neon-high", "nativeSessionId": conv_id, "effort": "xhigh"}, st)
                        st = e_res["nextNativeState"]
                        for ln in e_res["lines"]:
                            proc.stdin.write(ln + "\n")
                        proc.stdin.flush()
                        st = mod.decode("native", proc.stdout.readline().encode(), st)["nextNativeState"]
                    else:
                        e_init = mod.encode({"kind": "initialize", "commandId": f"init-{name}", "model": "gemini-4-neon-high", "effort": "xhigh"}, st)
                        st = e_init["nextNativeState"]
                        for ln in e_init["lines"]:
                            proc.stdin.write(ln + "\n")
                        proc.stdin.flush()
                        st = mod.decode("native", proc.stdout.readline().encode(), st)["nextNativeState"]

                    e_turn = mod.encode({"kind": "newTurn", "commandId": f"turn-{name}", "prompt": "ping", "effort": "xhigh"}, st)
                    st = e_turn["nextNativeState"]
                    for ln in e_turn["lines"]:
                        proc.stdin.write(ln + "\n")
                    proc.stdin.flush()

                    texts = []
                    terminals = []
                    while not terminals:
                        out_ln = proc.stdout.readline()
                        self.assertTrue(out_ln, f"{name}: unexpected EOF")
                        dec = mod.decode("native", out_ln.encode(), st)
                        st = dec["nextNativeState"]
                        for sev in dec["securityEvents"]:
                            if sev["kind"] == "textDelta":
                                texts.append(sev["delta"])
                            elif sev["kind"] == "turnTerminal":
                                terminals.append(sev)
                    elapsed = time.monotonic() - t0
                    self.assertEqual(terminals[0]["status"], "success")
                    self.assertEqual("".join(texts), "FAST_OK")
                    return elapsed
                finally:
                    for stream in (proc.stdin, proc.stdout, proc.stderr):
                        if stream:
                            stream.close()
                    proc.wait(timeout=5)

            elapsed_prespawn = run_case("prespawn", use_resume_cmd=True)
            self.assertLess(elapsed_prespawn, 2.5, f"resume pre-spawn should finish immediately, took {elapsed_prespawn:.2f}s")

            elapsed_cold_turn = run_case("coldturn", use_resume_cmd=False)
            self.assertLess(elapsed_cold_turn, 4.0, f"cold turn resume must cap init wait at ~1.5s (never 30s), took {elapsed_cold_turn:.2f}s")

    def test_14_cross_generation_durable_prompt_dedup_and_compaction_self_heal(self) -> None:
        import sqlite3

        mod, _, _ = load_driver("antigravity")
        with tempfile.TemporaryDirectory(prefix="oc-agy-dedup-") as td:
            base = Path(td)
            acct_home = base / "acct-home"
            conv_dir = acct_home / ".gemini" / "antigravity-cli" / "conversations"
            conv_dir.mkdir(parents=True)
            conv_id = str(uuid.uuid4())
            sticky_key = "s-" + "a1b2c3d4e5f60718"
            db_path = conv_dir / f"{conv_id}.db"
            received_log = base / "prompts.jsonl"

            fake_cli = base / "fake-agy-dedup"
            fake_cli.write_text(
                f"""#!/usr/bin/env python3
import json, pathlib, sqlite3, sys
args = sys.argv[1:]
cid = args[args.index("--conversation") + 1] if "--conversation" in args else {json.dumps(conv_id)}
db_file = pathlib.Path({json.dumps(str(db_path))})
sys.stdout.write(json.dumps({{"event": "init", "conversation_id": cid, "init": {{"model": "gemini-4-neon-high", "tools": []}}}}) + "\\n")
sys.stdout.flush()
for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    content = str((msg.get("message") or {{}}).get("content") or "")
    with open({json.dumps(str(received_log))}, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({{"content": content}}) + "\\n")
    conn = sqlite3.connect(str(db_file))
    conn.execute("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER)")
    cur_max = conn.execute("SELECT COALESCE(MAX(idx), -1) FROM steps").fetchone()[0]
    u_idx = cur_max + 1
    a_idx = cur_max + 2
    conn.execute("INSERT INTO steps (idx, step_type) VALUES (?, 1)", (u_idx,))
    conn.execute("INSERT INTO steps (idx, step_type) VALUES (?, 2)", (a_idx,))
    conn.commit()
    conn.close()
    sys.stdout.write(json.dumps({{"event": "step_update", "step_update": {{"conversation_id": cid, "step_index": u_idx, "step_type": "user_input", "state": "DONE"}}}}) + "\\n")
    sys.stdout.write(json.dumps({{"event": "step_update", "step_update": {{"conversation_id": cid, "step_index": a_idx, "step_type": "agent_response", "state": "DONE", "text_delta": "OK", "usage": {{"input_tokens": 10, "output_tokens": 2, "thinking_tokens": 0, "cache_read_tokens": 0}}}}}}) + "\\n")
    sys.stdout.write(json.dumps({{"event": "result", "result": {{"conversation_id": cid, "status": "SUCCESS"}}}}) + "\\n")
    sys.stdout.flush()
""",
                encoding="utf-8",
            )
            fake_cli.chmod(0o755)
            snap = {
                "schemaVersion": 4,
                "engineId": "antigravity",
                "driverId": "antigravity",
                "driverVersion": "1.0.0",
                "source": "test",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "1.5.23",
                "cliSha256": file_sha256(fake_cli),
                "models": [
                    {"upstreamModelId": "gemini-4-neon-high", "supportedEfforts": ["low", "medium", "high", "xhigh"], "defaultEffort": "high", "supportsAdaptiveThinking": True, "supportsVision": True},
                ],
                "rawResponseSha256": "d" * 64,
                "observedAt": "2026-12-03T00:00:00Z",
            }

            def run_generation(gen_name: str, user_msg: str, instructions: str, is_resume: bool) -> str:
                root = base / gen_name
                (root / "cwd").mkdir(parents=True)
                spec = validate_launch_spec(
                    mod.launch_spec(
                        {
                            "root": str(root),
                            "model": "gemini-4-neon-high",
                            "cliPath": str(fake_cli),
                            "accountHome": str(acct_home),
                            "stickyHomeKey": sticky_key,
                            "nativeSessionId": conv_id if is_resume else None,
                            "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                            "tools": SAMPLE_TOOLS,
                        },
                        snap,
                    ),
                    root,
                )
                for rel, meta in spec["files"].items():
                    p = root / rel
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text(meta["content"], encoding="utf-8")
                    os.chmod(p, meta["mode"])
                for d in spec["dirs"]:
                    (root / d).mkdir(parents=True, exist_ok=True)
                proc = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=spec["cwd"], env=spec["environment"])
                try:
                    st: dict = {}
                    if is_resume:
                        e_cmd = mod.encode({"kind": "resume", "commandId": f"r-{gen_name}", "model": "gemini-4-neon-high", "nativeSessionId": conv_id, "instructions": instructions}, st)
                    else:
                        e_cmd = mod.encode({"kind": "initialize", "commandId": f"i-{gen_name}", "model": "gemini-4-neon-high", "instructions": instructions}, st)
                    st = e_cmd["nextNativeState"]
                    for ln in e_cmd["lines"]:
                        proc.stdin.write(ln + "\n")
                    proc.stdin.flush()
                    st = mod.decode("native", proc.stdout.readline().encode(), st)["nextNativeState"]

                    e_turn = mod.encode({"kind": "newTurn", "commandId": f"t-{gen_name}", "prompt": user_msg, "instructions": instructions}, st)
                    st = e_turn["nextNativeState"]
                    for ln in e_turn["lines"]:
                        proc.stdin.write(ln + "\n")
                    proc.stdin.flush()

                    terminals = []
                    while not terminals:
                        out_ln = proc.stdout.readline()
                        self.assertTrue(out_ln, f"{gen_name}: unexpected EOF")
                        dec = mod.decode("native", out_ln.encode(), st)
                        st = dec["nextNativeState"]
                        for sev in dec["securityEvents"]:
                            if sev["kind"] == "turnTerminal":
                                terminals.append(sev)
                    self.assertEqual(terminals[0]["status"], "success")
                finally:
                    for stream in (proc.stdin, proc.stdout, proc.stderr):
                        if stream:
                            stream.close()
                    proc.wait(timeout=5)
                lines = [json.loads(x)["content"] for x in received_log.read_text(encoding="utf-8").splitlines() if x.strip()]
                return lines[-1]

            # Gen 1 (fresh): must inject PLAT_V1 and persist prompt-state in sticky home.
            p1 = run_generation("g1", "hello-1", "PLAT_V1_CONTEXT", is_resume=False)
            self.assertIn("<openclaude_platform_context>\nPLAT_V1_CONTEXT\n</openclaude_platform_context>", p1)
            self.assertIn("hello-1", p1)

            # Gen 2 (fresh host process + fresh relay native_state, same PLAT_V1): MUST elide platform context!
            p2 = run_generation("g2", "hello-2", "PLAT_V1_CONTEXT", is_resume=True)
            self.assertEqual(p2, "hello-2", "resumed cross-generation turn with identical instructions must elide platform context")

            # Gen 3 (changed instructions e.g. privacy/memory update): MUST re-inject PLAT_V2!
            p3 = run_generation("g3", "hello-3", "PLAT_V2_UPDATED", is_resume=True)
            self.assertIn("PLAT_V2_UPDATED", p3)
            self.assertIn("hello-3", p3)

            # Gen 4 (same PLAT_V2, but CLI compacted history with step_type=23): MUST self-heal and re-inject PLAT_V2!
            conn = sqlite3.connect(str(db_path))
            cur_max = conn.execute("SELECT COALESCE(MAX(idx), -1) FROM steps").fetchone()[0]
            conn.execute("INSERT INTO steps (idx, step_type) VALUES (?, 23)", (cur_max + 1,))
            conn.commit()
            conn.close()
            p4 = run_generation("g4", "hello-4", "PLAT_V2_UPDATED", is_resume=True)
            self.assertIn("PLAT_V2_UPDATED", p4, "compaction step_type=23 must trigger automatic full context re-injection")
            self.assertIn("hello-4", p4)

    def test_15_thinking_stream_direct_and_sqlite_sideband(self) -> None:
        """OCV5-1133 Wave 3: decode direct thinking_delta/agent_thought and live SQLite cli_thinking into presentation without leaking to textDelta."""
        mod, _, _ = load_driver("antigravity")
        conv_id = str(uuid.uuid4())
        state: dict = {
            "initialized": True,
            "sessionId": conv_id,
            "activeTurn": True,
            "activeTurnSeq": 1,
            "activeTurnCommandId": "turn-think-1",
            "firstOwnStepIndex": 1,
            "turnInput": 0,
            "turnOutput": 0,
            "turnCacheRead": 0,
            "turnSawUsage": False,
            "seenUsageSteps": [],
            "observedToolCalls": [],
        }

        # 1. Direct thinking_delta + cumulative thinking dedup on agent_response + agent_thought
        b1 = json.dumps({
            "ev": "cli",
            "turnSeq": 1,
            "raw": {
                "event": "step_update",
                "step_update": {
                    "conversation_id": conv_id,
                    "step_index": 2,
                    "step_type": "agent_response",
                    "state": "ACTIVE",
                    "thinking_delta": "Analyzing ",
                },
            },
        }).encode()
        r1 = validate_decode_batch(mod.decode("native", b1, state), channel="native", raw_frame_bytes=b1, frame_seq=1)
        self.assertEqual(r1["presentation"], [{"kind": "thinking_delta", "text": "Analyzing "}])
        self.assertEqual(r1["securityEvents"], [])
        state = r1["nextNativeState"]

        b2 = json.dumps({
            "ev": "cli",
            "turnSeq": 1,
            "raw": {
                "event": "step_update",
                "step_update": {
                    "conversation_id": conv_id,
                    "step_index": 2,
                    "step_type": "agent_response",
                    "state": "DONE",
                    "thinking": "Analyzing complete.",
                    "text_delta": "Answer text.",
                    "usage": {"input_tokens": 50, "output_tokens": 12, "thinking_tokens": 6, "cache_read_tokens": 0},
                },
            },
        }).encode()
        r2 = validate_decode_batch(mod.decode("native", b2, state), channel="native", raw_frame_bytes=b2, frame_seq=2)
        self.assertEqual(
            r2["presentation"],
            [{"kind": "thinking_delta", "text": "complete."}, {"kind": "text_delta", "text": "Answer text."}],
        )
        text_sec = [ev for ev in r2["securityEvents"] if ev["kind"] == "textDelta"]
        self.assertEqual(text_sec, [{"kind": "textDelta", "channel": "answer", "delta": "Answer text."}])
        state = r2["nextNativeState"]

        # 2. Dedicated agent_thought step + sideband cli_thinking frame
        b3 = json.dumps({
            "ev": "cli",
            "turnSeq": 1,
            "raw": {
                "event": "step_update",
                "step_update": {
                    "conversation_id": conv_id,
                    "step_index": 3,
                    "step_type": "agent_thought",
                    "state": "DONE",
                    "thought_delta": "Follow-up thought.",
                },
            },
        }).encode()
        r3 = validate_decode_batch(mod.decode("native", b3, state), channel="native", raw_frame_bytes=b3, frame_seq=3)
        self.assertEqual(r3["presentation"], [{"kind": "thinking_delta", "text": "Follow-up thought."}])
        state = r3["nextNativeState"]

        b4 = json.dumps({"ev": "cli_thinking", "turnSeq": 1, "stepIndex": 4, "delta": "Live SQLite thought."}).encode()
        r4 = validate_decode_batch(mod.decode("native", b4, state), channel="native", raw_frame_bytes=b4, frame_seq=4)
        self.assertEqual(r4["presentation"], [{"kind": "thinking_delta", "text": "Live SQLite thought."}])
        self.assertEqual(r4["securityEvents"], [])

        # 3. Subprocess E2E: agy_host.py extracts live protobuf thinking from SQLite conversations/<uuid>.db
        import sqlite3
        def encode_pb_step_thinking(text: str) -> bytes:
            # Hand-encoded wire bytes: field 20 (tag 0xa2 0x01) -> field 3 (tag 0x1a) string
            tb = text.encode("utf-8")
            def varint(n: int) -> bytes:
                out = bytearray()
                while True:
                    b = n & 0x7F
                    n >>= 7
                    if n:
                        out.append(b | 0x80)
                    else:
                        out.append(b)
                        return bytes(out)
            inner = b"\x1a" + varint(len(tb)) + tb
            return b"\xa2\x01" + varint(len(inner)) + inner

        with tempfile.TemporaryDirectory(prefix="oc-drvtest-think-") as td:
            tdp = Path(td)
            acct_home = tdp / "acct-home"
            conv_dir = acct_home / ".gemini" / "antigravity-cli" / "conversations"
            conv_dir.mkdir(parents=True, exist_ok=True)
            fake_cli = tdp / "fake-think-agy"
            fake_cli.write_text(
                f"""#!/usr/bin/env python3
import json, os, pathlib, sqlite3, sys, time
conv_id = {conv_id!r}
pb1 = {encode_pb_step_thinking("Remote live thought 1. ")!r}
pb2 = {encode_pb_step_thinking("Remote live thought 1. Part 2.")!r}
sys.stdout.write(json.dumps({{"event": "init", "conversation_id": conv_id, "init": {{"model": "gemini-4-carbon-medium"}}}}) + "\\n")
sys.stdout.flush()
for ln in sys.stdin:
    if not ln.strip(): continue
    dbp = pathlib.Path(os.environ["HOME"]) / ".gemini" / "antigravity-cli" / "conversations" / (conv_id + ".db")
    conn = sqlite3.connect(str(dbp))
    conn.execute("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB)")
    sys.stdout.write(json.dumps({{"event": "step_update", "step_update": {{"conversation_id": conv_id, "step_index": 0, "step_type": "user_input", "state": "DONE"}}}}) + "\\n")
    sys.stdout.flush()
    conn.execute("INSERT OR REPLACE INTO steps VALUES (1, 15, 8, ?)", (pb1,))
    conn.commit()
    time.sleep(0.18)
    conn.execute("INSERT OR REPLACE INTO steps VALUES (1, 15, 3, ?)", (pb2,))
    conn.commit()
    conn.close()
    time.sleep(0.05)
    sys.stdout.write(json.dumps({{"event": "step_update", "step_update": {{"conversation_id": conv_id, "step_index": 1, "step_type": "agent_response", "state": "DONE", "text_delta": "Remote final.", "usage": {{"input_tokens": 20, "output_tokens": 10, "thinking_tokens": 8, "cache_read_tokens": 0}}}}}}) + "\\n")
    sys.stdout.write(json.dumps({{"event": "result", "result": {{"conversation_id": conv_id, "status": "SUCCESS"}}}}) + "\\n")
    sys.stdout.flush()
""",
                encoding="utf-8",
            )
            fake_cli.chmod(0o755)
            verified_probe = {
                "cliSha256": file_sha256(fake_cli),
                "models": [{"upstreamModelId": "gemini-4-carbon-medium"}],
            }
            root = tdp / "run-root"
            root.mkdir(parents=True, exist_ok=True)
            spec = mod.launch_spec(
                {
                    "root": str(root),
                    "model": "gemini-4-carbon-medium",
                    "effort": "medium",
                    "cliPath": str(fake_cli),
                    "accountHome": str(acct_home),
                    "mcpClientPath": str(tdp / "mcp_client.py"),
                    "tools": SAMPLE_TOOLS,
                },
                verified_probe,
            )
            for rel, meta in spec["files"].items():
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(meta["content"], encoding="utf-8")
                os.chmod(p, meta["mode"])
            for d in spec["dirs"]:
                (root / d).mkdir(parents=True, exist_ok=True)
            Path(spec["cwd"]).mkdir(parents=True, exist_ok=True)
            proc = subprocess.Popen(spec["argv"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=spec["cwd"], env=spec["environment"])
            try:
                st: dict = {}
                e_init = mod.encode({"kind": "initialize", "commandId": "init-t15", "model": "gemini-4-carbon-medium"}, st)
                st = e_init["nextNativeState"]
                for ln in e_init["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()
                st = mod.decode("native", proc.stdout.readline().encode(), st)["nextNativeState"]

                e_turn = mod.encode({"kind": "newTurn", "commandId": "turn-t15", "prompt": "think remotely"}, st)
                st = e_turn["nextNativeState"]
                for ln in e_turn["lines"]:
                    proc.stdin.write(ln + "\n")
                proc.stdin.flush()

                pres: list[dict] = []
                terminals = []
                fseq = 0
                while not terminals:
                    out_ln = proc.stdout.readline()
                    self.assertTrue(out_ln, "unexpected EOF waiting for remote thinking turn")
                    fseq += 1
                    raw_b = out_ln.encode()
                    dec = validate_decode_batch(mod.decode("native", raw_b, st), channel="native", raw_frame_bytes=raw_b, frame_seq=fseq)
                    st = dec["nextNativeState"]
                    pres.extend(dec["presentation"])
                    for sev in dec["securityEvents"]:
                        if sev["kind"] == "turnTerminal":
                            terminals.append(sev)
                self.assertEqual(terminals[0]["status"], "success")
                thinking_text = "".join(p["text"] for p in pres if p["kind"] == "thinking_delta")
                answer_text = "".join(p["text"] for p in pres if p["kind"] == "text_delta")
                self.assertEqual(thinking_text, "Remote live thought 1. Part 2.")
                self.assertEqual(answer_text, "Remote final.")
                first_think = next(i for i, p in enumerate(pres) if p["kind"] == "thinking_delta")
                first_text = next(i for i, p in enumerate(pres) if p["kind"] == "text_delta")
                self.assertLess(first_think, first_text, "thinking_delta must arrive before text_delta")
            finally:
                for stream in (proc.stdin, proc.stdout, proc.stderr):
                    if stream:
                        stream.close()
                proc.wait(timeout=5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
