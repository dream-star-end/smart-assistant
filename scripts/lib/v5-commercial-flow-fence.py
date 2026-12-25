"""Short, transaction-scoped Flow admission barrier for a commercial bridge handoff.

Concatenated before commercial_flow_bridge.py by the lease-owning release tool.
Both masters await flow_media_jobs INSERT before publishing to FlowHub.queue.
Stop writers only at the idle boundary. Never wait for a completion UPDATE
while holding its lock. Other tables (including bridge hello) remain available.
"""
import contextlib as _fence_context
import os as _fence_os
import re as _fence_re
import secrets as _fence_secrets
import select as _fence_select
import subprocess as _fence_subprocess
import time as _fence_time


class FlowFenceError(RuntimeError):
    """The lock is absent, expired or unprovable. No bridge action is allowed."""


class FlowFenceBusy(FlowFenceError):
    """Postpone the handoff; finish and cancellation writes must be able to proceed."""


_FLOW_PSQL = ("/usr/bin/psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1")
_FLOW_IDENTITY = """
  current_database() = 'openclaude_commercial'
  AND session_user = 'openclaude_app' AND current_user = session_user
  AND NOT pg_is_in_recovery()
  AND has_table_privilege('public.flow_media_jobs', 'SELECT')
  AND has_table_privilege('public.flow_media_jobs', 'UPDATE')
"""
# Cancellation can leave a draining slot for HEARTBEAT_TIMEOUT_MS after the
# terminal DB write. Unknown states or a missing terminal timestamp are not idle.
_FLOW_OCCUPIED = """
  EXISTS (SELECT 1 FROM public.flow_media_jobs
           WHERE status IS NULL OR status NOT IN ('succeeded','failed','cancelled')
              OR finished_at IS NULL
              OR (status IN ('failed','cancelled')
                  AND finished_at >= statement_timestamp() - interval '90 seconds'))
"""


def _flow_pg_env(pg_env):
    required = {"PGUSER", "PGDATABASE", "PGHOST", "PGPORT"}
    allowed = required | {"PGPASSWORD", "PGSSLMODE", "PGCONNECT_TIMEOUT"}
    if (not required <= pg_env.keys() <= allowed
            or pg_env["PGUSER"] != "openclaude_app"
            or pg_env["PGDATABASE"] != "openclaude_commercial"
            or not pg_env["PGHOST"] or not pg_env["PGPORT"]):
        raise FlowFenceError("invalid commercial database binding")
    return {
        **pg_env, "PATH": "/usr/bin:/bin", "LC_ALL": "C", "PGCONNECT_TIMEOUT": "2",
        "PGAPPNAME": "oc-flow-cutover-" + _fence_secrets.token_hex(12),
        # No statement after acquisition in the keeper until ROLLBACK. Even a
        # stalled controller releases the barrier before the app's 30s timeout.
        "PGOPTIONS": ("-c search_path=pg_catalog -c row_security=off "
                      "-c statement_timeout=1200 -c idle_in_transaction_session_timeout=24000"),
    }


