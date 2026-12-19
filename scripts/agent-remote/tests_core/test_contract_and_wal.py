from __future__ import annotations

from .harness import *


class RemoteDriverContractAndWalMixin:
    def test_01_canonical_golden_vectors_and_raw_chain_parity(self) -> None:
        for vec in GOLDEN_VECTORS:
            self.assertEqual(remote_canonical_json(vec["value"]), vec["canonical"], vec["name"])
            self.assertEqual(remote_canonical_sha256(vec["value"]), vec["sha256"], vec["name"])

        samples = [
            {"channel": "native_stdout", "seq": 1, "rawBytes": b'{"type":"init"}\n'},
            {"channel": "fixed_mcp", "seq": 2, "rawBytes": b'{"id":1,"method":"tools/call"}'},
        ]
        digest = compute_raw_evidence_digest(samples)
        # Cross-verify live against `@openclaude/protocol` TypeScript implementation!
        repo_root = SCRIPT_DIR.parents[1]
        ts_out = subprocess.check_output(
            [
                str(repo_root / "node_modules/.bin/tsx"),
                "--input-type=module",
                "-e",
                "import { computeRawEvidenceDigest } from './packages/protocol/src/index.ts';"
                "console.log(computeRawEvidenceDigest(["
                "{ channel: 'native_stdout', seq: 1, rawBytes: '{\"type\":\"init\"}\\n' },"
                "{ channel: 'fixed_mcp', seq: 2, rawBytes: '{\"id\":1,\"method\":\"tools/call\"}' }"
                "]));",
            ],
            cwd=repo_root,
            text=True,
            timeout=45,
        ).strip()
        self.assertEqual(digest, ts_out)

        # Red controls: duplicate JSON keys, NaN, sequence gaps, unsafe integers.
        with self.assertRaisesRegex(ValueError, "REMOTE_STRICT_JSON_DUPLICATE_KEY"):
            strict_json(b'{"a":1,"a":2}')
        with self.assertRaisesRegex(ValueError, "REMOTE_STRICT_JSON_NONFINITE"):
            strict_json(b'{"a":NaN}')
        with self.assertRaisesRegex(ValueError, "REMOTE_CANONICAL_JSON_INVALID"):
            remote_canonical_json({"bad": 2**53})
        with self.assertRaisesRegex(ValueError, "REMOTE_RAW_EVIDENCE_SEQ_GAP"):
            compute_raw_evidence_digest([{"channel": "native_stdout", "seq": 2, "rawBytes": b"x"}])
        self.assertNotEqual(
            advance_raw_evidence_digest(GENESIS_RAW_EVIDENCE_DIGEST, "native_stdout", 1, b"abc"),
            advance_raw_evidence_digest(GENESIS_RAW_EVIDENCE_DIGEST, "native_stdin", 1, b"abc"),
        )

    def test_02_contract_fail_closed_boundaries(self) -> None:
        with self.assertRaisesRegex(ValueError, "REMOTE_DRIVER_NOT_REGISTERED"):
            load_driver("nonexistent_driver")

        with tempfile.TemporaryDirectory(prefix="oc-drvtest-spec-") as tmp:
            root = Path(tmp)
            # Red: shell in launchSpec argv[0] forbidden.
            with self.assertRaisesRegex(ValueError, "REMOTE_LAUNCH_SHELL_FORBIDDEN"):
                validate_launch_spec(
                    {
                        "argv": ["/bin/sh", "-c", "echo hi"],
                        "environment": {"HOME": "/tmp"},
                        "cwd": str(root / "cwd"),
                        "policySha256": "a" * 64,
                        "files": {},
                        "dirs": [],
                    },
                    root,
                )
            # Red: LD_PRELOAD forbidden.
            with self.assertRaisesRegex(ValueError, "REMOTE_LAUNCH_ENV_FORBIDDEN"):
                validate_launch_spec(
                    {
                        "argv": ["/usr/bin/python3", "-V"],
                        "environment": {"LD_PRELOAD": "/tmp/evil.so"},
                        "cwd": str(root / "cwd"),
                        "policySha256": "a" * 64,
                        "files": {},
                        "dirs": [],
                    },
                    root,
                )

        # Red: billing field in usage counters rejected.
        with self.assertRaisesRegex(ValueError, "REMOTE_DRIVER_FORBIDDEN_BILLING_FIELD"):
            validate_security_payload(
                {
                    "kind": "usage",
                    "sampleId": "s1",
                    "scopeId": "t1",
                    "semanticsId": "sem-1",
                    "rawCounters": {"inputTokens": 10, "usdCost": 1},
                },
                "native",
            )

        # Red: security event on fixed_mcp channel rejected.
        with self.assertRaisesRegex(ValueError, "REMOTE_DRIVER_NON_NATIVE_SECURITY_EVENT"):
            validate_decode_batch(
                {
                    "securityEvents": [{"kind": "textDelta", "channel": "answer", "delta": "hi"}],
                    "presentation": [],
                    "controlReplies": [],
                    "nextNativeState": {},
                },
                channel="fixed_mcp",
                raw_frame_bytes=b"{}\n",
                frame_seq=1,
            )

        # Red: resume attempting to trigger a user prompt rejected.
        with self.assertRaisesRegex(ValueError, "REMOTE_DRIVER_UNAUTHORIZED_TURN_TRIGGER"):
            validate_encode_batch(
                {
                    "lines": [json.dumps({"method": "turn/start", "params": {}})],
                    "nextNativeState": {},
                },
                {"kind": "resume", "commandId": "cmd-1"},
            )

    def test_03_driver_worker_stdio_and_forged_hash_override(self) -> None:
        worker = SCRIPT_DIR / "core" / "driver_worker.py"
        proc = subprocess.Popen(
            ["/usr/bin/python3", "-I", "-B", str(worker)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert proc.stdin is not None and proc.stdout is not None
        try:
            def rpc(req: Dict[str, Any]) -> Dict[str, Any]:
                proc.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
                proc.stdin.flush()
                return strict_json(proc.stdout.readline())

            cc_info = rpc({"id": 1, "method": "info", "params": {"driverId": "cc"}})
            codex_info = rpc({"id": 2, "method": "info", "params": {"driverId": "codex"}})
            self.assertTrue(cc_info["ok"])
            self.assertTrue(codex_info["ok"])
            self.assertEqual(cc_info["result"]["usagePolicy"]["mode"], "per_turn")
            self.assertEqual(codex_info["result"]["usagePolicy"]["mode"], "cumulative")

            raw_frame = (
                json.dumps(
                    {
                        "type": "assistant",
                        "session_id": "11111111-2222-4333-8444-555555555555",
                        "message": {
                            "model": "claude-sonnet-4-6",
                            "role": "assistant",
                            "content": [
                                {"type": "tool_use", "id": "toolu_abc", "name": "mcp__ocbridge__t0", "input": {"b": 2, "a": 1}}
                            ],
                        },
                    }
                )
                + "\n"
            ).encode("utf-8")
            dec = rpc(
                {
                    "id": 3,
                    "method": "decode",
                    "params": {
                        "driverId": "cc",
                        "channel": "native",
                        "frameSeq": 5,
                        "rawFrameB64": base64.b64encode(raw_frame).decode("ascii"),
                        "nativeState": {"expectedModel": "claude-sonnet-4-6"},
                        "envelope": {
                            "operationId": "op-1",
                            "generation": "1",
                            "profileId": "ebc80fa6-0348-49a3-b1c1-8a08017114d6",
                            "authEpoch": "epoch-1",
                            "authorityTurnId": "turn-auth-1",
                        },
                    },
                }
            )
            self.assertTrue(dec["ok"])
            ev = dec["result"]["securityEvents"][0]
            self.assertEqual(ev["rawFrameRef"]["sha256"], hashlib.sha256(raw_frame).hexdigest())
            self.assertEqual(ev["payload"]["argsHash"], remote_canonical_sha256({"a": 1, "b": 2}))

            # Red control: malformed JSON frame returns ok=false without killing worker.
            bad = rpc(
                {
                    "id": 4,
                    "method": "decode",
                    "params": {"driverId": "cc", "channel": "native", "frameSeq": 1, "rawFrame": "{bad_json\n"},
                }
            )
            self.assertFalse(bad["ok"])
            still_alive = rpc({"id": 5, "method": "usagePolicy", "params": {"driverId": "codex"}})
            self.assertTrue(still_alive["ok"])
        finally:
            proc.stdin.close()
            proc.stdout.close()
            if proc.stderr is not None:
                proc.stderr.close()
            proc.wait(timeout=5)

    def test_04_resources_independent_pool_cap5_drift_and_memory_preserve_old(self) -> None:
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-res-") as tmp:
            res_root = Path(tmp) / "resources"
            fake_sys = Path(tmp) / "fake-systemd"
            old_env = os.environ.copy()
            os.environ["OC_REMOTE_RESOURCE_ROOT"] = str(res_root)
            os.environ["OC_REMOTE_TEST_FAKE_SYSTEMD_DIR"] = str(fake_sys)
            os.environ["OC_REMOTE_NODE_MEMORY_BUDGET"] = str(8192 * 1024 * 1024)
            os.environ["OC_REMOTE_CC_MEMORY_MAX"] = str(4096 * 1024 * 1024)
            os.environ["OC_REMOTE_CODEX_MEMORY_MAX"] = str(4096 * 1024 * 1024)
            os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"] = str(8192 * 1024 * 1024)
            try:
                prof_a = "ebc80fa6-0348-49a3-b1c1-8a08017114d6"
                prof_b = "c240b4a0-4d0b-49e8-b5d4-77252377ad88"

                # Admit 5 `cc` lanes on prof_a.
                for idx in range(5):
                    row = resources.admit(
                        f"/tmp/cc-lane-{idx}",
                        "cc",
                        prof_a,
                        {f"oc-cc-app-{idx}.scope": 64 * 1024 * 1024},
                    )
                    self.assertFalse(row["capDrift"])

                # 6th `cc` lane on prof_a MUST be rejected with REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED.
                with self.assertRaises(resources.ProfileCapacityExhausted) as ctx_cap:
                    resources.admit(
                        "/tmp/cc-lane-5",
                        "cc",
                        prof_a,
                        {"oc-cc-app-5.scope": 64 * 1024 * 1024},
                    )
                self.assertEqual(str(ctx_cap.exception), "REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED")

                # Independent engine (`codex` on prof_a) AND independent profile (`cc` on prof_b) MUST still succeed!
                codex_row = resources.admit(
                    "/tmp/codex-lane-0",
                    "codex",
                    prof_a,
                    {"oc-codex-app-0.scope": 64 * 1024 * 1024},
                    master_max_lanes=3,
                )
                self.assertTrue(codex_row["capDrift"])
                cc_other_prof = resources.admit(
                    "/tmp/cc-other-0",
                    "cc",
                    prof_b,
                    {"oc-cc-other-0.scope": 64 * 1024 * 1024},
                )
                self.assertEqual(cc_other_prof["profile"], prof_b)

                # Register active scope for codex-lane-0 so we verify active scopes CANNOT be prematurely released!
                cg_dir = Path(tmp) / "cg-codex-0"
                resources.register_fake_scope("oc-codex-app-0.scope", "oc-codex.slice", 64 * 1024 * 1024, os.getpid(), cg_dir)
                with self.assertRaises(RuntimeError):
                    resources.release("/tmp/codex-lane-0")

                # Memory exhaustion: drop MemAvailable to 64 MiB -> new lane rejected, existing codex-lane-0 stays active!
                os.environ["OC_REMOTE_TEST_MEM_AVAILABLE_BYTES"] = str(64 * 1024 * 1024)
                with self.assertRaises(resources.MemoryExhausted) as ctx_mem:
                    resources.admit(
                        "/tmp/codex-lane-1",
                        "codex",
                        prof_a,
                        {"oc-codex-app-1.scope": 64 * 1024 * 1024},
                    )
                self.assertEqual(str(ctx_mem.exception), "REMOTE_NODE_MEMORY_EXHAUSTED")
                self.assertEqual(resources.state("oc-codex-app-0.scope")["ActiveState"], "active")
            finally:
                os.environ.clear()
                os.environ.update(old_env)

    def test_04b_resources_settings_ignores_untraversable_dir_but_fails_closed_on_unreadable_file(self) -> None:
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-perm-") as tmp:
            locked_dir = Path(tmp) / "etc-openclaude"
            locked_dir.mkdir(mode=0o700)
            target = locked_dir / "remote-engine-resources.json"

            # 1) Untraversable parent directory (e.g. 0700 root:root /etc/openclaude on shared hosts)
            # raises PermissionError on lstat() -> must treat as no override (`{}`).
            class _LockedPath:
                def lstat(self) -> Any:
                    raise PermissionError(13, "Permission denied", str(target))

                def read_text(self) -> str:
                    raise AssertionError("read_text must not be called when lstat fails")

            with unittest.mock.patch.object(resources, "SETTINGS_PATH", _LockedPath()):
                self.assertEqual(resources.settings(), {})

            # Also verify real kernel EACCES when running unprivileged.
            if os.geteuid() != 0:
                locked_dir.chmod(0o000)
                try:
                    with unittest.mock.patch.object(resources, "SETTINGS_PATH", target):
                        self.assertEqual(resources.settings(), {})
                finally:
                    locked_dir.chmod(0o700)

            # 2) Visible root-owned regular file that cannot be read must still fail closed.
            class _UnreadableFilePath:
                def lstat(self) -> Any:
                    return os.stat_result((stat.S_IFREG | 0o600, 1, 1, 1, 0, 0, 2, 0, 0, 0))

                def read_text(self) -> str:
                    raise PermissionError(13, "Permission denied", str(target))

            with unittest.mock.patch.object(resources, "SETTINGS_PATH", _UnreadableFilePath()):
                with self.assertRaises(PermissionError):
                    resources.settings()

    def test_observation_published_whole_and_first_writer_wins(self) -> None:
        from core import controller, mcp_client

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "obs.json"
            opened = threading.Event()
            release = threading.Event()
            fdopen = os.fdopen

            def hold_first_write(fd, *args, **kwargs):
                opened.set()
                if not release.wait(3):
                    raise TimeoutError("observer did not inspect file")
                return fdopen(fd, *args, **kwargs)

            doc = {"callId": "first", "argsHash": "f" * 64}
            with unittest.mock.patch.object(os, "fdopen", side_effect=hold_first_write):
                writer = threading.Thread(target=controller.publish_observation, args=(path, doc))
                writer.start()
                try:
                    self.assertTrue(opened.wait(2))
                    if path.exists():
                        # Exercise the exact private-file check used by the socket.
                        mcp_client.read_private(path.parent, path.name, 65536)
                        self.fail("uncommitted observation visible")
                finally:
                    release.set()
                    writer.join(3)
            controller.publish_observation(path, {"callId": "replacement"})
            self.assertEqual(strict_json(mcp_client.read_private(path.parent, path.name, 65536)), doc)
            self.assertEqual(list(path.parent.iterdir()), [path])

    def test_socket_evidence_excludes_arbitrary_messages(self) -> None:
        from core.mcp_socket import failure_evidence

        try:
            raise PermissionError(13, "secret token in args", "/private/credentials")
        except PermissionError as exc:
            evidence = failure_evidence("REMOTE_SOCKET_REJECTED", "persist_result", exc, None)
        self.assertEqual(evidence["errno"], 13)
        self.assertEqual(evidence["exception"], "PermissionError")
        self.assertTrue(evidence["frames"])
        self.assertNotIn("secret", str(evidence))
        self.assertNotIn("credentials", str(evidence))

    def test_05_mcp_socket_wal_disconnect_replay_and_unknown_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="oc-drvtest-sock-") as tmp:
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
                "operationId": "op-wal-1",
                "runId": "run-wal-1",
                "generation": "1",
                "profileId": "c240b4a0-4d0b-49e8-b5d4-77252377ad88",
                "authEpoch": "epoch-wal-1",
                "nativeSessionId": "thr_wal_1",
                "catalogSha256": hashlib.sha256(tools_bytes).hexdigest(),
                "requireNodeObservation": True,
            }
            (root / "client.json").write_text(json.dumps(cfg), encoding="utf-8")
            (root / "client.json").chmod(0o400)
            (root / "observations").mkdir(mode=0o700)
            (root / "tool-attempts").mkdir(mode=0o700)

            r_in, w_in = os.pipe()
            r_out, w_out = os.pipe()
            src = os.fdopen(r_in, "rb", buffering=0)
            snk = os.fdopen(w_out, "wb", buffering=0)
            master_out = os.fdopen(r_out, "rb", buffering=0)
            master_in = os.fdopen(w_in, "wb", buffering=0)

            dispatched_requests: List[Dict[str, Any]] = []

            bridge_rc: List[int] = []

            def bridge_thread() -> None:
                bridge_rc.append(run_socket_bridge(root, src, snk))

            t = threading.Thread(target=bridge_thread, daemon=True)
            t.start()
            try:
                ready = strict_json(master_out.readline())
                self.assertEqual(ready["kind"], "socket-ready")
                mcp_script = SCRIPT_DIR / "core" / "mcp_client.py"

                # Green roundtrip + persist `.result.json`: write matching observation first.
                args_hash = remote_canonical_sha256({"token": "hello"})
                call_id = "call_obs_ok"
                obs_path = root / "observations" / (hashlib.sha256(call_id.encode()).hexdigest() + ".json")
                obs_path.write_text(
                    json.dumps(
                        {
                            "operationId": "op-wal-1",
                            "runId": "run-wal-1",
                            "generation": "1",
                            "nativeSessionId": "thr_wal_1",
                            "nativeTurnId": "turn_1",
                            "callId": call_id,
                            "name": "t0",
                            "argsHash": args_hash,
                        }
                    ),
                    encoding="utf-8",
                )
                obs_path.chmod(0o600)

                def responder() -> None:
                    frame = strict_json(master_out.readline())
                    dispatched_requests.append(frame)
                    req_body = strict_json(base64.b64decode(frame["body"]))
                    wire_reply = {
                        **{k: req_body[k] for k in req_body if k != "arguments"},
                        "ok": True,
                        "result": {"content": [{"type": "text", "text": "sentinel-ok"}], "isError": False},
                    }
                    resp_frame = {
                        "version": 4,
                        "driverId": "codex",
                        "engineId": "codex",
                        "kind": "tool-response",
                        "seq": frame["seq"],
                        "status": 200,
                        "body": base64.b64encode(json.dumps(wire_reply).encode("utf-8")).decode("ascii"),
                    }
                    master_in.write((json.dumps(resp_frame) + "\n").encode("utf-8"))
                    master_in.flush()

                rt = threading.Thread(target=responder, daemon=True)
                rt.start()

                good_req = {
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "t0",
                        "arguments": {"token": "hello"},
                        "_meta": {
                            "callId": call_id,
                            "threadId": "thr_wal_1",
                            "x-codex-turn-metadata": {"turn_id": "turn_1"},
                        },
                    },
                }
                r_good = subprocess.run(
                    ["/usr/bin/python3", "-I", "-B", str(mcp_script), str(root)],
                    input=(json.dumps(good_req) + "\n").encode("utf-8"),
                    capture_output=True,
                    timeout=5,
                )
                rt.join(timeout=3)
                self.assertEqual(r_good.returncode, 0)
                self.assertIn("sentinel-ok", r_good.stdout.decode("utf-8"))
                self.assertEqual(len(dispatched_requests), 1)

                # Replay with `.result.json` already on disk: returns saved result with ZERO new SSH dispatch!
                replay_req = {**good_req, "id": 2}
                r_replay = subprocess.run(
                    ["/usr/bin/python3", "-I", "-B", str(mcp_script), str(root)],
                    input=(json.dumps(replay_req) + "\n").encode("utf-8"),
                    capture_output=True,
                    timeout=5,
                )
                self.assertEqual(r_replay.returncode, 0)
                self.assertIn("sentinel-ok", r_replay.stdout.decode("utf-8"))
                self.assertEqual(len(dispatched_requests), 1)

                # Unknown `.attempt.json` WITHOUT `.result.json`: MUST fail closed with ZERO new SSH dispatch!
                unk_call = "call_unknown_1"
                unk_key = hashlib.sha256(unk_call.encode()).hexdigest()
                unk_obs = root / "observations" / (unk_key + ".json")
                unk_obs.write_text(
                    json.dumps(
                        {
                            "operationId": "op-wal-1",
                            "runId": "run-wal-1",
                            "generation": "1",
                            "nativeSessionId": "thr_wal_1",
                            "nativeTurnId": "turn_1",
                            "callId": unk_call,
                            "name": "t0",
                            "argsHash": args_hash,
                        }
                    ),
                    encoding="utf-8",
                )
                unk_obs.chmod(0o600)
                unk_attempt = root / "tool-attempts" / (unk_key + ".attempt.json")
                unk_attempt.write_text("{}", encoding="utf-8")
                unk_attempt.chmod(0o600)

                unk_req = {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "t0",
                        "arguments": {"token": "hello"},
                        "_meta": {
                            "callId": unk_call,
                            "threadId": "thr_wal_1",
                            "x-codex-turn-metadata": {"turn_id": "turn_1"},
                        },
                    },
                }
                r_unk = subprocess.run(
                    ["/usr/bin/python3", "-I", "-B", str(mcp_script), str(root)],
                    input=(json.dumps(unk_req) + "\n").encode("utf-8"),
                    capture_output=True,
                    timeout=5,
                )
                self.assertNotEqual(r_unk.returncode, 0)
                self.assertEqual(len(dispatched_requests), 1)
                t.join(timeout=3)
                self.assertEqual(bridge_rc, [1])
                failure = root / "SOCKET-ERROR.json"
                self.assertEqual(stat.S_IMODE(failure.stat().st_mode), 0o600)
                record = strict_json(failure.read_bytes())
                self.assertEqual(record["cause"], "REMOTE_SOCKET_ATTEMPT_EXISTS")
                self.assertEqual(record["stage"], "admit_attempt")
                self.assertEqual(record["callSha256"], unk_key)
                self.assertEqual(record["operationId"], cfg["operationId"])
                self.assertTrue(record["frames"])
                self.assertNotIn("hello", str(record))
            finally:
                master_in.close()
                t.join(timeout=3)
                src.close()
                snk.close()
                master_out.close()

            # Second socket bridge: calling MCP tool WITHOUT native observation on disk must fail-close bridge!
            (root / "MCP-SOCKET.json").unlink(missing_ok=True)
            r2_in, w2_in = os.pipe()
            r2_out, w2_out = os.pipe()
            src2 = os.fdopen(r2_in, "rb", buffering=0)
            snk2 = os.fdopen(w2_out, "wb", buffering=0)
            master2_out = os.fdopen(r2_out, "rb", buffering=0)
            master2_in = os.fdopen(w2_in, "wb", buffering=0)
            bridge2_rc: List[int] = []
            t2 = threading.Thread(target=lambda: bridge2_rc.append(run_socket_bridge(root, src2, snk2)), daemon=True)
            t2.start()
            try:
                ready2 = strict_json(master2_out.readline())
                self.assertEqual(ready2["kind"], "socket-ready")
                unobserved_req = {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "t0",
                        "arguments": {"token": "unobserved"},
                        "_meta": {
                            "callId": "call_unobs",
                            "threadId": "thr_wal_1",
                            "x-codex-turn-metadata": {"turn_id": "turn_1"},
                        },
                    },
                }
                r_unobs = subprocess.run(
                    ["/usr/bin/python3", "-I", "-B", str(mcp_script), str(root)],
                    input=(json.dumps(unobserved_req) + "\n").encode("utf-8"),
                    capture_output=True,
                    timeout=5,
                )
                self.assertNotEqual(r_unobs.returncode, 0)
                self.assertIn(b"error", r_unobs.stdout)
                t2.join(timeout=3)
                self.assertEqual(bridge2_rc, [1])
                self.assertEqual(strict_json(failure.read_bytes()), record)
            finally:
                master2_in.close()
                t2.join(timeout=3)
                src2.close()
                snk2.close()
                master2_out.close()

            # Recreate the old zero-length exposure through real MCP stdio +
            # AF_UNIX. It must remain fail-closed, with its actual exception
            # on disk and a specific, safe code on the wire.
            (root / "MCP-SOCKET.json").unlink(missing_ok=True)
            failure.unlink()
            key = hashlib.sha256(b"call_unobs").hexdigest()
            (root / "observations" / (key + ".json")).touch(mode=0o600)
            r, w = os.pipe()
            with os.fdopen(r, "rb", buffering=0) as src3, os.fdopen(w, "wb", buffering=0):
                ready3 = threading.Event()

                class Capture(io.BytesIO):
                    def flush(self):
                        ready3.set()

                frames = Capture()
                t3 = threading.Thread(target=run_socket_bridge, args=(root, src3, frames), daemon=True)
                t3.start()
                self.assertTrue(ready3.wait(3))
                rejected = subprocess.run(
                    ["/usr/bin/python3", "-I", "-B", str(mcp_script), str(root)],
                    input=(json.dumps(unobserved_req) + "\n").encode(), capture_output=True, timeout=5,
                )
                self.assertNotEqual(rejected.returncode, 0)
                t3.join(3)
                self.assertFalse(t3.is_alive())
                received = [strict_json(line) for line in frames.getvalue().splitlines()]
                self.assertEqual([row["kind"] for row in received], ["socket-ready", "socket-error"])
                self.assertEqual(received[-1]["code"], "REMOTE_SOCKET_MCP_FILE_MODE_INVALID")
                record = strict_json(failure.read_bytes())
                self.assertEqual(record["stage"], "read_observation")
                self.assertEqual(record["cause"], "REMOTE_MCP_FILE_MODE_INVALID")
                self.assertEqual(record["exception"], "ValueError")
                self.assertFalse((root / "tool-attempts" / (key + ".attempt.json")).exists())

    def test_06_ssh_guard_drain_role_enforcement(self) -> None:
        # Test guard command structure & drain role restriction against small root-owned files (`<= 262144` bytes).
        candidate = Path("/etc/os-release").resolve()
        alt = Path("/etc/passwd").resolve()
        if candidate.stat().st_uid == 0 and alt.stat().st_uid == 0:
            c_sha = file_sha256(candidate)
            alt_sha = file_sha256(alt)
            cfg = {
                "rootPrefix": "/home/box/oc-remotedrv-",
                "controllers": [
                    {"path": str(candidate), "sha256": c_sha},
                    {"path": str(alt), "sha256": alt_sha},
                ],
            }
            valid_launch = " ".join(
                guard.quote(x)
                for x in ["/usr/bin/python3", "-I", "-B", str(candidate), "launch", "/home/box/oc-remotedrv-1234567890abcdef"]
            )
            self.assertEqual(guard.verified_argv(valid_launch, cfg)[4], "launch")

            # Old pinned controller (`controllers[1]`) allowed for `stop`, FORBIDDEN for `launch`!
            old_stop = " ".join(
                guard.quote(x)
                for x in ["/usr/bin/python3", "-I", "-B", str(alt), "stop", "/home/box/oc-remotedrv-1234567890abcdef"]
            )
            self.assertEqual(guard.verified_argv(old_stop, cfg)[4], "stop")

            old_launch = " ".join(
                guard.quote(x)
                for x in ["/usr/bin/python3", "-I", "-B", str(alt), "launch", "/home/box/oc-remotedrv-1234567890abcdef"]
            )
            with self.assertRaisesRegex(ValueError, "REMOTE_SSH_COMMAND_REJECTED"):
                guard.verified_argv(old_launch, cfg)

            # Warm app recycle roles (`recycle-app`, `reprovision-app`) allowed on `controllers[0]`, FORBIDDEN on `controllers[1]`!
            for warm_role in ("recycle-app", "reprovision-app"):
                cur_cmd = " ".join(
                    guard.quote(x)
                    for x in ["/usr/bin/python3", "-I", "-B", str(candidate), warm_role, "/home/box/oc-remotedrv-1234567890abcdef"]
                )
                self.assertEqual(guard.verified_argv(cur_cmd, cfg)[4], warm_role)

                old_cmd = " ".join(
                    guard.quote(x)
                    for x in ["/usr/bin/python3", "-I", "-B", str(alt), warm_role, "/home/box/oc-remotedrv-1234567890abcdef"]
                )
                with self.assertRaisesRegex(ValueError, "REMOTE_SSH_COMMAND_REJECTED"):
                    guard.verified_argv(old_cmd, cfg)

