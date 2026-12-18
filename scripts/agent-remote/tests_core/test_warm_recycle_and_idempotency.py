from __future__ import annotations

from .harness import *


class RemoteDriverWarmRecycleMixin:
    def _run_warm_recycle_lifecycle(self, driver_id: str) -> None:
        controller = SCRIPT_DIR / "core" / "controller.py"
        with tempfile.TemporaryDirectory(dir="/tmp", prefix=f"oc-drvtest-rec-{driver_id}-") as sandbox:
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
                probe_ctx: Dict[str, Any] = {"cliPath": str(cli_path), "accountHome": str(sdir)}
                driver_ctx: Dict[str, Any] = {
                    "cliPath": str(cli_path),
                    "accountHome": str(sdir),
                    "bridgeMode": "stdio-fixture",
                    "initialSessionUuid": "11111111-2222-4333-8444-555555555555",
                    "systemPrompt": "PROMPT_ALPHA_SECRET",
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
                driver_ctx = dict(probe_ctx)

            p_probe = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "probe", str(sdir / "run-probe-1")],
                input=(json.dumps({"driverId": driver_id, "profileId": profile_id, "context": probe_ctx}) + "\n").encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p_probe.returncode, 0, p_probe.stderr.decode("utf-8"))
            probe_out = strict_json(p_probe.stdout.splitlines()[0])

            lane_root = sdir / "run-lane-rec-1"
            manifest = {
                "version": 4,
                "root": str(lane_root),
                "driverId": driver_id,
                "engineId": driver_id,
                "operationId": f"op-rec-{driver_id}-01",
                "runId": f"run-rec-{driver_id}-01",
                "generation": "1",
                "profileId": profile_id,
                "authEpoch": "epoch-01",
                "model": model,
                "driverDigest": probe_out["driverDigest"],
                "coreDigest": probe_out["coreDigest"],
            }
            p_prov = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "provision", str(lane_root)],
                input=(
                    json.dumps(
                        {
                            "manifest": manifest,
                            "tools": SAMPLE_TOOLS,
                            "driverContext": driver_ctx,
                            "verifiedProbe": probe_out["snapshot"],
                        }
                    )
                    + "\n"
                ).encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(p_prov.returncode, 0, p_prov.stderr.decode("utf-8"))

            sock_proc = subprocess.Popen(
                ["/usr/bin/python3", "-I", "-B", str(controller), "tool-socket", str(lane_root)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            assert sock_proc.stdout is not None and sock_proc.stdin is not None
            self.assertEqual(strict_json(sock_proc.stdout.readline())["kind"], "socket-ready")

            def tool_host_loop() -> None:
                for _ in range(2):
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

            th = threading.Thread(target=tool_host_loop, daemon=True)
            th.start()

            drv_mod, _, _ = load_driver(driver_id)

            def run_app_turn(
                native_sess_arg: str,
                instructions_arg: str,
                user_prompt: str,
            ) -> tuple[subprocess.Popen[bytes], str, List[Dict[str, Any]]]:
                app_p = subprocess.Popen(
                    ["/usr/bin/python3", "-I", "-B", str(controller), "launch", str(lane_root)],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    env=env,
                )
                assert app_p.stdout is not None and app_p.stdin is not None
                self.assertEqual(strict_json(app_p.stdout.readline())["kind"], "ready")
                m_state: Dict[str, Any] = {"expectedModel": model}
                if native_sess_arg != "new":
                    m_state["sessionId"] = native_sess_arg

                resolved_session = native_sess_arg

                def send_c(cmd: Dict[str, Any]) -> List[Dict[str, Any]]:
                    nonlocal m_state, resolved_session
                    enc = drv_mod.encode(cmd, m_state)
                    m_state = enc["nextNativeState"]
                    for rep in enc["immediateControlReplies"]:
                        if rep.get("nativeSessionId"):
                            resolved_session = rep["nativeSessionId"]
                    app_p.stdin.write((json.dumps({"kind": "command", "command": cmd}) + "\n").encode("utf-8"))
                    app_p.stdin.flush()
                    return enc["immediateControlReplies"]

                def read_stream(target_cmd: str | None = None, wait_term: bool = False) -> List[Dict[str, Any]]:
                    nonlocal m_state, resolved_session
                    evs: List[Dict[str, Any]] = []
                    dl = time.monotonic() + 10.0
                    while time.monotonic() < dl:
                        raw_o = app_p.stdout.readline()
                        self.assertTrue(raw_o, "Unexpected EOF on launch stdout")
                        msg = strict_json(raw_o)
                        if msg["kind"] != "stdout":
                            continue
                        raw_nat = base64.b64decode(msg["rawB64"])
                        dec = validate_decode_batch(
                            drv_mod.decode("native", raw_nat, m_state),
                            channel="native",
                            raw_frame_bytes=raw_nat,
                            frame_seq=msg["frameSeq"],
                        )
                        m_state = dec["nextNativeState"]
                        evs.extend(dec["securityEvents"])
                        for rep in dec["controlReplies"]:
                            if rep.get("nativeSessionId"):
                                resolved_session = rep["nativeSessionId"]
                        if target_cmd and any(r["commandId"] == target_cmd and r["ok"] for r in dec["controlReplies"]):
                            return evs
                        if wait_term and any(e["kind"] == "turnTerminal" for e in evs):
                            return evs
                    self.fail("Timed out waiting on app stream")

                imm_i = send_c({"kind": "initialize", "commandId": f"init-{user_prompt}", "model": model, "instructions": instructions_arg})
                if not imm_i:
                    read_stream(target_cmd=f"init-{user_prompt}")
                imm_r = send_c({
                    "kind": "resume",
                    "commandId": f"res-{user_prompt}",
                    "nativeSessionId": native_sess_arg,
                    "model": model,
                    "instructions": instructions_arg,
                })
                if not imm_r:
                    read_stream(target_cmd=f"res-{user_prompt}")
                if m_state.get("sessionId"):
                    resolved_session = m_state["sessionId"]
                send_c({"kind": "newTurn", "commandId": f"turn-{user_prompt}", "prompt": user_prompt, "model": model})
                turn_evs = read_stream(wait_term=True)
                return app_p, resolved_session, turn_evs

            # Turn 1 with `PROMPT_ALPHA_SECRET`
            app1, bound_sess, evs1 = run_app_turn("new", "PROMPT_ALPHA_SECRET", "TURN_ONE")
            self.assertIn("CONTAINER_EXEC:TURN_ONE", "".join(e["delta"] for e in evs1 if e["kind"] == "textDelta"))
            # Simulate host.py writing `run/host.pid` to prove `recycle-app` cleans `run/`!
            (lane_root / "run").mkdir(mode=0o700, exist_ok=True)
            (lane_root / "run" / "host.pid").write_text("12345\n", encoding="utf-8")

            # Execute `recycle-app` while `app1` and `sock_proc` are still open!
            p_rec = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "recycle-app", str(lane_root)],
                env=env,
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(p_rec.returncode, 0, p_rec.stderr.decode("utf-8"))
            rec_proof = strict_json(p_rec.stdout.splitlines()[0])
            self.assertEqual(rec_proof["kind"], "app-recycled")
            self.assertTrue(rec_proof["appStopped"])
            self.assertEqual(len(rec_proof["scopes"]), 1)
            self.assertEqual(rec_proof["scopes"][0]["populated"], 0)
            self.assertFalse((lane_root / "STOPPING.json").exists(), "recycle-app MUST NOT write STOPPING.json")
            self.assertFalse((lane_root / "run").exists(), "recycle-app MUST clean run/ directory")
            self.assertIsNone(sock_proc.poll(), "tool-socket MUST stay alive across recycle-app")
            self.assertEqual(len(list(res_root.glob("*.json"))), 1, "lane resource record MUST stay active")

            app1.stdin.close()
            app1.wait(timeout=5)
            app1.stdout.close()
            if app1.stderr is not None:
                app1.stderr.close()

            # Red control: `reprovision-app` with drifted tool catalog MUST fail closed (rc=126) without mutating LAUNCH.json!
            launch_before_bad = (lane_root / "LAUNCH.json").read_bytes()
            bad_tools = [*SAMPLE_TOOLS, {"name": "extra_drift", "description": "bad", "inputSchema": {"type": "object"}}]
            p_reprov_bad = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "reprovision-app", str(lane_root)],
                input=(
                    json.dumps(
                        {
                            "manifest": manifest,
                            "tools": bad_tools,
                            "driverContext": {**driver_ctx, "systemPrompt": "PROMPT_REVOKED_CLEAN", "nativeSessionId": bound_sess},
                            "verifiedProbe": probe_out["snapshot"],
                        }
                    )
                    + "\n"
                ).encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(p_reprov_bad.returncode, 126)
            self.assertIn(b"REMOTE_NODE_REJECTED_OR_STOP_UNKNOWN", p_reprov_bad.stderr)
            self.assertEqual((lane_root / "LAUNCH.json").read_bytes(), launch_before_bad)

            # Green `reprovision-app` with consent revoked (`PROMPT_REVOKED_CLEAN`, NO `PROMPT_ALPHA_SECRET`)
            p_reprov = subprocess.run(
                ["/usr/bin/python3", "-I", "-B", str(controller), "reprovision-app", str(lane_root)],
                input=(
                    json.dumps(
                        {
                            "manifest": manifest,
                            "tools": SAMPLE_TOOLS,
                            "driverContext": {
                                **driver_ctx,
                                "systemPrompt": "PROMPT_REVOKED_CLEAN",
                                "nativeSessionId": bound_sess,
                                "transcriptExists": True,
                            },
                            "verifiedProbe": probe_out["snapshot"],
                        }
                    )
                    + "\n"
                ).encode("utf-8"),
                env=env,
                capture_output=True,
                timeout=10,
            )
            self.assertEqual(p_reprov.returncode, 0, p_reprov.stderr.decode("utf-8"))
            self.assertEqual(strict_json(p_reprov.stdout.splitlines()[0])["kind"], "reprovisioned")

            # Launch 2 / Turn 2 on the EXACT SAME `bound_sess` and SAME `sock_proc`!
            app2, bound_sess_2, evs2 = run_app_turn(bound_sess, "PROMPT_REVOKED_CLEAN", "TURN_TWO")
            self.assertEqual(bound_sess_2, bound_sess)
            self.assertIn("CONTAINER_EXEC:TURN_TWO", "".join(e["delta"] for e in evs2 if e["kind"] == "textDelta"))
            th.join(timeout=5)

            if driver_id == "cc":
                cc_launches = [
                    json.loads(line)
                    for line in (sdir / "cc-launches.jsonl").read_text(encoding="utf-8").splitlines()
                    if line.strip()
                ]
                self.assertEqual(len(cc_launches), 2)
                self.assertIn("--session-id", cc_launches[0]["args"])
                self.assertEqual(cc_launches[0]["prompt"], "PROMPT_ALPHA_SECRET")
                self.assertIn("--resume", cc_launches[1]["args"])
                self.assertEqual(cc_launches[1]["sessionId"], bound_sess)
                self.assertEqual(cc_launches[1]["prompt"], "PROMPT_REVOKED_CLEAN")
                self.assertNotIn("PROMPT_ALPHA_SECRET", cc_launches[1]["prompt"])
            else:
                codex_rpcs = [
                    json.loads(line)
                    for line in (sdir / "codex-rpcs.jsonl").read_text(encoding="utf-8").splitlines()
                    if line.strip()
                ]
                self.assertEqual(len(codex_rpcs), 2)
                self.assertEqual(codex_rpcs[0]["method"], "thread/start")
                self.assertEqual(codex_rpcs[0]["baseInstructions"], "PROMPT_ALPHA_SECRET")
                self.assertEqual(codex_rpcs[1]["method"], "thread/resume")
                self.assertEqual(codex_rpcs[1]["threadId"], bound_sess)
                self.assertEqual(codex_rpcs[1]["baseInstructions"], "PROMPT_REVOKED_CLEAN")
                self.assertNotIn("PROMPT_ALPHA_SECRET", codex_rpcs[1]["baseInstructions"])

            app2.stdin.close()
            app2.wait(timeout=10)
            app2.stdout.close()
            if app2.stderr is not None:
                app2.stderr.close()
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
            self.assertTrue(strict_json(p_stop.stdout.splitlines()[0])["remoteStopped"])
            self.assertEqual(len(list(res_root.glob("*.json"))), 0)

    def test_11_warm_app_recycle_and_reprovision_cc_and_codex(self) -> None:
        self._run_warm_recycle_lifecycle("cc")
        self._run_warm_recycle_lifecycle("codex")

    def test_12_cc_synthetic_api_error_and_duplicate_result_idempotency(self) -> None:
        import drivers.cc as cc_drv
        from core.contract import validate_decode_batch

        sess_id = "1e03c7fa-494b-575a-aee7-1bd63071ce59"
        env_meta = {
            "operationId": "op-780",
            "generation": "1",
            "profileId": "prof-cc",
            "authEpoch": "epoch-1",
            "authorityTurnId": "turn-780",
            "nativeSessionId": sess_id,
            "driverId": "cc",
            "driverVersion": "1.0.0",
        }
        state: Dict[str, Any] = {"sessionId": sess_id, "expectedModel": "claude-opus-5-5"}

        enc = cc_drv.encode(
            {"kind": "newTurn", "commandId": "cmd-1", "model": "claude-opus-5-5", "prompt": "hello"},
            state,
        )
        state = enc["nextNativeState"]

        # 1) Synthetic non-API-error assistant frame (no is_api_error_message / error) must NOT emit presentation error
        non_err_raw = json.dumps(
            {
                "type": "assistant",
                "session_id": sess_id,
                "message": {
                    "model": "<synthetic>",
                    "content": [{"type": "text", "text": "local command stdout"}],
                },
            }
        ).encode("utf-8")
        b0 = validate_decode_batch(
            cc_drv.decode("native", non_err_raw, state),
            channel="native",
            raw_frame_bytes=non_err_raw,
            frame_seq=1,
            envelope=env_meta,
        )
        self.assertEqual(b0["presentation"], [])
        state = b0["nextNativeState"]

        # 2) Verbatim cc5-att-us synthetic verification_required frame
        portal_msg = (
            "API Error: Your account can't receive replies from Claude right now. "
            "You can find the next step in the Anthropic Verification Portal: "
            "https://portal.anthropic.com/verify?org=6d4224c6-68b1-48ee-964d-0268130d4f10"
        )
        synth_raw = json.dumps(
            {
                "type": "assistant",
                "session_id": sess_id,
                "is_api_error_message": True,
                "message": {
                    "model": "<synthetic>",
                    "content": [{"type": "text", "text": portal_msg}],
                },
            }
        ).encode("utf-8")
        b1 = validate_decode_batch(
            cc_drv.decode("native", synth_raw, state),
            channel="native",
            raw_frame_bytes=synth_raw,
            frame_seq=2,
            envelope=env_meta,
        )
        self.assertEqual(
            b1["presentation"],
            [{"kind": "error", "code": "CC_ACCOUNT_VERIFICATION_REQUIRED", "text": portal_msg}],
        )
        state = b1["nextNativeState"]

        # 3) Result frame + duplicate replay with same uuid must emit identical CC_ACCOUNT_VERIFICATION_REQUIRED
        res_raw = json.dumps(
            {
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": True,
                "result": "",
                "errors": ["turn ended on an API error"],
                "session_id": sess_id,
                "uuid": "ocb-1e03c7fa-mwk0k3pu-1786",
                "usage": {
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0,
                },
            }
        ).encode("utf-8")
        b2 = validate_decode_batch(
            cc_drv.decode("native", res_raw, state),
            channel="native",
            raw_frame_bytes=res_raw,
            frame_seq=3,
            envelope=env_meta,
        )
        term1 = [e["payload"] for e in b2["securityEvents"] if e["payload"]["kind"] == "turnTerminal"][0]
        self.assertEqual(term1["errorCode"], "CC_ACCOUNT_VERIFICATION_REQUIRED")
        state = b2["nextNativeState"]
        self.assertNotIn("turnErrorCode", state)
        self.assertNotIn("turnErrorText", state)

        # Duplicate replay of exact same result uuid (immediate)
        b3 = validate_decode_batch(
            cc_drv.decode("native", res_raw, state),
            channel="native",
            raw_frame_bytes=res_raw,
            frame_seq=4,
            envelope=env_meta,
        )
        term2 = [e["payload"] for e in b3["securityEvents"] if e["payload"]["kind"] == "turnTerminal"][0]
        self.assertEqual(term2, term1)
        self.assertEqual(b3["presentation"], [])

        # 4) Execute 127 additional mixed turns (error + success + interrupted) with 128-char maximal IDENT_RE UUIDs
        #    so total unique UUIDs = 128 (Turn 1 is still inside the 128-entry window at index 0!).
        from core.canonical import remote_canonical_bytes
        from core.contract import MAX_NATIVE_STATE_BYTES

        seq_no = 4
        for idx in range(2, 129):
            enc_turn = cc_drv.encode(
                {"kind": "newTurn", "commandId": f"cmd-{idx}", "model": "claude-opus-4-6", "prompt": f"p-{idx}"},
                state,
            )
            state = enc_turn["nextNativeState"]
            prefix = f"t{idx:03d}-"
            max_uuid = prefix + ("x" * (128 - len(prefix)))
            self.assertEqual(len(max_uuid), 128)
            mode = idx % 3
            if mode == 0:
                # Synthetic API error turn (mix verification_required and auth)
                seq_no += 1
                err_txt = portal_msg if idx % 2 == 0 else "API Error: 401 authentication_failed — please run /login"
                s_raw = json.dumps(
                    {
                        "type": "assistant",
                        "session_id": sess_id,
                        "is_api_error_message": True,
                        "message": {"model": "<synthetic>", "content": [{"type": "text", "text": err_txt}]},
                    }
                ).encode("utf-8")
                bs = validate_decode_batch(
                    cc_drv.decode("native", s_raw, state),
                    channel="native",
                    raw_frame_bytes=s_raw,
                    frame_seq=seq_no,
                    envelope=env_meta,
                )
                state = bs["nextNativeState"]
                r_obj = {
                    "type": "result",
                    "subtype": "error_during_execution",
                    "is_error": True,
                    "result": "",
                    "errors": ["turn ended on an API error"],
                    "session_id": sess_id,
                    "uuid": max_uuid,
                    "usage": {
                        "input_tokens": idx,
                        "output_tokens": 0,
                        "cache_read_input_tokens": 0,
                        "cache_creation_input_tokens": 0,
                    },
                }
            elif mode == 1:
                r_obj = {
                    "type": "result",
                    "subtype": "success",
                    "is_error": False,
                    "result": "ok",
                    "session_id": sess_id,
                    "uuid": max_uuid,
                    "usage": {
                        "input_tokens": idx,
                        "output_tokens": 2,
                        "cache_read_input_tokens": 0,
                        "cache_creation_input_tokens": 0,
                    },
                }
            else:
                r_obj = {
                    "type": "result",
                    "subtype": "interrupted",
                    "is_error": False,
                    "terminal_reason": "aborted_streaming",
                    "session_id": sess_id,
                    "uuid": max_uuid,
                    "usage": {
                        "input_tokens": idx,
                        "output_tokens": 1,
                        "cache_read_input_tokens": 0,
                        "cache_creation_input_tokens": 0,
                    },
                }
            seq_no += 1
            r_raw = json.dumps(r_obj).encode("utf-8")
            br = validate_decode_batch(
                cc_drv.decode("native", r_raw, state),
                channel="native",
                raw_frame_bytes=r_raw,
                frame_seq=seq_no,
                envelope=env_meta,
            )
            state = br["nextNativeState"]

            # Replay Turn 1 verbatim across former 16-entry and 64-entry eviction boundaries (at 18, 65, and 128)
            if idx in (18, 65, 128):
                seq_no += 1
                b_rep = validate_decode_batch(
                    cc_drv.decode("native", res_raw, state),
                    channel="native",
                    raw_frame_bytes=res_raw,
                    frame_seq=seq_no,
                    envelope=env_meta,
                )
                rep_term = [e["payload"] for e in b_rep["securityEvents"] if e["payload"]["kind"] == "turnTerminal"][0]
                self.assertEqual(rep_term, term1, f"Turn 1 replay diverged at idx={idx}: {rep_term}")
                self.assertEqual(b_rep["presentation"], [])
                state = b_rep["nextNativeState"]

        self.assertEqual(len(state["seenResultUuids"]), 128)
        self.assertIn("ocb-1e03c7fa-mwk0k3pu-1786", state["seenResultUuids"])
        self.assertIn("ocb-1e03c7fa-mwk0k3pu-1786", state["resultErrorCodes"])

        # 5) Conflicting duplicate result with same uuid + same usage but altered error payload MUST emit CC_RESULT_CONFLICT
        seq_no += 1
        tampered_raw = json.dumps(
            {
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": True,
                "result": "API Error: 429 rate_limit exceeded",
                "errors": ["turn ended on an API error"],
                "session_id": sess_id,
                "uuid": "ocb-1e03c7fa-mwk0k3pu-1786",
                "usage": {
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0,
                },
            }
        ).encode("utf-8")
        b_conf = validate_decode_batch(
            cc_drv.decode("native", tampered_raw, state),
            channel="native",
            raw_frame_bytes=tampered_raw,
            frame_seq=seq_no,
            envelope=env_meta,
        )
        conf_term = [e["payload"] for e in b_conf["securityEvents"] if e["payload"]["kind"] == "turnTerminal"][0]
        self.assertEqual(conf_term["errorCode"], "CC_RESULT_CONFLICT")

        # 5b) 17th-element errors[] classification change and >2048-byte tail mutation MUST also emit CC_RESULT_CONFLICT
        enc_17 = cc_drv.encode(
            {"kind": "newTurn", "commandId": "cmd-err17", "model": "claude-opus-4-6", "prompt": "p-err17"},
            state,
        )
        state = enc_17["nextNativeState"]
        seq_no += 1
        long_prefix = "z" * 2400
        err17_first = json.dumps(
            {
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": True,
                "result": "",
                "errors": (["x"] * 16) + ["rate_limit"],
                "session_id": sess_id,
                "uuid": "err17-uuid-check",
                "usage": {
                    "input_tokens": 11,
                    "output_tokens": 0,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0,
                },
            }
        ).encode("utf-8")
        b_e17_1 = validate_decode_batch(
            cc_drv.decode("native", err17_first, state),
            channel="native",
            raw_frame_bytes=err17_first,
            frame_seq=seq_no,
            envelope=env_meta,
        )
        t_e17_1 = [e["payload"] for e in b_e17_1["securityEvents"] if e["payload"]["kind"] == "turnTerminal"][0]
        self.assertEqual(t_e17_1["errorCode"], "CC_RATE_LIMITED")
        state = b_e17_1["nextNativeState"]

        seq_no += 1
        err17_tampered = json.dumps(
            {
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": True,
                "result": "",
                "errors": (["x"] * 16) + ["authentication_failed"],
                "session_id": sess_id,
                "uuid": "err17-uuid-check",
                "usage": {
                    "input_tokens": 11,
                    "output_tokens": 0,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0,
                },
            }
        ).encode("utf-8")
        b_e17_2 = validate_decode_batch(
            cc_drv.decode("native", err17_tampered, state),
            channel="native",
            raw_frame_bytes=err17_tampered,
            frame_seq=seq_no,
            envelope=env_meta,
        )
        t_e17_2 = [e["payload"] for e in b_e17_2["securityEvents"] if e["payload"]["kind"] == "turnTerminal"][0]
        self.assertEqual(t_e17_2["errorCode"], "CC_RESULT_CONFLICT")

        # Long result differing past 2048-byte display truncation boundary
        enc_long = cc_drv.encode(
            {"kind": "newTurn", "commandId": "cmd-longtail", "model": "claude-opus-4-6", "prompt": "p-longtail"},
            state,
        )
        state = enc_long["nextNativeState"]
        seq_no += 1
        long_first = json.dumps(
            {
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": True,
                "result": long_prefix + "-tail-A",
                "errors": [],
                "session_id": sess_id,
                "uuid": "longtail-uuid-check",
                "usage": {
                    "input_tokens": 12,
                    "output_tokens": 0,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0,
                },
            }
        ).encode("utf-8")
        b_lt_1 = validate_decode_batch(
            cc_drv.decode("native", long_first, state),
            channel="native",
            raw_frame_bytes=long_first,
            frame_seq=seq_no,
            envelope=env_meta,
        )
        state = b_lt_1["nextNativeState"]

        seq_no += 1
        long_tampered = json.dumps(
            {
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": True,
                "result": long_prefix + "-tail-B",
                "errors": [],
                "session_id": sess_id,
                "uuid": "longtail-uuid-check",
                "usage": {
                    "input_tokens": 12,
                    "output_tokens": 0,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0,
                },
            }
        ).encode("utf-8")
        b_lt_2 = validate_decode_batch(
            cc_drv.decode("native", long_tampered, state),
            channel="native",
            raw_frame_bytes=long_tampered,
            frame_seq=seq_no,
            envelope=env_meta,
        )
        t_lt_2 = [e["payload"] for e in b_lt_2["securityEvents"] if e["payload"]["kind"] == "turnTerminal"][0]
        self.assertEqual(t_lt_2["errorCode"], "CC_RESULT_CONFLICT")

        # Note: err17-uuid-check and longtail-uuid-check shifted Turn 1 out of 128 window; re-seed Turn 1 check below on a fresh in-window UUID
        in_window_res_raw = long_first

        # 6) Late duplicate result arriving while a NEW turn is active must NOT clobber activeTurn or turnErrorCode
        enc_active = cc_drv.encode(
            {"kind": "newTurn", "commandId": "cmd-active-129", "model": "claude-opus-4-6", "prompt": "p-129"},
            state,
        )
        active_state = enc_active["nextNativeState"]
        seq_no += 1
        rl_synth = json.dumps(
            {
                "type": "assistant",
                "session_id": sess_id,
                "error": "rate_limit",
                "is_api_error_message": True,
                "message": {"model": "<synthetic>", "content": [{"type": "text", "text": "429 rate limited"}]},
            }
        ).encode("utf-8")
        b_rl = validate_decode_batch(
            cc_drv.decode("native", rl_synth, active_state),
            channel="native",
            raw_frame_bytes=rl_synth,
            frame_seq=seq_no,
            envelope=env_meta,
        )
        active_state = b_rl["nextNativeState"]
        self.assertEqual(active_state.get("activeTurn"), True)
        self.assertEqual(active_state.get("turnErrorCode"), "CC_RATE_LIMITED")

        seq_no += 1
        b_late_dup = validate_decode_batch(
            cc_drv.decode("native", in_window_res_raw, active_state),
            channel="native",
            raw_frame_bytes=in_window_res_raw,
            frame_seq=seq_no,
            envelope=env_meta,
        )
        active_state = b_late_dup["nextNativeState"]
        self.assertEqual(active_state.get("activeTurn"), True)
        self.assertEqual(active_state.get("turnErrorCode"), "CC_RATE_LIMITED")

        # 7) Worst-case canonical native_state byte measurement: all 128 slots = 128-char IDs + 32-hex sigs + actual CJK/emoji turnErrorText
        worst_state = dict(active_state)
        worst_state.pop("turnErrorCode", None)
        worst_state.pop("turnErrorText", None)
        worst_ids = [f"w{k:03d}-" + ("z" * 123) for k in range(128)]
        worst_state["seenResultUuids"] = worst_ids
        worst_state["resultErrorCodes"] = {
            wid: ["f" * 32, "CC_ACCOUNT_VERIFICATION_REQUIRED"] for wid in worst_ids
        }
        cjk_emoji_raw = ("鉴权验证失败🚨请前往控制台确认" * 120)
        seq_no += 1
        cjk_synth = json.dumps(
            {
                "type": "assistant",
                "session_id": sess_id,
                "is_api_error_message": True,
                "message": {"model": "<synthetic>", "content": [{"type": "text", "text": cjk_emoji_raw}]},
            }
        ).encode("utf-8")
        b_worst = validate_decode_batch(
            cc_drv.decode("native", cjk_synth, worst_state),
            channel="native",
            raw_frame_bytes=cjk_synth,
            frame_seq=seq_no,
            envelope=env_meta,
        )
        saved_err_txt = b_worst["nextNativeState"]["turnErrorText"]
        saved_err_utf8_len = len(saved_err_txt.encode("utf-8"))
        self.assertGreaterEqual(saved_err_utf8_len, 2040)
        self.assertLessEqual(saved_err_utf8_len, 2048)
        serialized_len = len(remote_canonical_bytes(b_worst["nextNativeState"]))
        self.assertLess(serialized_len, MAX_NATIVE_STATE_BYTES)

