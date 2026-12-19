"""Fixed two-owner synthetic cases. Never import snapshots, operator keys or data paths."""
import base64
import hashlib
import json
import shutil
import subprocess as sp
import time

import checkout
import cron_proof
import cron_window
import kit
import outbox_proof
import snapshot
import synthetic_source
from proofs import key_bytes
from snapshot import Refused, canonical, check, digest
from target_profile import public_pin
from volume_proof import volume_digest

CASES = ("selfhost-miss", "commercial-miss", "selfhost-ok", "commercial-ok")
PROFILE = [dict(uid=n, timeZone="Asia/Taipei", catchupMinutes=15, seedDefaults=False)
           for n in (2, 5)]


def schedule(folder, minute, settled):
    job = dict(id="same", schedule="* * * * *", prompt="never dispatched")
    (folder/"cron.yaml").write_bytes(canonical({"jobs": [job]}))
    if not settled:
        return
    ledger = folder/"cron"
    records = ledger/"occurrences-settled"
    records.mkdir(parents=True)
    for due in range(minute, minute+3):
        key = cron_proof.delivery(job["id"], due)
        (records/(key+".json")).write_bytes(canonical(dict(
            version=1, jobId=job["id"], deliveryId=key, dueMinuteKey=due,
            state="delivered", schedule=job["schedule"], sessionKey="synthetic")))
    (ledger/"last-run.json").write_bytes(canonical({"same": minute+2}))


def sign(path, key):
    return sp.check_output(["/usr/bin/openssl", "pkeyutl", "-sign", "-rawin", "-inkey",
                            key, "-in", path], stdin=sp.DEVNULL, timeout=10)


