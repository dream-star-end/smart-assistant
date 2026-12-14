#!/usr/bin/env python3
"""One UID-local ToolHost and its descendants; clean exit requires real ECHILD.

The command is fixed here, not supplied by an MCP/model request. No restarts.
The existing Box keeper supplies kernel child ownership and pidfd cleanup.
"""
import importlib.util
import json
import os
from pathlib import Path
import select
import signal
import stat
import subprocess
import sys
import time


def keeper_module():
    path = Path(__file__).resolve().parents[1] / 'ocv5-289/box_keeper.py'
    spec = importlib.util.spec_from_file_location('cc5_owned_children', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def publish_stop(proof_path, lifecycle_id, supervisor_pid, evidence_fd):
    proof = {'version': 1, 'lifecycleId': lifecycle_id,
             'supervisorPid': supervisor_pid, 'localStopped': True}
    fd = os.open(proof_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as target:
        json.dump(proof, target, separators=(',', ':'))
        target.flush()
        os.fsync(target.fileno())
    parent = os.open(Path(proof_path).parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)
    # FD 3 is a per-spawn socket, never inherited by the MCP process. In
    # particular a file written by a tool cannot attest to its own shutdown.
    if evidence_fd is not None:
        os.write(evidence_fd, f'{supervisor_pid}:{lifecycle_id}'.encode('ascii'))


def drain_owned(keeper):
    # The gateway bounds each caller, not our custody of children. A budget
    # miss must not orphan an entire setsid tree or permanently poison close().
    while not keeper.reap_adopted_after_last_signal():
        time.sleep(.2)


def own_tool_tree(keeper, command, lifeline):
    # Subreaper state is NOT inherited across fork. Only this process spawns
    # tools; losing the gateway-facing supervisor closes the lifeline too.
    if not keeper.prctl(keeper.PR_SET_CHILD_SUBREAPER, 1):
        raise RuntimeError('CC5_TOOLHOST_SUBREAPER_UNAVAILABLE')
    if select.select([lifeline], [], [], 0)[0]:
        return
    child = subprocess.Popen(command, start_new_session=True, close_fds=True)
    pidfd = os.pidfd_open(child.pid, 0)
    try:
        # Readiness does not reap the leader: its PID/PGID is still pinned.
        select.select([lifeline, pidfd], [], [])
        if not keeper.stop_adopted_group(child.pid):
            raise RuntimeError('CC5_TOOLHOST_LEADER_EXIT_UNKNOWN')
        child.returncode = 0  # Already waited by stop_adopted_group.
    finally:
        os.close(pidfd)


def supervise(command, proof_path, lifecycle_id):
    try:
        evidence_fd = 3 if stat.S_ISSOCK(os.fstat(3).st_mode) else None
    except OSError:
        evidence_fd = None  # Standalone invocation without a gateway.
    keeper = keeper_module()
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    if not keeper.prctl(keeper.PR_SET_CHILD_SUBREAPER, 1):
        raise RuntimeError('CC5_TOOLHOST_SUBREAPER_UNAVAILABLE')
    supervisor_pid = os.getpid()
    reader, writer = os.pipe()
    stopping = False

    def stop(_sig, _frame):
        nonlocal stopping
        if not stopping:
            stopping = True
            os.close(writer)

    signals = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
    for sig in signals:
        signal.signal(sig, stop)
    owner = os.fork()
    if owner == 0:
        try:
            for sig in signals:
                signal.signal(sig, signal.SIG_DFL)
            if not stopping:
                os.close(writer)
            os.setsid()
            own_tool_tree(keeper, command, reader)
            drain_owned(keeper)
            publish_stop(proof_path, lifecycle_id, supervisor_pid, evidence_fd)
        except BaseException:
            # Outer subreaper takes custody, including escaped descendants.
            os._exit(125)
        os._exit(0)

    os.close(reader)
    _, status = os.waitpid(owner, 0)
    stop(None, None)
    if status != 0:
        # Never equate a dead owner with a stopped tool tree. After adoption
        # only pidfd-verified children are signalled, never a recycled PGID.
        drain_owned(keeper)
        publish_stop(proof_path, lifecycle_id, supervisor_pid, evidence_fd)
    return 0


STANDBY_FLAG = '--standby'


def command_for(node, entry, host_profile_path):
    if host_profile_path == STANDBY_FLAG:
        return [node, str(entry), 'mcp', 'serve', '--tool-profile', 'full',
                STANDBY_FLAG]
    return [node, str(entry), 'mcp', 'serve', '--tool-profile', 'full',
            '--host-profile', host_profile_path]


def main():
    if len(sys.argv) != 5 or not Path(sys.argv[1]).is_absolute():
        return 126
    node, proof_path, lifecycle_id, host_profile_path = sys.argv[1:]
    directory = Path(proof_path).parent
    meta = directory.lstat()
    valid_target = (
        host_profile_path == STANDBY_FLAG
        or Path(host_profile_path).is_absolute()
    )
    if (not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid()
            or meta.st_mode & 0o077 or Path(proof_path).name != 'stopped.json'
            or len(lifecycle_id) != 36
            or not valid_target):
        return 126
    entry = Path(__file__).resolve().parents[2] / 'claude-code-best/dist/cli-node.js'
    return supervise(command_for(node, entry, host_profile_path),
                     proof_path, lifecycle_id)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError):
        # No exception text, argv, environment or tool data on stderr.
        sys.stderr.write('CC5_TOOLHOST_STOP_OR_START_UNKNOWN\n')
        sys.exit(125)
