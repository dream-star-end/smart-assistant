#!/usr/bin/env python3
"""Compatibility re-export shim for retired `codex-app-server-v1` fixed MCP client (`OCV5-928`).

Preserves `canonical_json` / `remote_canonical_sha256` / `strict_json` imports referenced by
historical conformance notes while failing closed (`CODEX_REMOTE_V1_RETIRED`) on CLI execution;
live MCP transport runs exclusively via `scripts/agent-remote/core/mcp_client.py`.
"""
from __future__ import annotations

import pathlib
import sys

_ROOT = pathlib.Path(__file__).resolve().parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from core.canonical import canonical_json, remote_canonical_sha256, strict_json  # noqa: E402

__all__ = ["canonical_json", "remote_canonical_sha256", "strict_json"]


def main() -> int:
    sys.stderr.write("CODEX_REMOTE_V1_RETIRED: use core/mcp_client.py + drivers/codex.py\n")
    return 126


if __name__ == "__main__":
    raise SystemExit(main())