class Factory:
    def __init__(self, root, source, target, release, web):
        self.root = root
        self.lab = synthetic_source.generate(root)
        self.tx = tx = root/"tx"
        tx.mkdir(mode=0o700)
        self.source, self.target, self.release = source, target, release
        check(source != target, "distinct machines required")
        for key in ("issuer.pub", "publisher.pub"):
            shutil.copy2(root/key, tx/key)
        (tx/"kit").mkdir(mode=0o700)
        self.kit = kit.build(tx/"kit", web, root/"publisher", release)
        self.pin = self.kit["kitSha256"]
        self.cases = {}
        # A historical, half-open interval. Never create future delivery proofs.
        minute = int(time.time())//60-3
        schedule(self.lab.base/"volumes/2/data", minute, True)
        for name in CASES:
            if name.startswith("selfhost-"):
                schedule(self.lab.base/"volumes/5/data", minute, name.endswith("-ok"))
            self.cases[name] = self.freeze(name, minute)

    def freeze(self, name, minute):
        part = self.tx/name
        part.mkdir(mode=0o700)
        edition = name.split("-")[0]
        common = dict(source=self.source, target=self.target, release=self.release)
        plan = dict(**common, kitSha256=self.pin, epoch=1, windowStart=minute*60,
                    windowEnd=minute*60+180, instance=digest(b"rehearsal-only"),
                    edition=edition if edition == "selfhost" else "commercial-drill",
                    scopeSha256=digest(canonical(PROFILE)), job=digest(canonical([name,self.pin])))
        ctx = dict(**common, edition=edition, checkpoint=self.lab.proof["checkpoint"],
                   uids=[2,5], version=1, planSha256=digest(canonical(plan)),
                   fenceSha256=digest(canonical(["synthetic-no-fence", name, self.pin])))
        (part/"context").write_bytes(canonical(ctx))
        (part/"baseline").write_bytes(canonical(self.lab.proof))
        bundle = part/"bundle"
        snapshot.pack(self.lab.base,self.lab.dest,ctx,self.root/"publisher").rename(bundle)
        manifest = snapshot.verify(bundle,ctx,self.tx/"publisher.pub")
        payload = bundle/"payload"
        body = cron_window.evaluate(payload, ctx, manifest, plan, PROFILE)
        check(snapshot.verify(bundle,ctx,self.tx/"publisher.pub") == manifest, "source drift")
        (part/"timers").write_bytes(canonical(body)+b"\n")
        signature = sign(part/"timers", self.root/"publisher")
        (part/"timers.sig").write_bytes(signature)
        expected = dict(edition=edition, checkpoint=ctx["checkpoint"],
                        planSha256=ctx["planSha256"], fenceSha256=ctx["fenceSha256"],
                        manifestSha256=manifest, contextSha256=digest(canonical(ctx)),
                        baselineSha256=digest((part/"baseline").read_bytes()),
                        cronWindow=body, cronWindowSig=signature.hex(),
                        cronWindowKey=key_bytes(self.tx/"publisher.pub").hex(),
                        cron=cron_proof.inspect(payload,ctx,manifest),
                        outbox=outbox_proof.inspect(payload,ctx)[0])
        return ctx, expected, volume_digest(payload/"volumes",[2,5])

    def archive(self):
        names = ["kit","publisher.pub","issuer.pub",*CASES]
        check({p.name for p in self.tx.iterdir()} == set(names), "unexpected artifact")
        for p in self.tx.rglob("*"):
            check(not p.is_symlink() and (p.is_dir() or p.is_file())
                  and p.name not in ("issuer","publisher","wrong"), "unsafe member")
            if p.is_file():
                with p.open("rb") as fp:
                    check(p.stat().st_nlink == 1 and b"PRIVATE KEY" not in fp.read(80), "private key")
        tar = self.root/"media.tar.gz"
        sp.run(["/usr/bin/tar","--format=pax","--numeric-owner","--acls","--xattrs",
                "-czf",tar,"-C",self.tx,*names],check=True,timeout=120,stdin=sp.DEVNULL)
        check(0 < tar.stat().st_size < 190<<20, "media too large")
        with tar.open("rb") as fp:
            return tar, hashlib.file_digest(fp,"sha256").hexdigest()

    def authorize(self, stage, challenge, expires, free, approval=None):
        check(challenge["challenge"] == stage, "wrong challenge")
        raw = base64.b64decode(challenge["request"],validate=True)
        req = json.loads(raw)
        check(raw == canonical(req)+b"\n" and time.time() < expires, "invalid request")
        expected = dict(mode="rehearsal",source=self.source,release=self.release,
                        kitSha256=self.pin,expires=expires,publisher=public_pin(self.tx/"publisher.pub"),
                        authority=public_pin(self.tx/"issuer.pub"))
        check(expected["publisher"] != expected["authority"], "mixed authority")
        if stage == "boot":
            expected.update(domain="oc-v5-bootstrap/v1",target=self.target,root="/lab/runtime")
            extra = {"device","inode"}
            check(all(type(req[k]) is int and req[k] > 0 for k in extra), "boot identity")
        else:
            expected.update(domain="oc-v5-target-restore/v1",installation=approval,
                            **self.cases[stage][1])
            extra = {"identity","requiredBytes","requiredInodes"}
            ident = req["identity"]
            check(ident["root"] == "/lab/stage-"+stage and ident["target"] == self.target
                  and ident["arch"] == "x86_64" and ident["os"] == "ubuntu"
                  and ident["osVersion"] == "24.04"
                  and set(ident) == {"root","target","arch","os","osVersion","rootDevice","rootInode"}
                  and all(type(ident[k]) is int and ident[k]>0 for k in ("rootDevice","rootInode"))
                  and 0 < req["requiredBytes"] <= free and req["requiredInodes"] > 65535,
                  "unapproved target")
        check(set(req) == set(expected)|extra and
              canonical({k:req[k] for k in expected}) == canonical(expected), "scope mismatch")
        path = self.root/(stage+".req")
        path.write_bytes(raw)
        return req, dict(id=digest(raw),sig=base64.b64encode(sign(path,self.root/"issuer")).decode())

    def verify(self, name, req, response):
        ctx, expected, volume = self.cases[name]
        state = response["receipt"]
        ev = state["rehearsal"]
        check(response["edition"] == name and response["volumes"] == 10
              and response["badSignature"] and response["damaged"] and response["repeated"]
              and state["phase"] == "restored" and state["canCutover"] is False
              and state["manifestSha256"] == expected["manifestSha256"]
              and state["volumeSha256"] == volume and state["job"] == digest(canonical(req)+b"\n")
              and all(ev[k] == self.lab.proof[k] for k in ("rows","scope","contentSha256","dataSha256"))
              and ev["cold"]["unique"] == 1 and ev["rosterSha256"] == digest(canonical([2,5]))
              and ev["network"] == "loopback-only" and ev["externalWrites"] == "disabled"
              and ev["drain"]["clear"] and ev["outbox"]["clear"] and ev["cron"]["durableClear"]
              and ev["cronWindow"] == expected["cronWindow"], "incomplete restore")
        n = ev["cronWindow"]["counts"]
        missing = 3 if name.endswith("-miss") else 0
        check(n["due"] == 6 and n["missing"] == missing and n["delivered"] == 6-missing,
              "missing or pooled receipts")
        try:
            checkout.restore_scope(ctx, req, state)
        except Refused as exc:
            check(missing and str(exc) == "unresolved timer window; no replay", "wrong blocker")
        else:
            check(not missing, "missing timers accepted")
        return dict(case=name, receipt=digest(canonical(state)), missing=missing, delivered=n["delivered"])
