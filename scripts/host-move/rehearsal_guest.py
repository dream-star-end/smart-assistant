"""Runs only as PID 1 inside the private rehearsal image; stdin is the pinned controller."""
import os, json, sys, subprocess as sp, socket, hashlib
if __name__ != '__main__' or os.getpid() != 1:
    raise SystemExit('private PID namespace required')
from pathlib import Path as P


def require(a, msg):
    if not a:
        raise ValueError(msg)


def emit(**data):
    print(json.dumps(data, separators=(',', ':')), flush=True)


def isolation():
    path = P('/proc/self/cgroup').read_text().strip().split(':')[-1]
    cg = P('/sys/fs/cgroup') / path.lstrip('/')
    if not (cg / 'cpu.max').exists():
        cg = P('/sys/fs/cgroup')

    def val(f):
        return (cg / f).read_text().strip()
    limits = {f: val(f) for f in ('cpu.max', 'cpu.weight', 'memory.max', 'memory.high', 'memory.swap.max', 'pids.max', 'io.max')}
    space = os.statvfs('/lab')
    emit(limits=limits, rootBytes=space.f_blocks * space.f_frsize, freeBytes=space.f_bavail * space.f_frsize, pid=os.getpid(), ifaces=[n for _, n in socket.if_nameindex()])
    require(os.getpid() == 1 and [n for _, n in socket.if_nameindex()] == ['lo'], 'pid/network isolation')
    for path in ('/run/postgresql', '/var/lib/postgresql', '/var/run/docker.sock', '/etc/openclaude', '/root/.ssh', '/etc/ssh/ssh_host_ed25519_key', '/run/systemd/private', '/etc/postgresql', '/dev/vda', '/usr/lib/postgresql', '/usr/local/bin/host'):
        require(not os.path.lexists(path), 'unexpected host resource')
    q, r = map(int, val('cpu.max').split())
    require(q * 2 <= 3 * r and int(val('cpu.weight')) <= 10, 'cpu')
    require(int(val('memory.max')) == 3 << 30 and int(val('memory.high')) == 2 << 30 and (val('memory.swap.max') == '0'), 'memory')
    require(int(val('pids.max')) == 128 and '253:0' in val('io.max') and ('rbps=24000000' in val('io.max')) and ('wbps=12000000' in val('io.max')), 'resource caps')
    require(10 << 30 < space.f_blocks * space.f_frsize <= 14 << 30, 'dedicated filesystem')
    sp.run(['/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--cap-drop', 'ALL', '--uid', '65534', '--gid', '65534', '--clearenv', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--', '/usr/bin/python3', '-IB', '-c', 'import os,socket; assert os.getuid()==65534 and [n for _,n in socket.if_nameindex()]==["lo"]'], check=True, timeout=15)
    emit(nested=True, pgMount=False, privateKeys=False)
    return cg


# Do not receive the archive until isolation has been measured locally.
cg = isolation()
import base64


def sha(data):
    return hashlib.sha256(data).hexdigest()


def receive():
    s = sys.stdin.buffer.readline(65536)
    require(s.endswith(b'\n'), 'missing frame')
    return json.loads(s)


def verify_bytes():
    unit = receive()
    need = unit['bytes']
    require(0 < need <= 190 << 20, 'transport cap')
    f = P('/lab/media.tar.gz')
    with f.open('xb') as dst:
        while need:
            b = sys.stdin.buffer.read(min(1 << 18, need))
            require(b, 'interrupted')
            dst.write(b)
            need -= len(b)
    with f.open('rb') as src:
        require(hashlib.file_digest(src, 'sha256').hexdigest() == unit['sha256'], 'transport digest')
    sp.run(['tar', '--numeric-owner', '--same-permissions', '--xattrs', '-xzf', f], check=True, timeout=90)
    require(not any(((P('/lab') / x).exists() for x in ('issuer', 'publisher', 'wrong', 'secret'))), 'unexpected key')
    return unit


def actual_identity():
    machine = P('/etc/machine-id').read_text().strip()
    raw = base64.b64decode(P('/etc/ssh/ssh_host_ed25519_key.pub').read_text().split()[1])
    return sha(('oc-v5-target-restore/v1:' + machine).encode() + raw)


def sign_request(label, raw):
    emit(challenge=label, request=base64.b64encode(raw).decode())
    frame = receive()
    require(frame.get('id') == sha(raw), 'wrong signature')
    sig = base64.b64decode(frame['sig'], validate=True)
    require(len(sig) == 64, 'wrong signature format')
    req = P('/lab/' + label + '.req')
    s = P('/lab/' + label + '.sig')
    req.write_bytes(raw)
    s.write_bytes(sig)
    return ['--request', req, '--signature', s]


def tool(toolname, verb, options, *, expect=True, installed=False):
    top = P('/lab/runtime/installed/runtime') if installed else P('/lab/kit')
    t = top / 'payload/agent' / (toolname + '.py')
    pp = sp.run(['/usr/bin/python3', '-B', t, verb, *options], stdin=sp.DEVNULL, capture_output=True, timeout=175)
    if expect and pp.returncode != 0 or (not expect and pp.returncode != 1):
        print('CLI', toolname, verb, pp.returncode, file=sys.stderr)
        raise ValueError('unexpected CLI result')
    if not expect:
        require(json.loads(pp.stdout)['canCutover'] is False, 'unexpected permission')
    return pp.stdout


# The guest sends proposals only. Neither signing key is present here.
W = P('/lab')
target = actual_identity()
emit(machine=target)
a = verify_bytes()
require(a['source'] != target, 'must be separate machines')
pub = W / 'publisher.pub'
authority = W / 'issuer.pub'
rd = W / 'runtime'
rd.mkdir(mode=448)
probe = json.loads(tool('target', 'probe', ['--root', rd]))
require(probe['target'] == target and probe['canCutover'] is False and ('docker_unverified' in probe['conflicts']), 'invalid profile')
emit(probe={k: probe[k] for k in ('os', 'osVersion', 'conflicts', 'missing', 'arch', 'canCutover')})
options = ['--mode', 'rehearsal', '--root', rd, '--kit', W / 'kit', '--publisher', pub, '--authority', authority, '--source', a['source'], '--sha256', a['kit']]
expiry = ['--expires', str(a['expires'])]
raw = tool('bootstrap', 'propose', options + expiry)
keyargs = sign_request('boot', raw)
br = tool('bootstrap', 'install', options + keyargs)
receipt = json.loads(br)
require(receipt['phase'] == 'isolated-boot-verified' and receipt['canCutover'] is False and (receipt['approval'] == sha(raw)), 'bad boot')
require(tool('bootstrap', 'install', options + keyargs) == br, 'non-idempotent boot')
emit(boot=receipt, repeated=True)
profiles = W / 'guest-profiles'
profiles.write_text(json.dumps([dict(uid=u, timeZone='Asia/Taipei', catchupMinutes=15, seedDefaults=False) for u in (2, 5)]))
for edition in ('selfhost-miss', 'commercial-miss', 'selfhost-ok', 'commercial-ok'):
    base = W / edition
    dest = W / ('stage-' + edition)
    dest.mkdir(mode=448)
    args = ['--mode', 'rehearsal', '--root', dest, '--context', base / 'context', '--publisher', pub, '--authority', authority, '--bundle', base / 'bundle', '--baseline', base / 'baseline', '--kit-root', rd, '--kit-publisher', pub, '--kit-sha256', a['kit']]
    args += ['--cron-window', base / 'timers', '--cron-signature', base / 'timers.sig', '--cron-policy', profiles]

    def cli(verb, extra, **kw):
        return tool('target', verb, args + extra, installed=True, **kw)
    # A differently configured target must fail before approval.
    mismatch = W / 'different-profiles'
    mismatch.write_text(profiles.read_text().replace('Asia/Taipei', 'UTC'))
    tool('target', 'propose', args[:-1] + [mismatch] + expiry, installed=True, expect=False)
    req = cli('propose', expiry)
    signed = sign_request(edition, req)
    bad = W / (edition + '.bad')
    bad.write_bytes(b'0' * 64)
    neg = json.loads(cli('prepare', signed[:-1] + [bad], expect=False))
    require(not any(dest.iterdir()), 'invalid signature left state')
    first = cli('prepare', signed)
    require(json.loads(first)['phase'] == 'prepared' and cli('prepare', signed) == first, 'resume failure')
    body = cli('rehearse', signed)
    rec = json.loads(body)
    require(rec['phase'] == 'restored' and rec['canCutover'] is False and (rec['job'] == sha(req)), 'invalid restore')
    data = rec['rehearsal']
    require(data['network'] == 'loopback-only' and data['externalWrites'] == 'disabled' and (data['outbox']['clear'] is True), 'unexpected state')
    require(cli('rehearse', signed) == body, 'replayed receipt')
    files = sorted((dest / 'snapshot/payload/volumes').glob('*/*/data-file'))
    require(len(files) == 10 and all((x.read_text() == x.parts[-3] + '-' + x.parts[-2] for x in files)), 'ten volumes')
    # Equal length and timestamps do not make a valid restored volume.
    f = files[0]
    stat = f.stat()
    v = f.read_bytes()
    f.write_bytes(bytes([v[0] ^ 1]) + v[1:])
    os.utime(f, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    corrupt = json.loads(cli('rehearse', signed, expect=False))
    require(f.read_bytes() != v and (dest / 'state.json').exists(), 'silent replacement')
    emit(edition=edition, receipt=rec, badSignature=neg.get('rejected'), damaged=corrupt.get('rejected'), repeated=True, volumes=len(files))
require(not P('/run/postgresql').exists() and (not P('/var/lib/postgresql').exists()), 'host isolation drift')
metric = {key: (cg / key).read_text().strip() for key in ('memory.events', 'cpu.stat', 'pids.events', 'io.stat', 'memory.peak', 'pids.peak') if (cg / key).exists()}
emit(done=True, statistics=metric)
