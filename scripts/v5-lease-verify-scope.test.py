"""Exercise runtime follow-up decisions with real Git objects and a private ledger."""
from pathlib import Path
import hashlib
import json
import runpy
import sqlite3
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent
scope = runpy.run_path(str(ROOT / "lib/v5_lease_verify_scope.py"))
WEB = "packages/web-react/src/App.tsx"
MASTER = "packages/commercial/src/http/app.ts"
TURN = "packages/gateway/src/session/turnTerminal.ts"
BOOT = "packages/commercial/agent-sandbox/entrypoint.ts"


class TestScope(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        self.git("init", "-q")
        self.base = self.commit("base.txt")

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo),
            "-c", "user.email=test@example.invalid", "-c", "user.name=test", *args], text=True).strip()

    def commit(self, *names):
        for name in names:
            file = self.repo / name
            file.parent.mkdir(exist_ok=True, parents=True)
            with file.open("a") as f:
                f.write("change\n")
        self.git("add", ".")
        self.git("commit", "-qm", "source")
        return self.git("rev-parse", "HEAD")

    def test_narrow_scope_requires_all_paths_and_original_head(self):
        for paths, expected in [
            (["apps/desktop/src/main.mjs", "packages/commercial/src/configRegistry/desktopReleaseSettings.ts",
              MASTER, WEB], "master"),
            (["packages/commercial/src/middleware/codexRelayTiming.ts",
              "packages/commercial/src/middleware/codexUsageObservation.ts", MASTER], "master"),
            (["apps/desktop/src/main.mjs", BOOT], "full"),
            (["apps/desktop/src/main.mjs", "packages/gateway/src/sessionManager.ts"], "full"),
            (["packages/commercial/src/middleware/other.ts"], "full"),
            (["packages/commercial/src/configRegistry/other.ts"], "full"),
            # A turn-only change also needs runtime verification.
            ([WEB], "master"), ([MASTER], "master"), ([TURN], "full"),
            ([TURN, "packages/gateway/src/__tests__/terminal.test.ts"], "full"),
            (["docs/ops/guide.md"], "master"),
            (["README.md"], "master"),
            (["skills/demo/SKILL.md"], "master"),
            (["scripts/host/oc-host-cmd-gate.sh"], "master"),
            (["deploy/v5/config.json"], "master"),
            (["packages/web-react/index.html", "docs/notes.md"], "master"),
            (["packages/commercial/scripts/generated-cold-tier.ts"], "master"),
            ([WEB, MASTER, "packages/client-core/src/chat/pure.ts",
              "packages/commercial/src/bootstrap/proxy/controlAndDesktopListeners.ts",
              "packages/commercial/src/db/sessions/releaseVerifyLoad.ts"], "master"),
            ([WEB, "packages/commercial/src/bootstrap/proxy/other.ts"], "full"),
            ([WEB, "packages/commercial/src/db/sessions/releaseVerifyLoad.ts", BOOT], "full"),
            (["packages/gateway/src/session/recallTrace.ts"], "full"),
            ([WEB, BOOT], "full"), ([TURN, WEB], "full"),
            (["packages/gateway/src/sessionSubmit.ts"], "full"),
            (["packages/commercial/src/agent-sandbox/v3ImageHandoff.ts"], "full"),
        ]:
            want = self.commit(*paths)
            self.assertEqual(scope["classify"](self.repo, want, want, want), expected, paths)
        # Executable regular scripts (100755) are allowed; symlinks (120000) are still rejected.
        script = self.repo / "scripts/run-check.sh"
        script.parent.mkdir(exist_ok=True, parents=True)
        script.write_text("#!/bin/sh\necho ok\n")
        script.chmod(0o755)
        self.git("add", ".")
        self.git("commit", "-qm", "exec-script")
        exec_sha = self.git("rev-parse", "HEAD")
        self.assertEqual(scope["classify"](self.repo, exec_sha, exec_sha, exec_sha), "master")

        self.git("checkout", "-q", "--detach", self.base)
        locked = self.commit(WEB, BOOT)
        self.git("checkout", "-q", "--detach", self.base)
        want = self.commit(WEB)
        self.assertEqual(scope["classify"](self.repo, want, want, locked), "full")
        (self.repo / MASTER).parent.mkdir(exist_ok=True, parents=True)
        (self.repo / MASTER).symlink_to("x")
        with self.assertRaises(ValueError):
            want = self.commit()
            scope["classify"](self.repo, want, want, want)

    def deliver(self, want, live, pending=True):
        path = self.repo / "lease.db"
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        script = (ROOT / "v5-lease-lib.sh").read_text()
        db.executescript(script[script.index("CREATE TABLE IF NOT EXISTS lease ("):].split("\nSQL\n")[0])
        db.executescript((ROOT / "lib/v5-lease-notices.sql").read_text().replace(".bail on", ""))
        metadata = json.dumps({"prAutoMerge": {"enabled": True, "mergeMethod": "squash", "lockedHeadSha": want}})
        db.execute("""INSERT INTO lease(id,owner,owner_uid,resource,mode,status,created_at,updated_at,want_sha,result_json)
                      VALUES ('r','self','3','deploy:selfhost','ride','satisfied','x','x',?,?)""", (want, metadata))
        db.execute("""INSERT INTO pr_lease(id,owner,owner_uid,resource,mode,status,created_at,updated_at,want_pr,promoted_sha,result_json)
                      VALUES ('r','self','3','deploy:selfhost','ride','promoted','x','x',1,?,?)""", (want, metadata))
        db.executescript("""INSERT INTO release_subscription_v1 VALUES('r','3','agent:main:webchat:dm:s','p','verify');
            INSERT INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,created_at,deadline)
             VALUES('lease:r:satisfied','lsc-first','r','satisfied','session','agent:main:webchat:dm:s','verify',
                    'pending','x',datetime('now','+5 minutes'));""")
        # Scope now controls follow-up at ACK time, without pre-delivery receipts.
        # Both callers enter delivery before either ACK is committed.
        acks = subprocess.check_output(["bash", "-c", r"""
            source "$1/v5-lease-worker.sh"
            LEASE_DB="$2/lease.db"; LEASE_REPO_ROOT="$2"; LEASE_NOTIFY_DEADLINE_SECONDS=86400
            fixture_live="$3"; response="$4"
            lease_live_committed_sha() { echo "$fixture_live"; }
            send() { deliver_session lease:r:satisfied lsc-first agent:main:webchat:dm:s verify 0; }
            lease_callback_post() {
              if [[ -z "${second:-}" ]]; then second=1 send >/dev/null; fi
              echo ack >&3
              printf '%s\n200' "$response"
            }
            send 3>&1 >/dev/null
        """, "_", ROOT, self.repo, live, json.dumps({"kind": "injected", "runtimePending": pending})], text=True)
        self.assertEqual(acks.splitlines(), ["ack", "ack"])
        self.assertEqual(db.execute("SELECT status,attempts FROM outbox WHERE id='lease:r:satisfied'").fetchone(),
                         ("delivered", 1))
        return db

    def test_runtime_followup_survives_duplicate_ack(self):
        want = self.commit(TURN)
        db = self.deliver(want, want)
        key = "lease:r:runtime-verify"
        transport = "lsc-" + hashlib.sha256(key.encode()).hexdigest()[:24]
        self.assertEqual(db.execute("""SELECT id,kind,target,status,attempts,transport_id,
            unixepoch(deadline)-unixepoch(created_at) BETWEEN 86400 AND 86401
            FROM outbox WHERE status='pending'""").fetchall(),
            [(key, "satisfied", "agent:main:webchat:dm:s", "pending", 0, transport, 1)])
        body, = db.execute("SELECT body FROM outbox WHERE status='pending'").fetchone()
        for word in (want, "/healthz", "turnRuntime", "待容器换新后验"):
            self.assertIn(word, body)

    def test_ready_needs_no_followup(self):
        want = self.commit(BOOT)
        db = self.deliver(want, want, pending=False)
        self.assertEqual(db.execute("SELECT count(*) FROM outbox").fetchone(), (1,))

    def test_master_needs_no_followup_even_after_a_later_release(self):
        want = self.commit(WEB, MASTER)
        self.assertEqual(scope["classify"](self.repo, self.commit(BOOT), want, want), "master")
        db = self.deliver(want, self.commit(WEB))
        self.assertEqual(db.execute("SELECT count(*) FROM outbox").fetchone(), (1,))

    def test_rollback_loses_master_exemption(self):
        db = self.deliver(self.commit(WEB), self.base)
        self.assertEqual(db.execute("SELECT id FROM outbox WHERE status='pending'").fetchall(),
                         [("lease:r:runtime-verify",)])


if __name__ == "__main__":
    unittest.main()
