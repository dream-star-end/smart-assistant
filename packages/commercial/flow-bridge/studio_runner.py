"""Fixed, unprivileged program run in the personal container. No master credentials."""
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time


HOME = Path("/home/agent/.openclaude")
PROJECT = re.compile(r"[a-zA-Z0-9_-]{8,128}")
LANDING = "https://flow.google.com/"


def browser_env(slot=None):
    if slot is not None and (type(slot) is not int or not 1 <= slot <= 4):
        raise ValueError("Invalid service slot")
    name = "flow-pool-%d" % slot if slot is not None else "studio-flow"
    env = {**os.environ, "OPENCLAUDE_AGENT_ID": name, "OC_AGENT_ID": name}
    env.pop("OPENCLAUDE_LIVE_BROWSER_INTERNAL", None)
    return env


def restore(program, deadline, root, slot=None):
    """Wake only on prepare; the CLI atomically preserves a live tab under its lock."""
    bookmark = HOME / ".studio-flow-project"
    saved = None
    if slot is None and bookmark.exists():
        if bookmark.is_symlink() or not bookmark.is_file() or bookmark.stat().st_size > 128:
            return {"code": "SETUP"}
        saved = bookmark.read_text()
        if not PROJECT.fullmatch(saved):
            return {"code": "SETUP"}
    url = LANDING + ("project/" + saved if saved else "")
    remaining = deadline / 1000 - time.time()
    if remaining < 3:
        return {"code": "SETUP"}
    env = {**browser_env(slot), "OPENCLAUDE_BROWSER_OPEN_IF_IDLE": "1"}
    with tempfile.TemporaryFile() as err:
        rc = subprocess.run(["/usr/local/bin/oc-browser", "open", url, "--raw"], env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err,
                            timeout=min(remaining, 45)).returncode
        if rc:
            err.seek(0)
            return {"code": "BUSY" if b"under human takeover" in err.read(2048) else "SETUP"}
    # Recovery never receives a prompt, source, submit permit or arbitrary URL.
    task = dict(step="resume", saved=saved, deadline=deadline)
    if slot is not None:
        task["slot"] = slot
    result = browser(program, task, root)
    if result.get("code") != "PROJECT":
        return result if result.get("code") in ("BUSY", "LOGIN") else {"code": "SETUP"}
    project = result.get("project")
    if not isinstance(project, str) or not PROJECT.fullmatch(project):
        return {"code": "SETUP"}
    if slot is None and project != saved:
        tmp = root / "bookmark"
        tmp.write_text(project)
        tmp.chmod(0o600)
        os.replace(tmp, bookmark)
    return result


def browser(program, job, root):
    script = root / "action.js"
    # Only generated paths and JSON data enter the pinned program. No shell, daemon
    # overrides or profile selection. The normal oc-browser takeover lock applies.
    script.write_text("async page => {\n" + program + "\nreturn studioBrowser(page, " +
                      json.dumps(job, ensure_ascii=True) + ")\n}")
    env = browser_env(job.get("slot"))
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
    with tempfile.TemporaryDirectory(dir=HOME) as directory:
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
        if job["step"] == "prepare":
            resumed = restore(req["program"], job["deadline"], root, job.get("slot"))
            if resumed["code"] != "PROJECT":
                print(json.dumps(resumed), flush=True)
                return
            job["project"] = resumed["project"]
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
