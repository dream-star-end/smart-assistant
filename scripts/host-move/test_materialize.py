"""Real rsync and Docker CLI with a synthetic Engine peer in a network/mount namespace."""
import http.server
import json
import os
from pathlib import Path
import re
import socket
import socketserver
import subprocess as sp
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
if HERE == Path("/code"):
    sys.path.insert(0, "/code")

from inspect_source import ROLES
from materialize import offer, validate
from restore_lab import ENV
from snapshot import Refused, canonical, check, digest
from volume_engine import ROOT, SOCKET, location
from volume_proof import volume_digest
import volume_transfer as transfer


class Peer(http.server.BaseHTTPRequestHandler):
    """Minimal fixture. No HTTP listener on the host or access to its Docker socket."""
    def log_message(self, *args):
        pass

    def respond(self, code, body):
        self.send_response(code)
        self.send_header("API-Version", "1.45")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_HEAD(self):
        self.respond(200 if self.path == "/_ping" else 404, b"OK")

    def do_GET(self):
        path = re.sub(r"^/v1\.[0-9]+", "", self.path).split("?")[0]
        data = self.server.items
        if path == "/info":
            value = {"ID": "synthetic", "Containers": self.server.containers,
                     "Swarm":{"LocalNodeState":"inactive"}, "DockerRootDir":str(ROOT.parent),
                     "Plugins":{"Volume":["local"]}, "ServerVersion":"fixture", "SecurityOptions":[]}
        elif path == "/volumes":
            value = {"Volumes":list(data.values()),"Warnings":None}
        elif path.startswith("/volumes/") and path.split("/")[-1] in data:
            value = data[path.split("/")[-1]]
        elif path == "/containers/json":
            value = []
        else:
            self.respond(404, b"{}")
            return
        self.respond(200, canonical(value))

    def do_POST(self):
        if self.path != "/v1.45/volumes/create":
            self.respond(403, b"{}")
            return
        row = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        name = row["Name"]
        self.server.calls.append(name)
        if name not in self.server.items:
            root = ROOT/name/"_data"
            root.mkdir(parents=True)
            row.update(Scope="local", Mountpoint=str(root), Options=None, CreatedAt="2026-01-02T03:04:05Z")
            if self.server.race:
                row["Labels"].pop("com.openclaude.restore.v1")
                (root/"untouched").write_text("foreign")
            self.server.items[name] = row
        self.respond(201, canonical(self.server.items[name]))


