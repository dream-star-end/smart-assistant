#!/usr/bin/python3 -I
"""Install as a root-owned regular file, named clarvy-android-lab or clarvy-ios-lab."""
import os
from pathlib import Path
import re
import sys


def arguments(name, args):
    aliases = {"clarvy-android-lab": "clarvy-android", "clarvy-ios-lab": "clarvy-ios"}
    if name not in aliases or not (args == ["probe"] or (
            len(args) == 2 and args[0] in ("video", "start") and re.fullmatch("[0-9a-f]{64}", args[1]))):
        raise ValueError("invalid request")
    return ["/usr/bin/ssh", "-T", "-F", "/etc/clarvy-lab/ssh_config", "-oBatchMode=yes",
            "-oStrictHostKeyChecking=yes", "-oClearAllForwardings=yes", "-oForwardAgent=no",
            "-oConnectTimeout=3", "-oServerAliveInterval=5", "-oServerAliveCountMax=2",
            aliases[name], *args]


if __name__ == "__main__":
    os.execv("/usr/bin/ssh", arguments(Path(sys.argv[0]).name, sys.argv[1:]))
