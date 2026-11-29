#!/usr/bin/env python3
"""Retired legacy CC5 host controller shim (OCV5-928).

All live remote CC execution runs through `core/controller.py` + `drivers/cc.py`
(`remote-driver-v4`). Retains pure offline `package-provision` JSON assembly for
placement packet shape compatibility; all host execution roles exit 126 fail-closed.
"""
import json
import re
import sys

_SUFFIX_RE = re.compile(r"^c[0-9a-f]{23}$")


def main(argv: list[str]) -> int:
    if len(argv) == 6 and argv[1] == "package-provision":
        suffix, home, operation_id, run_id = argv[2], argv[3], argv[4], argv[5]
        if not _SUFFIX_RE.match(suffix) or not home.startswith("/") or ".." in home:
            sys.stderr.write("CC5_PREP_ERROR bad-task-root\n")
            return 1
        root = f"{home.rstrip('/')}/oc-agentremote-{suffix}"
        packet = {
            "version": 1,
            "install": {"root": root, "session": f"oc-ar-{suffix}"},
            "profile": {"operationId": operation_id, "runId": run_id},
        }
        sys.stdout.write(json.dumps(packet) + "\n")
        return 0
    sys.stderr.write("CC5_REMOTE_V1_RETIRED: use core/controller.py + drivers/cc.py\n")
    return 126


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
