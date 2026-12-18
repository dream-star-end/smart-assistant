"""Run ONLY inside an isolated bootstrap namespace, before handling any instance data."""
import hashlib
import http.client
import http.server
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess as sp
import threading


def require(test):
    if not test:
        raise ValueError("unexpected standby")


def pg(name, *args):
    return sp.check_output(["/usr/lib/postgresql/16/bin/" + name, *args],
                           stdin=sp.DEVNULL, stderr=sp.DEVNULL, timeout=60).decode().strip()


def sql(statement):
    return pg("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c", statement)


def smoke():
    require(os.getuid() == os.getgid() == 65534 and os.environ["PGHOST"] == "/work")
    require([name for _, name in socket.if_nameindex()] == ["lo"])
    require(not any(Path(p).exists() for p in
                    ("/run/docker.sock", "/etc/openclaude", "/var/lib/postgresql", "/work/db")))
    require(not any(Path("/work").iterdir()))
    require(sqlite3.connect(":memory:").execute("select json_valid('[]')").fetchone() == (1,))
    with socket.socket() as sock:
        sock.settimeout(1)
        require(sock.connect_ex(("192.0.2.1", 443)) != 0)
    pg("initdb", "-D", "/work/db", "-A", "trust", "--encoding=UTF8", "--no-locale",
       "--username=restore_admin")
    settings = ("-k /work -p 53218 -c listen_addresses='' -c shared_buffers=16MB "
                "-c max_connections=8 -c jit=off")
    for n in range(2):
        pg("pg_ctl", "-D", "/work/db", "-l", "/work/pg.log", "-w", "-o", settings, "start")
        try:
            require(sql("show listen_addresses") == "")
            require(sql("show server_version_num").startswith("16"))
            if n == 0:
                sql("CREATE EXTENSION pgcrypto; CREATE TABLE bootcheck(id int primary key, v text);"
                    "INSERT INTO bootcheck VALUES (1,'standby')")
            require(sql("SELECT encode(digest(v,'sha256'),'hex') FROM bootcheck WHERE id=1")
                    == hashlib.sha256(b"standby").hexdigest())
        finally:
            pg("pg_ctl", "-D", "/work/db", "-w", "-m", "fast", "stop")
    # Static artifact readback only. No application lifecycle hooks/schedulers.
    class Static(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args):
            super().__init__(*args, directory="/web")

        def log_message(self, *args):
            pass

    with http.server.HTTPServer(("127.0.0.1", 0), Static) as server:
        thread = threading.Thread(target=server.handle_request, daemon=True)
        thread.start()
        client = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        client.request("GET", "/index.html")
        response = client.getresponse()
        body = response.read()
        require(response.status == 200 and body == Path("/web/index.html").read_bytes())
        client.close()
        thread.join(5)
        require(not thread.is_alive())
    print(json.dumps({"network": "loopback-only", "pg16Restart": True,
                      "indexSha256": hashlib.sha256(body).hexdigest()}))


if __name__ == "__main__":
    smoke()
