"""Use as the only allowed, restricted forced command on the private simulator node."""
import os
from pathlib import Path
import re
import sys


def parse(platform, command):
    if platform not in ("android", "ios") or not re.fullmatch(
            r"probe|(?:video|start) [a-f0-9]{64}", command):
        raise ValueError("invalid request")
    return [sys.executable, "-I", "-B", str(Path(__file__).resolve().with_name("worker.py")),
            platform, *command.split(" ")]


if __name__ == "__main__":
    args = parse(sys.argv[1], os.environ["SSH_ORIGINAL_COMMAND"])
    # HOME and SDK paths must be supplied only by the operator, not SSH AcceptEnv.
    env = {key: os.environ[key] for key in ("PATH", "HOME", "ANDROID_HOME", "ANDROID_AVD_HOME",
           "JAVA_HOME", "DEVELOPER_DIR", "TMPDIR", "LANG") if key in os.environ}
    os.execve(sys.executable, args, env)
