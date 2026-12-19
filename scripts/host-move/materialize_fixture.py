"""Synthetic KitTest inputs inside test_materialize's private namespace, never an instance."""
import base64
import json
import os
from pathlib import Path
import socket
import subprocess as sp
from types import SimpleNamespace
import time

from activation_relay import ANCHOR
from bootstrap import DOMAIN, preflight
from machine_identity import identity
from snapshot import canonical, check, digest, pack
from target_profile import target_spec, profile
from volume_proof import volume_digest


def exercise(case):
    root = Path("/lab")
    check(Path(__file__).parent == Path("/code") and not ANCHOR.exists()
          and [n for _,n in socket.if_nameindex()] == ["lo"] and os.getuid() == 0,
          "private synthetic fixture only")
    Path("/etc/machine-id").write_text("b"*32+"\n")
    Path("/etc/ssh").mkdir()
    key = b"\0\0\0\x0bssh-ed25519\0\0\0\x20"+bytes(range(32))
    Path("/etc/ssh/ssh_host_ed25519_key.pub").write_bytes(b"ssh-ed25519 "+base64.b64encode(key)+b"\n")
    ANCHOR.parent.mkdir()
    ANCHOR.write_bytes((root/"issuer.pub").read_bytes())

    def sign(packet, out, authority="issuer"):
        sp.run(["openssl","pkeyutl","-sign","-rawin","-inkey",root/authority,
                "-in",packet,"-out",out],check=True,timeout=10)

    def call(command, success=True):
        args = (["--expires",str(expires-10)] if command=="propose" else
                ["--permit",root/"permit","--approval",root/"permit.sig"])
        p = sp.run(["python3","-B","/code/materialize.py",command,"--stage",stage,"--journal",journal,
                    "--publisher",pub,"--kit-root",kit,"--kit-publisher",pub,"--context",context,
                    "--request",root/"transfer","--signature",root/"transfer.sig",*args],
                   capture_output=True,text=True,timeout=60)
        case.assertEqual(p.returncode,0 if success else 1,p.stdout[:200]+p.stderr[:180])
        return json.loads(p.stdout)

    # Build synthetic upstream receipts. test_bootstrap separately exercises
    # the actual PG rehearsal. No production keys, SSH session or remote host.
    stage, kit, journal = (root/n for n in ("target","installer","journal"))
    for directory in (stage, kit, journal, kit/"installed"):
        directory.mkdir(mode=0o700)
    pub, release = root/"publisher.pub", "a"*40
    context = root/"context"
    ctx = {"version":1,"source":"3"*64,"target":identity(),"edition":"selfhost","release":release,
           "planSha256":"4"*64,"fenceSha256":"5"*64,"checkpoint":"6"*64,"uids":[2,5]}
    expires = int(time.time())+800
    fingerprint = digest((root/"kit/manifest").read_bytes())
    plan = dict(edition="selfhost",release=release,source=ctx["source"],target=ctx["target"],
                instance="1"*64,epoch=1,job="9"*64,scopeSha256="a"*64,kitSha256=fingerprint,
                windowStart=expires-820,windowEnd=expires)
    ctx["planSha256"] = digest(canonical(plan))
    context.write_bytes(canonical(ctx))
    args = SimpleNamespace(root=kit, kit=root/"kit", publisher=pub, authority=ANCHOR, mode="standby",
                           source=ctx["source"], sha256=fingerprint)
    boot = preflight(args, expires)
    base = kit/"installed"
    (base/"approval").write_bytes(canonical(boot)+b"\n")
    sign(base/"approval",base/"signature")
    (root/"kit").rename(base/"runtime")
    approval = digest((base/"approval").read_bytes())
    receipt = {"domain":DOMAIN,"approval":approval,"kitSha256":fingerprint,"release":release,
               "webBuild":"1234567890abcdef","phase":"isolated-boot-verified","canCutover":False}
    (base/"receipt").write_bytes(canonical(receipt))
    runtime = base/"runtime/payload"
    bundle = pack(root/"frozen",root/"sealed",ctx,root/"publisher")
    args = SimpleNamespace(root=stage, context=context, bundle=bundle, authority=ANCHOR, publisher=pub,
                           mode="standby", baseline=root/"baseline", runtime=runtime,
                           kit_scope={"kitSha256":fingerprint,"installation":approval})
    req, _, _ = target_spec(args, profile(stage,runtime), expires)
    import cron_window_proof as window
    settings = [dict(uid=uid,timeZone="UTC",catchupMinutes=15,seedDefaults=False) for uid in ctx["uids"]]
    args.cron_policy = root/"profiles"
    args.cron_policy.write_bytes(canonical(settings))
    body = window.report(plan,ctx,req["manifestSha256"],req["cron"],digest(canonical(settings)),"8"*64,
                         dict(dict.fromkeys(window.FIELDS,0),owners=2))
    args.cron_window, args.cron_signature = root/"timer", root/"timer.sig"
    args.cron_window.write_bytes(canonical(body)+b"\n")
    sign(args.cron_window,args.cron_signature,"publisher")
    req, _, _ = target_spec(args, profile(stage,runtime), expires)
    (root/"transfer").write_bytes(canonical(req)+b"\n")
    sign(root/"transfer",root/"transfer.sig")
    bundle.rename(stage/"snapshot")
    import outbox_proof
    import drain_proof
    content = digest(b"synthetic-drain")
    state = {"job":digest((root/"transfer").read_bytes()),"phase":"restored","canCutover":False,
             "manifestSha256":req["manifestSha256"], "rehearsal":{
                "cronWindow":req["cronWindow"], "cron":req["cron"], "outbox": outbox_proof.result(req["outbox"], []),
                "contentSha256":content, "drain":drain_proof.report(content,dict.fromkeys(drain_proof.RULES,0)),
                "rosterSha256":digest(canonical(ctx["uids"]))},
             "volumeSha256":volume_digest(stage/"snapshot/payload/volumes",ctx["uids"])}
    (stage/"state.json").write_bytes(canonical(state))
    proposal = call("propose")
    (root/"permit").write_bytes(canonical(proposal)+b"\n")
    sign(root/"permit",root/"permit.sig","publisher")
    case.assertFalse(call("apply", False)["canCutover"])
    case.assertFalse(case.peer.calls)
    sign(root/"permit",root/"permit.sig")
    result = call("apply")
    case.assertEqual(result["verified"],10)
    case.assertEqual(call("status"),result)
    case.assertFalse(result["canCutover"])
    case.assertEqual(len(case.peer.calls),10)
    (stage/"snapshot/payload/volumes/2/data/data-file").write_text("mutated")
    case.assertFalse(call("apply",False)["canCutover"])
    case.assertEqual(len(case.peer.calls),10)
