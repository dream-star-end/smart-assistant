#!/usr/bin/env python3
"""Automated Python <-> TypeScript single-source driver contract drift test suite (`OCV5-1006`).

Verifies:
1. Python (`core/contract.py` & `drivers/{cc,codex,antigravity,example_echo}.py`) and TypeScript
   (`packages/gateway/src/remotePool/driverContract.ts`) read the exact same JSON contract and
   agree 100% on driver capabilities, effort normalization, service tiers, error code semantics,
   media bounds, and tool bridge lockdown rules.
2. `install-v4-node.py` packages `core/driver_contract.json` into standalone content-addressed
   remote-node bundles, preserves identical `coreDigest`, works with zero repo `packages/` access,
   and detects 1-byte contract tampering via `coreDigest` mismatch.
3. Red-green negative controls: tampered or missing contract fields fail closed immediately.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import subprocess
import sys
import tempfile
import unittest

AGENT_REMOTE_DIR = Path(__file__).resolve().parent
REPO_ROOT = AGENT_REMOTE_DIR.parents[1]
CONTRACT_SOT_PATH = REPO_ROOT / "packages" / "gateway" / "src" / "remotePool" / "driverContract.json"
REGISTRY_PATH = AGENT_REMOTE_DIR / "drivers" / "registry.json"

if str(AGENT_REMOTE_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_REMOTE_DIR))

from core import contract, mcp_client  # noqa: E402
from drivers import antigravity, cc, codex, example_echo  # noqa: E402


def _load_installer_module():
    spec = importlib.util.spec_from_file_location("install_v4_node", AGENT_REMOTE_DIR / "install-v4-node.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _load_sync_module():
    spec = importlib.util.spec_from_file_location("sync_v4_nodes", AGENT_REMOTE_DIR / "sync-v4-nodes.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class DriverContractDriftTests(unittest.TestCase):
    def test_01_single_source_path_and_driver_parity(self) -> None:
        resolved = contract.resolve_driver_contract_path()
        self.assertIsNotNone(resolved)
        self.assertEqual(resolved.resolve(), CONTRACT_SOT_PATH.resolve())

        doc = contract.load_driver_contract()
        reg = contract.load_registry()

        self.assertEqual(set(reg.keys()), set(doc["drivers"].keys()))
        for drv_id, reg_meta in reg.items():
            drv_contract = doc["drivers"][drv_id]
            self.assertEqual(drv_contract["driverId"], reg_meta["driverId"])
            self.assertEqual(drv_contract["engineId"], reg_meta["engineId"])
            self.assertEqual(drv_contract["authorityEngine"], reg_meta["authorityEngine"])
            self.assertEqual(drv_contract["driverVersion"], reg_meta["driverVersion"])
            self.assertEqual(drv_contract["runnerMode"], reg_meta["runnerMode"])

        self.assertEqual(cc.usage_policy(), doc["drivers"]["cc"]["usagePolicy"])
        self.assertEqual(codex.usage_policy(), doc["drivers"]["codex"]["usagePolicy"])
        self.assertEqual(antigravity.usage_policy(), doc["drivers"]["antigravity"]["usagePolicy"])
        self.assertEqual(example_echo.usage_policy(), doc["drivers"]["example_echo"]["usagePolicy"])

        self.assertEqual(mcp_client.SERVER, doc["toolBridge"]["serverName"])
        self.assertEqual(contract.TOOL_BRIDGE_SERVER, doc["toolBridge"]["serverName"])

    def test_02_effort_service_tier_and_error_code_semantics(self) -> None:
        doc = contract.load_driver_contract()

        # Effort normalization (canonical + aliases + rejection)
        for eff in doc["efforts"]["canonical"]:
            self.assertEqual(contract.normalize_effort(eff), eff)
            self.assertEqual(contract.normalize_effort(eff.upper()), eff)
            self.assertEqual(antigravity._normalize_effort(f"  {eff}  "), eff)
        self.assertEqual(contract.normalize_effort("extra_high"), "xhigh")
        self.assertEqual(contract.normalize_effort("extra-high"), "xhigh")
        self.assertEqual(contract.normalize_effort("med"), "medium")
        self.assertEqual(antigravity._normalize_effort("extra_high"), "xhigh")
        self.assertEqual(contract.normalize_effort(""), "")
        self.assertEqual(contract.normalize_effort(None), "")

        with self.assertRaisesRegex(ValueError, "REMOTE_ADMIT_EFFORT_INVALID"):
            contract.normalize_effort("ultra")
        with self.assertRaisesRegex(ValueError, "AGY_EFFORT_INVALID"):
            antigravity._normalize_effort("ultra")

        # Codex encode normalizes effort aliases through contract and rejects invalid effort
        codex_state = {"initialized": True, "sessionId": "t-contract-1", "expectedModel": "gpt-6-luna"}
        enc_ok = codex.encode(
            {"kind": "newTurn", "commandId": "cmd-eff-1", "model": "gpt-6-luna", "prompt": "hi", "effort": "extra_high"},
            codex_state,
        )
        self.assertIn('"effort":"xhigh"', enc_ok["lines"][0])
        with self.assertRaisesRegex(ValueError, "REMOTE_ADMIT_EFFORT_INVALID"):
            codex.encode(
                {"kind": "newTurn", "commandId": "cmd-eff-2", "model": "gpt-6-luna", "prompt": "hi", "effort": "ultra"},
                codex_state,
            )

        # Service tiers
        for tier in doc["serviceTiers"]["canonical"]:
            self.assertEqual(contract.normalize_service_tier(tier.upper()), tier)
        with self.assertRaisesRegex(ValueError, "REMOTE_SERVICE_TIER_INVALID"):
            contract.normalize_service_tier("priority")

        # Error codes emitted by drivers are all registered in the shared contract
        required_codes = (
            "CC_AUTH_ERROR",
            "CC_ACCOUNT_VERIFICATION_REQUIRED",
            "CC_RATE_LIMITED",
            "CC_CONTEXT_TOO_LONG",
            "CC_API_ERROR",
            "CC_TURN_EXECUTION_ERROR",
            "CC_RESULT_CONFLICT",
            "CODEX_AUTH_MISSING",
            "CODEX_TURN_FAILED",
            "CODEX_RPC_ERROR",
            "AGY_TURN_ERROR",
            "AGY_HOST_ERROR",
            "AGY_EFFORT_INVALID",
            "AGY_IMAGE_INVALID",
            "AGY_IMAGE_LIMIT_EXCEEDED",
            "ECHO_TURN_ERROR",
            "REMOTE_NODE_MEMORY_EXHAUSTED",
            "REMOTE_NODE_TASKS_EXHAUSTED",
            "REMOTE_TOOL_RECEIPT_UNPROVEN",
        )
        for code in required_codes:
            spec = contract.lookup_error_code_spec(code)
            self.assertIsNotNone(spec, f"Missing canonical error code in contract: {code}")
        self.assertEqual(contract.lookup_error_code_spec("CC_AUTH_ERROR")["category"], "auth")
        self.assertFalse(contract.lookup_error_code_spec("CC_AUTH_ERROR")["retryable"])
        self.assertTrue(contract.lookup_error_code_spec("CC_RATE_LIMITED")["retryable"])
        self.assertTrue(contract.lookup_error_code_spec("REMOTE_TOOL_RECEIPT_UNPROVEN")["fenceLane"])

    def test_03_ts_python_cross_process_parity(self) -> None:
        tsx_bin = REPO_ROOT / "node_modules" / ".bin" / "tsx"
        if not tsx_bin.is_file():
            self.skipTest(f"tsx binary not present at {tsx_bin}")

        ts_script = (
            "import { REMOTE_DRIVER_CONTRACT, normalizeRemoteEffort, normalizeRemoteServiceTierFromContract } "
            "from './packages/gateway/src/remotePool/driverContract.ts';"
            "console.log(JSON.stringify({"
            "contract: REMOTE_DRIVER_CONTRACT,"
            "effortXhigh: normalizeRemoteEffort('extra_high'),"
            "tierFast: normalizeRemoteServiceTierFromContract('FAST')"
            "}));"
        )
        raw_out = subprocess.check_output(
            [str(tsx_bin), "-e", ts_script],
            cwd=str(REPO_ROOT),
            timeout=20,
            text=True,
        )
        ts_data = json.loads(raw_out)
        py_doc = contract.load_driver_contract()
        self.assertEqual(ts_data["contract"], py_doc)
        self.assertEqual(ts_data["effortXhigh"], contract.normalize_effort("extra_high"))
        self.assertEqual(ts_data["tierFast"], contract.normalize_service_tier("FAST"))

    def test_04_install_v4_node_bundle_self_contained_and_tamper_evident(self) -> None:
        installer = _load_installer_module()
        payload = installer.build_bundle_payload("ocuser", ["127.0.0.1"], 22)
        self.assertIn("core/driver_contract.json", payload["files"])

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-bundle-") as td:
            res = installer.install_bundle_locally(payload, Path(td))
            bundle_root = Path(res["bundleRoot"])
            bundled_contract = bundle_root / "core" / "driver_contract.json"
            self.assertTrue(bundled_contract.is_file())
            self.assertEqual(bundled_contract.read_bytes(), CONTRACT_SOT_PATH.read_bytes())
            self.assertEqual(res["coreDigest"], payload["coreDigest"])

            # Verify isolated bundle loads contract & all production drivers without repo packages/
            probe_code = "\n".join(
                [
                    "import sys",
                    f"sys.path.insert(0, {str(bundle_root)!r})",
                    "from core import contract",
                    "doc = contract.load_driver_contract()",
                    f"assert str(contract.resolve_driver_contract_path()) == {str(bundled_contract.resolve())!r}",
                    "for d in ('cc', 'codex', 'antigravity'):",
                    "    mod, _, _ = contract.load_driver(d)",
                    "    assert mod.usage_policy() == doc['drivers'][d]['usagePolicy']",
                    "print('BUNDLE_OK')",
                ]
            )
            out = subprocess.check_output(
                ["python3", "-I", "-B", "-c", probe_code],
                cwd=str(bundle_root),
                timeout=15,
                text=True,
            ).strip()
            self.assertEqual(out, "BUNDLE_OK")

            # Tampering 1 byte in bundled contract immediately changes coreDigest
            tampered_bytes = bundled_contract.read_bytes().replace(b'"xhigh"', b'"XHIGH"', 1)
            bundled_contract.write_bytes(tampered_bytes)
            tampered_digest = contract.compute_core_digest(bundle_root / "core")
            self.assertNotEqual(tampered_digest, payload["coreDigest"])

    def test_05_red_green_tamper_and_missing_fields_fail_closed(self) -> None:
        baseline = contract.load_driver_contract()

        def mutate_and_assert(mutator, expected_regex: str) -> None:
            doc = copy.deepcopy(baseline)
            mutator(doc)
            with self.assertRaisesRegex(ValueError, expected_regex):
                contract.validate_driver_contract(doc)

        mutate_and_assert(lambda d: d.pop("efforts"), "REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID")
        mutate_and_assert(lambda d: d.pop("errorCodes"), "REMOTE_DRIVER_CONTRACT_ERRORS_INVALID")
        mutate_and_assert(lambda d: d.pop("drivers"), "REMOTE_DRIVER_CONTRACT_DRIVERS_INVALID")
        mutate_and_assert(lambda d: d.pop("media"), "REMOTE_DRIVER_CONTRACT_MEDIA_INVALID")
        mutate_and_assert(lambda d: d.pop("toolBridge"), "REMOTE_DRIVER_CONTRACT_TOOL_BRIDGE_INVALID")
        mutate_and_assert(lambda d: d.__setitem__("schemaVersion", 2), "REMOTE_DRIVER_CONTRACT_SCHEMA_VERSION_INVALID")
        mutate_and_assert(lambda d: d.__setitem__("protocolVersion", 5), "REMOTE_DRIVER_CONTRACT_PROTOCOL_VERSION_INVALID")
        mutate_and_assert(
            lambda d: d["efforts"]["aliases"].__setitem__("bogus", "nonexistent"),
            "REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID",
        )
        mutate_and_assert(
            lambda d: d["errorCodes"]["CC_AUTH_ERROR"].__setitem__("retryable", "yes"),
            "REMOTE_DRIVER_CONTRACT_ERRORS_INVALID",
        )
        mutate_and_assert(
            lambda d: d["toolBridge"].__setitem__("serverName", "not_ocbridge"),
            "REMOTE_DRIVER_CONTRACT_TOOL_BRIDGE_INVALID",
        )

        # Sandbox override guard rejects non-/tmp/oc-drvtest- path or allow_sandbox_override=False
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-ct-") as td:
            copy_path = Path(td) / "driver_contract.json"
            copy_path.write_bytes(CONTRACT_SOT_PATH.read_bytes())
            os.chmod(copy_path, 0o600)
            with self.assertRaisesRegex(ValueError, "REMOTE_CONTRACT_OVERRIDE_FORBIDDEN"):
                contract.load_driver_contract(copy_path, allow_sandbox_override=False)
            loaded = contract.load_driver_contract(copy_path, allow_sandbox_override=True)
            self.assertEqual(loaded, baseline)

    def test_06_normalize_managed_ssh_public_key_trailing_newline_and_injection_guard(self) -> None:
        installer = _load_installer_module()
        key_b64 = base64.b64encode(b"0123456789abcdef0123456789abcdef").decode("ascii")
        expected = f"ssh-ed25519 {key_b64} {installer.KEY_COMMENT}"

        self.assertEqual(installer.normalize_managed_ssh_public_key(f"ssh-ed25519 {key_b64} user@host\n"), expected)
        self.assertEqual(installer.normalize_managed_ssh_public_key(f"ssh-ed25519 {key_b64} user@host\r\n"), expected)
        self.assertEqual(installer.normalize_managed_ssh_public_key(f"ssh-ed25519 {key_b64}\n\n"), expected)

        for bad in (
            f"ssh-ed25519 {key_b64}\nssh-ed25519 {key_b64}",
            f"ssh-ed25519 {key_b64} user@host\rcommand=\"id\"",
            f"ssh-ed25519 {key_b64}\x00",
            f"ssh-ed25519 {key_b64} user@host\x00\n",
        ):
            with self.assertRaisesRegex(ValueError, "Invalid control character in SSH public key"):
                installer.normalize_managed_ssh_public_key(bad)

    def test_guard_preserves_outgoing_and_live_before_history(self) -> None:
        installer = _load_installer_module()
        payload = installer.build_bundle_payload("box", ["127.0.0.1"], 22)
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            # Put the two smallest hashes outside the old lexical top seven.
            sources = {hashlib.sha256(bytes([i])).hexdigest(): bytes([i]) for i in range(12)}
            outgoing, live, newest, *rest = sorted(sources)
            for i, digest in enumerate([outgoing, live, *rest, newest]):
                path = root / digest / "core/controller.py"
                path.parent.mkdir(parents=True)
                path.write_bytes(sources[digest])
                os.utime(path, (100 + i, 100 + i))

            payload["drainControllers"] = [outgoing, live, outgoing, payload["controllerSha256"]]
            installed = installer.install_bundle_locally(payload, root)
            guard = Path(installed["bundleRoot"]) / "core/guard.json"
            before = guard.read_bytes()
            controllers = json.loads(before)["controllers"]
            digests = [c["sha256"] for c in controllers]
            self.assertEqual(digests[:4], [payload["controllerSha256"], outgoing, live, newest])
            self.assertEqual(len(set(digests)), 8)
            self.assertEqual(len(controllers), 8)
            # The same selector ships to the real node (no repo or master-only imports).
            ns = {}
            script = installer.REMOTE_INSTALL_SCRIPT
            exec(script[:script.index("req = json.loads(sys.stdin.read())")], ns)
            self.assertEqual(ns["select_guard_controllers"](root, digests[0], [outgoing, live]), controllers)

            for pins in [list(sources)[:8], ["0" * 64], ["../escape"]]:
                with self.assertRaises((RuntimeError, ValueError)):
                    installer.install_bundle_locally({**payload, "drainControllers": pins}, root)
                self.assertEqual(guard.read_bytes(), before)
            path = root / live / "core/controller.py"
            path.write_bytes(b"corrupt")
            with self.assertRaisesRegex(RuntimeError, "Unverified live"):
                installer.install_bundle_locally(payload, root)
            self.assertEqual(guard.read_bytes(), before)
            path.unlink()
            path.symlink_to(root / outgoing / "core/controller.py")
            with self.assertRaisesRegex(RuntimeError, "Unverified live"):
                installer.install_bundle_locally(payload, root)
            self.assertEqual(guard.read_bytes(), before)

    def test_sync_pins_previous_and_unreleased_generations_or_keeps_old_guard(self) -> None:
        sync = _load_sync_module()
        node = {"label": "dev", "host": "192.0.2.8", "port": 22022, "sshUser": "box",
                "keyId": "dev", "adminSsh": "ssh dev"}
        previous, live = "1" * 64, "2" * 64
        calls = []

        def read_pins(host, port, user):
            self.assertEqual((host, port, user), ("192.0.2.8", 22022, "box"))
            return [previous, live]

        def failed_probe(*args):
            raise RuntimeError("database unavailable")

        def run(cmd):
            calls.append(cmd)
            return 0, "{}", ""

        with tempfile.TemporaryDirectory() as td:
            config, state = Path(td) / "nodes", Path(td) / "state"
            config.write_text(json.dumps({"nodes": [node]}))
            state.write_text(json.dumps({"nodes": {"dev": {**node, "controllerSha256": previous}}}))
            before = state.read_bytes()
            rc, _ = sync.sync_nodes(config, state, installer_runner=run, drain_pin_reader=failed_probe)
            self.assertEqual(rc, 1)
            self.assertFalse(calls)
            self.assertEqual(state.read_bytes(), before)
            rc, _ = sync.sync_nodes(config, state, installer_runner=run, drain_pin_reader=read_pins)
            self.assertEqual(rc, 0)
            self.assertEqual(calls[0][-4:], ["--drain-controller-sha256", previous,
                                             "--drain-controller-sha256", live])
            rc, _ = sync.sync_nodes(config, state, installer_runner=run, drain_pin_reader=failed_probe)
            self.assertEqual(rc, 0)
            self.assertEqual(len(calls), 1)

    def test_07_sync_v4_nodes_idempotency_flags_and_prod_guard(self) -> None:
        sync_mod = _load_sync_module()
        sync_script = AGENT_REMOTE_DIR / "sync-v4-nodes.py"
        expected_stamp = sync_mod.compute_bundle_stamp()["bundleStamp"]

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-sync-") as td:
            td_path = Path(td)
            state_path = td_path / "state.json"
            missing_cfg = td_path / "does-not-exist.json"

            # 1) Missing config exits 0 with expected JSON payload
            proc_missing = subprocess.run(
                [sys.executable, str(sync_script), "--config", str(missing_cfg), "--state-file", str(state_path)],
                text=True,
                capture_output=True,
                timeout=15,
                check=False,
            )
            self.assertEqual(proc_missing.returncode, 0, proc_missing.stderr)
            self.assertEqual(
                json.loads(proc_missing.stdout.strip()),
                {"ok": True, "skipped": "config_not_found", "results": []},
            )

            cfg_path = td_path / "nodes.json"
            cfg_doc = {
                "nodes": [
                    {
                        "label": "cc5-us",
                        "host": "136.86.253.46",
                        "port": 22,
                        "sshUser": "box",
                        "keyDir": "/etc/openclaude/remote-pool-keys",
                        "keyId": "rpoolv4",
                        "sourceIps": ["38.55.252.217"],
                        "adminSsh": "ssh root@136.86.253.46",
                        "useSudo": False,
                        "verifyEngine": "antigravity",
                    },
                    {
                        "label": "cc5-eu",
                        "host": "198.51.100.20",
                        "port": 2222,
                        "sshUser": "box",
                        "keyDir": "/etc/openclaude/remote-pool-keys",
                        "publicKey": "ssh-ed25519 " + base64.b64encode(b"abcdef0123456789abcdef01").decode("ascii"),
                        "adminSsh": "ssh root@198.51.100.20",
                        "useSudo": True,
                    },
                ]
            }
            cfg_path.write_text(json.dumps(cfg_doc), encoding="utf-8")

            # 2) --dry-run does not invoke installer or write state file
            calls: list[list[str]] = []

            def fake_runner(cmd: list[str]) -> tuple[int, str, str]:
                calls.append(cmd)
                return 0, json.dumps({"ok": True, "host": "mock"}), ""

            rc, summary = sync_mod.sync_nodes(
                cfg_path, state_path, dry_run=True, installer_runner=fake_runner
            )
            self.assertEqual(rc, 0)
            self.assertEqual(len(calls), 0)
            self.assertFalse(state_path.exists())
            self.assertEqual([r["status"] for r in summary["results"]], ["dry_run", "dry_run"])

            # 3) --node filters to single node and passes --prepare-host-keys
            rc, summary = sync_mod.sync_nodes(
                cfg_path, state_path, node_filter="cc5-us", installer_runner=fake_runner
            )
            self.assertEqual(rc, 0)
            self.assertEqual(len(calls), 1)
            self.assertIn("--prepare-host-keys", calls[0])
            self.assertIn("--verify-engine", calls[0])
            self.assertEqual(summary["results"][0]["status"], "synced")
            self.assertEqual(summary["results"][0]["bundleStamp"], expected_stamp)

            saved_state = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertEqual(saved_state["nodes"]["cc5-us"]["bundleStamp"], expected_stamp)
            self.assertNotIn("cc5-eu", saved_state["nodes"])

            # 4) Re-running skips up-to-date node (cc5-us) and only syncs cc5-eu
            calls.clear()
            rc, summary = sync_mod.sync_nodes(cfg_path, state_path, installer_runner=fake_runner)
            self.assertEqual(rc, 0)
            self.assertEqual([r["status"] for r in summary["results"]], ["skipped_up_to_date", "synced"])
            self.assertEqual(len(calls), 1)
            self.assertIn("--public-key", calls[0])
            self.assertIn("--use-sudo", calls[0])
            self.assertNotIn("--prepare-host-keys", calls[0])

            # 5) Full up-to-date run makes zero installer calls; --force overrides skip
            calls.clear()
            rc, summary = sync_mod.sync_nodes(cfg_path, state_path, installer_runner=fake_runner)
            self.assertEqual(rc, 0)
            self.assertEqual(len(calls), 0)
            self.assertEqual([r["status"] for r in summary["results"]], ["skipped_up_to_date", "skipped_up_to_date"])

            rc, summary = sync_mod.sync_nodes(cfg_path, state_path, force=True, installer_runner=fake_runner)
            self.assertEqual(rc, 0)
            self.assertEqual(len(calls), 2)
            self.assertEqual([r["status"] for r in summary["results"]], ["synced", "synced"])

            # 6) Hard redline blocks kl-mirror / prod / 186.244.238.121 without blocking other nodes
            blocked_cfg = td_path / "blocked.json"
            blocked_cfg.write_text(
                json.dumps({
                    "nodes": [
                        {"label": "kl-mirror-node", "host": "10.0.0.1", "keyId": "k", "adminSsh": "ssh root@10.0.0.1"},
                        {"label": "my-prod-box", "host": "10.0.0.2", "keyId": "k", "adminSsh": "ssh root@10.0.0.2"},
                        {"label": "innocent-label", "host": "186.244.238.121", "keyId": "k", "adminSsh": "ssh root@186.244.238.121"},
                        {
                            "label": "cc5-us",
                            "host": "136.86.253.46",
                            "port": 22,
                            "sshUser": "box",
                            "keyId": "rpoolv4",
                            "adminSsh": "ssh root@136.86.253.46",
                        },
                    ]
                }),
                encoding="utf-8",
            )
            calls.clear()
            rc, summary = sync_mod.sync_nodes(
                blocked_cfg, state_path, force=True, installer_runner=fake_runner
            )
            self.assertEqual(rc, 1)
            self.assertFalse(summary["ok"])
            self.assertEqual(
                [r["status"] for r in summary["results"]],
                ["blocked", "blocked", "blocked", "synced"],
            )
            self.assertEqual(len(calls), 1)

            # Verify CLI invocation also enforces redline and respects state vs --force
            proc_blocked = subprocess.run(
                [
                    sys.executable,
                    str(sync_script),
                    "--config",
                    str(blocked_cfg),
                    "--state-file",
                    str(state_path),
                    "--dry-run",
                    "--json",
                ],
                text=True,
                capture_output=True,
                timeout=15,
                check=False,
            )
            self.assertEqual(proc_blocked.returncode, 1)
            cli_out = json.loads(proc_blocked.stdout)
            self.assertFalse(cli_out["ok"])
            self.assertEqual(
                [r["status"] for r in cli_out["results"]],
                ["blocked", "blocked", "blocked", "skipped_up_to_date"],
            )

            proc_blocked_force = subprocess.run(
                [
                    sys.executable,
                    str(sync_script),
                    "--config",
                    str(blocked_cfg),
                    "--state-file",
                    str(state_path),
                    "--dry-run",
                    "--force",
                    "--json",
                ],
                text=True,
                capture_output=True,
                timeout=15,
                check=False,
            )
            self.assertEqual(proc_blocked_force.returncode, 1)
            cli_force_out = json.loads(proc_blocked_force.stdout)
            self.assertFalse(cli_force_out["ok"])
            self.assertEqual(
                [r["status"] for r in cli_force_out["results"]],
                ["blocked", "blocked", "blocked", "dry_run"],
            )


    def test_08_shared_node_keeps_independent_forced_keys_and_syncs_revocations(self) -> None:
        installer = _load_installer_module()
        sync = _load_sync_module()
        primary = "ssh-ed25519 " + base64.b64encode(b"A" * 32).decode()
        extra = "ssh-ed25519 " + base64.b64encode(b"B" * 32).decode()
        master = {"publicKey": extra, "sourceIps": ["192.0.2.4", "2001:db8::a"]}
        for bad in ([], ["*"], ["192.0.2.0/24"], ["fe80::1%eth0"], ['192.0.2.4",pty'], [1234]):
            with self.assertRaises(ValueError):
                installer.normalize_additional_masters([{**master, "sourceIps": bad}], primary)
        for bad_entries in ([master, master], [{**master, "publicKey": primary}], [{**master, "command": "sh"}]):
            with self.assertRaises(ValueError):
                installer.normalize_additional_masters(bad_entries, primary)
        # The real guard requires every controller ancestor (including /run) to be root-owned
        # and not group/world-writable. Non-root CI still exercises the real access writer.
        guard_user = pwd.getpwnam("nobody") if os.getuid() == 0 else None
        with tempfile.TemporaryDirectory(dir="/run" if guard_user else "/tmp", prefix="oc-drvtest-masters-") as td:
            root = Path(td)
            node = {
                "label": "shared-node", "host": "192.0.2.5", "port": 22022, "adminSsh": "fixture",
                "sourceIps": ["192.0.2.3"], "publicKey": primary,
            }
            cfg, state = root / "nodes.json", root / "state.json"
            user_home = root / "box"
            (user_home / ".ssh").mkdir(parents=True)
            authorized = user_home / ".ssh" / "authorized_keys"
            authorized.write_text("# keep unrelated keys\n")
            payload = installer.build_bundle_payload("box", node["sourceIps"], node["port"])
            bundle = Path(installer.install_bundle_locally(payload, root)["bundleRoot"])
            if guard_user:
                root.chmod(0o755)
                cfg_path = bundle / "core/guard.json"
                guard_cfg = json.loads(cfg_path.read_text())
                guard_cfg.update(user=guard_user.pw_name, rootPrefix=guard_user.pw_dir + "/oc-remotedrv-")
                cfg_path.write_text(json.dumps(guard_cfg))
            original_guard = (bundle / "core/guard.json").read_text()

            # Exercise the exact on-node access writer without SSH or privilege changes.
            script = installer.REMOTE_INSTALL_SCRIPT
            compile(script, "<installer>", "exec")
            access_writer = script[script.index('guard_py = str('):script.index('if pw.pw_uid != 0:')]
            harness = """
