from __future__ import annotations

from .harness import *


class RemoteDriverMcpAndCapacityMixin:
    def test_13_mcp_socket_4mib_mixed_unicode_rss_under_budget(self) -> None:
        from core.canonical import remote_canonical_bytes

        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-rss-") as tmp:
            root = Path(tmp)
            root.chmod(0o700)
            tools_bytes = json.dumps(SAMPLE_TOOLS, separators=(",", ":")).encode("utf-8")
            (root / "tools.json").write_bytes(tools_bytes)
            (root / "tools.json").chmod(0o400)
            _, _, codex_digest = load_driver("codex")
            cfg = {
                "version": 4,
                "driverId": "codex",
                "engineId": "codex",
                "driverDigest": codex_digest,
                "operationId": "op-rss-1",
                "runId": "run-rss-1",
                "generation": "1",
                "profileId": "c240b4a0-4d0b-49e8-b5d4-77252377ad88",
                "authEpoch": "epoch-rss-1",
                "nativeSessionId": "thr_rss_1",
                "catalogSha256": hashlib.sha256(tools_bytes).hexdigest(),
                "requireNodeObservation": False,
            }
            (root / "client.json").write_text(json.dumps(cfg), encoding="utf-8")
            (root / "client.json").chmod(0o400)
            (root / "observations").mkdir(mode=0o700)
            (root / "tool-attempts").mkdir(mode=0o700)

            socket_script = SCRIPT_DIR / "core" / "mcp_socket.py"
            proc = subprocess.Popen(
                ["/usr/bin/python3", "-I", "-B", str(socket_script), str(root)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            assert proc.stdin is not None and proc.stdout is not None
            try:
                ready = strict_json(proc.stdout.readline())
                self.assertEqual(ready["kind"], "socket-ready")

                mixed_text = ("a" * (4 * 1024 * 1024 - 256)) + "😀"
                small_args = {"token": "ok"}

                def post_roundtrip(call_id: str, args: dict, reply_result: dict) -> dict:
                    args_hash = remote_canonical_sha256(args)
                    wire_req = {
                        "version": 4,
                        "driverId": "codex",
                        "engineId": "codex",
                        "operationId": "op-rss-1",
                        "runId": "run-rss-1",
                        "generation": "1",
                        "profileId": "c240b4a0-4d0b-49e8-b5d4-77252377ad88",
                        "authEpoch": "epoch-rss-1",
                        "nativeSessionId": "thr_rss_1",
                        "callId": call_id,
                        "rpcId": 1,
                        "server": "ocbridge",
                        "name": "t0",
                        "arguments": args,
                        "argsHash": args_hash,
                    }
                    payload = remote_canonical_bytes(wire_req)
                    del wire_req

                    def master_side() -> None:
                        frame = strict_json(proc.stdout.readline())
                        req_body = strict_json(base64.b64decode(frame["body"]))
                        wire_reply = {
                            **{k: req_body[k] for k in req_body if k != "arguments"},
                            "ok": True,
                            "result": reply_result,
                        }
                        del req_body
                        resp_frame = {
                            "version": 4,
                            "driverId": "codex",
                            "engineId": "codex",
                            "kind": "tool-response",
                            "seq": frame["seq"],
                            "status": 200,
                            "body": base64.b64encode(remote_canonical_bytes(wire_reply)).decode("ascii"),
                        }
                        del wire_reply
                        proc.stdin.write((json.dumps(resp_frame) + "\n").encode("utf-8"))
                        proc.stdin.flush()

                    th = threading.Thread(target=master_side, daemon=True)
                    th.start()
                    import http.client as hc
                    import socket as sk
                    conn = hc.HTTPConnection("localhost", timeout=30)
                    conn.sock = sk.socket(sk.AF_UNIX, sk.SOCK_STREAM)
                    conn.sock.settimeout(30)
                    conn.sock.connect(str(root / "tool.sock"))
                    conn.request("POST", "/roundtrip", body=payload, headers={"Content-Type": "application/json", "Connection": "close"})
                    resp = conn.getresponse()
                    raw = resp.read()
                    conn.close()
                    th.join(timeout=5)
                    self.assertEqual(resp.status, 200)
                    return strict_json(raw)

                # 1) Small input -> near-4 MiB mixed ASCII + astral emoji result.
                r1 = post_roundtrip("call_rss_big_result", small_args, {"content": [{"type": "text", "text": mixed_text}], "isError": False})
                self.assertTrue(r1["ok"])
                self.assertEqual(len(r1["result"]["content"][0]["text"]), len(mixed_text))
                del r1

                # 2) >200 KiB input -> small result.
                big_args = {"content": "b" * (300 * 1024)}
                r2 = post_roundtrip("call_rss_big_input", big_args, {"content": [{"type": "text", "text": "ok"}], "isError": False})
                self.assertTrue(r2["ok"])
            finally:
                (root / "STOPPING.json").write_text("{}", encoding="utf-8")
                try:
                    proc.stdin.close()
                except Exception:
                    pass
                _, status, rusage = os.wait4(proc.pid, 0)
                try:
                    proc.stdout.close()
                    proc.stderr.close()
                except Exception:
                    pass
                self.assertEqual(os.waitstatus_to_exitcode(status), 0)
                self.assertLess(
                    rusage.ru_maxrss,
                    120 * 1024,
                    f"mcp_socket.py peak RSS {rusage.ru_maxrss} KiB exceeded 120 MiB budget",
                )

    def test_14_codex_and_cc_mcp_tool_timeout_config(self) -> None:
        with tempfile.TemporaryDirectory(prefix="oc-drvtest-timeouts-") as td:
            td_path = Path(td)
            fake_cli = td_path / "fake-cli"
            fake_cli.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            fake_cli.chmod(0o755)
            cli_sha = file_sha256(fake_cli)

            codex_home = td_path / "codex-home"
            codex_home.mkdir(mode=0o700)
            (codex_home / "auth.json").write_text('{"tokens":{"access_token":"tok"}}\n', encoding="utf-8")

            codex_mod, _, _ = load_driver("codex")
            codex_root = td_path / "run-codex-timeout"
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
                        "supportsAdaptiveThinking": True,
                        "supportsVision": True,
                    }
                ],
                "rawResponseSha256": "a" * 64,
                "observedAt": "2026-12-02T00:00:00Z",
            }
            codex_spec = validate_launch_spec(
                codex_mod.launch_spec(
                    {
                        "root": str(codex_root),
                        "codexHome": str(codex_home),
                        "systemCodexRoot": str(td_path / "no-etc-codex"),
                        "model": "gpt-5.4",
                        "cliPath": str(fake_cli),
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                    },
                    codex_probe,
                ),
                codex_root,
            )
            self.assertIn("mcp_servers.ocbridge.tool_timeout_sec=3600", codex_spec["argv"])

            cc_mod, _, _ = load_driver("cc")
            cc_root = td_path / "run-cc-timeout"
            cc_root.mkdir(mode=0o700)
            cc_probe = {
                "schemaVersion": 4,
                "engineId": "cc",
                "driverId": "cc",
                "driverVersion": "1.0.0",
                "source": "claude:version",
                "freshness": "cli-observed",
                "authPresent": True,
                "accountObserved": True,
                "cliVersion": "2.1.0",
                "cliSha256": cli_sha,
                "models": [
                    {
                        "upstreamModelId": "claude-opus-4-6",
                        "displayName": "Claude Opus 4.6",
                        "supportedEfforts": ["low", "medium", "high"],
                        "defaultEffort": "medium",
                        "supportsAdaptiveThinking": True,
                        "supportsVision": True,
                    }
                ],
                "rawResponseSha256": "b" * 64,
                "observedAt": "2026-12-02T00:00:00Z",
            }
            cc_spec = validate_launch_spec(
                cc_mod.launch_spec(
                    {
                        "root": str(cc_root),
                        "operationId": str(uuid.uuid4()),
                        "model": "claude-opus-4-6",
                        "cliPath": str(fake_cli),
                        "mcpClientPath": str(SCRIPT_DIR / "core" / "mcp_client.py"),
                        "tools": SAMPLE_TOOLS,
                        "bridgeMode": "stdio-fixture",
                    },
                    cc_probe,
                ),
                cc_root,
            )
            self.assertEqual(cc_spec["environment"].get("MCP_TOOL_TIMEOUT"), "3600000")

    def test_15_mcp_concurrent_roundtrip_and_cancel_propagation(self) -> None:
        import http.client as hc
        import socket as sk

        with tempfile.TemporaryDirectory(prefix="oc-drvtest-conc-") as td:
            root = Path(td) / "run-conc-1"
            root.mkdir(mode=0o700)
            (root / "observations").mkdir(mode=0o700)
            (root / "tool-attempts").mkdir(mode=0o700)

            tools_bytes = remote_canonical_bytes(SAMPLE_TOOLS)
            (root / "tools.json").write_bytes(tools_bytes)
            (root / "tools.json").chmod(0o400)
            _, _, codex_digest = load_driver("codex")
            client_cfg = {
                "version": 4,
                "driverId": "codex",
                "engineId": "codex",
                "operationId": "op-conc-1",
                "runId": "run-conc-1",
                "generation": "1",
                "profileId": "default",
                "authEpoch": "epoch-conc-1",
                "driverDigest": codex_digest,
                "catalogSha256": hashlib.sha256(tools_bytes).hexdigest(),
                "requireNodeObservation": True,
                "nativeSessionId": "thr_conc_1",
            }
            (root / "client.json").write_bytes(remote_canonical_bytes(client_cfg))
            (root / "client.json").chmod(0o400)

            def write_obs(call_id: str, token: str) -> str:
                args = {"token": token}
                ahash = remote_canonical_sha256(args)
                obs_path = root / "observations" / (hashlib.sha256(call_id.encode()).hexdigest() + ".json")
                obs_path.write_text(
                    json.dumps(
                        {
                            "operationId": "op-conc-1",
                            "runId": "run-conc-1",
                            "generation": "1",
                            "nativeSessionId": "thr_conc_1",
                            "nativeTurnId": "turn_conc_1",
                            "callId": call_id,
                            "name": "t0",
                            "argsHash": ahash,
                        }
                    ),
                    encoding="utf-8",
                )
                obs_path.chmod(0o600)
                return ahash

            def make_mcp_call(rpc_id: int, call_id: str, token: str) -> bytes:
                return (
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "method": "tools/call",
                            "params": {
                                "name": "t0",
                                "arguments": {"token": token},
                                "_meta": {
                                    "callId": call_id,
                                    "threadId": "thr_conc_1",
                                    "x-codex-turn-metadata": {"turn_id": "turn_conc_1"},
                                },
                            },
                        },
                        separators=(",", ":"),
                    )
                    + "\n"
                ).encode("utf-8")

            r_in, w_in = os.pipe()
            r_out, w_out = os.pipe()
            src = os.fdopen(r_in, "rb", buffering=0)
            snk = os.fdopen(w_out, "wb", buffering=0)
            master_out = os.fdopen(r_out, "rb", buffering=0)
            master_in = os.fdopen(w_in, "wb", buffering=0)
            bridge_rc: List[int] = []
            bridge_thread = threading.Thread(
                target=lambda: bridge_rc.append(run_socket_bridge(root, src, snk)),
                daemon=True,
            )
            bridge_thread.start()

            def send_master_response(req_frame: dict, text: str, *, is_error: bool = False) -> None:
                req_body = strict_json(base64.b64decode(req_frame["body"]))
                wire_reply = {
                    **{k: req_body[k] for k in req_body if k != "arguments"},
                    "ok": True,
                    "result": {"content": [{"type": "text", "text": text}], "isError": is_error},
                }
                resp_frame = {
                    "version": 4,
                    "driverId": "codex",
                    "engineId": "codex",
                    "kind": "tool-response",
                    "seq": req_frame["seq"],
                    "status": 200,
                    "body": base64.b64encode(remote_canonical_bytes(wire_reply)).decode("ascii"),
                }
                master_in.write((json.dumps(resp_frame, separators=(",", ":")) + "\n").encode("utf-8"))
                master_in.flush()

            def post_unix(path_str: str, body_obj: dict) -> tuple[int, dict]:
                conn = hc.HTTPConnection("localhost", timeout=10)
                conn.sock = sk.socket(sk.AF_UNIX, sk.SOCK_STREAM)
                conn.sock.settimeout(10)
                try:
                    conn.sock.connect(str(root / "tool.sock"))
                    conn.request(
                        "POST",
                        path_str,
                        body=remote_canonical_bytes(body_obj),
                        headers={"Content-Type": "application/json", "Connection": "close"},
                    )
                    resp = conn.getresponse()
                    raw = resp.read()
                    return resp.status, strict_json(raw)
                finally:
                    conn.close()

            mcp_proc: Optional[subprocess.Popen[bytes]] = None
            try:
                ready = strict_json(master_out.readline())
                self.assertEqual(ready["kind"], "socket-ready")

                for cid, tok in (
                    ("call_slow_1", "slow"),
                    ("call_fast_2", "fast"),
                    ("call_coal_1", "coal"),
                    ("call_early_1", "early"),
                    ("call_eof_1", "eof"),
                ):
                    write_obs(cid, tok)

                mcp_script = SCRIPT_DIR / "core" / "mcp_client.py"
                mcp_proc = subprocess.Popen(
                    ["/usr/bin/python3", "-I", "-B", str(mcp_script), str(root)],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
                assert mcp_proc.stdin is not None and mcp_proc.stdout is not None

                # 0) Initialize persistent MCP session.
                mcp_proc.stdin.write(
                    (json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}}) + "\n").encode("utf-8")
                )
                mcp_proc.stdin.flush()
                init_reply = strict_json(mcp_proc.stdout.readline())
                self.assertEqual(init_reply["id"], 1)

                # 1) Send two concurrent tools/call requests; BOTH must arrive at master without HOL blocking.
                mcp_proc.stdin.write(make_mcp_call(10, "call_slow_1", "slow"))
                mcp_proc.stdin.write(make_mcp_call(11, "call_fast_2", "fast"))
                mcp_proc.stdin.flush()

                f1 = strict_json(master_out.readline())
                f2 = strict_json(master_out.readline())
                self.assertEqual(f1["kind"], "tool-request")
                self.assertEqual(f2["kind"], "tool-request")
                self.assertEqual((f1["seq"], f2["seq"]), (1, 2))
                req_by_cid = {
                    strict_json(base64.b64decode(f["body"]))["callId"]: f
                    for f in (f1, f2)
                }
                self.assertEqual(set(req_by_cid.keys()), {"call_slow_1", "call_fast_2"})

                # 2) Reply to call_fast_2 OUT OF ORDER while call_slow_1 stays in flight.
                send_master_response(req_by_cid["call_fast_2"], "fast-ok")
                fast_reply = strict_json(mcp_proc.stdout.readline())
                self.assertEqual(fast_reply["id"], 11)
                self.assertEqual(fast_reply["result"]["content"][0]["text"], "fast-ok")

                # 3) Send MCP notifications/cancelled for call_slow_1 -> master immediately gets tool-cancel.
                mcp_proc.stdin.write(
                    (
                        json.dumps(
                            {
                                "jsonrpc": "2.0",
                                "method": "notifications/cancelled",
                                "params": {"requestId": 10, "reason": "cli_timeout_180s"},
                            },
                            separators=(",", ":"),
                        )
                        + "\n"
                    ).encode("utf-8")
                )
                mcp_proc.stdin.flush()

                cancel_frame = strict_json(master_out.readline())
                self.assertEqual(cancel_frame["kind"], "tool-cancel")
                self.assertEqual(cancel_frame["callId"], "call_slow_1")
                self.assertEqual(cancel_frame["targetSeq"], req_by_cid["call_slow_1"]["seq"])
                self.assertEqual(cancel_frame["reason"], "cli_timeout_180s")

                # Complete cancelled call on gateway -> WAL closes, mcp_client suppresses reply for id=10.
                send_master_response(req_by_cid["call_slow_1"], "cancelled", is_error=True)
                slow_result_wal = root / "tool-attempts" / (hashlib.sha256(b"call_slow_1").hexdigest() + ".result.json")
                deadline = time.monotonic() + 3.0
                while not slow_result_wal.exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue(slow_result_wal.exists())

                mcp_proc.stdin.write((json.dumps({"jsonrpc": "2.0", "id": 12, "method": "ping"}) + "\n").encode("utf-8"))
                mcp_proc.stdin.flush()
                ping_reply = strict_json(mcp_proc.stdout.readline())
                self.assertEqual(ping_reply["id"], 12)

                # 4) Coalesce concurrent duplicate /roundtrip on in-flight call_coal_1 (single SSH dispatch).
                mcp_proc.stdin.write(make_mcp_call(20, "call_coal_1", "coal"))
                mcp_proc.stdin.flush()
                f3 = strict_json(master_out.readline())
                self.assertEqual(f3["kind"], "tool-request")
                self.assertEqual(f3["seq"], 3)
                coal_body = strict_json(base64.b64decode(f3["body"]))

                dup_res: List[tuple[int, dict]] = []
                dup_thread = threading.Thread(
                    target=lambda: dup_res.append(post_unix("/roundtrip", coal_body)),
                    daemon=True,
                )
                # Overlap the duplicate with the result writer's create -> flush
                # gap. Signal only after it has joined the in-flight owner.
                from core import mcp_socket

                started = threading.Event()
                joined = threading.Event()
                durable = mcp_socket.durable_record
                actual_wait = threading.Event.wait

                def slow_result(path, data):
                    if path.name.endswith(".result.json"):
                        path.touch(mode=0o600)
                        started.set()
                        if not joined.wait(3):
                            raise TimeoutError("duplicate did not join")
                        path.unlink()
                    durable(path, data)

                def observe_wait(event, timeout=None):
                    if started.is_set() and timeout == mcp_socket.TOOL_TIMEOUT:
                        joined.set()
                    return actual_wait(event, timeout)

                with unittest.mock.patch.object(mcp_socket, "durable_record", slow_result), \
                        unittest.mock.patch.object(threading.Event, "wait", observe_wait):
                    send_master_response(f3, "coal-ok")
                    self.assertTrue(started.wait(3))
                    dup_thread.start()
                    self.assertTrue(joined.wait(3))
                coal_reply = strict_json(mcp_proc.stdout.readline())
                self.assertEqual(coal_reply["id"], 20)
                self.assertEqual(coal_reply["result"]["content"][0]["text"], "coal-ok")
                dup_thread.join(timeout=3)
                self.assertEqual(len(dup_res), 1)
                self.assertEqual(dup_res[0][0], 200)
                self.assertEqual(dup_res[0][1]["result"]["content"][0]["text"], "coal-ok")

                # 5) Early /cancel racing before /roundtrip must still emit tool-cancel right after tool-request.
                c_status, c_resp = post_unix(
                    "/cancel",
                    {
                        "version": 4,
                        "driverId": "codex",
                        "engineId": "codex",
                        "operationId": "op-conc-1",
                        "runId": "run-conc-1",
                        "generation": "1",
                        "profileId": "default",
                        "authEpoch": "epoch-conc-1",
                        "callId": "call_early_1",
                        "reason": "preemptive_abort",
                    },
                )
                self.assertEqual(c_status, 200)
                self.assertEqual(c_resp, {"ok": True, "matched": False, "callId": "call_early_1"})

                mcp_proc.stdin.write(make_mcp_call(21, "call_early_1", "early"))
                mcp_proc.stdin.flush()
                f4 = strict_json(master_out.readline())
                f4_cancel = strict_json(master_out.readline())
                self.assertEqual(f4["kind"], "tool-request")
                self.assertEqual(f4["seq"], 4)
                self.assertEqual(f4_cancel["kind"], "tool-cancel")
                self.assertEqual(f4_cancel["targetSeq"], 4)
                self.assertEqual(f4_cancel["callId"], "call_early_1")
                self.assertEqual(f4_cancel["reason"], "preemptive_abort")
                send_master_response(f4, "early-cancelled", is_error=True)
                early_reply = strict_json(mcp_proc.stdout.readline())
                self.assertEqual(early_reply["id"], 21)

                # 6) stdin EOF on initialized session cancels in-flight call_eof_1; delayed response after disconnect
                #    still closes WAL cleanly without failing mcp_socket.py!
                mcp_proc.stdin.write(make_mcp_call(22, "call_eof_1", "eof"))
                mcp_proc.stdin.flush()
                f5 = strict_json(master_out.readline())
                self.assertEqual(f5["kind"], "tool-request")
                self.assertEqual(f5["seq"], 5)

                mcp_proc.stdin.close()
                eof_cancel = strict_json(master_out.readline())
                self.assertEqual(eof_cancel["kind"], "tool-cancel")
                self.assertEqual(eof_cancel["targetSeq"], 5)
                self.assertEqual(eof_cancel["callId"], "call_eof_1")
                self.assertEqual(eof_cancel["reason"], "stdin_eof")
                self.assertEqual(mcp_proc.wait(timeout=5), 0)

                # Now deliver delayed response AFTER mcp_client disconnected its Unix socket.
                send_master_response(f5, "eof-cancelled", is_error=True)
                eof_result_wal = root / "tool-attempts" / (hashlib.sha256(b"call_eof_1").hexdigest() + ".result.json")
                deadline = time.monotonic() + 3.0
                while not eof_result_wal.exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue(eof_result_wal.exists())

                # Close master stdin -> bridge exits cleanly with rc=0 (zero socket-error!).
                master_in.close()
                bridge_thread.join(timeout=3)
                self.assertEqual(bridge_rc, [0])
                snk.close()
                self.assertEqual(master_out.readline(), b"")
            finally:
                if mcp_proc is not None:
                    if mcp_proc.poll() is None:
                        mcp_proc.kill()
                        mcp_proc.wait(timeout=3)
                    for stream in (mcp_proc.stdin, mcp_proc.stdout, mcp_proc.stderr):
                        if stream is not None:
                            try:
                                stream.close()
                            except Exception:
                                pass
                try:
                    master_in.close()
                except Exception:
                    pass
                bridge_thread.join(timeout=3)
                for fobj in (src, snk, master_out):
                    try:
                        fobj.close()
                    except Exception:
                        pass


    def test_17_ensure_slice_reconciles_managed_unit_and_fails_closed_on_external(self) -> None:
        with tempfile.TemporaryDirectory(prefix="oc-drvtest-slicereconcile-") as td:
            xdg = Path(td) / "xdg"
            slice_dir = xdg / "systemd" / "user"
            slice_dir.mkdir(parents=True, mode=0o700)
            slice_path = slice_dir / "oc-antigravity.slice"
            slice_path.write_text(
                "[Unit]\nDescription=OpenClaude remote antigravity\n[Slice]\nMemoryMax=4294967296\nTasksMax=768\n",
                encoding="utf-8",
            )
            expected = resources.config("antigravity")
            calls = []
            state_box = {
                "MemoryMax": "4294967296",
                "TasksMax": "768",
                "FragmentPath": str(slice_path),
            }

            def fake_state(_unit: str) -> dict:
                return {
                    "LoadState": "loaded",
                    "ActiveState": "active",
                    "FragmentPath": state_box["FragmentPath"],
                    "ControlGroup": "/user.slice/oc-antigravity.slice",
                    "MemoryMax": state_box["MemoryMax"],
                    "MemoryCurrent": "0",
                    "TasksMax": state_box["TasksMax"],
                }

            def fake_systemctl(*args: str):
                calls.append(args)
                if args == ("daemon-reload",):
                    text = slice_path.read_text(encoding="utf-8")
                    for line in text.splitlines():
                        if line.startswith("MemoryMax="):
                            state_box["MemoryMax"] = line.split("=", 1)[1]
                        elif line.startswith("TasksMax="):
                            state_box["TasksMax"] = line.split("=", 1)[1]
                return subprocess.CompletedProcess(["systemctl", "--user", *args], 0, "", "")

            old_xdg = os.environ.get("XDG_CONFIG_HOME")
            old_fake = os.environ.pop("OC_REMOTE_TEST_FAKE_SYSTEMD_DIR", None)
            os.environ["XDG_CONFIG_HOME"] = str(xdg)
            try:
                from unittest import mock
                with mock.patch.object(resources, "state", side_effect=fake_state), mock.patch.object(
                    resources, "systemctl", side_effect=fake_systemctl
                ):
                    cfg = resources.ensure_slice("antigravity")
                    self.assertEqual(cfg["max"], expected["max"])
                    self.assertEqual(cfg["tasks"], expected["tasks"])
                    self.assertIn(("daemon-reload",), calls)
                    self.assertIn(("start", "oc-antigravity.slice"), calls)
                    updated_text = slice_path.read_text(encoding="utf-8")
                    self.assertIn(f"MemoryMax={expected["max"]}", updated_text)
                    self.assertIn(f"TasksMax={expected["tasks"]}", updated_text)

                    # External/unmanaged unit with mismatched MemoryMax must fail closed.
                    state_box["MemoryMax"] = "1"
                    state_box["FragmentPath"] = "/etc/systemd/user/oc-antigravity.slice"
                    with self.assertRaises(RuntimeError):
                        resources.ensure_slice("antigravity")

                    # Managed path whose Description is not ours must also fail closed.
                    slice_path.write_text(
                        "[Unit]\nDescription=Custom admin unit\n[Slice]\nMemoryMax=1\nTasksMax=768\n",
                        encoding="utf-8",
                    )
                    state_box["FragmentPath"] = str(slice_path)
                    with self.assertRaises(RuntimeError):
                        resources.ensure_slice("antigravity")
            finally:
                if old_xdg is None:
                    os.environ.pop("XDG_CONFIG_HOME", None)
                else:
                    os.environ["XDG_CONFIG_HOME"] = old_xdg
                if old_fake is not None:
                    os.environ["OC_REMOTE_TEST_FAKE_SYSTEMD_DIR"] = old_fake

    def test_18_slot_group_shared_capacity_and_tool_socket_structured_error_frame(self) -> None:
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-sg-") as tmp:
            res_root = Path(tmp) / "resources"
            fake_sys = Path(tmp) / "fake-systemd"
            old_env = os.environ.copy()
            os.environ["OC_REMOTE_RESOURCE_ROOT"] = str(res_root)
            os.environ["OC_REMOTE_TEST_FAKE_SYSTEMD_DIR"] = str(fake_sys)
            os.environ["OC_REMOTE_NODE_MEMORY_BUDGET"] = str(8192 * 1024 * 1024)
            os.environ["OC_REMOTE_CC_MEMORY_MAX"] = str(4096 * 1024 * 1024)
            os.environ["OC_REMOTE_CC_TASKS_MAX"] = "2560"
            os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"] = str(8192 * 1024 * 1024)
            try:
                prof_a = "sgprof-0001"
                swarm_group = "sg-0123456789abcdef"

                # Fill all 5 profile slots: 1 coordinator with swarm_group + 4 independent sessions.
                coord_row = resources.admit(
                    "/tmp/oc-drvtest-sg-coord",
                    "cc",
                    prof_a,
                    {"oc-cc-coord.scope": 64 * 1024 * 1024},
                    slot_group_id=swarm_group,
                )
                self.assertEqual(coord_row.get("slotGroupId"), swarm_group)
                for idx in range(1, 5):
                    resources.admit(
                        f"/tmp/oc-drvtest-sg-ind-{idx}",
                        "cc",
                        prof_a,
                        {f"oc-cc-ind-{idx}.scope": 64 * 1024 * 1024},
                        slot_group_id=f"sg-other00000000000{idx}",
                    )

                # Independent 6th session MUST still be rejected at effectiveCap=5.
                with self.assertRaises(resources.ProfileCapacityExhausted):
                    resources.admit(
                        "/tmp/oc-drvtest-sg-ind-6",
                        "cc",
                        prof_a,
                        {"oc-cc-ind-6.scope": 64 * 1024 * 1024},
                        slot_group_id="sg-other000000000006",
                    )

                # 4 swarm workers sharing swarm_group MUST be admitted even while profile is at 5/5!
                for w_idx in range(1, 5):
                    w_row = resources.admit(
                        f"/tmp/oc-drvtest-sg-worker-{w_idx}",
                        "cc",
                        prof_a,
                        {f"oc-cc-worker-{w_idx}.scope": 64 * 1024 * 1024},
                        slot_group_id=swarm_group,
                    )
                    self.assertEqual(w_row.get("slotGroupId"), swarm_group)

                # Memory gate MUST still enforce per-lane limits even for same slotGroupId!
                os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"] = str(64 * 1024 * 1024)
                with self.assertRaises(resources.MemoryExhausted):
                    resources.admit(
                        "/tmp/oc-drvtest-sg-worker-mem",
                        "cc",
                        prof_a,
                        {"oc-cc-worker-mem.scope": 64 * 1024 * 1024},
                        slot_group_id=swarm_group,
                    )
                os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"] = str(8192 * 1024 * 1024)

                # Now verify controller.py tool-socket & launch emit EXACTLY ONE structured JSON error frame
                # on ProfileCapacityExhausted and MemoryExhausted (no empty stdout, no double frame!).
                sdir = Path(tmp)
                ctrl_py = str(SCRIPT_DIR / "core" / "controller.py")
                cli_path = make_cc_cli_fixture(sdir)
                probe_ctx = {"cliPath": str(cli_path), "accountHome": str(sdir)}
                probe_root = sdir / "run-probe-cap01"
                p_probe = subprocess.run(
                    [sys.executable, "-I", "-B", ctrl_py, "probe", str(probe_root)],
                    input=json.dumps({"driverId": "cc", "profileId": prof_a, "context": probe_ctx}) + "\n",
                    text=True,
                    capture_output=True,
                    env=os.environ.copy(),
                    timeout=20,
                    check=False,
                )
                self.assertEqual(p_probe.returncode, 0, p_probe.stderr + p_probe.stdout)
                probe_out = strict_json(p_probe.stdout.splitlines()[0])
                driver_ctx: Dict[str, Any] = {
                    "cliPath": str(cli_path),
                    "accountHome": str(sdir),
                    "bridgeMode": "stdio-fixture",
                    "initialSessionUuid": "11111111-2222-4333-8444-555555555555",
                    "systemPrompt": "Test system prompt",
                }
                run_root = sdir / "run-cap-test0001"
                manifest = {
                    "version": 4,
                    "root": str(run_root),
                    "driverId": "cc",
                    "engineId": "cc",
                    "operationId": "op-cap-test-0001",
                    "runId": "run-cap-test-0001",
                    "generation": "1",
                    "profileId": prof_a,
                    "authEpoch": "epoch-1",
                    "model": "claude-sonnet-4-6",
                    "driverDigest": probe_out["driverDigest"],
                    "coreDigest": probe_out["coreDigest"],
                    "maxConcurrentLanes": 5,
                    "slotGroupId": "sg-rejected00000001",
                }
                prov_packet = {
                    "manifest": manifest,
                    "tools": SAMPLE_TOOLS,
                    "driverContext": driver_ctx,
                    "verifiedProbe": probe_out["snapshot"],
                }
                prov_res = subprocess.run(
                    [sys.executable, "-I", "-B", ctrl_py, "provision", str(run_root)],
                    input=json.dumps(prov_packet) + "\n",
                    text=True,
                    capture_output=True,
                    env=os.environ.copy(),
                    timeout=20,
                    check=False,
                )
                self.assertEqual(prov_res.returncode, 0, prov_res.stderr + prov_res.stdout)

                # 1) tool-socket hitting ProfileCapacityExhausted -> exactly 1 JSON error frame
                sock_res = subprocess.run(
                    [sys.executable, "-I", "-B", ctrl_py, "tool-socket", str(run_root)],
                    text=True,
                    capture_output=True,
                    env=os.environ.copy(),
                    timeout=20,
                    check=False,
                )
                self.assertEqual(sock_res.returncode, 126)
                sock_lines = [ln for ln in sock_res.stdout.splitlines() if ln.strip()]
                self.assertEqual(len(sock_lines), 1, f"expected 1 frame, got: {sock_lines}")
                sock_frame = json.loads(sock_lines[0])
                self.assertEqual(sock_frame["version"], 4)
                self.assertEqual(sock_frame["kind"], "error")
                self.assertEqual(sock_frame["code"], "REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED")
                self.assertEqual(sock_frame["cap"], 5)
                self.assertIs(sock_frame["capDrift"], False)

                # 2) launch hitting ProfileCapacityExhausted -> exactly 1 JSON error frame (no double frame)
                launch_res = subprocess.run(
                    [sys.executable, "-I", "-B", ctrl_py, "launch", str(run_root)],
                    text=True,
                    capture_output=True,
                    env=os.environ.copy(),
                    timeout=20,
                    check=False,
                )
                self.assertEqual(launch_res.returncode, 126)
                launch_lines = [ln for ln in launch_res.stdout.splitlines() if ln.strip()]
                self.assertEqual(len(launch_lines), 1, f"expected 1 frame, got: {launch_lines}")
                launch_frame = json.loads(launch_lines[0])
                self.assertEqual(launch_frame["kind"], "error")
                self.assertEqual(launch_frame["code"], "REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED")
                self.assertEqual(launch_frame["cap"], 5)

                # 3) tool-socket & launch hitting MemoryExhausted -> each emits exactly 1 JSON error frame
                run_root_mem = Path(tmp) / "run-mem-test0001"
                manifest_mem = {
                    **manifest,
                    "root": str(run_root_mem),
                    "operationId": "op-mem-test-0001",
                    "runId": "run-mem-test-0001",
                    "slotGroupId": swarm_group,
                }
                prov_mem = subprocess.run(
                    [sys.executable, "-I", "-B", ctrl_py, "provision", str(run_root_mem)],
                    input=json.dumps({**prov_packet, "manifest": manifest_mem}) + "\n",
                    text=True,
                    capture_output=True,
                    env=os.environ.copy(),
                    timeout=20,
                    check=False,
                )
                self.assertEqual(prov_mem.returncode, 0, prov_mem.stderr + prov_mem.stdout)
                mem_env = {**os.environ, "OC_REMOTE_TEST_MEM_AVAILABLE_BYTES": str(64 * 1024 * 1024)}
                for role_name in ("tool-socket", "launch"):
                    r_mem = subprocess.run(
                        [sys.executable, "-I", "-B", ctrl_py, role_name, str(run_root_mem)],
                        text=True,
                        capture_output=True,
                        env=mem_env,
                        timeout=20,
                        check=False,
                    )
                    self.assertEqual(r_mem.returncode, 126)
                    r_lines = [ln for ln in r_mem.stdout.splitlines() if ln.strip()]
                    self.assertEqual(len(r_lines), 1, f"{role_name} expected 1 frame, got: {r_lines}")
                    r_frame = json.loads(r_lines[0])
                    self.assertEqual(r_frame["kind"], "error")
                    self.assertEqual(r_frame["code"], "REMOTE_NODE_MEMORY_EXHAUSTED")
            finally:
                os.environ.clear()
                os.environ.update(old_env)

    def test_19_decoupled_memory_reserve_and_anti_oom_ceiling(self) -> None:
        from core import controller as ctrl_mod
        from core.contract import load_registry

        mib = 1024 * 1024
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-resdecouple-") as tmp:
            tpath = Path(tmp)
            res_root = tpath / "resources"
            fake_sys = tpath / "fake-systemd"
            old_env = os.environ.copy()
            os.environ["OC_REMOTE_RESOURCE_ROOT"] = str(res_root)
            os.environ["OC_REMOTE_TEST_FAKE_SYSTEMD_DIR"] = str(fake_sys)
            # Simulate a 16 GiB node (cc5-us: 15,985 MiB RAM => node_budget = 15,217 MiB).
            os.environ["OC_REMOTE_NODE_MEMORY_BUDGET"] = str(15217 * mib)
            os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"] = str(14800 * mib)
            try:
                cfg = resources.config("antigravity")
                self.assertEqual(cfg["app"], 2048 * mib)
                self.assertEqual(cfg["appReserve"], 512 * mib)
                self.assertEqual(cfg["socket"], 128 * mib)
                self.assertEqual(cfg["socketReserve"], 64 * mib)
                self.assertEqual(cfg["tasks"], 6144)
                self.assertEqual(cfg["profileMaxLanes"], 20)

                # Preflight must account for reserve (576 MiB), not anti-OOM ceiling (2176 MiB).
                pre = resources.preflight("antigravity")
                self.assertTrue(pre["memoryOk"])
                self.assertEqual(pre["newBudgetBytes"], (512 + 64) * mib)

                # Admit 20 concurrent Antigravity lanes on the 16 GiB node budget via controller.lane_admission.
                prof_id = "2eba9f14-b00c-4335-b846-20bcc682c6dc"
                for idx in range(20):
                    lane_root = tpath / f"lane-{idx:02d}"
                    lane_root.mkdir(mode=0o700)
                    manifest = {
                        "driverId": "antigravity",
                        "engineId": "antigravity",
                        "operationId": f"op-{idx:02d}",
                        "runId": f"run-{idx:02d}",
                        "generation": f"gen-{idx:02d}",
                        "profileId": prof_id,
                        "authEpoch": "epoch-1",
                        "maxConcurrentLanes": 20,
                    }
                    row = ctrl_mod.lane_admission(lane_root, manifest)
                    self.assertFalse(row["capDrift"])
                    self.assertEqual(sum(row["scopes"].values()), (512 + 64) * mib)

                # All 20 lanes together commit 11,520 MiB; a 1,024 MiB probe still fits cleanly.
                probe_row = resources.admit(
                    "probe:oc-antigravity-probe-fit.scope",
                    "antigravity",
                    prof_id,
                    {"oc-antigravity-probe-fit.scope": cfg["probe"]},
                    kind="probe",
                )
                self.assertEqual(probe_row["kind"], "probe")

                # 21st independent lane is rejected by profileMaxLanes=20.
                lane_20 = tpath / "lane-20"
                lane_20.mkdir(mode=0o700)
                with self.assertRaises(resources.ProfileCapacityExhausted):
                    ctrl_mod.lane_admission(
                        lane_20,
                        {
                            "driverId": "antigravity",
                            "engineId": "antigravity",
                            "operationId": "op-20",
                            "runId": "run-20",
                            "generation": "gen-20",
                            "profileId": prof_id,
                            "authEpoch": "epoch-1",
                            "maxConcurrentLanes": 20,
                        },
                    )

                # Fake scope registration must still apply full anti-OOM ceiling MemoryMax (2048/128 MiB).
                scope_app = "oc-antigravity-ceiling-app.scope"
                resources.register_fake_scope(scope_app, cfg["slice"], cfg["app"], os.getpid(), tpath / "cg-app")
                self.assertEqual(resources.state(scope_app)["MemoryMax"], str(2048 * mib))

                # Real MemAvailable guard still blocks when physical free RAM drops below reserve + headroom.
                os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"] = str(1000 * mib)
                pre_low = resources.preflight("antigravity")
                self.assertFalse(pre_low["memoryOk"])
                self.assertEqual(pre_low["code"], "REMOTE_NODE_MEMORY_EXHAUSTED")

                # Registry contract must reject reserve > ceiling fail-closed.
                bad_reg = json.loads((SCRIPT_DIR / "drivers" / "registry.json").read_text(encoding="utf-8"))
                bad_reg["drivers"]["antigravity"]["appReserveMiB"] = 4096
                bad_reg_path = tpath / "bad-registry.json"
                bad_reg_path.write_text(json.dumps(bad_reg), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "REMOTE_REGISTRY_RESOURCE_INVALID"):
                    load_registry(str(bad_reg_path), allow_sandbox_override=True)
            finally:
                os.environ.clear()
                os.environ.update(old_env)


