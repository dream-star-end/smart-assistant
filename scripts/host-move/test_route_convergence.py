"""M-20 synthetic evidence. TLS over local unnamed socketpairs only.

The client and stub exchange test receipts, NOT real HTTP/WS, DNS, IPv4/6
or a running gateway. The address, path, fence, clock and epoch fields are
simulated; only the encrypted byte exchange and peer cert checks are real.
"""
import copy
import hashlib
import json
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
import unittest

import route_convergence as routes

NOW = 1800000000


def token(s):
    return hashlib.sha256(s.encode()).hexdigest()


def fixture(cert=None):
    plan = dict(domain=routes.DOMAIN, hostname="move.example.test", instance=token("instance"),
                challenge=token("challenge"), epoch=7, requestId=token("request"),
                payloadSha256=token("fixture"), changedAt=NOW-90, ttlSeconds=60,
                expiresAt=NOW+60)
    for n, side in enumerate(("source","target"), 1):
        plan[side] = dict(node=token(side), certSha256=cert or token("cert"+side),
                          A=f"192.0.2.{n}", AAAA=f"2001:db8::{n}")
    def collect(side):
        host = plan[side]
        old = side == "source"
        probes = []
        for rr in ("A", "AAAA"):
            for path in (("keepalive","websocket","stale-address") if old else ("fresh",)):
                q = {k:plan[k] for k in ("hostname","instance","requestId","payloadSha256")}
                q.update(path=path, rr=rr, address=host[rr], certSha256=host["certSha256"],
                         tlsVerified=True, node=host["node"], epoch=7 if old else 8,
                         connection=token(rr+path), at=NOW-15 if rr == "A" else NOW-8,
                         openedAt=NOW-180 if path in ("keepalive","websocket") else NOW-20)
                if old:
                    q.update(outcome="fenced",status=4409 if path=="websocket" else 409,commit=None)
                elif rr == "A":
                    q.update(outcome="committed",status=201,commit=token("single"))
                else:
                    q.update(outcome="deduplicated",status=200,commit=token("single"))
                probes.append(q)
        keys = ("commit","instance","node","epoch","requestId","payloadSha256","at")
        return dict(side=side,planSha256=routes.digest(plan),observedAt=NOW-1,
                    inFlight=0,openOldConnections=0,probes=probes,
                    dns={k:plan["target"][k] for k in ("A","AAAA")},
                    writes=[] if old else [{k:probes[0][k] for k in keys}])
    return plan, collect("source"), collect("target")


