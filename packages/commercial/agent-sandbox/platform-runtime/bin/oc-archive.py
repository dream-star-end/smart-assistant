#!/usr/bin/python3 -I
"""Recall one generated file through the local V5 container bridge."""
import http.client
import ipaddress
import json
import os
from pathlib import Path
import signal
import stat
import sys


# Pin the installed bundle revision, never the moving current link. This
# standalone command has no siblings and never resolves user data under it.
SELF_ROOT = Path(__file__).resolve().parent.parent
HOME = Path("/home/agent/.openclaude")
PREFIX = "/home/agent/.openclaude/generated/"
ROUTES = Path("/proc/net/route")
ENDPOINT = "/internal/v3/artifact-blobs/recall-generated"
PORT = 18892
MAX_REPLY = 4096


def _relative(path):
    if not path.startswith(PREFIX):
        raise ValueError
    parts = path[len(PREFIX):].split("/")
    if (len(parts) > 31 or len(("generated/" + "/".join(parts)).encode("utf-16-le")) > 2048
            or any(not s or s.startswith(".") or len(s.encode("utf-8")) > 255 for s in parts)
            or not path.isprintable() or any(c in "\\*?[]" for c in path)):
        raise ValueError
    return ("generated", *parts)


def _open_file(parts, *, allow_hardlinks=False):
    # Resolve every component relative to a pinned, non-symlink directory.
    # Only a genuine ENOENT is eligible for a recall. Do not open special files.
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    parent = os.open("/", flags)
    try:
        for part in (*HOME.parts[1:], *parts[:-1]):
            child = os.open(part, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        name = parts[-1]
        before = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode) or (not allow_hardlinks and before.st_nlink != 1):
            raise ValueError
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY,
                     dir_fd=parent)
        current = os.fstat(fd)
        if (not os.path.samestat(before, current)
                or (not allow_hardlinks and current.st_nlink != 1)
                or not stat.S_ISREG(current.st_mode) or not current.st_mode & 0o444):
            os.close(fd)
            raise ValueError
        return fd
    finally:
        os.close(parent)


def _present(parts):
    try:
        fd = _open_file(parts, allow_hardlinks=True)
    except FileNotFoundError:
        return False
    os.close(fd)  # Verify readability without consuming file contents.
    return True


def _bridge():
    # entrypoint.ts provisions this pair on boot. Never accept overrides
    # from the invoking shell, and never send a bearer to an arbitrary URL.
    with os.fdopen(_open_file(("container-auth.json",)), "rb") as stream:
        info = os.fstat(stream.fileno())
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError
        raw = stream.read(16385)
    if len(raw) > 16384:
        raise ValueError
    auth = json.loads(raw)
    token = auth["containerToken"]
    if not isinstance(token, str) or not token or not all(33 <= ord(c) <= 126 for c in token):
        raise ValueError
    # v3supervisor builds the V5 internal URL from this container's gateway.
    # Fail closed on alternate or ambiguous routes. Never use DNS or a proxy.
    gateways = []
    for line in ROUTES.read_text(encoding="ascii").splitlines()[1:]:
        row = line.split()
        if row[1] == row[7] == "00000000" and int(row[3], 16) & 3 == 3:
            gateways.append(ipaddress.IPv4Address(int(row[2], 16).to_bytes(4, sys.byteorder)))
    if len(gateways) != 1:
        raise ValueError
    addr = gateways[0]
    if (not addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_unspecified
            or auth["masterBaseUrl"] != f"http://{addr}:{PORT}"):
        raise ValueError
    return str(addr), token


def _request(path):
    host, token = _bridge()
    conn = http.client.HTTPConnection(host, PORT, timeout=125)
    try:
        body = json.dumps({"containerPath": path}, ensure_ascii=False).encode("utf-8")
        conn.request("POST", ENDPOINT, body=body,
                     headers={"Content-Type": "application/json", "Authorization": "Bearer " + token})
        response = conn.getresponse()
        if response.status != 200:
            return False, response.status
        data = response.read(MAX_REPLY + 1)
        if len(data) > MAX_REPLY:
            return False, None
        result = json.loads(data)
        ok = (isinstance(result, dict) and result.get("ok") is True and
              result.get("status") in ("rehydrated", "already_present"))
        return ok, (200 if ok else None)
    finally:
        conn.close()


def _error_message(status):
    if status == 429:
        return "归档召回服务繁忙，请稍后重试。"
    if status == 503:
        return "归档召回服务暂不可用，请稍后重试。"
    if status == 403:
        return "当前路径不允许通过归档召回。"
    return "未能确认文件可用，请核对路径和归档状态。"


def main(args):
    if len(args) != 2 or args[0] != "recall":
        print("用法：oc-archive recall " + PREFIX + "文件名", file=sys.stderr)
        return 2
    path = args[1]
    try:
        parts = _relative(path)
    except ValueError:
        print("请指定 generated 内单个非隐藏文件的规范绝对路径。", file=sys.stderr)
        return 2
    status = None
    try:
        if _present(parts):
            print(path)
            return 0
        ok, status = _request(path)
        if ok and _present(parts):
            print(path)
            return 0
    except Exception:
        # Bridge exceptions can carry raw headers or response content.
        pass
    print(_error_message(status), file=sys.stderr)
    return 1


def _timeout(*_):
    raise TimeoutError


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, _timeout)
    signal.alarm(130)
    sys.exit(main(sys.argv[1:]))
