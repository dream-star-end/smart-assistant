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
EXT = re.compile(r"[a-zA-Z0-9]{1,8}")
LANDING = "https://flow.google.com/"
FLOW_TAB = re.compile(
    r"^- (\d+): \(current\) .*?\(https://flow\.google\.com/project/[a-zA-Z0-9_-]{8,128}(?:/chat/new)?/?(?:\?[^)]*)?\)$"
)


def browser_env(slot=None):
    if slot is not None and (type(slot) is not int or not 1 <= slot <= 4):
        raise ValueError("Invalid service slot")
    name = "flow-pool-%d" % slot if slot is not None else "studio-flow"
    env = {**os.environ, "OPENCLAUDE_AGENT_ID": name, "OC_AGENT_ID": name}
    env.pop("OPENCLAUDE_LIVE_BROWSER_INTERNAL", None)
    return env


def _parse_sections(text):
    sections = {}
    current = None
    in_fence = False
    for line in text.splitlines():
        if line.startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        if line.startswith("### "):
            current = line[4:].strip()
            sections.setdefault(current, [])
        elif current is not None:
            sections[current].append(line)
    return sections


def clear_stale_file_chooser(deadline, slot):
    """Self-heal a pooled slot wedged by an orphaned fileChooser modal from a killed prepare."""
    if slot is None:
        return None
    remaining = deadline / 1000 - time.time()
    if remaining < 3:
        return None
    env = browser_env(slot)
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        proc = subprocess.run(["/usr/local/bin/oc-browser", "tab-list"], env=env,
                              stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                              timeout=min(remaining, 15))
        out.seek(0)
        err.seek(0)
        stderr = err.read(2048)
        if proc.returncode:
            return "BUSY" if b"under human takeover" in stderr else None
        sections = _parse_sections(out.read(16384).decode("utf-8", "replace"))
    modal_lines = [line.strip() for line in sections.get("Modal state", []) if line.strip().startswith("- ")]
    if not modal_lines or any(not line.startswith("- [File chooser]:") for line in modal_lines):
        return None
    stuck_idx = None
    for line in sections.get("Result", []):
        m = FLOW_TAB.match(line.strip())
        if m:
            stuck_idx = m.group(1)
            break
    if stuck_idx is None:
        return None
    for argv in (["/usr/local/bin/oc-browser", "tab-new", LANDING, "--raw"],
                 ["/usr/local/bin/oc-browser", "tab-close", stuck_idx, "--raw"]):
        remaining = deadline / 1000 - time.time()
        if remaining < 2:
            return None
        with tempfile.TemporaryFile() as err:
            proc = subprocess.run(argv, env=env, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=err, timeout=min(remaining, 15))
            if proc.returncode:
                err.seek(0)
                return "BUSY" if b"under human takeover" in err.read(2048) else None
    return "OK"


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
        return {"code": "SETUP", "stage": "resume", "reason": "RESUME_TIMEOUT"}
    env = {**browser_env(slot), "OPENCLAUDE_BROWSER_OPEN_IF_IDLE": "1"}
    with tempfile.TemporaryFile() as err:
        try:
            rc = subprocess.run(["/usr/local/bin/oc-browser", "open", url, "--raw"], env=env,
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err,
                                timeout=min(remaining, 45)).returncode
        except subprocess.TimeoutExpired:
            return {"code": "SETUP", "stage": "resume", "reason": "RESUME_TIMEOUT"}
        if rc:
            err.seek(0)
            return {"code": "BUSY" if b"under human takeover" in err.read(2048) else "SETUP"}
    # Recovery never receives a prompt, source, submit permit or arbitrary URL.
    task = dict(step="resume", saved=saved, deadline=deadline)
    if slot is not None:
        task["slot"] = slot
    try:
        result = browser(program, task, root)
        if slot is not None and result.get("code") == "MODAL":
            cleared = clear_stale_file_chooser(deadline, slot)
            if cleared == "BUSY":
                return {"code": "BUSY"}
            if cleared == "OK":
                result = browser(program, task, root)
    except subprocess.TimeoutExpired:
        return {"code": "SETUP", "stage": "resume", "reason": "RESUME_TIMEOUT"}
    if result.get("code") != "PROJECT":
        code = result.get("code")
        if code in ("BUSY", "LOGIN"):
            reply = {"code": code}
            if code == "BUSY" and result.get("stage") in ("resume", "editor"):
                reply["stage"] = result["stage"]
            return reply
        reply = {"code": "SETUP"}
        if code == "SETUP":
            if result.get("stage") in ("resume", "editor"):
                reply["stage"] = result["stage"]
            if result.get("reason") == "RESUME_TIMEOUT":
                reply["reason"] = "RESUME_TIMEOUT"
        return reply
    project = result.get("project")
    if not isinstance(project, str) or not PROJECT.fullmatch(project):
        return {"code": "SETUP"}
    if slot is None and project != saved:
        tmp = root / "bookmark"
        tmp.write_text(project)
        tmp.chmod(0o600)
        os.replace(tmp, bookmark)
    return result


