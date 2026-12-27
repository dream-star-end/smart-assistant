"""Mock the host at the pipe boundary. No subscription calls in CI."""
import base64
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SOURCE = (Path(__file__).resolve().parents[2] / "packages/commercial/agent-sandbox"
          / "platform-runtime/bin/oc-sound.py")
SPEC = importlib.util.spec_from_file_location("sound_client", SOURCE)
client = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(client)

JOB = {"op": "sfx", "description": "rain ' $() /", "seconds": 2}
SESSION = "agent:main:webchat:dm:local"


class StudioTest(unittest.TestCase):
    def test_sound_channels(self):
        spec = importlib.util.spec_from_file_location("studio_client", SOURCE.with_name("oc-studio.py"))
        studio = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(studio)
        parser = studio.build_parser()
        with patch.object(studio, "_run_node_shortcut") as run, patch.object(studio, "emit"), \
                patch.object(studio, "_format_shortcut_summary"):
            for cmd, kind, value in [
                ("ambient rain", "gen_sfx", {"mode": "ambient", "sound": "rain"}),
                ("sfx tap", "gen_sfx", {"mode": "sfx", "prompt": "tap"}),
                ("tts hello --voice female", "gen_tts", {"soundVoice": "female", "text": "hello"}),
                ("music cinematic", "gen_music", {"instrumental": True, "prompt": "cinematic"}),
            ]:
                ns = parser.parse_args(cmd.split() + ["--channel", "sound", "--seconds", "7"])
                ns.func(ns)
                self.assertEqual(run.call_args.kwargs["node_kind"], kind)
                self.assertEqual(run.call_args.kwargs["node_config"], {**value, "channel": "sound", "seconds": 7})
            for cmd in ("tts hello --voice private", "tts hello --speed 2", "music jazz --vocal",
                        "sfx rain --seconds 16", "ambient rain --seconds 0", "music calm --seconds 61"):
                ns = parser.parse_args(cmd.split() + ["--channel", "sound"])
                with self.assertRaises(studio.StudioFailure):
                    ns.func(ns)
            self.assertEqual(run.call_count, 4)


class ClientTest(unittest.TestCase):
    def test_scope(self):
        identity = {"flavor": "selfhost", "deployEnv": "dogfood"}
        client.check_owner(identity, "3", SESSION)
        for m, uid, session in [
            (identity, "4", SESSION), (identity, "3", "agent:main:wechat:dm:x"),
            (identity, "3", SESSION + ":worker"), (identity, "3", ""), ({**identity, "deployEnv": "prod"}, "3", SESSION),
            ({**identity, "flavor": "commercial"}, "3", SESSION),
        ]:
            with self.assertRaisesRegex(client.SoundError, "OWNER_ONLY"):
                client.check_owner(m, uid, session)

    @patch.object(subprocess, "run")
    def test_argv_never_includes_cue(self, invoke):
        invoke.return_value = subprocess.CompletedProcess([], 0, b'{"ok":true}')
        client.host_call(JOB)
        args, kwargs = invoke.call_args
        self.assertEqual(args[0], [client.HOST, client.COMMAND])
        self.assertEqual(kwargs["cwd"], SOURCE.resolve().parent.parent)
        self.assertNotIn(JOB["description"], client.COMMAND)
        self.assertEqual(json.loads(kwargs["input"]), JOB)
        self.assertFalse(kwargs.get("shell"))
        invoke.return_value = subprocess.CompletedProcess([], 1, b'{"ok":false,"code":"private"}')
        with self.assertRaisesRegex(client.SoundError, "^HOST_FAILED$"):
            client.host_call(JOB)

    @patch.object(client, "inspect_wav", return_value={"seconds": 2})
    def test_reuse_and_session_isolation(self, _inspect):
        calls = []

        def invoke(job):
            calls.append(job)
            return {"audio": base64.b64encode(b"fixture"), "sidecar": base64.b64encode(b"private")}

        with tempfile.TemporaryDirectory() as root:
            folder = Path(root)
            new = client.generate(JOB, SESSION, 1, folder, invoke)
            again = client.generate(JOB, SESSION, 1, folder, invoke)
            self.assertTrue(again["reused"])
            self.assertEqual(new["path"], again["path"])
            self.assertEqual(len(calls), 1)
            self.assertNotEqual(client.generate(JOB, SESSION + "2", 1, folder, invoke)["path"], new["path"])
            self.assertNotEqual(client.generate(JOB, SESSION, 2, folder, invoke)["path"], new["path"])
            self.assertEqual(len(list((folder / "generated").glob("*"))), 3)
            self.assertEqual(len(list((folder / "sound").glob("*/sound.dat"))), 3)
            Path(new["path"]).write_bytes(b"changed")
            with self.assertRaisesRegex(client.SoundError, "CHECK_PREVIOUS_REQUEST"):
                client.generate(JOB, SESSION, 1, folder, invoke)
            self.assertEqual(len(calls), 3)

    def test_preflight_releases_key_but_uncertain_delivery_does_not(self):
        def fail_pre(_job):
            raise client.SoundError("SOUND_DISABLED")

        def lost(_job):
            raise client.SoundError("CLIENT_TIMEOUT")

        with tempfile.TemporaryDirectory() as root:
            for invoke, reason in [(fail_pre, "SOUND_DISABLED"), (lost, "CLIENT_TIMEOUT"),
                                   (self.fail, "CHECK_PREVIOUS_REQUEST")]:
                with self.assertRaisesRegex(client.SoundError, reason):
                    client.generate(JOB, SESSION, 1, Path(root), invoke)

    @patch.object(client, "inspect_wav", return_value={"seconds": 2})
    @patch.object(subprocess, "run")
    def test_flock_wait_and_busy_cleans_up_for_retry(self, invoke, _inspect):
        self.assertIn("/usr/bin/flock -w 15 -E 75", client.COMMAND)
        self.assertNotIn("flock -n", client.COMMAND)
        invoke.return_value = subprocess.CompletedProcess([], 75, b"")
        with self.assertRaisesRegex(client.SoundError, "^BUSY$"):
            client.host_call(JOB)

        attempts = []

        def flaky(job):
            attempts.append(job)
            if len(attempts) == 1:
                raise client.SoundError("BUSY")
            return {"audio": base64.b64encode(b"fixture"), "sidecar": base64.b64encode(b"private")}

        with tempfile.TemporaryDirectory() as root:
            folder = Path(root)
            with self.assertRaisesRegex(client.SoundError, "^BUSY$"):
                client.generate(JOB, SESSION, 1, folder, flaky)
            self.assertFalse(list((folder / "sound").iterdir()))
            ok = client.generate(JOB, SESSION, 1, folder, flaky)
            self.assertFalse(ok["reused"])
            self.assertEqual(len(attempts), 2)

    def test_invalid_audio_never_published(self):
        with tempfile.TemporaryDirectory() as root:
            def bad(_job):
                return {"audio": "bm90IGF1ZGlv", "sidecar": "YWJj"}

            with self.assertRaises((client.wave.Error, EOFError, client.SoundError)):
                client.generate(JOB, SESSION, 1, Path(root), bad)
            self.assertFalse(list((Path(root) / "generated").iterdir()))


if __name__ == "__main__":
    unittest.main()
