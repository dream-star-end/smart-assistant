"""Cold, local Docker engine. Only creates absent volumes on an empty, fenced machine."""
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import socket
import stat
import struct

from inspect_source import VOLUME, when
from snapshot import canonical, check, digest
from volume_proof import no_mounts

ROOT = Path("/var/lib/docker/volumes")
SOCKET = Path("/run/docker.sock")
LIMIT = 8 << 20


def endpoint():
    st = SOCKET.lstat()
    check(SOCKET.resolve() == SOCKET and stat.S_ISSOCK(st.st_mode)
          and st.st_uid == 0 and not st.st_mode & 0o007, "unsafe local Docker socket")
    return st.st_dev, st.st_ino


class Local(HTTPConnection):
    def connect(self):
        before = endpoint()
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(20)
        self.sock.connect(str(SOCKET))
        peer = self.sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        check(struct.unpack("3i", peer)[1] == 0 and before == endpoint(), "Docker peer changed")


def request(path, create=None):
    check((path in ("/info", "/volumes") and create is None) or
          (path == "/volumes/create" and create is not None), "unknown engine operation")
    client = Local("localhost", timeout=20)
    try:
        data = canonical(create) if create is not None else None
        client.request("POST" if data else "GET", "/v1.45"+path, body=data,
                       headers={"Content-Type":"application/json", "Connection":"close"})
        reply = client.getresponse()
        check(reply.status == (201 if data else 200), "Docker refused request; inspect state")
        raw = reply.read(LIMIT+1)
        check(0 < len(raw) <= LIMIT, "invalid Docker response size")
        return json.loads(raw)
    finally:
        client.close()


def location():
    for item in (ROOT.parent, ROOT):
        st = item.lstat()
        check(item.resolve() == item and stat.S_ISDIR(st.st_mode)
              and st.st_uid == 0 and not st.st_mode & 0o022, "unsafe Docker data root")
    no_mounts(ROOT)
    info = request("/info")
    check(info["DockerRootDir"] == str(ROOT.parent) and info["Containers"] == 0
          and info["Swarm"]["LocalNodeState"] == "inactive"
          and "local" in info["Plugins"]["Volume"]
          and not any("rootless" in x or "userns" in x for x in info["SecurityOptions"])
          and info["ID"] and info["ServerVersion"], "dedicated idle rootful engine required")
    st = ROOT.stat()
    return digest(canonical([info["ID"], info["ServerVersion"], st.st_dev, st.st_ino]))


def inventory(expected):
    check(location() == expected, "engine identity changed")
    result = request("/volumes")
    check(not result.get("Warnings") and "Volumes" in result, "incomplete Docker inventory")
    items = result["Volumes"]
    check(items is None or type(items) is list, "invalid Docker inventory")
    index = {row["Name"]: row for row in items or []}
    check(len(index) == len(items or []), "duplicate Docker name")
    # A stale on-disk directory can survive even when the Engine no longer
    # lists its volume. Never let a fresh create adopt that data implicitly.
    for entry in ROOT.iterdir():
        mode = entry.lstat().st_mode
        if entry.name == "metadata.db" and stat.S_ISREG(mode):
            continue
        if entry.name == "backingFsBlockDev" and stat.S_ISBLK(mode):
            continue
        check(entry.name in index and stat.S_ISDIR(mode), "unregistered Docker entry")
    return index


def labels(name, token):
    match = VOLUME.fullmatch(name)
    check(match, "invalid destination")
    return {"com.openclaude.v3.uid": match[2], "com.openclaude.v3.managed": "1",
            "com.openclaude.runtime_channel": "v5", "com.openclaude.restore.v1": token}


def coordinates(row, name, token):
    root = ROOT/name/"_data"
    check(row["Name"] == name and row["Scope"] == row["Driver"] == "local"
          and row["Labels"] == labels(name, token) and not row.get("Options")
          and not row.get("ClusterVolume") and row["Mountpoint"] == str(root)
          and when(row["CreatedAt"]) > 0, "foreign Docker volume")
    check(root.resolve() == root and root.is_dir() and not root.is_mount()
          and root.stat().st_dev == ROOT.stat().st_dev, "unsafe volume root")
    no_mounts(root)
    st = root.lstat()
    return {"created": row["CreatedAt"], "device": st.st_dev, "inode": st.st_ino,
            "labelsSha256": digest(canonical(row["Labels"]))}


def create(name, token):
    # Docker create is idempotent, NOT create-if-absent. Validate a unique
    # precommitted per-attempt label both in the response and on readback.
    check(not os.path.lexists(ROOT/name), "existing volume directory")
    row = request("/volumes/create", {"Name": name, "Driver": "local", "Labels": labels(name, token)})
    return coordinates(row, name, token)
