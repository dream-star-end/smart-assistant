"""Privacy-preserving machine and SSH host-key binding for V5 transfers."""
import base64
import hashlib
from pathlib import Path
import re

DOMAIN = "oc-v5-target-restore/v1"


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def identity():
    machine = Path("/etc/machine-id").read_text().strip()
    check(re.fullmatch("[a-f0-9]{32}", machine) and machine != "0"*32, "invalid machine id")
    pub = Path("/etc/ssh/ssh_host_ed25519_key.pub").read_text().split()
    check(pub[0] == "ssh-ed25519", "unsupported host key")
    raw = base64.b64decode(pub[1], validate=True)
    check(len(raw) == 51 and raw[:19] == b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20", "bad host key")
    # Never export stable hardware identifiers or raw key material.
    return hashlib.sha256((DOMAIN + ":" + machine).encode() + raw).hexdigest()
