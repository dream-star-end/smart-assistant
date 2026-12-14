"""Selfhost only. Transfer an already accepted loopback socket, never dial a user address."""
import asyncio
import contextlib
import os
import socket
import stat
import struct
import sys

LIMIT = 64
HEADER_LIMIT = 16384


def trusted(path, kind):
    st = os.lstat(path)
    return kind(st.st_mode) and st.st_uid == os.geteuid() and not (st.st_mode & 0o077)


def same_uid(sock):
    creds = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
    return struct.unpack("3i", creds)[1] == os.geteuid()


def submit(path):
    # fd 1 is a duplicate of the paused TCP connection, not a log stream.
    # Pipe the canonical Upgrade preface through stdin, never through argv.
    data = sys.stdin.buffer.read(HEADER_LIMIT + 1)
    if not data or len(data) > HEADER_LIMIT or not trusted(path, stat.S_ISSOCK):
        raise ValueError("invalid submission")
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as tx:
        tx.settimeout(1)
        tx.connect(path)
        if not same_uid(tx) or socket.send_fds(tx, [data], [1]) != len(data):
            raise OSError("descriptor not transferred")


async def pump(reader, writer):
    while chunk := await reader.read(65536):
        writer.write(chunk)
        await writer.drain()


async def pipe(tcp, data, backend):
    streams = []
    tasks = []
    try:
        reader, writer = await asyncio.open_connection(sock=tcp)
        streams.append(writer)
        remote, sender = await asyncio.wait_for(asyncio.open_unix_connection(backend), 2)
        streams.append(sender)
        sender.write(data)
        await sender.drain()
        tasks = [asyncio.create_task(pump(reader, sender)), asyncio.create_task(pump(remote, writer))]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        for stream in streams:
            stream.close()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


async def accept_one(conn, backend):
    fds = []
    try:
        with conn:
            if not same_uid(conn):
                return
            # Consume one atomic packet. Do not wait on a slow sender in the event loop.
            loop = asyncio.get_running_loop()
            ready = loop.create_future()
            loop.add_reader(conn, lambda: None if ready.done() else ready.set_result(None))
            try:
                await asyncio.wait_for(ready, 2)
            finally:
                loop.remove_reader(conn)
            data, fds, flags, _ = socket.recv_fds(conn, HEADER_LIMIT, 1, socket.MSG_CMSG_CLOEXEC)
            if not data or len(fds) != 1 or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC):
                return
        with socket.socket(fileno=fds[0]) as tcp:
            fds.clear()
            if (tcp.family != socket.AF_INET or tcp.type != socket.SOCK_STREAM
                    or tcp.getpeername()[0] != "127.0.0.1" or tcp.getsockname()[0] != "127.0.0.1"):
                return
            tcp.setblocking(False)
            await pipe(tcp, data, backend)
    except (OSError, ValueError, asyncio.TimeoutError):
        # No dumping client data or the bearer protocol on a failed transfer.
        return
    finally:
        for fd in fds:
            with contextlib.suppress(OSError):
                os.close(fd)


async def serve(path, backend):
    loop = asyncio.get_running_loop()
    peers = set()
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
        listener.setblocking(False)
        listener.bind(path)
        listener.listen(32)
        print("ready", flush=True)
        try:
            while True:
                conn, _ = await loop.sock_accept(listener)
                if len(peers) >= LIMIT:
                    conn.close()
                    continue
                task = asyncio.create_task(accept_one(conn, backend))
                peers.add(task)
                task.add_done_callback(peers.discard)
        finally:
            os.unlink(path)


if __name__ == "__main__":
    os.umask(0o077)
    action, directory = sys.argv[1:]
    if not trusted(directory, stat.S_ISDIR):
        raise PermissionError("expected a private directory")
    endpoint = os.path.join(directory, "handoff.sock")
    if action == "submit":
        submit(endpoint)
    elif action == "serve":
        asyncio.run(serve(endpoint, os.path.join(directory, "bridge.sock")))
    else:
        raise ValueError("unknown operation")
