#!/usr/bin/env python3
"""Retired legacy Codex v1 host controller shim (OCV5-928).

All live remote Codex execution runs through `core/controller.py` + `drivers/codex.py`
(`remote-driver-v4`). This minimal fail-closed placeholder remains only for
historical commercial commissioning digest compatibility checks.
"""
import sys


def main() -> int:
    sys.stderr.write("CODEX_REMOTE_V1_RETIRED: use core/controller.py + drivers/codex.py\n")
    return 126


if __name__ == "__main__":
    raise SystemExit(main())