class _FlowAdmissionRail:
    def __init__(self, env):
        self._env = env
        self._keeper = None
        self._deadline = 0.0
        self._pid = None

    def remaining(self):
        return max(0.0, self._deadline - _fence_time.monotonic())

    def _exchange(self, sql, timeout):
        pipe = self._keeper
        try:
            pipe.stdin.write((sql + "\n").encode("ascii"))
            pipe.stdin.flush()
            if not _fence_select.select([pipe.stdout], [], [], timeout)[0]:
                raise FlowFenceError("commercial Flow admission probe timed out")
            reply = _fence_os.read(pipe.stdout.fileno(), 80)
        except (OSError, ValueError):
            raise FlowFenceError("commercial Flow admission probe failed") from None
        if reply == b"busy\n":
            raise FlowFenceBusy("Flow jobs active or recent cancellation not drained")
        if not reply.endswith(b"\n"):
            raise FlowFenceError("commercial Flow admission probe incomplete")
        return reply[:-1]

    def acquire(self):
        try:
            self._keeper = _fence_subprocess.Popen(
                _FLOW_PSQL, stdin=_fence_subprocess.PIPE, stdout=_fence_subprocess.PIPE,
                stderr=_fence_subprocess.DEVNULL, env=self._env,
            )
        except OSError:
            raise FlowFenceError("commercial Flow admission session unavailable") from None
        # Avoid queuing even a short lock behind an in-flight writer. Check
        # again in a new READ COMMITTED statement after NOWAIT won the race.
        if self._exchange(f"""
            BEGIN ISOLATION LEVEL READ COMMITTED;
            SELECT CASE WHEN NOT ({_FLOW_IDENTITY}) THEN 'invalid'
                        WHEN {_FLOW_OCCUPIED} THEN 'busy' ELSE 'ready' END;
        """, 4.0) != b"ready":
            raise FlowFenceError("cannot prove commercial Flow primary and privileges")
        self._deadline = _fence_time.monotonic() + 23.0
        answer = self._exchange(f"""
            LOCK TABLE public.flow_media_jobs IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            SELECT CASE WHEN {_FLOW_OCCUPIED} THEN 'busy' ELSE pg_backend_pid()::text END;
        """, 2.0)
        if not _fence_re.fullmatch(rb"[1-9][0-9]{0,9}", answer):
            raise FlowFenceError("commercial Flow writer fence denied")
        self._pid = int(answer)
        self.assert_held()

    def assert_held(self, min_seconds=0.0):
        if (not self._pid or not self._keeper or self._keeper.poll() is not None
                or self.remaining() <= min_seconds):
            raise FlowFenceError("commercial Flow writer fence expired")
        # Independent backend: never reset the keeper's server-side idle TTL.
        sql = f"""
          SELECT ({_FLOW_IDENTITY}) AND EXISTS (
              SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
               WHERE l.pid = {self._pid} AND a.application_name = current_setting('application_name')
                 AND a.datname = current_database() AND a.usename = session_user
                 AND l.database = a.datid AND l.locktype = 'relation'
                 AND l.relation = 'public.flow_media_jobs'::regclass
                 AND l.mode = 'ShareRowExclusiveLock' AND l.granted);
        """
        try:
            result = _fence_subprocess.run(
                [*_FLOW_PSQL, "-c", sql], env=self._env, stdin=_fence_subprocess.DEVNULL,
                stdout=_fence_subprocess.PIPE, stderr=_fence_subprocess.DEVNULL,
                timeout=min(3.0, self.remaining()), check=False,
            )
        except (OSError, _fence_subprocess.SubprocessError):
            raise FlowFenceError("commercial Flow writer fence unverifiable") from None
        if (result.returncode != 0 or result.stdout != b"t\n"
                or self._keeper.poll() is not None or self.remaining() <= min_seconds):
            raise FlowFenceError("commercial Flow writer fence lost")

    def close(self):
        pipe = self._keeper
        self._keeper = self._pid = None
        self._deadline = 0.0
        if pipe is None:
            return
        try:
            stdout, _ = pipe.communicate(b"ROLLBACK;\nSELECT 'released';\n", timeout=2.0)
        except (_fence_subprocess.TimeoutExpired, OSError):
            # Close only our own psql client. A broken pipe also rolls back.
            pipe.terminate()
            pipe.communicate(timeout=2.0)
            raise FlowFenceError("commercial Flow writer fence release uncertain") from None
        if pipe.returncode != 0 or stdout != b"released\n":
            raise FlowFenceError("commercial Flow writer fence release unconfirmed")


@_fence_context.contextmanager
def flow_admission_fence(pg_env):
    """Requires the outer production mutation lease and trusted primary DB config."""
    rail = _FlowAdmissionRail(_flow_pg_env(pg_env))
    try:
        rail.acquire()
        yield rail
        rail.assert_held()
    finally:
        rail.close()
