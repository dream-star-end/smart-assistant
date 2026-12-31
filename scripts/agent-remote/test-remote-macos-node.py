#!/usr/bin/env python3
"""Comprehensive macOS (Darwin) remote-driver-v4, installer, hostd, and box-bridge tests.

Exercises real subprocesses, real process-group signals, real sentinel dev/inode checks,
real AF_UNIX sockets, and strict red/green controls while guaranteeing Linux zero regression.
"""
from __future__ import annotations

import base64
import ctypes
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[1]
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from core import contract, controller, guard, mcp_socket, resources  # noqa: E402
from core.canonical import remote_canonical_sha256, strict_json  # noqa: E402
from drivers import antigravity, cc, codex  # noqa: E402


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


SAMPLE_TOOLS = {
    "tools": [
        {
            "name": "t0",
            "description": "Echo token",
            "inputSchema": {
                "type": "object",
                "properties": {"token": {"type": "string"}},
                "required": ["token"],
            },
        }
    ]
}


def _make_fake_cc_cli(target_dir: Path, name: str = "fake-claude") -> Path:
    cli = target_dir / name
    cli.write_text(
        "#!/usr/bin/env python3\n"
        "import json, sys, time\n"
        "args = sys.argv[1:]\n"
        "if '-p' in args:\n"
        "    for raw in sys.stdin:\n"
        "        msg = json.loads(raw)\n"
        "        if msg.get('type') == 'control_request':\n"
        "            out = {\n"
        "                'type': 'control_response',\n"
        "                'response': {\n"
        "                    'subtype': 'success',\n"
        "                    'request_id': msg['request_id'],\n"
        "                    'response': {\n"
        "                        'claude_code_version': '2.1.316',\n"
        "                        'account': {'email': 'mac@example.com', 'subscriptionType': 'max'},\n"
        "                        'models': [\n"
        "                            {\n"
        "                                'value': 'claude-sonnet-4-6',\n"
        "                                'displayName': 'Sonnet 4.6',\n"
        "                                'supportedEffortLevels': ['low', 'medium', 'high'],\n"
        "                                'supportsAdaptiveThinking': True,\n"
        "                            }\n"
        "                        ],\n"
        "                    },\n"
        "                },\n"
        "            }\n"
        "            sys.stdout.write(json.dumps(out, separators=(',', ':')) + '\\n')\n"
        "            sys.stdout.flush()\n"
        "            sys.exit(0)\n"
        "    sys.exit(1)\n"
        "# Long-running interactive stub so stop/prove-stopped red/green can observe live pgid.\n"
        "sys.stdout.write(json.dumps({'type': 'system', 'subtype': 'init', 'session_id': '11111111-2222-4333-8444-555555555555', 'model': 'claude-sonnet-4-6'}) + '\\n')\n"
        "sys.stdout.flush()\n"
        "while True:\n"
        "    time.sleep(0.2)\n",
        encoding="utf-8",
    )
    cli.chmod(0o755)
    return cli


class DarwinGuardTests(unittest.TestCase):
    def _mock_guard_fs(self, ctrl_path: Path, ctrl_bytes: bytes):
        ctrl_sha = hashlib.sha256(ctrl_bytes).hexdigest()
        fake_dir_st = SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=0, st_nlink=2, st_size=4096)
        fake_reg_st = SimpleNamespace(
            st_mode=stat.S_IFREG | 0o755,
            st_uid=0,
            st_nlink=1,
            st_size=len(ctrl_bytes),
        )
        orig_lstat = Path.lstat
        orig_iterdir = Path.iterdir
        orig_resolve = Path.resolve

        def fake_lstat(p: Path):
            if p == ctrl_path:
                return fake_reg_st
            return fake_dir_st

        def fake_iterdir(p: Path):
            return []

        def fake_resolve(p: Path, strict: bool = False):
            if p == ctrl_path:
                return p
            return orig_resolve(p, strict=strict)

        return ctrl_sha, fake_lstat, fake_iterdir, fake_resolve, fake_reg_st

    def test_01_darwin_guard_allows_homebrew_python_and_users_prefix_and_rejects_unauthorized(self) -> None:
        ctrl_path = Path("/opt/openclaude/remote-driver/" + "a" * 64 + "/core/controller.py")
        ctrl_bytes = b"#!/usr/bin/env python3\nprint('ok')\n"
        ctrl_sha, fake_lstat, fake_iterdir, fake_resolve, fake_reg_st = self._mock_guard_fs(ctrl_path, ctrl_bytes)

        allowed_darwin_pythons = [
            "/usr/bin/python3",
            "/opt/homebrew/bin/python3",
            "/opt/homebrew/bin/python3.12",
            "/usr/local/bin/python3",
            "/usr/local/bin/python3.11",
            "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3",
            "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3.11",
            "/opt/openclaude/remote-driver/bin/python3",
        ]
        for py_path in allowed_darwin_pythons:
            with self.subTest(python=py_path):
                cfg = {
                    "version": 4,
                    "user": "alice",
                    "sourceIps": ["10.0.0.1"],
                    "sshPort": 22,
                    "rootPrefix": "/Users/alice/oc-remotedrv-",
                    "controllers": [{"path": str(ctrl_path), "sha256": ctrl_sha}],
                    "os": "darwin",
                    "pythonPath": py_path,
                }
                root = "/Users/alice/oc-remotedrv-abc1234567890def"
                orig_cmd = " ".join(guard.quote(x) for x in [py_path, "-I", "-B", str(ctrl_path), "preflight", root])
                r_fd, w_fd = os.pipe()
                os.write(w_fd, ctrl_bytes)
                os.close(w_fd)
                try:
                    with (
                        mock.patch.object(Path, "lstat", fake_lstat),
                        mock.patch.object(Path, "iterdir", fake_iterdir),
                        mock.patch.object(Path, "resolve", fake_resolve),
                        mock.patch.object(guard.os, "open", return_value=r_fd),
                        mock.patch.object(guard.os, "fstat", return_value=fake_reg_st),
                    ):
                        args = guard.verified_argv(orig_cmd, cfg)
                    self.assertEqual(args, [py_path, "-I", "-B", str(ctrl_path), "preflight", root])
                finally:
                    try:
                        os.close(r_fd)
                    except OSError:
                        pass

        # Red controls: unauthorized python paths, mismatched Linux python, bad root prefix, unknown OS.
        bad_python_cases = [
            ("darwin", "/tmp/python3"),
            ("darwin", "/Users/alice/bin/python3"),
            ("darwin", "/opt/homebrew/bin/python3\n"),
            ("darwin", "/opt/homebrew/bin/python2"),
            ("linux", "/opt/homebrew/bin/python3"),
            ("freebsd", "/usr/bin/python3"),
        ]
        for node_os, bad_py in bad_python_cases:
            with self.subTest(node_os=node_os, bad_py=bad_py):
                cfg = {
                    "version": 4,
                    "user": "alice",
                    "sourceIps": ["10.0.0.1"],
                    "sshPort": 22,
                    "rootPrefix": "/Users/alice/oc-remotedrv-",
                    "controllers": [{"path": str(ctrl_path), "sha256": ctrl_sha}],
                    "os": node_os,
                    "pythonPath": bad_py,
                }
                orig_cmd = " ".join(
                    guard.quote(x)
                    for x in [bad_py, "-I", "-B", str(ctrl_path), "preflight", "/Users/alice/oc-remotedrv-abc1234567890def"]
                )
                with self.assertRaisesRegex(ValueError, "REMOTE_SSH_COMMAND_REJECTED"):
                    guard.verified_argv(orig_cmd, cfg)

        # Red: unauthorized task root outside /Users/alice/oc-remotedrv-
        darwin_cfg = {
            "version": 4,
            "user": "alice",
            "sourceIps": ["10.0.0.1"],
            "sshPort": 22,
            "rootPrefix": "/Users/alice/oc-remotedrv-",
            "controllers": [{"path": str(ctrl_path), "sha256": ctrl_sha}],
            "os": "darwin",
            "pythonPath": "/opt/homebrew/bin/python3",
        }
        for bad_root in (
            "/home/alice/oc-remotedrv-abc1234567890def",
            "/Users/bob/oc-remotedrv-abc1234567890def",
            "/Users/alice/oc-remotedrv-../etc/passwd",
        ):
            orig_cmd = " ".join(
                guard.quote(x) for x in ["/opt/homebrew/bin/python3", "-I", "-B", str(ctrl_path), "preflight", bad_root]
            )
            with self.assertRaisesRegex(ValueError, "REMOTE_SSH_COMMAND_REJECTED"):
                guard.verified_argv(orig_cmd, darwin_cfg)

    def test_02_guard_exec_env_darwin_vs_linux_and_rejects_unknown_keys(self) -> None:
        user = SimpleNamespace(pw_name="alice", pw_dir="/Users/alice")
        darwin_env = guard.build_exec_env(user, "darwin")
        self.assertEqual(darwin_env["PATH"], "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
        self.assertEqual(darwin_env["LANG"], "en_US.UTF-8")
        self.assertEqual(darwin_env["LC_CTYPE"], "UTF-8")
        self.assertNotIn("XDG_RUNTIME_DIR", darwin_env)

        linux_user = SimpleNamespace(pw_name="box", pw_dir="/home/box")
        linux_env = guard.build_exec_env(linux_user, "linux")
        self.assertEqual(linux_env["PATH"], "/usr/bin:/bin")
        self.assertEqual(linux_env["LANG"], "C.UTF-8")
        self.assertEqual(linux_env["XDG_RUNTIME_DIR"], "/run/user/" + str(os.getuid()))

        # Legacy 6-key Linux guard.json still passes main() config validation; unknown key is rejected.
        ctrl_path = "/opt/openclaude/remote-driver/" + "b" * 64 + "/core/controller.py"
        base_linux = {
            "version": 4,
            "user": "box",
            "sourceIps": ["10.0.0.1"],
            "sshPort": 22,
            "rootPrefix": "/home/box/oc-remotedrv-",
            "controllers": [{"path": ctrl_path, "sha256": "b" * 64}],
        }
        bad_extra = {**base_linux, "unexpected": True}

        def invoke_main(cfg_dict):
            raw = json.dumps(cfg_dict).encode("utf-8")
            r_fd, w_fd = os.pipe()
            os.write(w_fd, raw)
            os.close(w_fd)
            fake_st = SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0, st_nlink=1, st_size=len(raw))
            calls = []
            try:
                with (
                    mock.patch.object(guard.sys, "argv", ["guard.py"]),
                    mock.patch.object(guard.os, "isatty", return_value=False),
                    mock.patch.object(guard.os, "open", return_value=r_fd),
                    mock.patch.object(guard.os, "fstat", return_value=fake_st),
                    mock.patch.object(guard.os, "getuid", return_value=1001),
                    mock.patch.object(guard.os, "geteuid", return_value=1001),
                    mock.patch.object(guard.pwd, "getpwuid", return_value=linux_user),
                    mock.patch.dict(
                        guard.os.environ,
                        {
                            "SSH_CONNECTION": "10.0.0.1 55555 10.0.0.2 22",
                            "SSH_ORIGINAL_COMMAND": "unused",
                        },
                        clear=True,
                    ),
                    mock.patch.object(guard, "verified_argv", return_value=["/usr/bin/python3", "-I", "-B", ctrl_path, "preflight", "/home/box/oc-remotedrv-abc1234567890def"]),
                    mock.patch.object(guard.os, "execve", side_effect=lambda exe, argv, env: calls.append((exe, argv, env))),
                ):
                    guard.main()
            finally:
                try:
                    os.close(r_fd)
                except OSError:
                    pass
            return calls

        linux_calls = invoke_main(base_linux)
        self.assertEqual(len(linux_calls), 1)
        self.assertEqual(linux_calls[0][2]["XDG_RUNTIME_DIR"], "/run/user/1001")

        with self.assertRaisesRegex(ValueError, "REMOTE_SSH_COMMAND_REJECTED"):
            invoke_main(bad_extra)