def browser(program, job, root, allow_empty=False):
    script = root / "action.js"
    # Only generated paths and JSON data enter the pinned program. No shell, daemon
    # overrides or profile selection. The normal oc-browser takeover lock applies.
    script.write_text("async page => {\n" + program + "\nreturn studioBrowser(page, " +
                      json.dumps(job, ensure_ascii=True) + ")\n}")
    env = browser_env(job.get("slot"))
    remaining = job["deadline"] / 1000 - time.time()
    if remaining <= 0:
        return ({"code": "SETUP", "stage": "resume", "reason": "RESUME_TIMEOUT"}
                if job["step"] == "resume" else {"code": "SETUP"})
    pre_submit = job["step"] == "resume" or job["step"].startswith("prepare")
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        proc = subprocess.run(["/usr/local/bin/oc-browser", "run-code", "--filename", str(script), "--raw"],
                              stdin=subprocess.DEVNULL, stdout=out, stderr=err, env=env, timeout=remaining)
        out.seek(0)
        err.seek(0)
        if proc.returncode:
            message = err.read(2048) + b"\n" + out.read(2048)
            if b"under human takeover" in message:
                return {"code": "BUSY"}
            if b"not open" in message or b"not running" in message:
                return {"code": "LOGIN"}
            if b"does not handle the modal state" in message:
                return {"code": "MODAL" if pre_submit else "UNCERTAIN"}
            # Playwright CLI also auto-saves downloads. A failed download can
            # reject run-code itself, even if studioBrowser caught the error.
            # Discard this command's entire temp directory, never salvage bytes
            # or parse page text as a success. Only the parent can retry collect.
            if job["step"] == "collect":
                return {"code": "RETRY", "stage": "driver"}
            return {"code": "SETUP" if pre_submit else "UNCERTAIN"}
        raw = out.read(4096).strip()
        if allow_empty and not raw:
            return {"code": "PICKER"}
        if not raw:
            return {"code": "SETUP" if pre_submit else "UNCERTAIN"}
        return json.loads(raw)


def upload_file(path, deadline, slot=None):
    """Feed a local source file through Playwright CLI's modal-clearing upload command."""
    remaining = deadline / 1000 - time.time()
    if remaining <= 0:
        return {"code": "SETUP"}
    env = browser_env(slot)
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        proc = subprocess.run(["/usr/local/bin/oc-browser", "upload", path, "--raw"],
                              stdin=subprocess.DEVNULL, stdout=out, stderr=err, env=env,
                              timeout=min(remaining, 25))
        if proc.returncode:
            out.seek(0)
            err.seek(0)
            message = err.read(2048) + b"\n" + out.read(2048)
            if b"under human takeover" in message:
                return {"code": "BUSY"}
            if b"not open" in message or b"not running" in message:
                return {"code": "LOGIN"}
            return {"code": "SETUP"}
    return {"code": "UPLOADED"}


def prepare_with_uploads(program, job, root):
    """Split prepare around Playwright CLI's fileChooser modal boundary."""
    def failed(result, phase):
        code = result.get("code")
        reply = {"code": code if code in ("BUSY", "LOGIN", "CONSENT") else "SETUP",
                 "phase": phase, "stage": result.get("stage"), "returned": result.get("returned") is True}
        if (job.get("slot") and code == "SETUP" and reply["stage"] == "credits" and
                result.get("reason") in ("QUOTE_UNREADABLE", "QUOTE_OVER_CAP", "QUOTE_CHANGED")):
            reply["reason"] = result["reason"]
        return reply

    begin = browser(program, {**job, "step": "prepare_begin"}, root)
    if begin.get("code") != "PREFLIGHT":
        return failed(begin, "begin")
    for i, src in enumerate(job["inputs"]):
        role = {"initial_frame": "first", "end_frame": "end"}.get(src.get("role"), "source")
        opened = browser(program, {**job, "step": "prepare_open_picker", "index": i}, root, allow_empty=True)
        if (opened.get("code") == "REUSED" and job.get("slot") and i == 1 and
                role == "end" and src.get("sameAsFirst") is True):
            # The picker selected the first upload for this slot. Still require
            # a separate second attachment, just as after a real upload.
            src["reused"] = True
        elif opened.get("code") == "PICKER":
            uploaded = upload_file(src["file"], job["deadline"], job.get("slot"))
            if uploaded.get("code") != "UPLOADED":
                return failed(uploaded, role + "_upload")
        else:
            return failed(opened, role + "_picker")
        attached = browser(program, {**job, "step": "prepare_wait_upload", "index": i}, root)
        if attached.get("code") != "UPLOADED":
            return failed(attached, role + "_attach")
    result = browser(program, {**job, "step": "prepare_finish"}, root)
    return result if result.get("code") == "READY" else failed(result, "finish")


def main():
    os.umask(0o077)
    stream = sys.stdin.buffer
    req = json.loads(stream.readline(256 * 1024))
    job = req["job"]
    with tempfile.TemporaryDirectory(dir=HOME) as directory:
        root = Path(directory)
        tag = re.sub(r"[^a-zA-Z0-9]", "", str(job.get("marker") or ""))[:8]
        prefix = ("source-%s-" % tag) if tag else "source-"
        for i, src in enumerate(job["inputs"]):
            if job["step"] == "prepare":
                ext = str(src.get("ext") or "")
                if not EXT.fullmatch(ext):
                    raise ValueError()
                name = "%s%d.%s" % (prefix, i, ext)
                path = root / name
                data = stream.read(src["size"])
                if len(data) != src["size"]:
                    raise ValueError()
                path.write_bytes(data)
                src["file"] = str(path)
                src["name"] = name
        dest = root / "media"
        job["dest"] = str(dest)
        if job["step"] == "prepare":
            resumed = restore(req["program"], job["deadline"], root, job.get("slot"))
            if resumed["code"] != "PROJECT":
                print(json.dumps({**resumed, "phase": "resume"}), flush=True)
                return
            job["project"] = resumed["project"]
            if job["inputs"]:
                result = prepare_with_uploads(req["program"], job, root)
                print(json.dumps(result), flush=True)
                return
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
