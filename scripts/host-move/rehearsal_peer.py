"""One fixed, independently pinned site-db lab, never a production checkout or arbitrary SSH."""
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess as sp
import tempfile
import time

from machine_identity import identity
from rehearsal_cases import CASES, Factory
from snapshot import canonical, check, digest

HERE = Path(__file__).resolve().parent
POLICY = Path("/etc/openclaude/host-move-lab.json")
SSH = ["/usr/bin/ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
       "-oUpdateHostKeys=no", "-oClearAllForwardings=yes", "-oForwardAgent=no",
       "-oForwardX11=no", "-oControlPath=none", "-oConnectTimeout=8",
       "-oServerAliveInterval=15", "-oServerAliveCountMax=2"]
ENV = {"PATH":"/usr/bin:/usr/sbin:/bin","LC_ALL":"C","HOME":"/root"}


def policy():
    if not os.path.lexists(POLICY):
        return None
    for path in (POLICY.parent, POLICY):
        st = path.lstat()
        check(path.resolve() == path and st.st_uid == 0 and not st.st_mode & 0o022,
              "unprotected policy")
    check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and not st.st_mode & 0o077
          and st.st_size < 2048, "invalid pairing")
    p = json.loads(POLICY.read_bytes())
    check(set(p) == {"domain","source","alias","registryId","address","machine","hostKey","target"}
          and p["domain"] == "oc-v5-synthetic-peer/v1"
          and re.fullmatch(r"site-db-[a-z0-9-]{1,40}", p["alias"])
          and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", p["registryId"])
          and str(ipaddress.IPv4Address(p["address"])) == p["address"]
          and all(re.fullmatch("[a-f0-9]{64}",p[k]) for k in ("machine","hostKey","source","target"))
          and identity() == p["source"] != p["target"], "wrong pairing")
    return p


def registered(p):
    # Only immutable, validated policy fields are used. No SSH/database selector from the API.
    resolved = sp.check_output([*SSH,"-G",p["alias"]],stdin=sp.DEVNULL,env=ENV,
                               timeout=5,text=True).splitlines()
    check([x for x in resolved if x.startswith("hostname ")] == ["hostname "+p["address"]],
          "registration drift")
    # Registry health timestamps are not liveness. Independently require both
    # PG and pooler to answer now, before setup AND after cleanup on the peer.
    sql = f"""BEGIN READ ONLY; SET LOCAL statement_timeout='3s';
        SELECT count(*) FROM public.site_db_hosts WHERE id='{p["registryId"]}'::uuid
         AND pg_ok IS TRUE AND pgbouncer_ok IS TRUE
         AND (ssh_host='{p["address"]}' OR agent_url='https://{p["address"]}:18990')
         AND status='ready' AND (expires_at IS NULL OR expires_at > now()+interval '20 minutes');
         ROLLBACK;"""
    out = sp.check_output(["/usr/sbin/runuser","-u","postgres","--","/usr/bin/psql",
          "-XqAtw","-v","ON_ERROR_STOP=1","-h","/var/run/postgresql","-p","5432",
          "-d","openclaude_v5_selfhost","-c",sql],stdin=sp.DEVNULL,env=ENV,timeout=8)
    check(out == b"1\n", "peer does not match active registration")


def remote(p):
    bwrap = Path("/usr/bin/bwrap").read_bytes()
    guest = (HERE/"rehearsal_guest.py").read_bytes()
    script = (HERE/"rehearsal_sandbox.sh").read_text()
    check(digest(bwrap)+"  r/usr/bin/bwrap" in script, "unexpected sandbox binary")
    for key,value in {"MACHINE":p["machine"],"HOSTKEY":p["hostKey"],"B":len(bwrap),
                      "N":len(guest),"H":digest(guest)}.items():
        script = script.replace("@"+key+"@",str(value))
    proc = sp.Popen([*SSH,p["alias"],"bash -c "+shlex.quote(script)],
                    stdin=sp.PIPE, stdout=sp.PIPE, env=ENV)
    return proc, bwrap+guest