import base64, hashlib, ipaddress, json, os, pathlib, pwd, re, stat, sys
req = json.load(sys.stdin)
resolved_python = req["pythonPath"]
user_home = pathlib.Path(req["userHome"])
bundle_root = pathlib.Path(req["bundleRoot"])
pubkey_line = req["publicKey"]
guard_cfg = json.loads((bundle_root / "core/guard.json").read_text())
pw = pwd.getpwuid(os.getuid())
def install_file(dst, raw, mode):
    dst.write_bytes(raw)
    dst.chmod(mode)
"""
            harness += next(line for line in script.splitlines() if line.startswith("MANAGED_V4_CMD_RE = ")) + "\n"
            def run(cmd):
                masters = [json.loads(cmd[i + 1]) for i, opt in enumerate(cmd) if opt == "--additional-master"]
                req = {"userHome": str(user_home), "bundleRoot": str(bundle), "publicKey": primary,
                       "additionalMasters": masters, "pythonPath": node.get("pythonPath", "/usr/bin/python3")}
                subprocess.run([sys.executable, "-I", "-B", "-c",
                                harness + access_writer + "\n_update_user_authorized_keys_unprivileged()"],
                               input=json.dumps(req), text=True, check=True, timeout=10)
                return 0, "{}", ""

            def apply(expected_status):
                cfg.write_text(json.dumps({"nodes": [node]}))
                rc, result = sync.sync_nodes(cfg, state, installer_runner=run)
                self.assertEqual(rc, 0, result)
                self.assertEqual(result["results"][0]["status"], expected_status)
                self.assertEqual((bundle / "core/guard.json").read_text(), original_guard)
                self.assertEqual(contract.compute_core_digest(bundle / "core"), payload["coreDigest"])
                return authorized.read_text().splitlines()

            baseline = apply("synced")
            self.assertEqual(baseline[0], "# keep unrelated keys")
            self.assertEqual(len(baseline), 2)
            node["additionalMasters"] = [master]
            added = apply("synced")
            self.assertEqual(added[:2], baseline)
            self.assertEqual(len(added), 3)
            self.assertTrue(added[2].startswith('from="192.0.2.4,2001:db8::a",command="/usr/bin/python3 -I -B '))
            self.assertTrue(added[2].endswith(
                f'no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-user-rc {extra} oc-rpool-v4'))
            guard = next(bundle.glob("guard-*.py"))
            self.assertIn(str(guard), added[2])
            self.assertEqual(guard.read_bytes(), (bundle / "core/guard.py").read_bytes())
            self.assertEqual(json.loads(guard.with_suffix(".json").read_text()),
                             {**json.loads(original_guard), "sourceIps": master["sourceIps"]})
            if guard_user:
                def invoke(path, ip, port=22022):
                    cmd = " ".join("'" + arg + "'" for arg in (
                        "/usr/bin/python3", "-I", "-B", str(bundle / "core/controller.py"), "preflight",
                        guard_user.pw_dir + "/oc-remotedrv-preflight-access-check",
                    ))
                    proc = subprocess.run(
                        ["/usr/bin/python3", "-I", "-B", str(path)], cwd=root,
                        env={"SSH_CONNECTION": f"{ip} 32123 192.0.2.5 {port}", "SSH_ORIGINAL_COMMAND": cmd},
                        user=guard_user.pw_uid, group=guard_user.pw_gid, extra_groups=[],
                        input="{\n", text=True, capture_output=True, timeout=10,
                    )
                    # Deliberately malformed preflight input stops inside the *real* controller
                    # before touching any cgroup, systemd unit, CLI or user home.
                    self.assertEqual(proc.returncode, 126, proc.stderr)
                    return proc.stderr.strip()

                self.assertEqual(invoke(guard, "192.0.2.4"), "REMOTE_NODE_REJECTED_OR_STOP_UNKNOWN")
                self.assertEqual(invoke(guard, "192.0.2.3"), "REMOTE_SSH_COMMAND_REJECTED")
                self.assertEqual(invoke(guard, "192.0.2.4", 22), "REMOTE_SSH_COMMAND_REJECTED")
                self.assertEqual(invoke(bundle / "core/guard.py", "192.0.2.4"), "REMOTE_SSH_COMMAND_REJECTED")
                self.assertEqual(invoke(bundle / "core/guard.py", "192.0.2.3"), "REMOTE_NODE_REJECTED_OR_STOP_UNKNOWN")
            self.assertEqual(apply("skipped_up_to_date"), added)
            master["sourceIps"] = ["192.0.2.6"]
            self.assertIn('from="192.0.2.6"', apply("synced")[2])
            node.update(nodeOs="darwin", pythonPath="/opt/homebrew/bin/python3")
            master["sourceIps"] = ["192.0.2.7"]
            darwin = apply("synced")
            self.assertEqual(len(darwin), 3)
            for line in darwin[1:]:
                self.assertIn('command="/opt/homebrew/bin/python3 -I -B ', line)
            del node["nodeOs"], node["pythonPath"]
            del node["additionalMasters"]
            self.assertEqual(apply("synced"), baseline)


if __name__ == "__main__":
    unittest.main()