class DarwinContractAndDriversTests(unittest.TestCase):
    def test_03_contract_blocks_dyld_and_supports_private_tmp(self) -> None:
        self.assertTrue(contract.is_sandbox_path("/tmp/oc-drvtest-abc/run-1"))
        self.assertTrue(contract.is_sandbox_path("/private/tmp/oc-drvtest-abc/run-1"))
        self.assertFalse(contract.is_sandbox_path("/Users/alice/oc-remotedrv-abc1234567890def"))
        self.assertFalse(contract.is_sandbox_path("/tmp/not-drvtest/run-1"))

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-dyld-") as td:
            root = Path(td)
            for dyld_var in (
                "DYLD_INSERT_LIBRARIES",
                "DYLD_LIBRARY_PATH",
                "DYLD_FRAMEWORK_PATH",
                "DYLD_FALLBACK_LIBRARY_PATH",
                "DYLD_FORCE_FLAT_NAMESPACE",
            ):
                with self.subTest(dyld_var=dyld_var):
                    with self.assertRaisesRegex(ValueError, "REMOTE_LAUNCH_ENV_FORBIDDEN"):
                        contract.validate_launch_spec(
                            {
                                "argv": ["/opt/homebrew/bin/python3", "-V"],
                                "environment": {"HOME": str(root), dyld_var: "/tmp/evil.dylib"},
                                "cwd": str(root / "cwd"),
                                "policySha256": "a" * 64,
                                "files": {},
                                "dirs": [],
                            },
                            root,
                        )

            # Reject arbitrary tmuxTmpDir outside root / deterministic short path
            with self.assertRaisesRegex(ValueError, "REMOTE_LAUNCH_STOP_CHECKS_INVALID"):
                contract.validate_launch_spec(
                    {
                        "argv": ["/usr/bin/python3", "-V"],
                        "environment": {"HOME": str(root)},
                        "cwd": str(root / "cwd"),
                        "policySha256": "a" * 64,
                        "files": {},
                        "dirs": ["tmux"],
                        "stopChecks": {
                            "tmuxTmpDir": "/tmp/evil-arbitrary-tmux",
                            "tmuxSocketLabel": "oc-box",
                            "sessions": ["oc-ar-123"],
                        },
                    },
                    root,
                )

    def test_04_cc_long_path_shortens_tmux_tmpdir_and_policy_sha_unchanged(self) -> None:
        proof_doc = json.loads((SCRIPT_DIR / "conformance" / "sandbox-red-proof.json").read_text(encoding="utf-8"))
        expected_cc_policy = proof_doc["drivers"]["cc"]["policySha256"]
        expected_codex_policy = proof_doc["drivers"]["codex"]["policySha256"]

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-cc-long-tmux-path-") as td:
            # Force root path long enough that <root>/tmux/tmux-<uid>/oc-box exceeds 103 bytes
            nested = Path(td) / ("segment-alpha-beta-gamma-delta" * 2) / "run-longpath-0001"
            nested.mkdir(mode=0o700, parents=True)
            cli = _make_fake_cc_cli(Path(td))
            cli_sha = contract.file_sha256(cli)
            host_b64 = base64.b64encode(b"print('host')\n").decode("ascii")
            bridge_files = {
                "host.py": host_b64,
                "mod/oc-bridge/.claude-plugin/plugin.json": base64.b64encode(b"{}").decode("ascii"),
                "mod/oc-bridge/hooks/hooks.json": base64.b64encode(b"{}").decode("ascii"),
                "mod/oc-bridge/hooks/register.ts": base64.b64encode(b"// r").decode("ascii"),
                "mod/oc-bridge/hooks/frames.ts": base64.b64encode(b"// f").decode("ascii"),
            }
            verified_probe = {
                "schemaVersion": 4,
                "engineId": "cc",
                "driverId": "cc",
                "driverVersion": "1.0.0",
                "source": "claude-control:initialize",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "2.1.316",
                "cliSha256": cli_sha,
                "models": [
                    {
                        "upstreamModelId": "claude-sonnet-4-6",
                        "displayName": "Sonnet 4.6",
                        "supportedEfforts": ["low", "medium", "high"],
                        "defaultEffort": "medium",
                        "supportsAdaptiveThinking": True,
                        "supportsVision": True,
                    }
                ],
                "rawResponseSha256": "a" * 64,
                "observedAt": "2026-12-30T00:00:00Z",
            }
            with mock.patch.dict(os.environ, {"OC_REMOTE_TEST_FAKE_DARWIN": "1"}):
                spec = cc.launch_spec(
                    {
                        "root": str(nested),
                        "operationId": "op-long-tmux-01",
                        "model": "claude-sonnet-4-6",
                        "cliPath": str(cli),
                        "accountHome": "/Users/alice",
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                        "bridgeFiles": bridge_files,
                    },
                    verified_probe,
                )
            validated = contract.validate_launch_spec(spec, nested)
            expected_short = f"/tmp/octm-{os.getuid()}-{hashlib.sha256(str(nested.resolve()).encode('utf-8')).hexdigest()[:10]}"
            self.assertEqual(validated["environment"]["TMUX_TMPDIR"], expected_short)
            self.assertEqual(validated["stopChecks"]["tmuxTmpDir"], expected_short)
            self.assertLessEqual(len(f"{expected_short}/tmux-{os.getuid()}/oc-box".encode("utf-8")), 103)
            self.assertIn("/opt/homebrew/bin", validated["environment"]["PATH"])
            self.assertEqual(validated["environment"]["LANG"], "en_US.UTF-8")
            self.assertEqual(validated["environment"]["LC_CTYPE"], "UTF-8")
            self.assertEqual(validated["argv"][0], sys.executable)
            mcp_doc = json.loads(validated["files"]["mcp.json"]["content"])
            self.assertEqual(mcp_doc["mcpServers"]["ocbridge"]["command"], sys.executable)
            # Red line: cc policySha256 byte-for-byte identical to sandbox-red-proof.json
            self.assertEqual(validated["policySha256"], expected_cc_policy)

            # Verify controller._ensure_tmux_tmp_dir creates the private 0700 short dir
            try:
                controller._ensure_tmux_tmp_dir(nested, validated)
                st = Path(expected_short).lstat()
                self.assertTrue(stat.S_ISDIR(st.st_mode))
                self.assertEqual(stat.S_IMODE(st.st_mode), 0o700)
            finally:
                shutil.rmtree(expected_short, ignore_errors=True)

            # Verify cc probe Darwin CLI path fallback vs explicit CLI priority
            home_dir = Path(td) / "home-alice"
            (home_dir / ".local" / "bin").mkdir(parents=True)
            fallback_cli = _make_fake_cc_cli(home_dir / ".local" / "bin", name="claude")
            with mock.patch.dict(os.environ, {"OC_REMOTE_TEST_FAKE_DARWIN": "1"}):
                step_fb = cc.probe(
                    {
                        "cliPath": "/home/box/.local/bin/claude",
                        "accountHome": str(home_dir),
                        "probeRoot": str(nested),
                    },
                    None,
                )
                self.assertEqual(step_fb["step"]["argv"][0], str(fallback_cli.resolve()))
                self.assertEqual(step_fb["step"]["hashFiles"]["cli"], str(fallback_cli.resolve()))
                # Explicit valid file ALWAYS wins over fallback
                step_exp = cc.probe(
                    {
                        "cliPath": str(cli),
                        "accountHome": str(home_dir),
                        "probeRoot": str(nested),
                    },
                    None,
                )
                self.assertEqual(step_exp["step"]["argv"][0], str(cli.resolve()))

            # Verify codex policySha256 byte-for-byte identical to sandbox-red-proof.json
            codex_home = Path(td) / "codex-home"
            codex_home.mkdir(mode=0o700)
            (codex_home / "auth.json").write_text('{"tokens":{"access_token":"tok"}}\n', encoding="utf-8")
            codex_root = Path(td) / "run-codex-pol"
            codex_root.mkdir(mode=0o700)
            codex_probe = {
                "schemaVersion": 4,
                "engineId": "codex",
                "driverId": "codex",
                "driverVersion": "1.0.0",
                "source": "codex-app-server:model/list",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "0.167.0",
                "cliSha256": cli_sha,
                "models": [
                    {
                        "upstreamModelId": "gpt-5.4",
                        "displayName": "GPT 5.4",
                        "supportedEfforts": ["medium", "high"],
                        "defaultEffort": "medium",
                        "supportsAdaptiveThinking": False,
                        "supportsVision": True,
                    }
                ],
                "rawResponseSha256": "b" * 64,
                "observedAt": "2026-12-30T00:00:00Z",
            }
            with mock.patch.dict(os.environ, {"OC_REMOTE_TEST_FAKE_DARWIN": "1"}):
                codex_spec = codex.launch_spec(
                    {
                        "root": str(codex_root),
                        "codexHome": str(codex_home),
                        "systemCodexRoot": str(Path(td) / "no-etc-codex"),
                        "accountHome": "/Users/alice",
                        "model": "gpt-5.4",
                        "cliPath": str(cli),
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                    },
                    codex_probe,
                )
            self.assertEqual(codex_spec["policySha256"], expected_codex_policy)
            self.assertIn(f"mcp_servers.ocbridge.command={json.dumps(sys.executable)}", codex_spec["argv"])
            self.assertIn("/opt/homebrew/bin", codex_spec["environment"]["PATH"])
            self.assertEqual(codex_spec["environment"]["LC_CTYPE"], "UTF-8")

            # Verify antigravity policySha256 unchanged against _policy_hash("") and uses sys.executable + Darwin PATH
            agy_root = Path(td) / "run-agy-pol"
            agy_root.mkdir(mode=0o700)
            agy_probe = {
                "schemaVersion": 4,
                "engineId": "antigravity",
                "driverId": "antigravity",
                "driverVersion": "1.0.0",
                "source": "antigravity-cli:models",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "1.5.5",
                "cliSha256": cli_sha,
                "models": [
                    {
                        "upstreamModelId": "gemini-4-neon",
                        "displayName": "Gemini 4 Neon",
                        "supportedEfforts": ["low", "medium", "high"],
                        "defaultEffort": "medium",
                        "supportsAdaptiveThinking": True,
                        "supportsVision": True,
                    }
                ],
                "rawResponseSha256": "c" * 64,
                "observedAt": "2026-12-30T00:00:00Z",
            }
            with mock.patch.dict(os.environ, {"OC_REMOTE_TEST_FAKE_DARWIN": "1"}):
                agy_spec = antigravity.launch_spec(
                    {
                        "root": str(agy_root),
                        "model": "gemini-4-neon",
                        "cliPath": str(cli),
                        "accountHome": "/Users/alice",
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                    },
                    agy_probe,
                )
            self.assertEqual(agy_spec["policySha256"], antigravity._policy_hash(""))
            self.assertEqual(agy_spec["argv"][0], sys.executable)
            self.assertIn("/opt/homebrew/bin", agy_spec["environment"]["PATH"])
            self.assertEqual(agy_spec["environment"]["LC_CTYPE"], "UTF-8")