class Generation(unittest.TestCase):
    def test_signed_cli(self):
        from materialize_fixture import exercise
        exercise(self)

    def setUp(self):
        check(HERE == Path("/code") and os.geteuid() == 0 and not SOCKET.exists()
              and [n for _,n in socket.if_nameindex()] == ["lo"] and not any(ROOT.iterdir()),
              "isolated worker only")
        self.peer = socketserver.UnixStreamServer(str(SOCKET), Peer)
        SOCKET.chmod(0o600)
        self.peer.items, self.peer.calls = {}, []
        self.peer.race, self.peer.containers = False, 0
        worker = threading.Thread(target=self.peer.serve_forever, kwargs={"poll_interval":.05}, daemon=True)
        worker.start()
        self.addCleanup(self.peer.server_close)
        self.addCleanup(self.peer.shutdown)
        self.src, self.book = Path("/tmp/volumes"), Path("/tmp/record")
        self.book.mkdir(mode=0o700)
        for uid in ("2", "5"):
            for role in ROLES:
                path = self.src/uid/role
                path.mkdir(parents=True)
                if role == "data":
                    (path/"message").write_text("from-"+uid)
                    os.link(path/"message", path/"link")
                    os.symlink("message", path/"symlink")
                    os.setxattr(path/"message","user.test",b"fixture")
                    with (path/"sparse").open("wb") as f:
                        f.seek(1 << 20)
                        f.write(b"done")
        ctx = {"source":"1"*64, "target":"2"*64, "edition":"selfhost", "uids":[2,5],
               "checkpoint":"cp1", "planSha256":"3"*64, "fenceSha256":"4"*64}
        request = {"mode":"standby","edition":"selfhost","manifestSha256":"6"*64}
        state = {"job":"5"*64,"volumeSha256":volume_digest(self.src, [2,5])}
        totals = {"bytes":4<<20,"entries":40}
        self.scope = offer(ctx, request, state, self.book, location(), totals)
        now = int(time.time())
        self.permit = dict(self.scope, issued=now, expires=now+300, nonce="7"*64)
        self.first = ROOT/"oc-v5-data-u2"/"_data"

    def apply(self, status=False):
        validate(self.permit, self.scope, self.permit["expires"], status)
        return transfer.materialize(self.book,self.src,self.permit,"/usr/bin/rsync",ENV,status=status)

    def test_full_and_reentrant(self):
        self.assertEqual(self.apply(status=True)["phase"], "incomplete")
        self.assertFalse(any(self.book.iterdir()))
        first = self.apply()
        self.assertEqual(first["verified"], 10)
        self.assertFalse(first["canCutover"])
        self.assertEqual(self.apply(status=True), first)
        self.assertEqual(self.apply(), first)
        self.assertEqual(len(self.peer.calls),10)
        self.assertEqual((self.first/"link").stat().st_ino,(self.first/"message").stat().st_ino)
        self.assertEqual((ROOT/"oc-v5-data-u5/_data/message").read_text(),"from-5")
        (self.first/"message").write_text("diverged")
        with self.assertRaises(Refused):
            self.apply()
        self.assertEqual((self.first/"message").read_text(),"diverged")

    def test_occupied_or_wrong_authority(self):
        for field in ("target","job","engine","volumeSha256","planSha256"):
            with self.assertRaises(Refused):
                validate(dict(self.permit, **{field:"f"*64}),self.scope,self.permit["expires"],False)
        with self.assertRaises(Refused):
            validate(dict(self.permit,issued=1,expires=2),self.scope,2,False)
        self.peer.containers = 1
        with self.assertRaises(Refused):
            self.apply()
        self.peer.containers = 0
        self.peer.items["preexisting"] = {"Name":"preexisting"}
        with self.assertRaises(Refused):
            self.apply()
        self.peer.items.clear()
        (ROOT/"oc-v5-proj-u5").mkdir()
        with self.assertRaises(Refused):
            self.apply()
        self.assertEqual(self.peer.calls, [])

    def test_foreign_create_race(self):
        self.peer.race = True
        for _ in range(2):
            with self.assertRaisesRegex(Refused,"foreign Docker"):
                self.apply()
        self.assertEqual(self.peer.calls, ["oc-v5-data-u2"])
        self.assertEqual((self.first/"untouched").read_text(),"foreign")
        self.assertFalse((self.first/"message").exists())

    def test_lost_receipts(self):
        create = transfer.create
        copy = transfer.copy
        def created(*args):
            create(*args)
            raise TimeoutError
        def copied(*args):
            copy(*args)
            raise TimeoutError
        with patch.object(transfer, "create", created), self.assertRaises(TimeoutError):
            self.apply()
        with patch.object(transfer, "copy", copied), self.assertRaises(TimeoutError):
            self.apply()
        before = (self.first/"message").stat().st_ino
        self.assertEqual(self.apply()["verified"],10)
        self.assertEqual(before,(self.first/"message").stat().st_ino)
        self.assertEqual(len(set(self.peer.calls)),len(self.peer.calls))

    def test_partial_never_overwritten(self):
        def interrupted(*args):
            (self.first/"partial").write_text("stop")
            raise TimeoutError
        with patch.object(transfer, "copy", interrupted), self.assertRaises(TimeoutError):
            self.apply()
        with self.assertRaisesRegex(Refused,"incomplete"):
            self.apply()
        self.assertEqual((self.first/"partial").read_text(),"stop")
        self.assertEqual(len(self.peer.calls),1)


def run():
    check(os.geteuid()==0,"administrative lab required")
    for name in unittest.defaultTestLoader.getTestCaseNames(Generation):
        with tempfile.TemporaryDirectory(prefix="new-volumes-") as tmp:
            cmd = ["/usr/bin/bwrap","--die-with-parent","--new-session","--unshare-all",
                   "--unshare-user","--disable-userns","--uid","0","--gid","0","--cap-drop","ALL",
                   "--clearenv","--setenv","PATH","/usr/bin:/bin","--setenv","HOME","/tmp",
                   "--ro-bind","/usr","/usr","--symlink","usr/bin","/bin",
                   "--symlink","usr/lib","/lib","--symlink","usr/lib64","/lib64",
                   "--dev","/dev","--proc","/proc","--tmpfs","/tmp","--tmpfs","/run","--tmpfs","/etc",
                   "--symlink","/run","/var/run","--ro-bind",str(HERE),"/code","--bind",tmp,str(ROOT),
                   "--chdir","/tmp","--","/usr/bin/python3","-IB","/code/test_materialize.py",
                   "-v","Generation."+name]
            if name == "test_signed_cli":
                from test_bootstrap import KitTest
                from test_target import RecoveryTest
                try:
                    KitTest.setUpClass()
                    lab = KitTest.root
                    (lab/"baseline").write_bytes(canonical(dict(RecoveryTest.proof, checkpoint="6"*64)))
                    cmd[cmd.index("--chdir"):cmd.index("--chdir")] = ["--bind", str(lab), "/lab"]
                    sp.run(cmd, env=ENV, cwd="/", check=True, timeout=160)
                finally:
                    KitTest.doClassCleanups()
            else:
                sp.run(cmd, env=ENV, cwd="/", check=True, timeout=120)


if __name__ == "__main__":
    if HERE == Path("/code"):
        unittest.main()
    else:
        run()
