#!/usr/bin/env python3
"""Remote driver core regression tests (modularized under scripts/agent-remote/tests_core/)."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from tests_core.harness import (  # noqa: E402,F401
    make_cc_cli_fixture,
    make_codex_cli_fixture,
    write_executable,
)
from tests_core.test_contract_and_wal import RemoteDriverContractAndWalMixin  # noqa: E402
from tests_core.test_controller_lifecycle import RemoteDriverControllerLifecycleMixin  # noqa: E402
from tests_core.test_mcp_and_capacity import RemoteDriverMcpAndCapacityMixin  # noqa: E402
from tests_core.test_warm_recycle_and_idempotency import RemoteDriverWarmRecycleMixin  # noqa: E402


class RemoteDriverCoreTests(
    RemoteDriverContractAndWalMixin,
    RemoteDriverControllerLifecycleMixin,
    RemoteDriverWarmRecycleMixin,
    RemoteDriverMcpAndCapacityMixin,
    unittest.TestCase,
):
    pass


if __name__ == "__main__":
    unittest.main()
