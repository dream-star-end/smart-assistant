#!/usr/bin/env python3
"""Regenerate the embedded resource-bundle digest in oc-remote-hostd.py after resource changes."""
import hashlib
from pathlib import Path
import re

p = Path(__file__).resolve().parent
data = (p / 'remote-engine-resources.py').read_bytes()
hostd = p / 'oc-remote-hostd.py'
updated = re.sub(
    r"hashlib\.sha256\(data\)\.hexdigest\(\) != '[a-f0-9]{64}'",
    "hashlib.sha256(data).hexdigest() != '" + hashlib.sha256(data).hexdigest() + "'",
    hostd.read_text(),
)
hostd.write_text(updated)
