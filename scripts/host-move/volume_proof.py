"""Five-volume content and physical identity proofs; never create or relabel a Docker volume."""
import os
from pathlib import Path
import re
import stat

from inspect_source import ROLES, docker, read_volumes, when
from snapshot import canonical, check, digest, tree_summary


def no_mounts(root):
    # Device number and ismount alone miss same-filesystem bind mounts.
    def unescape(field):
        return re.sub(r"\\([0-7]{3})", lambda x: chr(int(x[1], 8)), field)
    for row in Path("/proc/self/mountinfo").read_text(errors="surrogateescape").splitlines():
        path = Path(unescape(row.split()[4]))
        check(path == root or not path.is_relative_to(root), "nested mount in capture")


def roster(uids):
    check(isinstance(uids, list) and uids and all(type(x) is int and x > 0 for x in uids)
          and uids == sorted(set(uids)), "incomplete installed user set")
    return {str(uid): {role: f"oc-v5-{role}-u{uid}" for role in ROLES} for uid in uids}


def local_layout(base, uids):
    names = roster(uids)
    check(base.resolve() == base and base.is_dir(), "volume directory alias")
    no_mounts(base)
    check({p.name for p in base.iterdir()} == set(names), "wrong volume users")
    result = {}
    for uid, roles in names.items():
        user = base / uid
        check(user.resolve() == user and user.is_dir()
              and {p.name for p in user.iterdir()} == set(roles), "not five roles")
        result[uid] = {role: (user / role, {}) for role in roles}
    return result


def docker_layout(uids, items, blocked):
    names = roster(uids)
    index = {item["Name"]: item for item in items}
    check(len(index) == len(items) and set(index) ==
          {name for roles in names.values() for name in roles.values()}, "unexpected Docker inventory")
    result = {}
    for uid, roles in names.items():
        result[uid] = {}
        for role, name in roles.items():
            item = index[name]
            labels = item["Labels"] or {}
            root = Path("/var/lib/docker/volumes", name, "_data")
            check(item["Scope"] == item["Driver"] == "local" and not item.get("Options")
                  and labels.get("com.openclaude.v3.uid") == uid
                  and labels.get("com.openclaude.v3.managed") == "1"
                  and labels.get("com.openclaude.runtime_channel") == "v5"
                  and item["Mountpoint"] == str(root)
                  and when(item["CreatedAt"]) > 0, "Docker identity mismatch")
            check(not blocked(name), "Docker volume still attached")
            result[uid][role] = root, {"name": name, "created": item["CreatedAt"],
                                       "labelsSha256": digest(canonical(labels))}
    return result


def read_docker(uids):
    def blocked(name):
        return bool(docker("ps", "-aq", "--filter", "volume=" + name).strip())
    return docker_layout(uids, read_volumes(), blocked)


def attest(layout):
    # Bind per-role physical identity separately: neither matching names nor
    # identical data can authorize replacement by a different local volume.
    seen, identities, contents = set(), {}, {}
    for uid, roles in layout.items():
        check(set(roles) == set(ROLES), "missing role")
        identities[uid], contents[uid] = {}, {}
        for role, (path, facts) in roles.items():
            check(path.resolve() == path and path.is_dir(), "volume root alias")
            no_mounts(path)
            st = path.lstat()
            inode = st.st_dev, st.st_ino
            check(inode not in seen and stat.S_ISDIR(st.st_mode), "duplicate volume")
            seen.add(inode)
            summary = tree_summary(path, single_volume=True)
            check(role != "data" or summary.get("files", 0) > 0, "empty data volume")
            end = path.lstat()
            check((end.st_dev, end.st_ino, end.st_ctime_ns) == (*inode, st.st_ctime_ns),
                  "volume changed while hashing")
            contents[uid][role] = summary["treeSha256"]
            identities[uid][role] = {**facts, "device": st.st_dev, "inode": st.st_ino,
                                     "changedNs": st.st_ctime_ns}
    return contents, identities


def volume_digest(base, uids):
    contents, _ = attest(local_layout(base, uids))
    return digest(canonical(contents))