def receive(proc):
    line = proc.stdout.readline(65537)
    check(len(line) <= 65536 and line.endswith(b"\n"), "missing peer response")
    return json.loads(line)


def send(proc, row):
    proc.stdin.write(canonical(row)+b"\n")
    proc.stdin.flush()


def metrics(data):
    events = dict(line.split() for line in data["memory.events"].splitlines())
    check(int(events["oom"]) == int(events["oom_kill"]) == 0, "guest OOM")
    ram, tasks = int(data["memory.peak"]),int(data["pids.peak"])
    check(0 < ram <= 3<<30 and 0 < tasks <= 128, "unexpected resource peaks")
    return dict(peakMiB=(ram+1048575)//1048576,peakTasks=tasks,oom=0)


def transact(proc, starter, factory, tar, codehash, phase):
    proc.stdin.write(starter)
    proc.stdin.flush()
    limits = receive(proc)
    check(limits["ifaces"] == ["lo"] and limits["pid"] == 1 and
          receive(proc) == dict(nested=True,pgMount=False,privateKeys=False)
          and receive(proc) == dict(machine=factory.target), "unexpected guest")
    expires = int(time.time())+720
    phase("transfer")
    send(proc,dict(bytes=tar.stat().st_size,sha256=codehash,source=factory.source,
                   expires=expires,kit=factory.pin))
    start = time.monotonic()
    with tar.open("rb") as fp:
        while data := fp.read(131072):
            proc.stdin.write(data)
            proc.stdin.flush()
            time.sleep(max(0,start+fp.tell()/3000000-time.monotonic()))
    probe = receive(proc)["probe"]
    check(probe["canCutover"] is False and "docker_unverified" in probe["conflicts"],
          "wrong guest profile")
    phase("restore")
    _, signed = factory.authorize("boot",receive(proc),expires,limits["freeBytes"])
    send(proc,signed)
    boot = receive(proc)
    approval = signed["id"]
    check(boot["boot"]["approval"] == approval and boot["repeated"] is True
          and boot["boot"]["canCutover"] is False and boot["boot"]["release"] == factory.release
          and boot["boot"]["webBuild"] == factory.kit["payload"]["webBuild"], "bootstrap")
    cases = []
    for name in CASES:
        req, sig = factory.authorize(name,receive(proc),expires,limits["freeBytes"],approval)
        send(proc,sig)
        cases.append(factory.verify(name,req,receive(proc)))
    phase("cleanup")
    final = receive(proc)
    check(final["done"] is True, "incomplete guest")
    peaks = metrics(final["statistics"])
    proc.stdin.close()
    # This separate frame comes from the outer host, after the service exited and
    # after verifying the original processes, timer, PG health and scratch cleanup.
    check(receive(proc) == dict(servicesStable=True,cleaned=True)
          and proc.wait(timeout=45) == 0 and not proc.stdout.read(1), "incomplete cleanup")
    return dict(cases=cases,release=factory.release,kit=factory.pin,media=codehash,
                webBuild=boot["boot"]["webBuild"],metrics=peaks,servicesStable=True,cleaned=True,
                scope=factory.lab.proof["scope"],canCutover=False)


def rehearse(p, release, web, phase):
    registered(p)
    phase("isolation")
    check(shutil.disk_usage("/tmp").free >= 12<<30, "insufficient source headroom")
    with tempfile.TemporaryDirectory(prefix="synthetic-v5-") as root:
        factory = Factory(Path(root),p["source"],p["target"],release,web)
        tar, codehash = factory.archive()
        check(p == policy(), "pairing drift")
        registered(p)
        proc, starter = remote(p)
        try:
            return transact(proc,starter,factory,tar,codehash,phase)
        finally:
            if not proc.stdin.closed:
                try:
                    proc.stdin.close()
                except BrokenPipeError:
                    pass
            if proc.poll() is None:
                proc.wait(timeout=930)
            proc.stdout.close()
