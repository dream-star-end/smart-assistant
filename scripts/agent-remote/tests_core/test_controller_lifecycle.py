from __future__ import annotations

from .harness import *


class RemoteDriverControllerLifecycleMixin:
    def _run_full_controller_lifecycle(self, driver_id: str) -> None:
        controller = SCRIPT_DIR / "core" / "controller.py"
        with tempfile.TemporaryDirectory(dir="/tmp", prefix=f"oc-drvtest-{driver_id}-") as sandbox:
            sdir = Path(sandbox)
            res_root = sdir / "resources"
            fake_sys = sdir / "fake-systemd"
            env = {
                **os.environ,
                "OC_REMOTE_RESOURCE_ROOT": str(res_root),
                "OC_REMOTE_TEST_FAKE_SYSTEMD_DIR": str(fake_sys),
                "OC_REMOTE_NODE_MEMORY_BUDGET": str(4096 * 1024 * 1024),
                "OC_REMOTE_TEST_MEM_AVAILABLE_BYTES": str(4096 * 1024 * 1024),
            }

            if driver_id == "cc":
                cli_path = make_cc_cli_fixture(sdir)
                model = "claude-sonnet-4-6"
                profile_id = "ebc80fa6-0348-49a3-b1c1-8a08017114d6"
                probe_ctx = {"cliPath": str(cli_path), "accountHome": str(sdir)}
                driver_ctx: Dict[str, Any] = {
                    "cliPath": str(cli_path),
                    "accountHome": str(sdir),
                    "bridgeMode": "stdio-fixture",
                    "initialSessionUuid": "11111111-2222-4333-8444-555555555555",
                    "systemPrompt": "Test system prompt",
                }
            else:
                cli_path = make_codex_cli_fixture(sdir)
                codex_home = sdir / "codex-home"
                codex_home.mkdir(mode=0o700)
                (codex_home / "auth.json").write_text('{"token":"redacted"}', encoding="utf-8")
                model = "gpt-5.4"
                profile_id = "c240b4a0-4d0b-49e8-b5d4-77252377ad88"
                probe_ctx = {
                    "cliPath": str(cli_path),
                    "nativePath": str(cli_path),
                    "codexHome": str(codex_home),
                    "systemCodexRoot": str(sdir / "empty-etc-codex"),
                }
                driver_ctx = {
                    "cliPath": str(cli_path),
                    "nativePath": str(cli_path),
                    "codexHome": str(codex_home),
                    "systemCodexRoot": str(sdir / "empty-etc-codex"),
                }

            # 1. Execute `probe` role (for codex, exercises 2-page cursor pagination!).
            probe_root = sdir / "run-probe-0001"
            p_probe = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "probe", str(probe_root)],
                input=(json.dumps({"driverId": driver_id, "profileId": profile_id, "context": probe_ctx}) + "\n").encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p_probe.returncode, 0, p_probe.stderr.decode("utf-8"))
            probe_out = strict_json(p_probe.stdout.splitlines()[0])
            self.assertEqual(probe_out["kind"], "probe-result")
            if driver_id == "codex":
                # Verify both paginated pages (`gpt-5.4` and `gpt-5.4-mini`) were collected!
                model_ids = [m["upstreamModelId"] for m in probe_out["snapshot"]["models"]]
                self.assertEqual(model_ids, ["gpt-5.4", "gpt-5.4-mini"])

            # 2. Execute `provision` role.
            lane_root = sdir / "run-lane-0001"
            manifest = {
                "version": 4,
                "root": str(lane_root),
                "driverId": driver_id,
                "engineId": driver_id,
                "operationId": f"op-{driver_id}-01",
                "runId": f"run-{driver_id}-01",
                "generation": "1",
                "profileId": profile_id,
                "authEpoch": "epoch-01",
                "model": model,
                "driverDigest": probe_out["driverDigest"],
                "coreDigest": probe_out["coreDigest"],
            }
            prov_packet = {
                "manifest": manifest,
                "tools": SAMPLE_TOOLS,
                "driverContext": driver_ctx,
                "verifiedProbe": probe_out["snapshot"],
            }
            p_prov = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "provision", str(lane_root)],
                input=(json.dumps(prov_packet) + "\n").encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p_prov.returncode, 0, p_prov.stderr.decode("utf-8"))

            # 3. Start `tool-socket` and `launch` concurrently, run full 3-step handshake + real container tool roundtrip!
            sock_proc = subprocess.Popen(
                ["/usr/bin/python3", "-I", "-B", str(controller), "tool-socket", str(lane_root)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            assert sock_proc.stdout is not None and sock_proc.stdin is not None
            sock_ready = strict_json(sock_proc.stdout.readline())
            self.assertEqual(sock_ready["kind"], "socket-ready")

            def tool_host_responder() -> None:
                line = sock_proc.stdout.readline()
                if not line:
                    return
                frame = strict_json(line)
                req_body = strict_json(base64.b64decode(frame["body"]))
                reply_body = {
                    **{k: req_body[k] for k in req_body if k != "arguments"},
                    "ok": True,
                    "result": {
                        "content": [{"type": "text", "text": f"CONTAINER_EXEC:{req_body['arguments']['token']}"}],
                        "isError": False,
                    },
                }
                resp = {
                    "version": 4,
                    "driverId": driver_id,
                    "engineId": driver_id,
                    "kind": "tool-response",
                    "seq": frame["seq"],
                    "status": 200,
                    "body": base64.b64encode(json.dumps(reply_body).encode("utf-8")).decode("ascii"),
                }
                sock_proc.stdin.write((json.dumps(resp) + "\n").encode("utf-8"))
                sock_proc.stdin.flush()

            th = threading.Thread(target=tool_host_responder, daemon=True)
            th.start()

            app_proc = subprocess.Popen(
                ["/usr/bin/python3", "-I", "-B", str(controller), "launch", str(lane_root)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            assert app_proc.stdout is not None and app_proc.stdin is not None
            app_ready = strict_json(app_proc.stdout.readline())
            self.assertEqual(app_ready["kind"], "ready")

            drv_mod, _, _ = load_driver(driver_id)
            m_state: Dict[str, Any] = {"expectedModel": model}

            def send_cmd(cmd: Dict[str, Any]) -> List[Dict[str, Any]]:
                nonlocal m_state
                enc = drv_mod.encode(cmd, m_state)
                m_state = enc["nextNativeState"]
                app_proc.stdin.write((json.dumps({"kind": "command", "command": cmd}) + "\n").encode("utf-8"))
                app_proc.stdin.flush()
                return enc["immediateControlReplies"]

            def read_until_reply_or_terminal(target_cmd_id: str | None = None, wait_terminal: bool = False) -> List[Dict[str, Any]]:
                nonlocal m_state
                collected_events: List[Dict[str, Any]] = []
                deadline = time.monotonic() + 10.0
                while time.monotonic() < deadline:
                    raw_out = app_proc.stdout.readline()
                    self.assertTrue(raw_out, "Unexpected EOF on launch stdout")
                    msg = strict_json(raw_out)
                    if msg["kind"] != "stdout":
                        continue
                    raw_native = base64.b64decode(msg["rawB64"])
                    self.assertEqual(hashlib.sha256(raw_native).hexdigest(), msg["frameSha256"])
                    dec = validate_decode_batch(
                        drv_mod.decode("native", raw_native, m_state),
                        channel="native",
                        raw_frame_bytes=raw_native,
                        frame_seq=msg["frameSeq"],
                    )
                    m_state = dec["nextNativeState"]
                    collected_events.extend(dec["securityEvents"])
                    if target_cmd_id and any(r["commandId"] == target_cmd_id and r["ok"] for r in dec["controlReplies"]):
                        return collected_events
                    if wait_terminal and any(e["kind"] == "turnTerminal" for e in collected_events):
                        return collected_events
                self.fail(f"Timed out waiting on {driver_id} stream")

            imm1 = send_cmd({"kind": "initialize", "commandId": "cmd-init", "model": model})
            if not imm1:
                read_until_reply_or_terminal(target_cmd_id="cmd-init")

            imm2 = send_cmd({"kind": "resume", "commandId": "cmd-resume", "nativeSessionId": "new", "model": model})
            if not imm2:
                read_until_reply_or_terminal(target_cmd_id="cmd-resume")

            send_cmd({"kind": "newTurn", "commandId": "cmd-turn-1", "prompt": "PING_SENTINEL", "model": model})
            turn_events = read_until_reply_or_terminal(wait_terminal=True)
            th.join(timeout=5)

            kinds = [e["kind"] for e in turn_events]
            self.assertIn("toolCallObserved", kinds)
            self.assertIn("textDelta", kinds)
            self.assertIn("usage", kinds)
            self.assertIn("turnTerminal", kinds)
            deltas = "".join(e["delta"] for e in turn_events if e["kind"] == "textDelta" and e["channel"] == "answer")
            self.assertIn("CONTAINER_EXEC:PING_SENTINEL", deltas)

            # 4. Close launch stdin and run `stop` -> verify strict stop proof & resource release!
            app_proc.stdin.close()
            app_proc.wait(timeout=10)
            app_proc.stdout.close()
            if app_proc.stderr is not None:
                app_proc.stderr.close()
            sock_proc.stdin.close()
            sock_proc.wait(timeout=10)
            sock_proc.stdout.close()
            if sock_proc.stderr is not None:
                sock_proc.stderr.close()

            p_stop = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "stop", str(lane_root)],
                env=env,
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(p_stop.returncode, 0, p_stop.stderr.decode("utf-8"))
            stop_proof = strict_json(p_stop.stdout.splitlines()[0])
            self.assertTrue(stop_proof["remoteStopped"])
            self.assertEqual(len(list(res_root.glob("*.json"))), 0)

    def test_07_controller_end_to_end_cc_and_codex(self) -> None:
        self._run_full_controller_lifecycle("cc")
        self._run_full_controller_lifecycle("codex")

    def test_08_red_control_cc_native_tool_exposed_fenced_immediately(self) -> None:
        controller = SCRIPT_DIR / "core" / "controller.py"
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-ccred-") as sandbox:
            sdir = Path(sandbox)
            res_root = sdir / "resources"
            fake_sys = sdir / "fake-systemd"
            env = {
                **os.environ,
                "OC_REMOTE_RESOURCE_ROOT": str(res_root),
                "OC_REMOTE_TEST_FAKE_SYSTEMD_DIR": str(fake_sys),
                "OC_REMOTE_NODE_MEMORY_BUDGET": str(4096 * 1024 * 1024),
                "OC_REMOTE_TEST_MEM_AVAILABLE_BYTES": str(4096 * 1024 * 1024),
            }
            cli_path = make_cc_cli_fixture(sdir)
            probe_root = sdir / "run-probe-red"
            p_probe = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "probe", str(probe_root)],
                input=(
                    json.dumps(
                        {
                            "driverId": "cc",
                            "profileId": "ebc80fa6-0348-49a3-b1c1-8a08017114d6",
                            "context": {"cliPath": str(cli_path), "accountHome": str(sdir)},
                        }
                    )
                    + "\n"
                ).encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=10,
            )
            probe_out = strict_json(p_probe.stdout.splitlines()[0])
            lane_root = sdir / "run-lane-red"
            prov_packet = {
                "manifest": {
                    "version": 4,
                    "root": str(lane_root),
                    "driverId": "cc",
                    "engineId": "cc",
                    "operationId": "op-cc-red",
                    "runId": "run-cc-red",
                    "generation": "1",
                    "profileId": "ebc80fa6-0348-49a3-b1c1-8a08017114d6",
                    "authEpoch": "epoch-01",
                    "model": "claude-sonnet-4-6",
                    "driverDigest": probe_out["driverDigest"],
                    "coreDigest": probe_out["coreDigest"],
                },
                "tools": SAMPLE_TOOLS,
                "driverContext": {
                    "cliPath": str(cli_path),
                    "accountHome": str(sdir),
                    "bridgeMode": "stdio-fixture",
                    "testFaultAllowNativeTools": ["Bash"],
                },
                "verifiedProbe": probe_out["snapshot"],
            }
            subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "provision", str(lane_root)],
                input=(json.dumps(prov_packet) + "\n").encode("utf-8"),
                env=env,
                check=True,
                capture_output=True,
                timeout=10,
            )
            p_launch = subprocess.Popen(
                ["/usr/bin/python3", "-I", "-B", str(controller), "launch", str(lane_root)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            assert p_launch.stdin is not None and p_launch.stdout is not None and p_launch.stderr is not None
            try:
                out_lines: List[bytes] = []
                deadline = time.monotonic() + 8.0
                while time.monotonic() < deadline:
                    line = p_launch.stdout.readline()
                    if not line:
                        break
                    out_lines.append(line)
                    if b"REMOTE_DISALLOWED_ITEM" in line:
                        break
                rc = p_launch.wait(timeout=8)
                joined = b"".join(out_lines)
                self.assertNotEqual(rc, 0)
                self.assertIn(b"REMOTE_DISALLOWED_ITEM", joined)
                self.assertTrue((lane_root / "STOPPING.json").exists())
            finally:
                p_launch.stdin.close()
                p_launch.stdout.close()
                p_launch.stderr.close()

    def test_09_remote_driver_survey_cli(self) -> None:
        survey_script = SCRIPT_DIR / "remote-driver-survey.py"
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-survey-") as sandbox:
            sdir = Path(sandbox)
            cc_cli = make_cc_cli_fixture(sdir)
            codex_cli = make_codex_cli_fixture(sdir)
            codex_home = sdir / "codex-home"
            codex_home.mkdir(mode=0o700)
            (codex_home / "auth.json").write_text("{}", encoding="utf-8")

            r_cc = subprocess.run(
                [
                    "/usr/bin/python3",
                    "-I",
                    "-B",
                    str(survey_script),
                    "--driver",
                    "cc",
                    "--cli-path",
                    str(cc_cli),
                    "--account-home",
                    str(sdir),
                ],
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(r_cc.returncode, 0, r_cc.stderr.decode("utf-8"))
            cc_rep = strict_json(r_cc.stdout)["drivers"]["cc"]
            self.assertEqual(cc_rep["workerIpc"]["status"], "PASS")
            self.assertEqual(cc_rep["mcpCorrelation"]["status"], "PASS")
            self.assertEqual(cc_rep["probe"]["status"], "PASS")

            # Also verify Codex single-page local survey with stub CLI without pagination cursor.
            codex_single = write_executable(
                sdir / "fake-codex-single",
                codex_cli.read_text(encoding="utf-8").replace('"nextCursor": "page-2"', '"nextCursor": None'),
            )
            r_cx = subprocess.run(
                [
                    "/usr/bin/python3",
                    "-I",
                    "-B",
                    str(survey_script),
                    "--driver",
                    "codex",
                    "--cli-path",
                    str(codex_single),
                    "--codex-home",
                    str(codex_home),
                    "--system-codex-root",
                    str(sdir / "no-etc"),
                ],
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(r_cx.returncode, 0, r_cx.stderr.decode("utf-8"))
            cx_rep = strict_json(r_cx.stdout)["drivers"]["codex"]
            self.assertEqual(cx_rep["workerIpc"]["status"], "PASS")
            self.assertEqual(cx_rep["mcpCorrelation"]["status"], "PASS")
            self.assertEqual(cx_rep["probe"]["status"], "PASS")

    def test_10_audit_hardening_registry_digest_version_and_slice_cap(self) -> None:
        from core.contract import load_registry

        # 1. W1: registryPath override rejected when allow_sandbox_override=False OR outside /tmp/oc-drvtest-
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-reg-") as sbox:
            sdir = Path(sbox)
            reg_copy = sdir / "registry.json"
            reg_copy.write_bytes((SCRIPT_DIR / "drivers" / "registry.json").read_bytes())
            os.chmod(reg_copy, 0o600)

            with self.assertRaisesRegex(ValueError, "REMOTE_REGISTRY_OVERRIDE_FORBIDDEN"):
                load_registry(reg_copy, allow_sandbox_override=False)
            loaded_ok = load_registry(reg_copy, allow_sandbox_override=True)
            self.assertIn("cc", loaded_ok)

            # S3: expected_digest verified BEFORE exec(compile(...))!
            bundle_dir = sdir / "bundle"
            (bundle_dir / "drivers").mkdir(parents=True, mode=0o700)
            marker_file = sdir / "must-not-exist"
            poisoned_py = bundle_dir / "drivers" / "poison.py"
            poisoned_py.write_text(
                f"from pathlib import Path\nPath({str(marker_file)!r}).write_text('pwn')\n",
                encoding="utf-8",
            )
            os.chmod(poisoned_py, 0o600)
            bad_reg = bundle_dir / "drivers" / "registry.json"
            reg_obj = json.loads((SCRIPT_DIR / "drivers" / "registry.json").read_text(encoding="utf-8"))
            reg_obj["drivers"]["poison"] = {
                **reg_obj["drivers"]["cc"],
                "driverId": "poison",
                "engineId": "poison",
                "module": "drivers/poison.py",
            }
            bad_reg.write_text(json.dumps(reg_obj), encoding="utf-8")
            os.chmod(bad_reg, 0o600)

            with self.assertRaisesRegex(ValueError, "REMOTE_DRIVER_OR_CORE_DIGEST_MISMATCH"):
                load_driver(
                    "poison",
                    registry_path=bad_reg,
                    base_dir=bundle_dir,
                    expected_digest="0" * 64,
                    allow_sandbox_override=True,
                )
            self.assertFalse(marker_file.exists(), "Poisoned driver module executed before digest check!")

            # W3: codex.probe rejects missing CLI version in userAgent without falling back to '0.167.0'
            codex_mod, _, _ = load_driver("codex")
            codex_home = sdir / "cx-home"
            codex_home.mkdir(mode=0o700)
            (codex_home / "auth.json").write_text("{}", encoding="utf-8")
            stub_cli = sdir / "stub-codex"
            stub_cli.write_bytes(b"stub")
            bad_stdout = [
                json.dumps({"id": 1, "result": {"userAgent": "codex-no-slash"}}),
                json.dumps({"id": 2, "result": {"account": {"email": "ab@example.com", "planType": "plus"}}}),
                json.dumps(
                    {
                        "id": 3,
                        "result": {
                            "data": [
                                {
                                    "id": "gpt-5.4",
                                    "displayName": "GPT 5.4",
                                    "supportedReasoningEfforts": [{"reasoningEffort": "medium"}],
                                    "defaultReasoningEffort": "medium",
                                    "inputModalities": ["text"],
                                }
                            ],
                            "nextCursor": None,
                        },
                    }
                ),
            ]
            with self.assertRaisesRegex(ValueError, "CODEX_PROBE_VERSION_MISSING"):
                codex_mod.probe(
                    {
                        "cliPath": str(stub_cli),
                        "nativePath": str(stub_cli),
                        "codexHome": str(codex_home),
                        "systemCodexRoot": str(sdir / "no-etc"),
                        "probeCwd": str(sdir),
                    },
                    {
                        "returncode": 0,
                        "stdoutLines": bad_stdout,
                        "stdoutSha256": "a" * 64,
                        "artifactHashes": {"cli": "b" * 64, "native": "c" * 64},
                    },
                )

            # Tighten-only master_max_memory_bytes rejects 2nd lane while preserving 1st lane
            res_root = sdir / "res-tight"
            fake_sys = sdir / "fake-sys-tight"
            old_env = dict(os.environ)
            try:
                os.environ["OC_REMOTE_RESOURCE_ROOT"] = str(res_root)
                os.environ["OC_REMOTE_TEST_FAKE_SYSTEMD_DIR"] = str(fake_sys)
                os.environ["OC_REMOTE_NODE_MEMORY_BUDGET"] = str(8192 * 1024 * 1024)
                os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"] = str(8192 * 1024 * 1024)
                c = resources.config("codex")
                lane1_scopes = {"oc-codex-l1-app.scope": c["app"], "oc-codex-l1-sock.scope": c["socket"]}
                resources.admit("lane-1", "codex", "default", lane1_scopes)
                tight_cap = c["app"] + c["socket"] + c["headroom"]
                lane2_scopes = {"oc-codex-l2-app.scope": c["app"], "oc-codex-l2-sock.scope": c["socket"]}
                with self.assertRaises(resources.MemoryExhausted) as ctx_mem:
                    resources.admit(
                        "lane-2",
                        "codex",
                        "default",
                        lane2_scopes,
                        master_max_memory_bytes=tight_cap,
                    )
                self.assertEqual(str(ctx_mem.exception), "REMOTE_NODE_MEMORY_EXHAUSTED")
                self.assertEqual(len(resources.records()), 1)

                # C1/R7 fault-injection fence: test_fault_bypass_admit rejected outside /tmp/oc-drvtest-!
                with self.assertRaisesRegex(RuntimeError, "REMOTE_FAULT_INJECTION_SANDBOX_ONLY"):
                    resources.admit(
                        "/home/box/oc-remotedrv-prod",
                        "codex",
                        "default",
                        lane2_scopes,
                        master_max_memory_bytes=tight_cap,
                        allow_sandbox_override=False,
                        test_fault_bypass_admit=True,
                    )
                # W3 (Round 2): cc.probe rejects missing claude_code_version even if context.cliVersion is supplied
                cc_mod, _, _ = load_driver("cc")
                with self.assertRaisesRegex(ValueError, "CC_PROBE_VERSION_MISSING"):
                    cc_mod.probe(
                        {
                            "cliPath": str(stub_cli),
                            "accountHome": str(sdir),
                            "cliVersion": "9.9.9-forged",
                        },
                        {
                            "returncode": 0,
                            "stdoutLines": [
                                json.dumps(
                                    {
                                        "type": "control_response",
                                        "response": {
                                            "subtype": "success",
                                            "request_id": "probe-init-1",
                                            "response": {
                                                "account": {"email": "a@b.com", "subscriptionType": "max"},
                                                "models": [{"value": "haiku", "displayName": "Haiku"}],
                                            },
                                        },
                                    }
                                )
                            ],
                            "stdoutSha256": "d" * 64,
                            "artifactHashes": {"cli": "e" * 64},
                        },
                    )
                # Codex 0.167 turn/start effort notification (`thread/settings/updated`) + command/exec disallowed
                codex_mod, _, _ = load_driver("codex")
                cdx_state = {"initialized": True, "sessionId": "thr_01", "expectedModel": "gpt-6-luna"}
                for benign_method in (
                    "thread/settings/updated",
                    "model/safetyBuffering/updated",
                    "item/autoApprovalReview/started",
                ):
                    b_out = codex_mod.decode(
                        "native",
                        (json.dumps({"method": benign_method, "params": {"threadId": "thr_01"}}) + "\n").encode(),
                        dict(cdx_state),
                    )
                    self.assertEqual(b_out["securityEvents"], [])
                dis_out = codex_mod.decode(
                    "native",
                    b'{"method":"command/exec/outputDelta","params":{"delta":"ls"}}\n',
                    dict(cdx_state),
                )
                self.assertEqual(dis_out["securityEvents"][0]["kind"], "disallowedItem")
                with self.assertRaisesRegex(ValueError, "CODEX_UNKNOWN_NOTIFICATION:totally/unknown/v99"):
                    codex_mod.decode("native", b'{"method":"totally/unknown/v99","params":{}}\n', dict(cdx_state))

                # CC multi-turn model pinning (init alias + concrete snapshot) + fallback/drift rejection + benign system frames
                cc_sess = "11111111-2222-4333-8444-555555555555"
                cc_state: Dict[str, Any] = {"expectedModel": "claude-opus-5-5", "sessionId": cc_sess}
                cc_state = cc_mod.decode(
                    "native",
                    (json.dumps({"type": "system", "subtype": "init", "session_id": cc_sess, "model": "claude-opus-5-5", "tools": ["mcp__ocbridge__Write"]}) + "\n").encode(),
                    cc_state,
                )["nextNativeState"]
                self.assertEqual(cc_state.get("observedModel"), "claude-opus-5-5")
                self.assertIsNone(cc_state.get("resolvedConcreteModel"))
                cc_state = cc_mod.decode(
                    "native",
                    (json.dumps({"type": "stream_event", "session_id": cc_sess, "event": {"type": "message_start", "message": {"model": "claude-opus-5-5-20260701"}}}) + "\n").encode(),
                    cc_state,
                )["nextNativeState"]
                self.assertEqual(cc_state.get("resolvedConcreteModel"), "claude-opus-5-5-20260701")
                self.assertEqual(cc_state.get("observedModel"), "claude-opus-5-5-20260701")
                # Turn 2 init repeats alias `claude-opus-5-5`, then `message_start` repeats `claude-opus-5-5-20260701`
                cc_state = cc_mod.decode(
                    "native",
                    (json.dumps({"type": "system", "subtype": "init", "session_id": cc_sess, "model": "claude-opus-5-5", "tools": ["mcp__ocbridge__Write"]}) + "\n").encode(),
                    cc_state,
                )["nextNativeState"]
                self.assertEqual(cc_state.get("resolvedConcreteModel"), "claude-opus-5-5-20260701")
                self.assertEqual(cc_state.get("observedModel"), "claude-opus-5-5-20260701")
                cc_state = cc_mod.decode(
                    "native",
                    (json.dumps({"type": "assistant", "session_id": cc_sess, "message": {"model": "claude-opus-5-5-20260701", "content": "DONE"}}) + "\n").encode(),
                    cc_state,
                )["nextNativeState"]
                for sys_sub in ("informational", "api_retry", "status", "turn_duration", "local_command"):
                    sys_dec = cc_mod.decode(
                        "native",
                        (json.dumps({"type": "system", "subtype": sys_sub, "session_id": cc_sess}) + "\n").encode(),
                        dict(cc_state),
                    )
                    self.assertEqual(sys_dec["securityEvents"], [])
                with self.assertRaisesRegex(ValueError, "CC_UPSTREAM_MODEL_MISMATCH"):
                    cc_mod.decode(
                        "native",
                        (json.dumps({"type": "stream_event", "session_id": cc_sess, "event": {"type": "message_start", "message": {"model": "claude-sonnet-4-6"}}}) + "\n").encode(),
                        dict(cc_state),
                    )
                with self.assertRaisesRegex(ValueError, "CC_UPSTREAM_MODEL_MISMATCH"):
                    cc_mod.decode(
                        "native",
                        (json.dumps({"type": "stream_event", "session_id": cc_sess, "event": {"type": "message_start", "message": {"model": "claude-opus-5-5-20990101"}}}) + "\n").encode(),
                        dict(cc_state),
                    )
                with self.assertRaisesRegex(ValueError, "CC_UNKNOWN_NATIVE_FRAME"):
                    cc_mod.decode(
                        "native",
                        (json.dumps({"type": "system", "subtype": "rogue_subtype", "session_id": cc_sess}) + "\n").encode(),
                        dict(cc_state),
                    )
            finally:
                os.environ.clear()
                os.environ.update(old_env)

