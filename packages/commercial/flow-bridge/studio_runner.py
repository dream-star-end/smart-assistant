"""Fixed, unprivileged program run in the personal container. No master credentials."""
import hashlib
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
PLAYWRIGHT_DIR_NAME = ".playwright-cli"
RUNNER_TMP_PREFIX = ".studio-flow-tmp-"
STALE_ARTIFACT_SEC = 600
_PARTIAL_DOWNLOAD_EXTS = frozenset({".crdownload", ".part", ".tmp"})
_MEDIA_DOWNLOAD_EXTS = frozenset({
    ".mp4", ".webm", ".mov", ".m4v",
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg",
    ".wav", ".mp3", ".ogg",
}) | _PARTIAL_DOWNLOAD_EXTS
_SNAPSHOT_PREFIXES = ("page-", "console-", "network-", "trace-")
_SNAPSHOT_EXTS = frozenset({".yml", ".yaml", ".log", ".txt", ".json", ".zip"})
PROJECT = re.compile(r"[a-zA-Z0-9_-]{8,128}")
EXT = re.compile(r"[a-zA-Z0-9]{1,8}")
LANDING = "https://flow.google.com/"
FLOW_TAB = re.compile(
    r"^- (\d+): \(current\) .*?\(https://flow\.google\.com/project/[a-zA-Z0-9_-]{8,128}(?:/chat/new)?/?(?:\?[^)]*)?\)$"
)


def _is_playwright_media(name):
    return Path(name).suffix.lower() in _MEDIA_DOWNLOAD_EXTS


def _is_playwright_snapshot(name):
    lower = name.lower()
    return lower.startswith(_SNAPSHOT_PREFIXES) and Path(lower).suffix in _SNAPSHOT_EXTS


def _safe_unlink(path):
    try:
        if os.path.islink(path):
            return False
        os.unlink(path)
        return True
    except OSError:
        return False


def _snapshot_playwright_dir(pw_dir):
    """Record regular non-symlink files currently present in .playwright-cli/."""
    snap = {}
    try:
        if pw_dir.is_symlink() or not pw_dir.is_dir():
            return snap
        with os.scandir(pw_dir) as it:
            for entry in it:
                try:
                    if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                    snap[entry.name] = (st.st_mtime_ns, st.st_size)
                except OSError:
                    continue
    except OSError:
        pass
    return snap