class DarwinResourcesAndControllerTests(unittest.TestCase):
    def test_05_darwin_resources_memory_boot_scope_ledger_and_reconcile(self) -> None:
        # Non-sandbox Linux must NEVER enable fake Darwin
        with mock.patch.dict(
            os.environ,
            {"OC_REMOTE_TEST_FAKE_DARWIN": "1", "OC_REMOTE_RESOURCE_ROOT": "/home/box/.oc-remote-resources"},
            clear=False,
        ):
            if sys.platform != "darwin":
                self.assertFalse(resources.is_darwin())

        vm_sample = (
            "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
            "Pages free:                               100000.\n"
            "Pages active:                             200000.\n"
            "Pages inactive:                            50000.\n"
            "Pages speculative:                         10000.\n"
            "Pages throttled:                               0.\n"
            "Pages wired down:                          80000.\n"
            "Pages purgeable:                           40000.\n"
        )
        # (100000 + 50000 + 10000 + 40000) * 16384 = 200000 * 16384 = 3276800000
        self.assertEqual(resources.parse_darwin_vm_stat(vm_sample), 200000 * 16384)
        with self.assertRaises(RuntimeError):
            resources.parse_darwin_vm_stat("malformed output without page size")

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-darwres-") as td:
            res_root = Path(td) / "resources"
            env_patch = {
                "OC_REMOTE_RESOURCE_ROOT": str(res_root),
                "OC_REMOTE_TEST_FAKE_DARWIN": "1",
            }
            with mock.patch.dict(os.environ, env_patch, clear=False):
                os.environ.pop("OC_REMOTE_TEST_FAKE_SYSTEMD_DIR", None)
                self.assertTrue(resources.is_darwin())

                # Verify boot_id normalizes uppercase sysctl UUID to lowercase
                fake_uuid_upper = "AABBCCDD-1122-3344-5566-778899AABBCC"
                with mock.patch.object(resources, "_darwin_sysctl", return_value=fake_uuid_upper):
                    self.assertEqual(resources.boot_id(), fake_uuid_upper.lower())

                # Verify total_memory and available use hw.memsize + vm_stat
                with (
                    mock.patch.object(resources, "_darwin_sysctl", return_value=str(16 * 1024 * 1024 * 1024)),
                    mock.patch.object(
                        resources,
                        "_run_darwin_cmd",
                        return_value=subprocess.CompletedProcess(["vm_stat"], 0, vm_sample, ""),
                    ),
                ):
                    self.assertEqual(resources.total_memory(), 16 * 1024 * 1024 * 1024)
                    self.assertEqual(resources.available(), 200000 * 16384)

                # Live scope ledger + EPERM alive check + reconcile
                c = resources.ensure_slice("cc")
                self.assertEqual(c["slice"], "oc-cc.slice")
                sleeper = subprocess.Popen(
                    [sys.executable, "-I", "-B", "-c", "import time; time.sleep(30)"],
                    start_new_session=True,
                )
                try:
                    unit = "oc-cc-app-deadbeef00001111222233334444.scope"
                    entry = resources.register_darwin_scope(unit, c["slice"], c["app"], sleeper.pid, pgid=sleeper.pid)
                    self.assertGreater(entry["dev"], 0)
                    self.assertGreater(entry["inode"], 0)
                    self.assertEqual(entry["cgroup"], f"/darwin.slice/{c['slice']}/{unit}")

                    st_live = resources.state(unit)
                    self.assertEqual(st_live["ActiveState"], "active")
                    self.assertEqual(st_live["ControlGroup"], f"/darwin.slice/{c['slice']}/{unit}")
                    self.assertTrue(st_live["MemoryCurrent"].isdigit())

                    # EPERM from os.killpg MUST mean alive (never false dead)
                    with mock.patch.object(resources.os, "killpg", side_effect=PermissionError(1, "Operation not permitted")):
                        self.assertTrue(resources.darwin_pgid_alive(sleeper.pid))

                    # Stale cross-boot claim should be reaped by reconcile() while live scope stays
                    stale_claim = {
                        "version": 4,
                        "key": "/tmp/oc-drvtest-stale/run-old",
                        "engine": "cc",
                        "profile": "prof1",
                        "kind": "lane",
                        "scopes": {"oc-cc-app-stale0001.scope": 128 * resources.MIB},
                        "capDrift": False,
                        "boot": "00000000-0000-0000-0000-000000000000",
                    }
                    stale_path = resources.record_path(stale_claim["key"])
                    resources.atomic(stale_path, json.dumps(stale_claim))
                    rec = resources.reconcile()
                    self.assertIn(stale_claim["key"], rec["removedClaims"])
                    self.assertIn(unit, rec["activeScopes"])
                    self.assertFalse(stale_path.exists())

                    # Kill process -> state reports inactive, reconcile removes dead scope
                    resources.stop_unit(unit, cleanup_sentinel=True)
                    sleeper.wait(timeout=5)
                    st_dead = resources.state(unit)
                    self.assertEqual(st_dead["ActiveState"], "inactive")
                    self.assertEqual(st_dead["ControlGroup"], "")
                finally:
                    if sleeper.poll() is None:
                        try:
                            os.killpg(sleeper.pid, signal.SIGKILL)
                        except OSError:
                            pass
                        sleeper.wait(timeout=5)

    def test_06_darwin_controller_lifecycle_and_stop_proof_red_green(self) -> None:
        controller_py = SCRIPT_DIR / "core" / "controller.py"
        test_boot_id = "12345678-9abc-4def-8123-456789abcdef"
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-darwctrl-") as td:
            sdir = Path(td)
            res_root = sdir / "resources"
            env = {
                k: v
                for k, v in os.environ.items()
                if k != "OC_REMOTE_TEST_FAKE_SYSTEMD_DIR"
            }
            env.update(
                {
                    "OC_REMOTE_RESOURCE_ROOT": str(res_root),
                    "OC_REMOTE_TEST_FAKE_DARWIN": "1",
                    "OC_REMOTE_TEST_BOOT_ID": test_boot_id,
                    "OC_REMOTE_NODE_MEMORY_BUDGET": str(4096 * 1024 * 1024),
                    "OC_REMOTE_TEST_MEM_TOTAL_BYTES": str(8192 * 1024 * 1024),
                    "OC_REMOTE_TEST_MEM_AVAILABLE_BYTES": str(4096 * 1024 * 1024),
                }
            )
            cli = _make_fake_cc_cli(sdir)
            profile_id = "ebc80fa6-0348-49a3-b1c1-8a08017114d6"

            # 1. Preflight under Darwin backend
            p_pre = subprocess.run(
                [sys.executable, "-I", "-B", str(controller_py), "preflight", str(sdir / "run-pre-0001")],
                input=(json.dumps({"engineId": "cc"}) + "\n").encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p_pre.returncode, 0, p_pre.stderr.decode("utf-8"))
            pre_out = strict_json(p_pre.stdout.splitlines()[0])
            self.assertEqual(pre_out["kind"], "preflight")
            self.assertTrue(pre_out["memoryOk"])

            # 2. Probe under Darwin backend (no systemd-run)
            p_probe = subprocess.run(
                [sys.executable, "-I", "-B", str(controller_py), "probe", str(sdir / "run-probe-0001")],
                input=(
                    json.dumps(
                        {
                            "driverId": "cc",
                            "profileId": profile_id,
                            "context": {"cliPath": str(cli), "accountHome": str(sdir)},
                        }
                    )
                    + "\n"
                ).encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p_probe.returncode, 0, p_probe.stderr.decode("utf-8"))
            probe_out = strict_json(p_probe.stdout.splitlines()[0])
            self.assertEqual(probe_out["kind"], "probe-result")

            # 3. Provision
            lane_root = sdir / "run-darwlane-0001"
            manifest = {
                "version": 4,
                "root": str(lane_root),
                "driverId": "cc",
                "engineId": "cc",
                "operationId": "op-darw-01",
                "runId": "run-darw-01",
                "generation": "1",
                "profileId": profile_id,
                "authEpoch": "epoch-darw-01",
                "model": "claude-sonnet-4-6",
                "driverDigest": probe_out["driverDigest"],
                "coreDigest": probe_out["coreDigest"],
            }
            prov_packet = {
                "manifest": manifest,
                "tools": SAMPLE_TOOLS,
                "driverContext": {
                    "cliPath": str(cli),
                    "accountHome": str(sdir),
                    "bridgeMode": "stdio-fixture",
                    "initialSessionUuid": "11111111-2222-4333-8444-555555555555",
                    "systemPrompt": "macOS Darwin test",
                },
                "verifiedProbe": probe_out["snapshot"],
            }
            p_prov = subprocess.run(
                [sys.executable, "-I", "-B", str(controller_py), "provision", str(lane_root)],
                input=(json.dumps(prov_packet) + "\n").encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p_prov.returncode, 0, p_prov.stderr.decode("utf-8"))

            # 4. Launch tool-socket and app scopes under Darwin process-group isolation
            sock_proc = subprocess.Popen(
                [sys.executable, "-I", "-B", str(controller_py), "tool-socket", str(lane_root)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            app_proc = subprocess.Popen(
                [sys.executable, "-I", "-B", str(controller_py), "launch", str(lane_root)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            try:
                assert sock_proc.stdout is not None and app_proc.stdout is not None
                sock_ready = strict_json(sock_proc.stdout.readline())
                self.assertEqual(sock_ready["kind"], "socket-ready")
                self.assertTrue(str(sock_ready["startTicks"]).isdigit())
                app_ready = strict_json(app_proc.stdout.readline())
                self.assertEqual(app_ready["kind"], "ready")

                # Verify Darwin scope files (both APP-SCOPE.json and scopes/app.json)
                app_scope = strict_json((lane_root / "APP-SCOPE.json").read_bytes())
                app_scope_mirror = strict_json((lane_root / "scopes" / "app.json").read_bytes())
                self.assertEqual(app_scope, app_scope_mirror)
                self.assertEqual(app_scope["bootId"], test_boot_id)
                self.assertTrue(app_scope["cgroup"].startswith("/darwin.slice/oc-cc.slice/"))
                self.assertTrue(app_scope["cgroup"].endswith("/" + app_scope["unit"]))
                self.assertGreater(app_scope["dev"], 0)
                self.assertGreater(app_scope["inode"], 0)
                self.assertGreater(app_scope["pgid"], 1)

                # RED CONTROL 1: while scopes are alive, _prove_role_stopped MUST REJECT!
                with mock.patch.dict(os.environ, env, clear=True):
                    with self.assertRaises(ValueError):
                        controller._prove_role_stopped(lane_root, manifest, "app")

                # RED CONTROL 2: EPERM on os.killpg MUST REJECT even after lock is free!
                # Test directly on a mock scope snapshot with no writer lock held
                with mock.patch.dict(os.environ, env, clear=True):
                    with (
                        mock.patch.object(controller, "lock_nb", side_effect=lambda p: os.open(os.devnull, os.O_RDONLY)),
                        mock.patch.object(controller.os, "killpg", side_effect=PermissionError(1, "EPERM")),
                    ):
                        with self.assertRaisesRegex(ValueError, "REMOTE_STOP_PROCESS_STILL_ALIVE"):
                            controller._prove_role_stopped(lane_root, manifest, "app")

                # GREEN CONTROL: fence-stop kills -pgid, cleans sentinels, proves stopped
                p_stop = subprocess.run(
                    [sys.executable, "-I", "-B", str(controller_py), "fence-stop", str(lane_root)],
                    input=(json.dumps(manifest) + "\n").encode("utf-8"),
                    env=env,
                    capture_output=True,
                    timeout=20,
                )
                self.assertEqual(p_stop.returncode, 0, p_stop.stderr.decode("utf-8"))
                stop_out = strict_json(p_stop.stdout.splitlines()[0])
                self.assertTrue(stop_out["remoteStopped"])
                self.assertEqual(stop_out["bootId"], test_boot_id)
                self.assertEqual(len(stop_out["scopes"]), 2)
                for s in stop_out["scopes"]:
                    self.assertEqual(s["bootId"], test_boot_id)
                    self.assertTrue(s["unit"].endswith(".scope"))
                    self.assertTrue(s["cgroup"].startswith("/darwin.slice/oc-cc.slice/"))
                    self.assertTrue(s["cgroup"].endswith("/" + s["unit"]))
                    self.assertGreater(s["dev"], 0)
                    self.assertGreater(s["inode"], 0)
                    self.assertGreater(s["pgid"], 1)
                    self.assertEqual(s["populated"], 0)
                    self.assertIs(s["domainRemoved"], True)
                    self.assertFalse(Path(s["cgroupPath"]).exists())
                    for k in ("driverId", "engineId", "operationId", "runId", "generation", "profileId", "authEpoch"):
                        self.assertEqual(s[k], manifest[k])
                    with self.assertRaises(ProcessLookupError):
                        os.killpg(s["pgid"], 0)

                # Idempotent prove-stopped after fence-stop MUST also pass with domainRemoved=True
                p_prove = subprocess.run(
                    [sys.executable, "-I", "-B", str(controller_py), "prove-stopped", str(lane_root)],
                    env=env,
                    capture_output=True,
                    timeout=15,
                )
                self.assertEqual(p_prove.returncode, 0, p_prove.stderr.decode("utf-8"))
                prove_out = strict_json(p_prove.stdout.splitlines()[0])
                self.assertTrue(prove_out["remoteStopped"])
                self.assertEqual(len(prove_out["scopes"]), 2)
                for s in prove_out["scopes"]:
                    self.assertIs(s["domainRemoved"], True)

                # RED CONTROL 3: recreated/tampered sentinel directory with wrong inode MUST fail!
                tampered_sentinel = Path(app_scope["cgroupPath"])
                tampered_sentinel.mkdir(mode=0o700, parents=True)
                try:
                    with mock.patch.dict(os.environ, env, clear=True):
                        with self.assertRaisesRegex(ValueError, "REMOTE_STOP_CGROUP_REPLACED"):
                            controller._prove_role_stopped(lane_root, manifest, "app")
                finally:
                    tampered_sentinel.rmdir()
            finally:
                for p in (app_proc, sock_proc):
                    if p.poll() is None:
                        p.kill()
                    p.wait(timeout=5)
                    for strm in (p.stdin, p.stdout, p.stderr):
                        if strm is not None:
                            strm.close()

    def test_11_darwin_recycle_app_returns_valid_scope_proof_and_cleans_scope_files(self) -> None:
        controller_py = SCRIPT_DIR / "core" / "controller.py"
        test_boot_id = "22345678-9abc-4def-8123-456789abcdef"
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-darwrec-") as td:
            sdir = Path(td)
            res_root = sdir / "resources"
            env = {k: v for k, v in os.environ.items() if k != "OC_REMOTE_TEST_FAKE_SYSTEMD_DIR"}
            env.update(
                {
                    "OC_REMOTE_RESOURCE_ROOT": str(res_root),
                    "OC_REMOTE_TEST_FAKE_DARWIN": "1",
                    "OC_REMOTE_TEST_BOOT_ID": test_boot_id,
                    "OC_REMOTE_NODE_MEMORY_BUDGET": str(4096 * 1024 * 1024),
                    "OC_REMOTE_TEST_MEM_TOTAL_BYTES": str(8192 * 1024 * 1024),
                    "OC_REMOTE_TEST_MEM_AVAILABLE_BYTES": str(4096 * 1024 * 1024),
                }
            )
            cli = _make_fake_cc_cli(sdir)
            profile_id = "ebc80fa6-0348-49a3-b1c1-8a08017114d6"
            p_probe = subprocess.run(
                [sys.executable, "-I", "-B", str(controller_py), "probe", str(sdir / "run-probe-rec")],
                input=(
                    json.dumps(
                        {
                            "driverId": "cc",
                            "profileId": profile_id,
                            "context": {"cliPath": str(cli), "accountHome": str(sdir)},
                        }
                    )
                    + "\n"
                ).encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p_probe.returncode, 0, p_probe.stderr.decode("utf-8"))
            probe_out = strict_json(p_probe.stdout.splitlines()[0])

            lane_root = sdir / "run-darwrec-0001"
            manifest = {
                "version": 4,
                "root": str(lane_root),
                "driverId": "cc",
                "engineId": "cc",
                "operationId": "op-darw-rec-01",
                "runId": "run-darw-rec-01",
                "generation": "1",
                "profileId": profile_id,
                "authEpoch": "epoch-darw-01",
                "model": "claude-sonnet-4-6",
                "driverDigest": probe_out["driverDigest"],
                "coreDigest": probe_out["coreDigest"],
            }
            prov_packet = {
                "manifest": manifest,
                "tools": SAMPLE_TOOLS,
                "driverContext": {
                    "cliPath": str(cli),
                    "accountHome": str(sdir),
                    "bridgeMode": "stdio-fixture",
                    "initialSessionUuid": "11111111-2222-4333-8444-555555555555",
                    "systemPrompt": "macOS recycle test",
                },
                "verifiedProbe": probe_out["snapshot"],
            }
            p_prov = subprocess.run(
                [sys.executable, "-I", "-B", str(controller_py), "provision", str(lane_root)],
                input=(json.dumps(prov_packet) + "\n").encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p_prov.returncode, 0, p_prov.stderr.decode("utf-8"))

            app_proc = subprocess.Popen(
                [sys.executable, "-I", "-B", str(controller_py), "launch", str(lane_root)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            try:
                assert app_proc.stdout is not None
                ready = strict_json(app_proc.stdout.readline())
                self.assertEqual(ready["kind"], "ready")
                self.assertTrue((lane_root / "scopes" / "app.json").exists())

                p_rec = subprocess.run(
                    [sys.executable, "-I", "-B", str(controller_py), "recycle-app", str(lane_root)],
                    env=env,
                    capture_output=True,
                    timeout=20,
                )
                self.assertEqual(p_rec.returncode, 0, p_rec.stderr.decode("utf-8"))
                rec_out = strict_json(p_rec.stdout.splitlines()[0])
                self.assertEqual(rec_out["kind"], "app-recycled")
                self.assertTrue(rec_out["appStopped"])
                self.assertEqual(rec_out["bootId"], test_boot_id)
                self.assertEqual(len(rec_out["scopes"]), 1)
                s = rec_out["scopes"][0]
                self.assertTrue(s["cgroup"].startswith("/darwin.slice/oc-cc.slice/"))
                self.assertGreater(s["dev"], 0)
                self.assertGreater(s["inode"], 0)
                self.assertEqual(s["populated"], 0)
                self.assertIs(s["domainRemoved"], True)
                self.assertFalse((lane_root / "APP-SCOPE.json").exists())
                self.assertFalse((lane_root / "scopes" / "app.json").exists())

                # Final cleanup fence-stop
                p_stop = subprocess.run(
                    [sys.executable, "-I", "-B", str(controller_py), "fence-stop", str(lane_root)],
                    input=(json.dumps(manifest) + "\n").encode("utf-8"),
                    env=env,
                    capture_output=True,
                    timeout=15,
                )
                self.assertEqual(p_stop.returncode, 0, p_stop.stderr.decode("utf-8"))
            finally:
                if app_proc.poll() is None:
                    app_proc.kill()
                app_proc.wait(timeout=5)
                for strm in (app_proc.stdin, app_proc.stdout, app_proc.stderr):
                    if strm is not None:
                        strm.close()


class DarwinMcpSocketTests(unittest.TestCase):
    def test_07_socket_103b_limit_start_ticks_and_darwin_peer_uid(self) -> None:
        self.assertEqual(mcp_socket.max_unix_socket_path_bytes(darwin=True), 103)
        self.assertEqual(mcp_socket.max_unix_socket_path_bytes(darwin=False), 104)

        # Parse lstart deterministically & verify live Darwin startTicks never touches /proc
        ticks1 = mcp_socket.parse_darwin_lstart_ticks("Wed Dec 30 12:34:56 2026\n")
        ticks2 = mcp_socket.parse_darwin_lstart_ticks("Wed Dec 30 12:34:56 2026")
        self.assertIsNotNone(ticks1)
        self.assertEqual(ticks1, ticks2)
        self.assertTrue(ticks1.isdigit() and int(ticks1) > 0)

        live_ticks = mcp_socket.process_start_ticks(os.getpid(), darwin=True)
        self.assertTrue(live_ticks.isdigit() and int(live_ticks) > 0)

        # Darwin peer verification via LOCAL_PEERPID + ctypes getpeereid
        class FakeConn:
            def __init__(self, peer_pid: int):
                self._peer_pid = peer_pid
                self.calls = []

            def fileno(self) -> int:
                return 42

            def getsockopt(self, level: int, optname: int, buflen: int) -> bytes:
                self.calls.append((level, optname, buflen))
                return struct.pack("i", self._peer_pid)

        def make_fake_libc(rc: int, euid_val: int, egid_val: int = 20):
            def fake_getpeereid(fd, euid_ptr, egid_ptr):
                assert fd == 42
                ctypes.cast(euid_ptr, ctypes.POINTER(ctypes.c_uint32)).contents.value = euid_val
                ctypes.cast(egid_ptr, ctypes.POINTER(ctypes.c_uint32)).contents.value = egid_val
                return rc

            return SimpleNamespace(getpeereid=fake_getpeereid)

        conn_ok = FakeConn(12345)
        self.assertTrue(mcp_socket.verify_peer_uid(conn_ok, darwin=True, libc=make_fake_libc(0, os.getuid())))
        self.assertEqual(conn_ok.calls, [(0, 0x002, 4)])

        # Red: mismatched euid, invalid peer_pid, failed getpeereid
        self.assertFalse(mcp_socket.verify_peer_uid(FakeConn(12345), darwin=True, libc=make_fake_libc(0, os.getuid() + 1)))
        self.assertFalse(mcp_socket.verify_peer_uid(FakeConn(0), darwin=True, libc=make_fake_libc(0, os.getuid())))
        self.assertFalse(mcp_socket.verify_peer_uid(FakeConn(12345), darwin=True, libc=make_fake_libc(-1, os.getuid())))

        # Red: 104-byte socket path rejected under Darwin mode!
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-socklen-") as td:
            base = Path(td)
            # Compute suffix length so str(root / "tool.sock") is exactly 104 bytes
            target_root_len = 104 - len("/tool.sock")
            pad_len = target_root_len - len(str(base)) - 1
            long_root = base / ("a" * pad_len)
            long_root.mkdir(mode=0o700)
            self.assertEqual(len(os.fsencode(long_root / "tool.sock")), 104)
            tools_bytes = json.dumps(SAMPLE_TOOLS, separators=(",", ":")).encode("utf-8")
            (long_root / "tools.json").write_bytes(tools_bytes)
            (long_root / "tools.json").chmod(0o400)
            cfg = {
                "version": 4,
                "driverId": "cc",
                "engineId": "cc",
                "driverDigest": "a" * 64,
                "operationId": "op-1",
                "runId": "run-1",
                "generation": "1",
                "profileId": "ebc80fa6-0348-49a3-b1c1-8a08017114d6",
                "authEpoch": "epoch-1",
                "catalogSha256": hashlib.sha256(tools_bytes).hexdigest(),
                "requireNodeObservation": False,
            }
            (long_root / "client.json").write_text(json.dumps(cfg), encoding="utf-8")
            (long_root / "client.json").chmod(0o400)
            with mock.patch.dict(os.environ, {"OC_REMOTE_TEST_FAKE_DARWIN": "1"}):
                with self.assertRaisesRegex(ValueError, "REMOTE_SOCKET_PATH_INVALID"):
                    mcp_socket.run_socket_bridge(long_root, sys.stdin.buffer, sys.stdout.buffer)


class DarwinInstallerHostAndHostdTests(unittest.TestCase):
    def test_08_install_v4_node_and_sync_darwin_payload_and_setuid_fallback(self) -> None:
        installer = _load_module("install_v4_node_test", SCRIPT_DIR / "install-v4-node.py")
        sync_mod = _load_module("sync_v4_nodes_test", SCRIPT_DIR / "sync-v4-nodes.py")

        # Verify REMOTE_INSTALL_SCRIPT parses cleanly without syntax errors
        compile(installer.REMOTE_INSTALL_SCRIPT, "REMOTE_INSTALL_SCRIPT", "exec")
        self.assertIn('hasattr(os, "setresgid")', installer.REMOTE_INSTALL_SCRIPT)
        self.assertIn('hasattr(os, "setresuid")', installer.REMOTE_INSTALL_SCRIPT)

        # Simulate macOS os module lacking setresgid/setresuid -> must fallback cleanly without AttributeError
        calls = []

        class FakeMacOs:
            def setgroups(self, g):
                calls.append(("setgroups", list(g)))

            def setgid(self, g):
                calls.append(("setgid", g))

            def setuid(self, u):
                calls.append(("setuid", u))

        installer.drop_privileges_for_user(501, 20, os_mod=FakeMacOs())
        self.assertEqual(calls, [("setgroups", [20]), ("setgid", 20), ("setuid", 501)])

        # Darwin payload + local install writes os + pythonPath + /Users/<user>
        darwin_payload = installer.build_bundle_payload(
            "alice",
            ["10.0.0.1"],
            22,
            node_os="darwin",
            python_path="/opt/homebrew/bin/python3",
        )
        self.assertEqual(darwin_payload["nodeOs"], "darwin")
        self.assertEqual(darwin_payload["pythonPath"], "/opt/homebrew/bin/python3")

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-inst-") as td:
            d_res = installer.install_bundle_locally(darwin_payload, Path(td) / "darwin")
            self.assertEqual(d_res["nodeOs"], "darwin")
            self.assertEqual(d_res["homeDir"], "/Users/alice")
            self.assertEqual(d_res["pythonPath"], "/opt/homebrew/bin/python3")
            d_guard = json.loads((Path(d_res["bundleRoot"]) / "core" / "guard.json").read_text(encoding="utf-8"))
            self.assertEqual(d_guard["os"], "darwin")
            self.assertEqual(d_guard["pythonPath"], "/opt/homebrew/bin/python3")
            self.assertEqual(d_guard["rootPrefix"], "/Users/alice/oc-remotedrv-")

            # Linux local install retains minimal 6-key guard.json
            linux_payload = installer.build_bundle_payload("box", ["10.0.0.1"], 22, node_os="linux")
            l_res = installer.install_bundle_locally(linux_payload, Path(td) / "linux")
            l_guard = json.loads((Path(l_res["bundleRoot"]) / "core" / "guard.json").read_text(encoding="utf-8"))
            self.assertEqual(
                set(l_guard.keys()),
                {"version", "user", "sourceIps", "sshPort", "rootPrefix", "controllers"},
            )
            self.assertEqual(l_guard["rootPrefix"], "/home/box/oc-remotedrv-")

        # Reject invalid pythonPath
        with self.assertRaises(ValueError):
            installer.build_bundle_payload("alice", ["10.0.0.1"], 22, node_os="darwin", python_path="/tmp/python3")
        with self.assertRaises(ValueError):
            installer.build_bundle_payload("box", ["10.0.0.1"], 22, node_os="linux", python_path="/opt/homebrew/bin/python3")

        # authorized_keys replaces prior managed lines using the resolved pythonPath
        fake_pub = "ssh-ed25519 " + base64.b64encode(b"0123456789abcdef0123456789abcdef").decode("ascii") + " test"
        existing = [
            "ssh-ed25519 AAAAuserkey user@mac",
            'command="/usr/bin/python3 -I -B /opt/openclaude/remote-driver/old/core/guard.py",no-pty ssh-ed25519 AAAAold oc-rpool-v4',
        ]
        updated, preserved = installer.build_updated_authorized_keys(
            existing,
            "/opt/openclaude/remote-driver/new/core/guard.py",
            fake_pub,
            python_path="/opt/homebrew/bin/python3",
        )
        self.assertEqual(preserved, 1)
        self.assertEqual(len(updated), 2)
        self.assertIn('command="/opt/homebrew/bin/python3 -I -B /opt/openclaude/remote-driver/new/core/guard.py"', updated[1])

        # sync-v4-nodes.py forwards nodeOs and pythonPath
        cmd = sync_mod.build_install_command(
            {
                "label": "mac-mini-dev",
                "host": "100.64.0.9",
                "port": 22,
                "sshUser": "alice",
                "adminSsh": "ssh root@100.64.0.9",
                "keyId": "rpoolv4",
                "nodeOs": "darwin",
                "pythonPath": "/opt/homebrew/bin/python3",
            }
        )
        self.assertIn("--node-os", cmd)
        self.assertEqual(cmd[cmd.index("--node-os") + 1], "darwin")
        self.assertIn("--python-path", cmd)
        self.assertEqual(cmd[cmd.index("--python-path") + 1], "/opt/homebrew/bin/python3")

    def test_09_box_bridge_host_darwin_peer_pid_descends_and_env(self) -> None:
        host_mod = _load_module("box_bridge_host_test", REPO_ROOT / "packages" / "gateway" / "box-bridge-mod" / "host.py")
        h = host_mod.Host("/tmp/r", "sess-1", "/opt/homebrew/bin/claude", [])
        h.claude_pid = 100

        # Darwin descends_from_claude via ps -o ppid= (up to 8 hops)
        parent_tree = {103: 102, 102: 101, 101: 100, 200: 199, 199: 1, 310: 309, 309: 308, 308: 307, 307: 306, 306: 305, 305: 304, 304: 303, 303: 302, 302: 100}
        with mock.patch.object(host_mod, "_parent_pid_darwin", side_effect=lambda pid: parent_tree.get(pid)):
            self.assertTrue(h.descends_from_claude(100, darwin=True))
            self.assertTrue(h.descends_from_claude(103, darwin=True))
            self.assertFalse(h.descends_from_claude(200, darwin=True))
            self.assertFalse(h.descends_from_claude(310, darwin=True))  # >8 hops rejected

        # Darwin peer_pid via LOCAL_PEERPID + ctypes getpeereid
        class FakeConn:
            def __init__(self, pid):
                self._pid = pid

            def fileno(self):
                return 9

            def getsockopt(self, level, opt, n):
                assert (level, opt, n) == (0, 0x002, 4)
                return struct.pack("i", self._pid)

        def make_libc(rc, euid_val):
            def getpeereid(fd, euid_p, egid_p):
                ctypes.cast(euid_p, ctypes.POINTER(ctypes.c_uint32)).contents.value = euid_val
                ctypes.cast(egid_p, ctypes.POINTER(ctypes.c_uint32)).contents.value = 20
                return rc

            return SimpleNamespace(getpeereid=getpeereid)

        self.assertEqual(h.peer_pid(FakeConn(777), darwin=True, libc=make_libc(0, os.getuid())), 777)
        self.assertIsNone(h.peer_pid(FakeConn(777), darwin=True, libc=make_libc(0, os.getuid() + 1)))
        self.assertIsNone(h.peer_pid(FakeConn(0), darwin=True, libc=make_libc(0, os.getuid())))

        # Darwin env -i includes /opt/homebrew/bin, LANG=en_US.UTF-8, LC_CTYPE=UTF-8
        d_env = host_mod.build_launch_env("/Users/alice", "/tmp/r", "default", darwin=True)
        self.assertTrue(any(x.startswith("PATH=") and "/opt/homebrew/bin" in x for x in d_env))
        self.assertIn("LANG=en_US.UTF-8", d_env)
        self.assertIn("LC_CTYPE=UTF-8", d_env)
        self.assertIn("HOME=/Users/alice", d_env)

        # profile_safe supports symlink realpath matching (e.g. /tmp -> /private/tmp equivalence)
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-hostprof-") as td:
            real_home = Path(td) / "real-home"
            alias_home = Path(td) / "alias-home"
            (real_home / ".claude" / "projects").mkdir(parents=True)
            alias_home.symlink_to(real_home)
            cfg_dir = real_home / ".claude-work"
            cfg_dir.mkdir(mode=0o700)
            (cfg_dir / "projects").symlink_to(real_home / ".claude" / "projects")
            (cfg_dir / ".credentials.json").write_text("{}", encoding="utf-8")
            self.assertTrue(host_mod.profile_safe(str(cfg_dir), str(alias_home)))

    def test_10_oc_remote_hostd_darwin_keychain_sysctl_and_probe_fields(self) -> None:
        hostd = _load_module("oc_remote_hostd_test", SCRIPT_DIR / "oc-remote-hostd.py")

        # Keychain check must NEVER pass -w and must suppress stdout/stderr
        seen_calls = []

        def fake_run(cmd, **kwargs):
            seen_calls.append((cmd, kwargs))
            return subprocess.CompletedProcess(cmd, 0)

        with mock.patch.object(hostd.subprocess, "run", side_effect=fake_run):
            self.assertTrue(hostd._has_macos_cc_keychain_credentials("default"))
        self.assertEqual(len(seen_calls), 1)
        cmd, kwargs = seen_calls[0]
        self.assertNotIn("-w", cmd)
        self.assertIn("find-generic-password", cmd)
        self.assertIn("Claude Code-credentials", cmd)
        self.assertEqual(kwargs.get("stdout"), subprocess.DEVNULL)
        self.assertEqual(kwargs.get("stderr"), subprocess.DEVNULL)

        # Darwin boot_id uses sysctl kern.bootsessionuuid
        with (
            mock.patch.object(hostd, "_is_darwin", return_value=True),
            mock.patch.object(hostd.subprocess, "check_output", return_value="ABCDEF01-2345-6789-ABCD-EF0123456789\n"),
        ):
            self.assertEqual(hostd._host_boot_id(), "abcdef01-2345-6789-abcd-ef0123456789")

        # resolve_binary_path searches Path.home()/.local/bin and /opt/homebrew/bin
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-hostdbin-") as td:
            fake_home = Path(td)
            (fake_home / ".local" / "bin").mkdir(parents=True)
            fake_bin = fake_home / ".local" / "bin" / "oc-test-darwin-cli"
            fake_bin.write_text("#!/bin/sh\necho 1.0\n", encoding="utf-8")
            fake_bin.chmod(0o755)
            with mock.patch.object(hostd.shutil, "which", return_value=None):
                self.assertEqual(hostd.resolve_binary_path("oc-test-darwin-cli", home=fake_home), str(fake_bin))

        # handle_probe includes node_os, home_dir, python_path
        with (
            mock.patch.object(hostd, "probe_cc_profiles", return_value=[]),
            mock.patch.object(hostd, "probe_other_engine", return_value=[]),
            mock.patch.object(hostd, "run_gate_g_self_check", return_value={"ok": True}),
        ):
            res = hostd.handle_probe()
        self.assertIn(res["node_os"], ("linux", "darwin"))
        self.assertEqual(res["home_dir"], str(Path.home()))
        self.assertEqual(res["python_path"], sys.executable)


class DarwinHardeningAuditTests(unittest.TestCase):
    def test_12_reverse_tunnel_guard_ssh_port_and_sync_config_rehash(self) -> None:
        installer = _load_module("install_v4_node_hardening", SCRIPT_DIR / "install-v4-node.py")
        sync_mod = _load_module("sync_v4_nodes_hardening", SCRIPT_DIR / "sync-v4-nodes.py")

        # 1) --port 22022 with --guard-ssh-port 22 writes sshPort=22 into guard.json while sshPort=22022 stays for transport
        payload = installer.build_bundle_payload(
            "alice",
            ["127.0.0.1"],
            22022,
            node_os="darwin",
            python_path="/opt/homebrew/bin/python3",
            guard_ssh_port=22,
        )
        self.assertEqual(payload["sshPort"], 22022)
        self.assertEqual(payload["guardSshPort"], 22)

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-rtunnel-") as td:
            td_path = Path(td)
            res = installer.install_bundle_locally(payload, td_path / "bundle")
            self.assertEqual(res["guardSshPort"], 22)
            g_cfg = json.loads((Path(res["bundleRoot"]) / "core" / "guard.json").read_text(encoding="utf-8"))
            self.assertEqual(g_cfg["sshPort"], 22)
            self.assertEqual(g_cfg["sourceIps"], ["127.0.0.1"])

            # known_hosts entry uses --port (22022), NOT guard_ssh_port (22)
            kh_path = td_path / "known_hosts"
            fake_host_pub = "ssh-ed25519 " + base64.b64encode(b"H" * 32).decode("ascii")
            with mock.patch.object(installer.os, "chown"):
                fp = installer.update_known_hosts(kh_path, "127.0.0.1", 22022, fake_host_pub)
            self.assertTrue(fp.startswith("SHA256:"))
            self.assertIn("[127.0.0.1]:22022 ssh-ed25519 ", kh_path.read_text(encoding="utf-8"))

            # Reject invalid port / guardSshPort
            with self.assertRaises(ValueError):
                installer.build_bundle_payload("alice", ["127.0.0.1"], 22022, guard_ssh_port=0)
            with self.assertRaises(ValueError):
                installer.build_bundle_payload("alice", ["127.0.0.1"], 22022, guard_ssh_port=70000)

            # guard.py accepts reverse tunnel SSH_CONNECTION local port 22 against guard.json sshPort=22 and rejects 22022 / invalid sshPort
            ctrl_path = Path(res["controllerPath"])
            orig_cmd = " ".join(
                guard.quote(x)
                for x in [
                    "/opt/homebrew/bin/python3",
                    "-I",
                    "-B",
                    str(ctrl_path),
                    "preflight",
                    "/Users/alice/oc-remotedrv-rtunnel000000000001",
                ]
            )
            fake_pw = SimpleNamespace(pw_name="alice", pw_dir="/Users/alice")
            fake_stat = SimpleNamespace(st_uid=0, st_mode=stat.S_IFREG | 0o644, st_size=512, st_nlink=1)
            fake_dir_stat = SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755)
            exec_calls = []

            def run_guard_with(cfg_dict, ssh_conn):
                cfg_bytes = json.dumps(cfg_dict).encode("utf-8")
                with (
                    mock.patch.object(guard.sys, "argv", ["guard.py"]),
                    mock.patch.object(guard.os, "isatty", return_value=False),
                    mock.patch.object(guard.os, "open", return_value=99),
                    mock.patch.object(guard.os, "fstat", return_value=fake_stat),
                    mock.patch.object(guard.os, "read", return_value=cfg_bytes),
                    mock.patch.object(guard.os, "close"),
                    mock.patch.object(guard.os, "getuid", return_value=501),
                    mock.patch.object(guard.os, "geteuid", return_value=501),
                    mock.patch.object(guard.pwd, "getpwuid", return_value=fake_pw),
                    mock.patch.object(guard, "verified_argv", return_value=["/opt/homebrew/bin/python3", "-I", "-B", str(ctrl_path), "preflight", "/Users/alice/oc-remotedrv-rtunnel000000000001"]),
                    mock.patch.object(guard.os, "execve", side_effect=lambda exe, argv, env: exec_calls.append((exe, argv, env))),
                    mock.patch.dict(os.environ, {"SSH_CONNECTION": ssh_conn, "SSH_ORIGINAL_COMMAND": orig_cmd}, clear=True),
                ):
                    guard.main()

            run_guard_with(g_cfg, "127.0.0.1 54321 127.0.0.1 22")
            self.assertEqual(len(exec_calls), 1)
            with self.assertRaises(ValueError):
                run_guard_with(g_cfg, "127.0.0.1 54321 127.0.0.1 22022")
            with self.assertRaises(ValueError):
                run_guard_with({**g_cfg, "sshPort": 0}, "127.0.0.1 54321 127.0.0.1 0")
            with self.assertRaises(ValueError):
                run_guard_with({**g_cfg, "sshPort": True}, "127.0.0.1 54321 127.0.0.1 True")

        # 2) sync-v4-nodes.py forwards --guard-ssh-port and re-syncs whenever ANY config field changes
        fake_pub = "ssh-ed25519 " + base64.b64encode(b"P" * 32).decode("ascii")
        base_node = {
            "label": "mac-tunnel-dev",
            "host": "127.0.0.1",
            "port": 22022,
            "guardSshPort": 22,
            "sshUser": "alice",
            "sourceIps": ["127.0.0.1"],
            "publicKey": fake_pub,
            "adminSsh": "ssh -p 22022 alice@127.0.0.1",
            "useSudo": True,
            "nodeOs": "darwin",
            "pythonPath": "/opt/homebrew/bin/python3",
        }
        cmd = sync_mod.build_install_command(base_node)
        self.assertIn("--port", cmd)
        self.assertEqual(cmd[cmd.index("--port") + 1], "22022")
        self.assertIn("--guard-ssh-port", cmd)
        self.assertEqual(cmd[cmd.index("--guard-ssh-port") + 1], "22")

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-sync-cfg-") as td:
            cfg_path = Path(td) / "nodes.json"
            state_path = Path(td) / "state.json"
            calls = []

            def runner(c):
                calls.append(c)
                return 0, json.dumps({"ok": True}), ""

            node = dict(base_node)
            cfg_path.write_text(json.dumps({"nodes": [node]}), encoding="utf-8")
            rc, summary = sync_mod.sync_nodes(cfg_path, state_path, installer_runner=runner)
            self.assertEqual(rc, 0)
            self.assertEqual(summary["results"][0]["status"], "synced")

            # Unchanged config skips
            rc, summary = sync_mod.sync_nodes(cfg_path, state_path, installer_runner=runner)
            self.assertEqual(summary["results"][0]["status"], "skipped_up_to_date")

            # Mutating each tracked field individually MUST trigger re-sync
            mutations = [
                ("guardSshPort", 2222),
                ("nodeOs", "auto"),
                ("pythonPath", "/usr/bin/python3"),
                ("sourceIps", ["127.0.0.1", "10.0.0.5"]),
                ("port", 22023),
                ("sshUser", "bob"),
            ]
            for field, new_val in mutations:
                node[field] = new_val
                cfg_path.write_text(json.dumps({"nodes": [node]}), encoding="utf-8")
                rc, summary = sync_mod.sync_nodes(cfg_path, state_path, installer_runner=runner)
                self.assertEqual(rc, 0, f"failed on mutation {field}")
                self.assertEqual(
                    summary["results"][0]["status"],
                    "synced",
                    f"expected re-sync when {field} changed",
                )

    def test_13_installer_unified_hostd_ocbridge_probe_key_sudo_trust_and_early_host_key(self) -> None:
        installer = _load_module("install_v4_node_unified", SCRIPT_DIR / "install-v4-node.py")
        hostd = _load_module("oc_remote_hostd_unified", SCRIPT_DIR / "oc-remote-hostd.py")

        v4_pub = "ssh-ed25519 " + base64.b64encode(b"V" * 32).decode("ascii")
        probe_pub = "ssh-ed25519 " + base64.b64encode(b"R" * 32).decode("ascii")

        # 1) Payload bundles oc-remote-hostd.py + oc-bridge plugin files matching hostd digest
        payload = installer.build_bundle_payload(
            "alice",
            ["127.0.0.1"],
            22022,
            node_os="darwin",
            python_path="/opt/homebrew/bin/python3",
            guard_ssh_port=22,
            probe_public_key=probe_pub,
        )
        self.assertIn("hostdScriptB64", payload)
        self.assertEqual(
            base64.b64decode(payload["hostdScriptB64"]),
            (SCRIPT_DIR / "oc-remote-hostd.py").read_bytes(),
        )
        self.assertEqual(set(payload["ocBridgeFiles"].keys()), set(installer.OC_BRIDGE_PLUGIN_FILES))
        self.assertEqual(payload["probePublicKey"].split()[-1], "oc-rpool-probe")

        # Verify bundled ocBridgeDigest matches oc-remote-hostd.compute_oc_bridge_digest()
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-bridge-dig-") as td:
            fake_home = Path(td)
            mod_root = fake_home / ".openclaude" / "box-bridge-mod" / "oc-bridge"
            for rel, spec in payload["ocBridgeFiles"].items():
                dst = mod_root / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(base64.b64decode(spec["b64"]))
            self.assertEqual(hostd.compute_oc_bridge_digest(fake_home), payload["ocBridgeDigest"])

        # --no-install-hostd omits hostdScriptB64 and probePublicKey
        no_hostd_payload = installer.build_bundle_payload(
            "alice", ["127.0.0.1"], 22, install_hostd=False, probe_public_key=probe_pub
        )
        self.assertNotIn("hostdScriptB64", no_hostd_payload)
        self.assertNotIn("probePublicKey", no_hostd_payload)

        # 2) REMOTE_INSTALL_SCRIPT validates /etc/ssh/ssh_host_ed25519_key.pub BEFORE touching /opt/openclaude or authorized_keys
        script = installer.REMOTE_INSTALL_SCRIPT
        compile(script, "<REMOTE_INSTALL_SCRIPT>", "exec")
        self.assertLess(
            script.index("/etc/ssh/ssh_host_ed25519_key.pub"),
            script.index('base_root = pathlib.Path("/opt/openclaude/remote-driver")'),
        )
        self.assertLess(
            script.index("/etc/ssh/ssh_host_ed25519_key.pub"),
            script.index("_update_user_authorized_keys_unprivileged"),
        )
        # Red control: missing host key aborts before any directory creation
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-earlykey-") as td:
            missing = Path(td) / "missing_host_ed25519.pub"
            with self.assertRaises(RuntimeError):
                installer.read_and_validate_host_ed25519_pub(missing)
            bad = Path(td) / "bad_host_ed25519.pub"
            bad.write_text("ssh-rsa AAAAshort\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                installer.read_and_validate_host_ed25519_pub(bad)
            good = Path(td) / "good_host_ed25519.pub"
            good.write_text("ssh-ed25519 " + base64.b64encode(b"K" * 32).decode("ascii") + " root@mac\n", encoding="utf-8")
            self.assertTrue(installer.read_and_validate_host_ed25519_pub(good).startswith("ssh-ed25519 "))

        # 3) Privileged --use-sudo Darwin bootstrap prefers root-owned /usr/bin/python3 and never silently runs Homebrew as root
        sudo_no_py = installer.build_remote_bootstrap_command(True, "darwin", "", "print(1)")
        self.assertIn("st_uid==0", sudo_no_py)
        self.assertIn("sudo -n /usr/bin/python3", sudo_no_py)
        self.assertIn("NO_ROOT_OWNED_DARWIN_PYTHON3", sudo_no_py)
        self.assertNotIn("/opt/homebrew/bin/python3", sudo_no_py)

        sudo_explicit_brew = installer.build_remote_bootstrap_command(
            True, "darwin", "/opt/homebrew/bin/python3", "print(1)"
        )
        self.assertLess(
            sudo_explicit_brew.index("sudo -n /usr/bin/python3"),
            sudo_explicit_brew.index("sudo -n /opt/homebrew/bin/python3"),
        )
        self.assertIn("WARNING:", sudo_explicit_brew)
        self.assertIn(">&2", sudo_explicit_brew)

        # 4) Execute the exact on-node user writer slice from REMOTE_INSTALL_SCRIPT to verify:
        #    - ~/.openclaude/bin/oc-remote-hostd.py installed with mode 0700
        #    - authorized_keys gets BOTH oc-rpool-v4 AND oc-rpool-probe (with no-port-forwarding)
        #    - idempotent re-run preserves unrelated keys and never duplicates or breaks oc-rpool-v4
        access_writer = script[script.index("guard_py = str(") : script.index("if pw.pw_uid != 0:")]
        managed_re_line = next(ln for ln in script.splitlines() if ln.startswith("MANAGED_V4_CMD_RE = "))
        harness = (
            "import base64, hashlib, ipaddress, json, os, pathlib, pwd, re, stat, sys\n"
            "req = json.load(sys.stdin)\n"
            'resolved_python = req["pythonPath"]\n'
            'user_home = pathlib.Path(req["userHome"])\n'
            'bundle_root = pathlib.Path(req["bundleRoot"])\n'
            'pubkey_line = req["publicKey"]\n'
            'guard_cfg = {"version": 4}\n'
            "pw = pwd.getpwuid(os.getuid())\n"
            "def install_file(dst, raw, mode):\n"
            "    dst.write_bytes(raw)\n"
            "    dst.chmod(mode)\n"
            + managed_re_line
            + "\n"
        )
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-userinst-") as td:
            td_path = Path(td)
            user_home = td_path / "alice"
            user_home.mkdir(mode=0o700)
            (user_home / ".ssh").mkdir(mode=0o700)
            ak = user_home / ".ssh" / "authorized_keys"
            ak.write_text("ssh-ed25519 AAAAunrelated user@laptop\n", encoding="utf-8")
            ak.chmod(0o600)
            bundle_root = td_path / "bundle"
            (bundle_root / "core").mkdir(parents=True)
            (bundle_root / "core" / "guard.py").write_text("# guard\n", encoding="utf-8")

            req_doc = {
                "userHome": str(user_home),
                "bundleRoot": str(bundle_root),
                "publicKey": v4_pub,
                "probePublicKey": probe_pub,
                "hostdScriptB64": payload["hostdScriptB64"],
                "additionalMasters": [],
                "pythonPath": "/opt/homebrew/bin/python3",
            }
            for _run in range(2):
                subprocess.run(
                    [sys.executable, "-I", "-B", "-c", harness + access_writer + "\n_update_user_authorized_keys_unprivileged()"],
                    input=json.dumps(req_doc),
                    text=True,
                    check=True,
                    timeout=10,
                )
            hostd_dst = user_home / ".openclaude" / "bin" / "oc-remote-hostd.py"
            self.assertTrue(hostd_dst.is_file())
            self.assertEqual(stat.S_IMODE(hostd_dst.lstat().st_mode), 0o700)
            self.assertEqual(hostd_dst.read_bytes(), (SCRIPT_DIR / "oc-remote-hostd.py").read_bytes())

            lines = ak.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 3)
            self.assertEqual(lines[0], "ssh-ed25519 AAAAunrelated user@laptop")
            self.assertTrue(lines[1].endswith(" oc-rpool-v4"))
            self.assertIn("no-port-forwarding", lines[1])
            self.assertTrue(lines[2].endswith(" oc-rpool-probe"))
            self.assertIn(f'command="/opt/homebrew/bin/python3 {hostd_dst} --serve-mux"', lines[2])
            self.assertIn("no-port-forwarding", lines[2])

            # Reject duplicate key used for both v4 and probe
            with self.assertRaises(ValueError):
                installer.build_updated_authorized_keys([], "/opt/openclaude/remote-driver/x/core/guard.py", v4_pub, probe_pubkey=v4_pub)

            # 5) Auto-discovery of <key-dir>/<key-id>/id_ed25519.pub and --port vs --guard-ssh-port split in CLI main()
            fake_key_dir = td_path / "keys"
            (fake_key_dir / "mac1").mkdir(parents=True)
            (fake_key_dir / "mac1" / "id_ed25519.pub").write_text(probe_pub + " mac1@probe\n", encoding="utf-8")
            captured_stdin = {}

            def fake_subproc_run(cmd, **kwargs):
                captured_stdin["cmd"] = cmd
                captured_stdin["payload"] = json.loads(kwargs["input"])
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    json.dumps(
                        {
                            "ok": True,
                            "bundleRoot": "/opt/openclaude/remote-driver/abc",
                            "controllerPath": "/opt/openclaude/remote-driver/abc/core/controller.py",
                            "guardPath": "/opt/openclaude/remote-driver/abc/core/guard.py",
                            "preservedAuthorizedKeyLines": 1,
                            "hostEd25519Pub": "ssh-ed25519 " + base64.b64encode(b"H" * 32).decode("ascii"),
                            "nodeOs": "darwin",
                            "homeDir": "/Users/alice",
                            "pythonPath": "/opt/homebrew/bin/python3",
                            "guardSshPort": 22,
                        }
                    )
                    + "\n",
                    "",
                )

            cli_argv = [
                "install-v4-node.py",
                "--host",
                "127.0.0.1",
                "--port",
                "22022",
                "--guard-ssh-port",
                "22",
                "--ssh-user",
                "alice",
                "--source-ip",
                "127.0.0.1",
                "--key-dir",
                str(fake_key_dir),
                "--key-id",
                "mac1",
                "--public-key",
                v4_pub,
                "--admin-ssh",
                "ssh -p 22022 alice@127.0.0.1",
                "--use-sudo",
                "--node-os",
                "darwin",
                "--python-path",
                "/opt/homebrew/bin/python3",
            ]
            with (
                mock.patch.object(installer.sys, "argv", cli_argv),
                mock.patch.object(installer.subprocess, "run", side_effect=fake_subproc_run),
            ):
                rc = installer.main()
            self.assertEqual(rc, 0)
            self.assertEqual(captured_stdin["payload"]["sshPort"], 22022)
            self.assertEqual(captured_stdin["payload"]["guardSshPort"], 22)
            self.assertEqual(captured_stdin["payload"]["probePublicKey"].split()[1], probe_pub.split()[1])
            self.assertIn("hostdScriptB64", captured_stdin["payload"])
            self.assertIn("ocBridgeFiles", captured_stdin["payload"])

    def test_14_long_username_bridge_sock_shortening_host_validation_and_policy_invariance(self) -> None:
        proof_doc = json.loads((SCRIPT_DIR / "conformance" / "sandbox-red-proof.json").read_text(encoding="utf-8"))
        expected_cc_policy = proof_doc["drivers"]["cc"]["policySha256"]
        host_mod = _load_module("box_bridge_host_short", REPO_ROOT / "packages" / "gateway" / "box-bridge-mod" / "host.py")

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-u32-") as td:
            # 32-char macOS username + realistic generation dir -> <root>/run/bridge.sock exceeds 100 bytes
            user32 = "u" + "a" * 31
            long_root = Path(td) / "Users" / user32 / "oc-remotedrv-cc-0123456789abcdef0123456789abcdef-g1"
            long_root.mkdir(mode=0o700, parents=True)
            self.assertGreater(len(f"{long_root}/run/bridge.sock".encode("utf-8")), 100)

            cli = _make_fake_cc_cli(Path(td))
            cli_sha = contract.file_sha256(cli)
            bridge_files = {
                "host.py": base64.b64encode(b"print('host')\n").decode("ascii"),
                "mod/oc-bridge/.claude-plugin/plugin.json": base64.b64encode(b"{}").decode("ascii"),
                "mod/oc-bridge/hooks/hooks.json": base64.b64encode(b"{}").decode("ascii"),
                "mod/oc-bridge/hooks/register.ts": base64.b64encode(b"// r").decode("ascii"),
                "mod/oc-bridge/hooks/frames.ts": base64.b64encode(b"// f").decode("ascii"),
            }
            verified_probe = {
                "schemaVersion": 4,
                "engineId": "cc",
                "driverId": "cc",
                "driverVersion": "1.0.0",
                "source": "claude-control:initialize",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "2.1.316",
                "cliSha256": cli_sha,
                "models": [
                    {
                        "upstreamModelId": "claude-sonnet-4-6",
                        "displayName": "Sonnet 4.6",
                        "supportedEfforts": ["low", "medium", "high"],
                        "defaultEffort": "medium",
                        "supportsAdaptiveThinking": True,
                        "supportsVision": True,
                    }
                ],
                "rawResponseSha256": "a" * 64,
                "observedAt": "2026-12-31T00:00:00Z",
            }
            with mock.patch.dict(os.environ, {"OC_REMOTE_TEST_FAKE_DARWIN": "1"}):
                spec = cc.launch_spec(
                    {
                        "root": str(long_root),
                        "operationId": "op-long-u32-01",
                        "model": "claude-sonnet-4-6",
                        "cliPath": str(cli),
                        "accountHome": f"/Users/{user32}",
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                        "bridgeFiles": bridge_files,
                    },
                    verified_probe,
                )
            validated = contract.validate_launch_spec(spec, long_root)
            expected_bdir = str(contract.short_bridge_sock_dir(long_root))
            expected_bsock = f"{expected_bdir}/b.sock"
            self.assertEqual(validated["environment"]["OC_BOX_BRIDGE_SOCK"], expected_bsock)
            self.assertEqual(validated["stopChecks"]["bridgeSockDir"], expected_bdir)
            self.assertLessEqual(len(expected_bsock.encode("utf-8")), 100)
            # Red line: policySha256 unchanged byte-for-byte
            self.assertEqual(validated["policySha256"], expected_cc_policy)

            # Linux short path does NOT inject OC_BOX_BRIDGE_SOCK or bridgeSockDir (zero regression)
            short_root = Path(td) / "r1"
            short_root.mkdir(mode=0o700)
            with mock.patch.dict(os.environ, {"OC_REMOTE_TEST_FAKE_DARWIN": "0"}):
                short_spec = cc.launch_spec(
                    {
                        "root": str(short_root),
                        "operationId": "op-short-linux-01",
                        "model": "claude-sonnet-4-6",
                        "cliPath": str(cli),
                        "accountHome": "/home/box",
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                        "bridgeFiles": bridge_files,
                    },
                    verified_probe,
                )
            self.assertNotIn("OC_BOX_BRIDGE_SOCK", short_spec["environment"])
            self.assertNotIn("bridgeSockDir", short_spec["stopChecks"])
            self.assertEqual(short_spec["policySha256"], expected_cc_policy)

            # Red controls: tampered bridgeSockDir / OC_BOX_BRIDGE_SOCK rejected by contract
            bad_sc = json.loads(json.dumps(spec))
            bad_sc["stopChecks"]["bridgeSockDir"] = f"/tmp/ocbr-{os.getuid()}-0000000000"
            with self.assertRaisesRegex(ValueError, "REMOTE_LAUNCH_STOP_CHECKS_INVALID"):
                contract.validate_launch_spec(bad_sc, long_root)

            bad_env = json.loads(json.dumps(spec))
            bad_env["environment"]["OC_BOX_BRIDGE_SOCK"] = "/tmp/evil.sock"
            with self.assertRaisesRegex(ValueError, "REMOTE_LAUNCH_ENV_INVALID"):
                contract.validate_launch_spec(bad_env, long_root)

            # controller._ensure_bridge_sock_dir creates 0700 dir; host.py accepts valid OC_BOX_BRIDGE_SOCK & rejects unsafe ones
            run_dir = long_root / "run"
            run_dir.mkdir(mode=0o700)
            try:
                controller._ensure_bridge_sock_dir(long_root, validated)
                bst = Path(expected_bdir).lstat()
                self.assertTrue(stat.S_ISDIR(bst.st_mode))
                self.assertEqual(stat.S_IMODE(bst.st_mode), 0o700)

                with mock.patch.dict(os.environ, {"OC_BOX_BRIDGE_SOCK": expected_bsock}):
                    h = host_mod.Host(str(run_dir), "sess-short", "/opt/homebrew/bin/claude", [])
                    self.assertEqual(h.sock_path, expected_bsock)
                # build_launch_env passes OC_BOX_PYTHON (non-empty absolute path) and OC_BRIDGE_SOCK
                env_list = host_mod.build_launch_env(
                    f"/Users/{user32}", str(run_dir), "default", darwin=True, sock_path=expected_bsock
                )
                self.assertIn(f"OC_BOX_PYTHON={sys.executable}", env_list)
                self.assertIn(f"OC_BRIDGE_SOCK={expected_bsock}", env_list)
                # Linux env also injects OC_BOX_PYTHON
                linux_env = host_mod.build_launch_env("/home/box", "/tmp/r", "default", darwin=False)
                self.assertIn(f"OC_BOX_PYTHON={sys.executable}", linux_env)

                # Red controls on host.resolve_bridge_sock_path: group-writable dir, symlink dir, >100B, foreign dir
                os.chmod(expected_bdir, 0o755)
                with self.assertRaises(ValueError):
                    host_mod.resolve_bridge_sock_path(str(run_dir), expected_bsock)
                os.chmod(expected_bdir, 0o700)

                with self.assertRaises(ValueError):
                    host_mod.resolve_bridge_sock_path(str(run_dir), "/tmp/not-allowed/b.sock")
                with self.assertRaises(ValueError):
                    host_mod.resolve_bridge_sock_path(str(run_dir), f"{expected_bdir}/" + "x" * 90)
                sym_sock = Path(expected_bdir) / "sym.sock"
                sym_sock.symlink_to("/tmp/target")
                with self.assertRaises(ValueError):
                    host_mod.resolve_bridge_sock_path(str(run_dir), str(sym_sock))
                sym_sock.unlink()

                # controller._cleanup_bridge_sock_dir removes socket and short dir cleanly
                (long_root / "LAUNCH.json").write_text(json.dumps(validated), encoding="utf-8")
                (long_root / "LAUNCH.json").chmod(0o600)
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                try:
                    s.bind(expected_bsock)
                finally:
                    s.close()
                controller._cleanup_bridge_sock_dir(long_root)
                self.assertFalse(Path(expected_bsock).exists())
                self.assertFalse(Path(expected_bdir).exists())
            finally:
                shutil.rmtree(expected_bdir, ignore_errors=True)

        # Verify register.ts uses OC_BOX_PYTHON, OC_BRIDGE_SOCK, and reports tap failure via sj.result(reason: 'error')
        reg_src = (REPO_ROOT / "packages" / "gateway" / "box-bridge-mod" / "oc-bridge" / "hooks" / "register.ts").read_text(
            encoding="utf-8"
        )
        self.assertIn("OC_BOX_PYTHON", reg_src)
        self.assertIn("OC_BRIDGE_SOCK", reg_src)
        self.assertIn("argv: [pythonBin, `${dir}/tap.py`, sock]", reg_src)
        self.assertIn("reason: 'error'", reg_src)
        self.assertIn("tap spawn failed", reg_src)
        self.assertIn("tap exited unexpectedly", reg_src)

    def test_15_darwin_pgid_reuse_no_miskill_tmux_stop_fail_closed_and_tmux_rss(self) -> None:
        test_boot_id = "abcdef12-3456-4789-9abc-def012345678"
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-pgidreuse-") as td:
            sdir = Path(td)
            res_root = sdir / "resources"
            lane_root = sdir / "lane"
            lane_root.mkdir(mode=0o700)
            env_patch = {
                "OC_REMOTE_RESOURCE_ROOT": str(res_root),
                "OC_REMOTE_TEST_FAKE_DARWIN": "1",
                "OC_REMOTE_TEST_BOOT_ID": test_boot_id,
            }
            # 1) PGID reuse protection: innocent sleeper holds PGID P, recorded startIdentity differs -> MUST NOT be killed!
            innocent = subprocess.Popen(
                [sys.executable, "-I", "-B", "-c", "import time; time.sleep(30)"],
                start_new_session=True,
            )
            try:
                with mock.patch.dict(os.environ, env_patch, clear=False):
                    os.environ.pop("OC_REMOTE_TEST_FAKE_SYSTEMD_DIR", None)
                    c = resources.ensure_slice("cc")
                    unit = "oc-cc-app-11223344556677889900aabb.scope"
                    fake_old_identity = "Mon Jan 01 00:00:00 2020"
                    entry = resources.register_darwin_scope(
                        unit,
                        c["slice"],
                        c["app"],
                        innocent.pid,
                        pgid=innocent.pid,
                        start_identity=fake_old_identity,
                    )
                    self.assertFalse(resources.darwin_pgid_matches_identity(innocent.pid, fake_old_identity))
                    self.assertTrue(
                        resources.darwin_pgid_matches_identity(
                            innocent.pid, resources.darwin_process_start_identity(innocent.pid)
                        )
                    )
                    manifest = {
                        "version": 4,
                        "driverId": "cc",
                        "engineId": "cc",
                        "driverDigest": "a" * 64,
                        "operationId": "op-reuse-1",
                        "runId": "run-reuse-1",
                        "generation": "1",
                        "profileId": "ebc80fa6-0348-49a3-b1c1-8a08017114d6",
                        "authEpoch": "ep-1",
                    }
                    binding = controller.binding_fields(manifest)
                    (lane_root / "APP-STARTING.json").write_text(
                        json.dumps({"unit": unit, "bootId": test_boot_id, **binding}), encoding="utf-8"
                    )
                    (lane_root / "APP-STARTING.json").chmod(0o600)
                    scope_doc = {
                        "unit": unit,
                        "bootId": test_boot_id,
                        **binding,
                        "cgroup": entry["cgroup"],
                        "cgroupPath": entry["sentinelDir"],
                        "pgid": innocent.pid,
                        "dev": entry["dev"],
                        "inode": entry["inode"],
                        "startIdentity": fake_old_identity,
                    }
                    (lane_root / "APP-SCOPE.json").write_text(json.dumps(scope_doc), encoding="utf-8")
                    (lane_root / "APP-SCOPE.json").chmod(0o600)

                    controller._stop_role_scope(lane_root, "app")
                    time.sleep(0.05)
                    # Innocent process MUST remain alive!
                    self.assertIsNone(innocent.poll(), "Reused PGID process was mistakenly killed!")
                    # And _prove_role_stopped proves original process exited cleanly!
                    proved = controller._prove_role_stopped(lane_root, manifest, "app")
                    self.assertIsNotNone(proved)
                    self.assertTrue(proved["domainRemoved"])
                    self.assertIsNone(innocent.poll())
            finally:
                if innocent.poll() is None:
                    try:
                        os.killpg(innocent.pid, signal.SIGKILL)
                    except OSError:
                        pass
                    innocent.wait(timeout=5)

            # 2) _prove_tmux_stopped distinguishes no-server/missing-session vs tmux failure/missing/permission error
            tmux_dir = lane_root / "tmux"
            tmux_dir.mkdir(mode=0o700)
            launch_spec = {
                "stopChecks": {
                    "tmuxTmpDir": str(tmux_dir),
                    "tmuxSocketLabel": "oc-box",
                    "sessions": ["oc-ar-test01"],
                }
            }
            (lane_root / "LAUNCH.json").write_text(json.dumps(launch_spec), encoding="utf-8")
            (lane_root / "LAUNCH.json").chmod(0o600)

            with mock.patch.object(controller.shutil, "which", return_value="/opt/homebrew/bin/tmux"):
                for ok_stderr in (
                    b"no server running on /tmp/x/oc-box\n",
                    b"can't find session: oc-ar-test01\n",
                    b"error connecting to /tmp/x/oc-box (No such file or directory)\n",
                ):
                    with mock.patch.object(
                        controller.subprocess,
                        "run",
                        return_value=subprocess.CompletedProcess(["tmux"], 1, b"", ok_stderr),
                    ):
                        controller._prove_tmux_stopped(lane_root)

                # Session still alive (rc=0) -> REMOTE_STOP_TMUX_SESSION_ALIVE
                with mock.patch.object(
                    controller.subprocess,
                    "run",
                    return_value=subprocess.CompletedProcess(["tmux"], 0, b"", b""),
                ):
                    with self.assertRaisesRegex(ValueError, "REMOTE_STOP_TMUX_SESSION_ALIVE"):
                        controller._prove_tmux_stopped(lane_root)

                # Permission denied or unexpected error -> REMOTE_STOP_TMUX_CHECK_FAILED
                for bad_stderr in (
                    b"error connecting to /tmp/x/oc-box (Permission denied)\n",
                    b"dyld: Library not loaded\n",
                    b"",
                ):
                    with mock.patch.object(
                        controller.subprocess,
                        "run",
                        return_value=subprocess.CompletedProcess(["tmux"], 1, b"", bad_stderr),
                    ):
                        with self.assertRaisesRegex(ValueError, "REMOTE_STOP_TMUX_CHECK_FAILED"):
                            controller._prove_tmux_stopped(lane_root)

                # Subprocess OSError -> REMOTE_STOP_TMUX_CHECK_FAILED
                with mock.patch.object(controller.subprocess, "run", side_effect=OSError("exec fail")):
                    with self.assertRaisesRegex(ValueError, "REMOTE_STOP_TMUX_CHECK_FAILED"):
                        controller._prove_tmux_stopped(lane_root)

            # Missing tmux binary -> REMOTE_STOP_TMUX_CHECK_FAILED
            with mock.patch.object(controller.shutil, "which", return_value=None):
                with self.assertRaisesRegex(ValueError, "REMOTE_STOP_TMUX_CHECK_FAILED"):
                    controller._prove_tmux_stopped(lane_root)

            # 3) Darwin slice memory accounting includes tmux session tree RSS with timeout fallback
            with mock.patch.dict(os.environ, env_patch, clear=False):
                os.environ.pop("OC_REMOTE_TEST_FAKE_SYSTEMD_DIR", None)
                c = resources.ensure_slice("cc")
                unit_rss = "oc-cc-app-aabbccdd1122334455667788.scope"
                tmux_sock_dir = tmux_dir / f"tmux-{os.getuid()}"
                tmux_sock_dir.mkdir(mode=0o700, parents=True)
                (tmux_sock_dir / "oc-box").write_text("", encoding="utf-8")

                # Mock process table: scope pgid=5000 (10 MiB), tmux pane=6000 (200 MiB) + child=6001 (150 MiB), unrelated=7000 (500 MiB)
                mib = 1024 * 1024
                fake_table = [
                    (5000, 1, 5000, 10 * mib),
                    (6000, 1, 6000, 200 * mib),
                    (6001, 6000, 6000, 150 * mib),
                    (7000, 1, 7000, 500 * mib),
                ]
                with (
                    mock.patch.object(resources, "darwin_process_start_identity", return_value="Thu Dec 31 01:00:00 2026"),
                    mock.patch.object(resources, "darwin_pgid_matches_identity", return_value=True),
                    mock.patch.object(resources, "darwin_ps_process_table", return_value=fake_table),
                    mock.patch.object(
                        resources.subprocess,
                        "run",
                        return_value=subprocess.CompletedProcess(["tmux"], 0, "6000\n", ""),
                    ),
                ):
                    resources.register_darwin_scope(
                        unit_rss,
                        c["slice"],
                        c["app"],
                        5000,
                        pgid=5000,
                        start_identity="Thu Dec 31 01:00:00 2026",
                        tmux_tmp_dir=str(tmux_dir),
                        tmux_socket_label="oc-box",
                    )
                    slice_mem = resources.darwin_slice_memory_current(c["slice"])
                    self.assertEqual(slice_mem, (10 + 200 + 150) * mib)

                # Timeout in tmux list-panes falls back cleanly without raising
                with mock.patch.object(
                    resources.subprocess,
                    "run",
                    side_effect=subprocess.TimeoutExpired(["tmux"], 2.0),
                ):
                    self.assertEqual(resources.darwin_tmux_pane_pids(str(tmux_dir), "oc-box"), set())

    def test_16_mcp_socket_utc_start_ticks_keychain_parity_and_darwin_codex_snapshot(self) -> None:
        host_mod = _load_module("box_bridge_host_kc", REPO_ROOT / "packages" / "gateway" / "box-bridge-mod" / "host.py")
        hostd = _load_module("oc_remote_hostd_kc", SCRIPT_DIR / "oc-remote-hostd.py")

        # 1) mcp_socket.process_start_ticks forces TZ=UTC + LC_ALL=C and is timezone-invariant
        seen_envs = []

        def fake_ps(cmd, **kwargs):
            seen_envs.append((cmd, kwargs.get("env")))
            return subprocess.CompletedProcess(cmd, 0, "Thu Dec 31 01:23:45 2026\n", "")

        with mock.patch.object(mcp_socket.subprocess, "run", side_effect=fake_ps):
            t_utc = mcp_socket.process_start_ticks(os.getpid(), darwin=True)
        self.assertEqual(len(seen_envs), 1)
        self.assertEqual(seen_envs[0][1].get("TZ"), "UTC")
        self.assertEqual(seen_envs[0][1].get("LC_ALL"), "C")
        self.assertEqual(t_utc, mcp_socket.parse_darwin_lstart_ticks("Thu Dec 31 01:23:45 2026"))

        # Real /bin/ps call gives identical ticks under two different local timezones
        with mock.patch.dict(os.environ, {"TZ": "America/Los_Angeles"}):
            t_la = mcp_socket.process_start_ticks(os.getpid(), darwin=True)
        with mock.patch.dict(os.environ, {"TZ": "Asia/Taipei"}):
            t_tw = mcp_socket.process_start_ticks(os.getpid(), darwin=True)
        self.assertEqual(t_la, t_tw)
        self.assertTrue(t_la.isdigit() and int(t_la) > 0)

        # etime fallback parser
        self.assertEqual(mcp_socket.parse_darwin_etime_seconds("02:30"), 150)
        self.assertEqual(mcp_socket.parse_darwin_etime_seconds("01:02:03"), 3723)
        self.assertEqual(mcp_socket.parse_darwin_etime_seconds("2-01:02:03"), 2 * 86400 + 3723)

        # 2) Named profile Keychain parity between oc-remote-hostd.py and box-bridge-mod/host.py
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-kcparity-") as td:
            home = Path(td)
            (home / ".claude" / "projects").mkdir(parents=True)
            cfg_work = home / ".claude-work"
            cfg_work.mkdir(mode=0o700)
            (cfg_work / "projects").symlink_to(home / ".claude" / "projects")
            # No .credentials.json on disk (macOS Keychain-only login)
            svc_host = host_mod.macos_cc_keychain_service(str(cfg_work))
            svc_hostd = hostd._macos_cc_keychain_service("work", cfg_work)
            self.assertEqual(svc_host, svc_hostd)
            self.assertEqual(
                svc_host,
                "Claude Code-credentials-" + hashlib.sha256(str(cfg_work).encode("utf-8")).hexdigest()[:8],
            )
            # NFD vs NFC normalization matches on both sides
            nfd_path = "/Users/caf\u0065\u0301/.claude-work"
            nfc_path = "/Users/caf\u00e9/.claude-work"
            self.assertEqual(host_mod.macos_cc_keychain_service(nfd_path), host_mod.macos_cc_keychain_service(nfc_path))
            self.assertEqual(
                host_mod.macos_cc_keychain_service(nfd_path),
                hostd._macos_cc_keychain_service("work", Path(nfd_path)),
            )

            # On Darwin, profile_safe passes when Keychain has the exact service (without -w)
            kc_calls = []

            def fake_security(cmd, **kwargs):
                kc_calls.append((cmd, kwargs))
                return subprocess.CompletedProcess(cmd, 0)

            with mock.patch.object(host_mod.subprocess, "run", side_effect=fake_security):
                self.assertTrue(host_mod.profile_safe(str(cfg_work), str(home), darwin=True))
            self.assertEqual(len(kc_calls), 1)
            self.assertNotIn("-w", kc_calls[0][0])
            self.assertIn(svc_host, kc_calls[0][0])
            self.assertEqual(kc_calls[0][1].get("stdout"), subprocess.DEVNULL)

            # On Linux (darwin=False), missing .credentials.json STILL fails closed
            self.assertFalse(host_mod.profile_safe(str(cfg_work), str(home), darwin=False))
            # On Darwin when Keychain misses (rc=44), fails closed
            with mock.patch.object(
                host_mod.subprocess,
                "run",
                return_value=subprocess.CompletedProcess(["security"], 44),
            ):
                self.assertFalse(host_mod.profile_safe(str(cfg_work), str(home), darwin=True))

        # 3) Darwin Codex native binary resolution (arm64 / x64 / large Mach-O >4 MiB)
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-codexmac-") as td:
            root = Path(td)
            # arm64 npm layout relative to exe_path
            arm_pkg = root / "node_modules" / "@openai" / "codex"
            arm_cli = arm_pkg / "bin" / "codex.js"
            arm_cli.parent.mkdir(parents=True)
            arm_cli.write_text("#!/usr/bin/env node\n", encoding="utf-8")
            arm_cli.chmod(0o755)
            arm_native = (
                arm_pkg / "node_modules" / "@openai" / "codex-darwin-arm64" / "vendor" / "aarch64-apple-darwin" / "bin" / "codex"
            )
            arm_native.parent.mkdir(parents=True)
            arm_native.write_bytes(b"\xcf\xfa\xed\xfe" + b"A" * 1024)
            arm_native.chmod(0o755)

            with (
                mock.patch.object(hostd, "_is_darwin", return_value=True),
                mock.patch.object(hostd.platform, "machine", return_value="arm64"),
            ):
                self.assertEqual(hostd.resolve_codex_native_binary(str(arm_cli)), arm_native.resolve())

            # x86_64 npm layout
            x64_native = (
                arm_pkg / "node_modules" / "@openai" / "codex-darwin-x64" / "vendor" / "x86_64-apple-darwin" / "bin" / "codex"
            )
            x64_native.parent.mkdir(parents=True)
            x64_native.write_bytes(b"\xcf\xfa\xed\xfe" + b"X" * 1024)
            x64_native.chmod(0o755)
            with (
                mock.patch.object(hostd, "_is_darwin", return_value=True),
                mock.patch.object(hostd.platform, "machine", return_value="x86_64"),
            ):
                self.assertEqual(hostd.resolve_codex_native_binary(str(arm_cli)), x64_native.resolve())

            # Large (>4 MiB) standalone Mach-O binary succeeds in codex_execution_snapshot
            codex_home = root / "codex-home"
            codex_home.mkdir(mode=0o700)
            (codex_home / "models_cache.json").write_text(
                json.dumps({"models": [{"slug": "gpt-6.3-astra", "tool_mode": "direct"}]}),
                encoding="utf-8",
            )
            big_macho = root / "standalone" / "codex"
            big_macho.parent.mkdir(parents=True)
            big_bytes = b"\xcf\xfa\xed\xfe" + (b"\x00" * (5 * 1024 * 1024))
            big_macho.write_bytes(big_bytes)
            big_macho.chmod(0o755)
            with (
                mock.patch.object(hostd, "_is_darwin", return_value=True),
                mock.patch.object(hostd.platform, "machine", return_value="arm64"),
            ):
                snap, err = hostd.codex_execution_snapshot(
                    codex_home,
                    str(big_macho),
                    [{"upstream_model_id": "gpt-6.3-astra", "native": {"id": "gpt-6.3-astra"}}],
                )
            self.assertIsNone(err)
            self.assertIsNotNone(snap)
            expected_big_sha = hashlib.sha256(big_bytes).hexdigest()
            self.assertEqual(snap["cliSha256"], expected_big_sha)
            self.assertEqual(snap["nativeSha256"], expected_big_sha)


if __name__ == "__main__":
    unittest.main()