class RouteTest(unittest.TestCase):
    def test_synthetic_tls_socketpair(self):
        with tempfile.TemporaryDirectory(prefix="offline-route-") as d:
            key, cert = Path(d)/"test.key", Path(d)/"test.pem"
            subprocess.run(["/usr/bin/openssl","req","-new","-newkey","rsa:2048","-x509",
                            "-days","1","-nodes","-subj","/CN=move.example.test",
                            "-addext","subjectAltName=DNS:move.example.test",
                            "-keyout",key,"-out",cert], check=True, timeout=30,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, env={"PATH":"/usr/bin:/bin"})
            server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            server.load_cert_chain(cert,key)
            client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            client.load_verify_locations(cafile=str(cert))
            der = ssl.PEM_cert_to_DER_cert(cert.read_text())
            p, src, dst = fixture(hashlib.sha256(der).hexdigest())
            commits = {}
            def exchange(sock, row):
                with server.wrap_socket(sock,server_side=True) as stream:
                    with stream.makefile("rb") as data:
                        request = json.loads(data.readline(2048))
                    self.assertEqual(request["payloadSha256"],token("fixture"))
                    rid = request["requestId"]
                    if row["node"] == p["source"]["node"]:
                        result = dict(status=4409 if row["path"]=="websocket" else 409,
                                      outcome="fenced",commit=None)
                    elif rid in commits:
                        result = dict(status=200,outcome="deduplicated",commit=commits[rid])
                    else:
                        commits[rid] = token("single")
                        result = dict(status=201,outcome="committed",commit=commits[rid])
                    stream.sendall(json.dumps(result).encode()+b"\n")
            with ThreadPoolExecutor(max_workers=1) as pool:
                for q in src["probes"]+dst["probes"]:
                    a,b = socket.socketpair()
                    with a,b:
                        a.settimeout(5)
                        b.settimeout(5)
                        task = pool.submit(exchange,b,q)
                        with client.wrap_socket(a,server_hostname=p["hostname"]) as stream:
                            q["certSha256"] = hashlib.sha256(stream.getpeercert(True)).hexdigest()
                            msg = {k:q[k] for k in ("requestId","payloadSha256")}
                            stream.sendall(json.dumps(msg).encode()+b"\n")
                            with stream.makefile("rb") as data:
                                q.update(json.loads(data.readline(2048)))
                        task.result(timeout=10)
            self.assertEqual(commits,{p["requestId"]:dst["writes"][0]["commit"]})
            result = routes.verify(p,src,dst,now=NOW,seen=set())
            self.assertEqual((result["oldDenied"],result["newAttempts"],result["newCommits"]),(6,2,1))
            self.assertFalse(result["canCutover"])
            for field in ("hostname","challenge","requestId"):
                self.assertNotIn(p[field],str(result))

    def test_omissions_unknowns_and_route_drift(self):
        sample = fixture()
        for which in (0,1,2):
            for key in sample[which]:
                changed = copy.deepcopy(sample)
                del changed[which][key]
                with self.subTest(which=which,key=key),self.assertRaises(routes.Refused):
                    routes.verify(*changed,now=NOW,seen=set())
        for which in (1,2):
            for i,row in enumerate(sample[which]["probes"]):
                for key in row:
                    changed = copy.deepcopy(sample)
                    del changed[which]["probes"][i][key]
                    with self.subTest(which=which,i=i,key=key),self.assertRaises(routes.Refused):
                        routes.verify(*changed,now=NOW,seen=set())
            for key,value in (("hostname","wrong.example.test"),("instance",token("wrong")),
                              ("address","192.0.2.99"),("epoch",True),("node",token("foreign")),
                              ("certSha256",token("bad")),("tlsVerified",1),("unexpected",True),
                              ("requestId",token("other")),("status",0),("outcome","unknown"),
                              ("openedAt",NOW-5),("at",NOW-31),("payloadSha256",token("another"))):
                changed = copy.deepcopy(sample)
                changed[which]["probes"][0][key] = value
                with self.subTest(which=which,key=key),self.assertRaises(routes.Refused):
                    routes.verify(*changed,now=NOW,seen=set())

    def test_residual_writes_and_partial_handoff(self):
        for mutate in (
            lambda s,t:s.update(openOldConnections=1),
            lambda s,t:t.update(inFlight=1),
            lambda s,t:s["dns"].update(AAAA="2001:db8::1"),
            lambda s,t:t["dns"].pop("A"),
            lambda s,t:s["probes"].pop(1),
            lambda s,t:s["probes"][1].update(commit=token("old")),
            lambda s,t:s["probes"][1].update(openedAt=NOW-18),
            lambda s,t:s["probes"][2].update(openedAt=NOW-150),
            lambda s,t:t["probes"][1].update(outcome="committed",status=201),
            lambda s,t:t["probes"][1].update(commit=token("second")),
            lambda s,t:t["probes"][1].update(connection=t["probes"][0]["connection"]),
            lambda s,t:s["writes"].extend(t["writes"]),
            lambda s,t:t["writes"].clear(),
            lambda s,t:t["writes"].append(t["writes"][0]),
            lambda s,t:t["writes"][0].update(epoch=7),
            lambda s,t:t["writes"][0].update(commit=token("wrong")),
            lambda s,t:t["writes"][0].update(requestId=token("other")),
            lambda s,t:t.update(observedAt=NOW+1),
            lambda s,t:t.update(planSha256=token("unbound")),
        ):
            p,s,t = fixture()
            mutate(s,t)
            seen = set()
            with self.assertRaises(routes.Refused):
                routes.verify(p,s,t,now=NOW,seen=seen)
            self.assertFalse(seen)

    def test_expiry_and_replay(self):
        p,s,t = fixture()
        for when in (NOW-31,NOW+60,True):
            with self.assertRaises(routes.Refused):
                routes.verify(p,s,t,now=when,seen=set())
        for previous in (p["requestId"],p["challenge"],t["writes"][0]["commit"],
                         s["probes"][0]["connection"]):
            with self.assertRaises(routes.Refused):
                routes.verify(p,s,t,now=NOW,seen={previous})
        seen = set()
        routes.verify(p,s,t,now=NOW,seen=seen)
        with self.assertRaises(routes.Refused):
            routes.verify(p,s,t,now=NOW,seen=seen)


if __name__ == "__main__":
    unittest.main()
