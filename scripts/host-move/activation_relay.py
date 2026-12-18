#!/usr/bin/env python3
"""Single-request private socket to authenticated operator transport. No shell/network fallback."""
import base64
import json
import os
from pathlib import Path
import selectors
import socket
import struct
import sys
import time

from handoff_policy import sha
from machine_identity import identity
from proofs import pin, signed
from snapshot import canonical, check

SOCKET = Path("/run/openclaude-v5-selfhost/move/activation.sock")
ANCHOR = Path("/etc/openclaude/host-move-authority.pem")


def validate_request(request, machine):
    check(set(request) == {"boot", "epoch", "instance", "job", "receipt", "target", "domain"}
          and request["domain"] == "oc-v5-master-start/v1" and request["target"] == machine
          and type(request["epoch"]) is int and request["epoch"] > 1
          and all(sha(request[k]) for k in ("boot", "instance", "job", "receipt", "target")),
          "invalid master request")


def verify_reply(reply, request, anchor):
    check(set(reply) == {"body", "signature"}, "bad envelope")
    raw = base64.b64decode(reply["body"], validate=True)
    signature = base64.b64decode(reply["signature"], validate=True)
    signed(raw, signature, anchor, pin(anchor))
    body = json.loads(raw)
    now = time.time()
    check(sha(body["event"]) and type(body["expires"]) is int and now < body["expires"] <= now + 45
          and raw == canonical({**request, "event": body["event"], "expires": body["expires"]}),
          "invalid management decision")


def serve(connection, anchor, machine, transport_in, transport_out):
    credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
    check(struct.unpack("3i", credentials)[1] == 0, "unexpected master uid")
    until = time.monotonic() + 44
    connection.settimeout(4)
    with connection.makefile("rb") as stream:
        request = json.loads(stream.readline(2048))
    validate_request(request, machine)
    transport_out.write(canonical(request)+b"\n")
    transport_out.flush()
    data = bytearray()
    with selectors.DefaultSelector() as sel:
        sel.register(transport_in, selectors.EVENT_READ)
        while b"\n" not in data:
            check(time.monotonic() < until and sel.select(until - time.monotonic()),
                  "late startup response")
            part = os.read(transport_in.fileno(), 8192)
            check(part and len(data)+len(part) <= 8192, "invalid startup response")
            data.extend(part)
    reply = json.loads(data)
    verify_reply(reply, request, anchor)
    connection.sendall(canonical(reply))


def main():
    check(os.getuid() == os.geteuid() == 0, "root only")
    os.umask(0o077)
    st = SOCKET.parent.stat()
    check(st.st_uid == 0 and not st.st_mode & 0o077 and SOCKET.parent.resolve() == SOCKET.parent,
          "private socket directory required")
    check(not os.path.lexists(SOCKET), "socket occupied")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(SOCKET))
        original = SOCKET.lstat()
        try:
            server.listen(1)
            server.settimeout(90)
            connection, _ = server.accept()
            with connection:
                serve(connection, ANCHOR, identity(), sys.stdin.buffer, sys.stdout.buffer)
        finally:
            current = SOCKET.lstat()
            if (original.st_dev, original.st_ino) == (current.st_dev, current.st_ino):
                SOCKET.unlink()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("startup relay inhibited: " + type(exc).__name__, file=sys.stderr)
        sys.exit(1)