def _file_sha256(path, expected_size):
    """Compute SHA-256 of a regular non-symlink file if its size matches expected_size."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "rb") as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size != expected_size:
                return None
            h = hashlib.sha256()
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                h.update(chunk)
            return h.hexdigest()
    except OSError:
        return None


def _cleanup_playwright_artifacts(
    pw_dir,
    *,
    before=None,
    expected_size=None,
    expected_sha256=None,
    single_lane=False,
    remove_partials=False,
    remove_new_media=False,
    stale_sec=STALE_ARTIFACT_SEC,
    now=None,
):
    """Clean provably-owned Flow downloads and stale .playwright-cli/ artifacts.

    Because pooled slots 1..4 share .playwright-cli/, multi-slot runs (single_lane=False)
    NEVER delete another concurrent slot's fresh snapshots, fresh partial downloads, or
    different-content media files; immediate deletion requires exact (size, sha256) proof.
    """
    removed = []
    ts = time.time() if now is None else now
    try:
        if pw_dir.is_symlink() or not pw_dir.is_dir():
            return removed
        with os.scandir(pw_dir) as it:
            for entry in it:
                try:
                    if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                is_new = before is not None and before.get(entry.name) != (st.st_mtime_ns, st.st_size)
                age = ts - st.st_mtime
                should_delete = False
                if _is_playwright_snapshot(entry.name):
                    should_delete = age >= stale_sec or (single_lane and is_new)
                elif _is_playwright_media(entry.name):
                    if age >= stale_sec:
                        should_delete = True
                    elif is_new:
                        ext = Path(entry.name).suffix.lower()
                        if (
                            expected_size is not None
                            and expected_sha256 is not None
                            and st.st_size == expected_size
                            and _file_sha256(entry.path, expected_size) == expected_sha256
                        ):
                            should_delete = True
                        elif single_lane and remove_partials and ext in _PARTIAL_DOWNLOAD_EXTS:
                            should_delete = True
                        elif single_lane and remove_new_media:
                            should_delete = True
                if should_delete and _safe_unlink(entry.path):
                    removed.append(entry.name)
    except OSError:
        pass
    return removed


def _cleanup_stale_runner_temps(home, current_root=None, stale_sec=STALE_ARTIFACT_SEC, now=None):
    """Remove orphaned studio_runner temp directories left behind by killed runs."""
    removed = []
    ts = time.time() if now is None else now
    current_name = current_root.name if current_root is not None else None
    try:
        if home.is_symlink() or not home.is_dir():
            return removed
        with os.scandir(home) as it:
            for entry in it:
                if not entry.name.startswith(RUNNER_TMP_PREFIX) or entry.name == current_name:
                    continue
                try:
                    if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                    if ts - st.st_mtime >= stale_sec:
                        shutil.rmtree(entry.path, ignore_errors=True)
                        removed.append(entry.name)
                except OSError:
                    continue
    except OSError:
        pass
    return removed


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
    pw_dir = HOME / PLAYWRIGHT_DIR_NAME
    with tempfile.TemporaryDirectory(dir=HOME, prefix=RUNNER_TMP_PREFIX) as directory:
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
            _cleanup_stale_runner_temps(HOME, current_root=root)
            _cleanup_playwright_artifacts(pw_dir)
            resumed = restore(req["program"], job["deadline"], root, job.get("slot"))
            if resumed["code"] != "PROJECT":
                print(json.dumps({**resumed, "phase": "resume"}), flush=True)
                return
            job["project"] = resumed["project"]
            if job["inputs"]:
                result = prepare_with_uploads(req["program"], job, root)
                print(json.dumps(result), flush=True)
                return
        before_collect = None
        if job["step"] == "collect":
            # Entry / RETRY cleanup: discard any leftover temp artifacts without touching
            # bookmarks or active browser tabs so breakpoint resume stays intact.
            _safe_unlink(dest)
            _cleanup_stale_runner_temps(HOME, current_root=root)
            _cleanup_playwright_artifacts(pw_dir)
            before_collect = _snapshot_playwright_dir(pw_dir)
        result = browser(req["program"], job, root)
        single_lane = job.get("slot") is None
        if job["step"] == "collect" and result.get("code") == "OK":
            print(json.dumps(result), flush=True)
            delivered_size = None
            delivered_sha256 = None
            try:
                with os.fdopen(os.open(dest, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
                    info = os.fstat(f.fileno())
                    if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= req["maxBytes"]:
                        raise ValueError()
                    delivered_size = info.st_size
                    hasher = hashlib.sha256()
                    while True:
                        chunk = f.read(65536)
                        if not chunk:
                            break
                        hasher.update(chunk)
                        sys.stdout.buffer.write(chunk)
                    delivered_sha256 = hasher.hexdigest()
            finally:
                _safe_unlink(dest)
                _cleanup_playwright_artifacts(
                    pw_dir,
                    before=before_collect,
                    expected_size=delivered_size,
                    expected_sha256=delivered_sha256,
                    single_lane=single_lane,
                    remove_partials=single_lane,
                )
            return
        if job["step"] == "collect" and result.get("code") != "WAIT":
            _safe_unlink(dest)
            _cleanup_playwright_artifacts(
                pw_dir,
                before=before_collect,
                single_lane=single_lane,
                remove_partials=single_lane,
                remove_new_media=(single_lane and result.get("code") == "RETRY"),
            )
        print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
