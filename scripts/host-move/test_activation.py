"""Real Node startup path and AF_UNIX bridge in a private mount/network namespace."""
import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess as sp
import sys
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
from snapshot import canonical, check, digest
from rebind import admission
from proofs import pin

NODE = r"""
const fs = require('node:fs'), assert = require('node:assert/strict')
const { verifyHostMoveBeforeStart, reboundOwner, matchesReboundVolume, machineIdentity } = require('/master.cjs')
const input = JSON.parse(fs.readFileSync('/work/input'))
const header = { ...input.header, observed: new Date(input.header.observed) }
let clients = 0
const pool = { connect: async () => {
    clients++
    return { query: async sql => {
      if (sql.startsWith("BEGIN ") || sql === "ROLLBACK" || sql.startsWith("SET LOCAL ")) return {}
      if (sql.includes("pg_control_system")) return {rows:[input.cluster]}
      if (sql.includes("pg_is_in_recovery")) return {rows:[input.status]}
      if (sql.includes("FROM public.v5_move_batches")) return {rows:[header]}
      if (sql.includes("FROM public.v5_move_bindings")) return {rows:input.rows}
      throw Error("unexpected query")
    }, release: () => clients-- }
} }
async function run(){
  assert.equal(await machineIdentity(), header.approval.target)
  await verifyHostMoveBeforeStart(pool)
  assert.equal(clients, 0)
  const row = input.rows[0]
  const owner = reboundOwner(pool, row.uid, header.host)
  assert.equal(owner.priorId, "108")
  assert.throws(() => reboundOwner(pool, row.uid, header.approval.sourceHost))
  input.cluster.system="12"
  await assert.rejects(verifyHostMoveBeforeStart(pool), /wrong system/)
  input.cluster.system=header.approval.cluster.system
  const info = input.info
  assert.equal(await matchesReboundVolume(owner,"data",info,true), true)
  fs.renameSync(info.Mountpoint, info.Mountpoint+".old")
  fs.mkdirSync(info.Mountpoint)
  assert.equal(await matchesReboundVolume(owner,"data",info,false), false)
  await assert.rejects(verifyHostMoveBeforeStart(pool)) // relay is gone; no cached decision
  assert.equal(reboundOwner(pool, row.uid, header.host), undefined)
  input.status.name="oc_move_1234567890abcdef"
  await assert.rejects(verifyHostMoveBeforeStart(pool),/offline/)
  assert.equal(clients, 0)
}
run().catch(e => {console.error(e);process.exitCode=1})
"""


