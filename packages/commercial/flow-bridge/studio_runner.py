"""Fixed, unprivileged program run in the personal container. No master credentials."""
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time


def browser(program, job, root):
    script = root / "action.js"
    # Only generated paths and JSON data enter the pinned program. No shell, daemon
    # overrides or profile selection. The normal oc-browser takeover lock applies.
    script.write_text("async page => {\n" + program + "\nreturn studioBrowser(page, " +
                      json.dumps(job, ensure_ascii=True) + ")\n}")
    env = {**os.environ, "OPENCLAUDE_AGENT_ID": "studio-flow", "OC_AGENT_ID": "studio-flow"}
    env.pop("OPENCLAUDE_LIVE_BROWSER_INTERNAL", None)
    remaining = job["deadline"] / 1000 - time.time()
    if remaining <= 0:
        return {"code": "SETUP"}
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        proc = subprocess.run(["/usr/local/bin/oc-browser", "run-code", "--filename", str(script), "--raw"],
                              stdin=subprocess.DEVNULL, stdout=out, stderr=err, env=env, timeout=remaining)
        if proc.returncode:
            err.seek(0)
            message = err.read(2048)
            if b"under human takeover" in message:
                return {"code": "BUSY"}
            if b"not open" in message or b"not running" in message:
                return {"code": "LOGIN"}
            return {"code": "UNCERTAIN" if job["step"] != "prepare" else "LOGIN"}
        out.seek(0)
        return json.loads(out.read(4096))


def main():
    os.umask(0o077)
    stream = sys.stdin.buffer
    req = json.loads(stream.readline(256 * 1024))
    job = req["job"]
    with tempfile.TemporaryDirectory(dir="/home/agent/.openclaude") as directory:
        root = Path(directory)
        for i, src in enumerate(job["inputs"]):
            if job["step"] == "prepare":
                path = root / ("source-%d.%s" % (i, src["ext"]))
                data = stream.read(src["size"])
                if len(data) != src["size"]:
                    raise ValueError()
                path.write_bytes(data)
                src["file"] = str(path)
        dest = root / "media"
        job["dest"] = str(dest)
        result = browser(req["program"], job, root)
        print(json.dumps(result), flush=True)
        if result.get("code") == "OK" and job["step"] == "collect":
            with os.fdopen(os.open(dest, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
                info = os.fstat(f.fileno())
                if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= req["maxBytes"]:
                    raise ValueError()
                shutil.copyfileobj(f, sys.stdout.buffer)


if __name__ == "__main__":
    main()
