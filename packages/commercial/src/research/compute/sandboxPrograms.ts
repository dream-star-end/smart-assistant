// Fixed programs, never interpolated with a user's script. Docker launches them
// under two different unprivileged identities in one *private* PID/network NS.
// Neither needs CAP_SETUID. PID 1 remains alive if the scheduling process exits.
import { executionSeconds as SCIENCE_MAX_SECONDS, csvBytes as MAX_CSV_BYTES } from "./limits.js";
export { SCIENCE_MAX_SECONDS, MAX_CSV_BYTES };
export const MAX_HANDOFF_BYTES = 7 * MAX_CSV_BYTES; // Includes JSON escaping.

export const supervisor = String.raw`
import os, signal, socket, sys, time

started = time.monotonic()
# Only applies before the duty process connects and receives its request.
signal.signal(signal.SIGALRM, lambda *_: os._exit(70))
signal.alarm(90)
listener = socket.socket(socket.AF_UNIX)
listener.bind("\0oc.science")
listener.listen(1)
payload = sys.stdin.buffer.readline(${MAX_HANDOFF_BYTES + 1})
if not payload.endswith(b"\n"):
    sys.exit(70)
conn, _ = listener.accept()
listener.close()
conn.sendall(payload)
del payload
conn.shutdown(socket.SHUT_WR)
signal.signal(signal.SIGALRM, lambda *_: os._exit(124))
signal.setitimer(signal.ITIMER_REAL, max(.001, ${SCIENCE_MAX_SECONDS} - (time.monotonic() - started)))
print("P0", flush=True)
# Bound the supervisor output even if the worker misbehaves or is killed.
stream = conn.makefile("rb")
left = 2 * 1024 * 1024
while left > 0:
    line = stream.readline(8193)
    if not line.endswith(b"\n") or len(line) > 8192:
        break
    left -= len(line)
    if line.startswith((b"P", b"D", b"E", b"Z")):
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
        if line[:1] in (b"E", b"Z"):
            sys.exit(0 if line.startswith(b"Z") else 1)
sys.exit(1)
`;

// Run in a detached exec, never via a shell. Only the bootstrap sees the
// socket; child descriptors are closed and job output is not the Docker log.
export const bootstrap = String.raw`
import base64, json, os, re, socket, stat, subprocess, time

sock = socket.socket(socket.AF_UNIX)
for i in range(300):
    try:
        sock.connect("\0oc.science")
        break
    except ConnectionRefusedError:
        time.sleep(.05)
req = json.loads(sock.makefile("rb").readline(${MAX_HANDOFF_BYTES + 1}))
def report(kind, data):
    sock.sendall(kind + data + b"\n")

def run():
    python = req["engine"] == "python"
    name = "job.py" if python else "job.m"
    with open(name, "x", encoding="utf8") as f:
        f.write(req["script"])
    with open("params.json", "x", encoding="utf8") as f:
        json.dump(req["params"], f, allow_nan=False)
    if req.get("inputCsv") is not None:
        with open("input.csv", "x", encoding="utf8") as f:
            f.write(req["inputCsv"])
    env = dict(HOME="/tmp", PATH="/usr/local/bin:/usr/bin:/bin", LANG="C.UTF-8",
               OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1", MKL_NUM_THREADS="1",
               MPLBACKEND="Agg", OCTAVE_HISTFILE="/dev/null")
    cmd = (["/usr/bin/python3", "-I", "-B", "-u", name] if python else
           ["/usr/bin/octave-cli", "-qf", "--no-history", name])
    child = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, env=env, close_fds=True)
    progress = 0
    tail = b""
    while True:
        row = child.stdout.readline(4096)
        if not row:
            break
        tail = (tail + row)[-2048:]
        pct = re.fullmatch(rb"PROGRESS\s+([0-9]{1,3})%?\s*", row)
        if pct and progress < int(pct[1]) < 100:
            progress = int(pct[1])
            report(b"P", str(progress).encode())
    if child.wait():
        report(b"E", base64.b64encode(tail or b"Script exited with a non-zero status"))
        return
    fd = os.open("result.csv", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("result.csv is not a regular file")
        data = f.read(${MAX_CSV_BYTES + 1})
    if not data or len(data) > ${MAX_CSV_BYTES}:
        raise ValueError("result.csv must be nonempty and at most 1 MiB")
    data.decode("utf8")
    for i in range(0, len(data), 4095):
        report(b"D", base64.b64encode(data[i:i+4095]))
    report(b"Z", str(len(data)).encode())

try:
    run()
except Exception as e:
    report(b"E", base64.b64encode(str(e).encode("utf8", "replace")[:2048]))
`;