def inner():
    from machine_identity import identity
    from activation_relay import ANCHOR, SOCKET
    check(HERE == Path("/code") and os.geteuid() == 0 and
          all(n == "lo" for _, n in socket.if_nameindex()), "namespace only")
    root = Path("/work")
    key = root / "approval"
    sp.run(["openssl", "genpkey", "-algorithm", "Ed25519", "-out", key], check=True)
    sp.run(["openssl", "pkey", "-in", key, "-pubout", "-out", ANCHOR], check=True)
    labels = {"com.openclaude.runtime_channel": "v5", "com.openclaude.v3.uid": "7",
              "com.openclaude.v3.managed": "1"}
    roots, info = {}, {}
    for role in ("data", "proj", "codex", "userlocal", "userconfig"):
        name = "oc-v5-" + role + "-u7"
        p = Path("/var/lib/docker/volumes", name, "_data")
        p.mkdir(parents=True)
        st = p.stat()
        roots[role] = {"name": name, "labelsSha256": digest(canonical(labels)), "created": "2026-01-02T03:04:05Z",
                       "device": st.st_dev, "inode": st.st_ino, "changedNs": st.st_ctime_ns}
        if role == "data":
            info = {"Name": name, "Mountpoint": str(p), "Labels": labels, "CreatedAt": roots[role]["created"]}
    def h(k):
        return hashlib.sha256(k.encode()).hexdigest()
    content = {k: h(k) for k in roots}
    batch = {k: h(k) for k in ("source", "instance", "job", "planSha256", "intentSha256", "restoreSha256")}
    batch.update(mode="standby", epoch=17, target=identity(), expires=int(time.time())+120,
                 sourceHost="11111111-1111-1111-1111-111111111111",
                 targetHost="22222222-2222-2222-2222-222222222222",
                 seal={k:h(k) for k in ("fenceSha256", "manifestSha256", "checkpoint")},
                 users={"7":{"physical":roots,"contents":content,"credentialSha256":h("cred")}})
    owners = [{"uid":7, "row":108, "eligible":True, "host":batch["sourceHost"], "stamp":1712345678901234}]
    grant = admission(batch, pin(ANCHOR), {"oid":"9412","system":"120001","user":"restore_admin",
                                           "major":16}, owners, h("db"))
    for obj in roots.values():
        for k in ("device", "inode", "changedNs"):
            obj[k] = str(obj[k])
    data = {"cluster":{"system":"120001","major":16,"restricted":True},
            "status":{"name":"openclaude_v5_selfhost","batches":True,"bindings":True,
                      "recovery":False,"oid":"9412"},
            "header":{"receipt":digest(canonical(grant)),"approval":grant,"host":batch["targetHost"],"intact":True,
                      "observed":"2026-02-03T10:00:00Z","count":1},
            "rows":[{"uid":7,"row":108,"stamp":owners[0]["stamp"],"credential":h("cred"),
                     "physical":roots,"contents":content}], "info":info}
    (root / "input").write_bytes(canonical(data))
    (root / "check.cjs").write_text(NODE)
    SOCKET.parent.mkdir(parents=True, mode=0o700)
    with sp.Popen(["python3","-B","/code/activation_relay.py"], stdin=sp.PIPE, stdout=sp.PIPE) as relay:
        try:
            until = time.monotonic()+5
            while not SOCKET.exists() and time.monotonic()<until:
                time.sleep(.02)
            check(SOCKET.exists(), "no relay")
            with sp.Popen(["/usr/bin/node",str(root/"check.cjs")]) as master:
                try:
                    request = json.loads(relay.stdout.readline())
                    check(request["receipt"] == digest(canonical(grant)) and request["epoch"] == 18, "bad request")
                    raw = canonical({**request,"event":h("event"),"expires":int(time.time())+40})
                    (root / "decision").write_bytes(raw)
                    sig = sp.check_output(["openssl","pkeyutl","-sign","-rawin","-inkey",key,
                                           "-in",root/"decision"])
                    reply = {"body":base64.b64encode(raw).decode(),"signature":base64.b64encode(sig).decode()}
                    relay.communicate(canonical(reply)+b"\n", timeout=10)
                    check(relay.returncode==0 and master.wait(timeout=10)==0, "startup proof failed")
                finally:
                    if master.poll() is None:
                        master.kill()
        finally:
            if relay.poll() is None:
                relay.kill()


class Activation(unittest.TestCase):
    def test_cross_language_private_start(self):
        check(os.getuid()==0, "use trusted admin lab")
        repo = HERE.parent.parent
        v = repo / "packages/commercial/src/agent-sandbox/v3supervisor"
        with tempfile.TemporaryDirectory(prefix="host-move-gate-") as tmp:
            root = Path(tmp)
            (root/"machine").write_text("d"*32+"\n")
            public = b"\0\0\0\x0bssh-ed25519\0\0\0\x20"+bytes(range(32))
            (root/"ssh").write_bytes(b"ssh-ed25519 "+base64.b64encode(public)+b"\n")
            sp.run([repo/"node_modules/.bin/esbuild", "--bundle", "--platform=node", "--format=cjs",
                    "--outfile="+str(root/"master.cjs")], cwd=v, input=(
                    "export * from './hostMoveProof.ts'; export * from './hostMoveStartup.ts';").encode(),
                    check=True, timeout=45)
            cmd = ["/usr/bin/bwrap","--die-with-parent","--new-session","--unshare-all","--unshare-user",
                   "--disable-userns","--uid","0","--gid","0","--cap-drop","ALL","--clearenv",
                   "--setenv","PATH","/usr/bin:/bin","--setenv","HOME","/work",
                   "--ro-bind","/usr","/usr","--symlink","usr/bin","/bin",
                   "--symlink","usr/lib","/lib","--symlink","usr/lib64","/lib64",
                   "--dev","/dev","--proc","/proc","--tmpfs","/tmp","--dir","/etc/openclaude",
                   "--ro-bind",root/"machine","/etc/machine-id","--ro-bind",root/"ssh","/etc/ssh/ssh_host_ed25519_key.pub",
                   "--ro-bind",root/"master.cjs","/master.cjs","--ro-bind",HERE,"/code",
                   "--dir","/work","--chdir","/work","--","/usr/bin/python3","-B","/code/test_activation.py"]
            sp.run(cmd, cwd="/",check=True, timeout=90)


if __name__ == "__main__":
    if HERE == Path("/code"):
        inner()
    else:
        unittest.main()
