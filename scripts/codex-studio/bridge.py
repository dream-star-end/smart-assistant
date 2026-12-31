#!/usr/bin/env python3
"""Run one pinned, local Studio MCP call. No dynamic server, URL, or resource RPC."""
import json
import math
import os
import re
import runpy
import signal
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path.home() / ".openclaude" / "codex-studio"
NODE = "/usr/local/bin/node"
LIMIT = 256 * 1024
TOOLS = {"board": "creative_production_board", "chart": "render_chart", "table": "render_table"}
SERVERS = {
    "creative-production": ("0.1.25", "mcp/server.bundle.mjs"),
    "data-analytics": ("0.2.8", "mcp/server.cjs"),
}
BOARD_KEYS = {
    "open": {"title", "summary"},
    "read": {"boardId"},
    "begin_generation": {"boardId", "items"},
    "complete_generation": {"boardId", "itemId", "imagePath", "title", "caption"},
    "fail_generation": {"boardId", "itemId"},
}
WIDGET_KEYS = {
    "chart": {"title", "subtitle", "source", "table", "chart", "display"},
    "table": {"title", "subtitle", "source", "columns", "rows", "max_rows", "notes"},
}
BOARD_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
ITEM_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}")
PROHIBITED = re.compile(r"(?i)(?:\w+://|\b(?:data|file|javascript|blob):|^\s*(?:/|[~.]\.?/|[a-z]:\\)|\\\\)")
DENY_KEYS = {"__proto__", "constructor", "prototype", "path", "href", "url", "uri",
             "imagepath", "filepath", "file", "html", "script", "_meta"}


class Rejected(Exception):
    """Only static codes, never server messages or submitted content."""


def require(condition, code="INVALID_INPUT"):
    if not condition:
        raise Rejected(code)


def check_values(value, depth=0):
    require(depth <= 14)
    if isinstance(value, dict):
        for key, child in value.items():
            require(key.lower() not in DENY_KEYS and not PROHIBITED.search(key))
            check_values(child, depth + 1)
    elif isinstance(value, list):
        for child in value:
            check_values(child, depth + 1)
    elif isinstance(value, str):
        require(not PROHIBITED.search(value) and "\x00" not in value)
    elif isinstance(value, float):
        require(math.isfinite(value))
    elif type(value) is int:
        require(abs(value) <= 2**53 - 1)


def validate(mode, args):
    require(mode in TOOLS and isinstance(args, dict))
    if mode != "board":
        require(args.keys() <= WIDGET_KEYS[mode] and isinstance(args.get("title"), str) and args["title"].strip())
        check_values(args)
        source = args.get("source")
        require(isinstance(source, dict) and isinstance(source.get("query"), dict)
                and isinstance(source["query"].get("sql"), str) and source["query"]["sql"].strip(), "SQL_SOURCE_REQUIRED")
        table = args.get("table") if mode == "chart" else args
        require(isinstance(table, dict) and isinstance(table.get("rows"), list) and 1 <= len(table["rows"]) <= 500)
        require(all(isinstance(row, dict) and row and all(not isinstance(cell, (dict, list))
                    for cell in row.values()) for row in table["rows"]))
        if mode == "chart":
            chart = args.get("chart")
            require(isinstance(chart, dict) and isinstance(chart.get("type"), str)
                    and isinstance(chart.get("fields"), dict))
        return
    action = args.get("action")
    require(isinstance(action, str) and action in BOARD_KEYS and args.keys() <= BOARD_KEYS[action] | {"action"})
    check_values({key: v for key, v in args.items() if key != "imagePath"})
    if action != "open":
        require(isinstance(args.get("boardId"), str) and BOARD_ID.fullmatch(args["boardId"]))
    if action == "begin_generation":
        items = args.get("items")
        require(isinstance(items, list) and 1 <= len(items) <= 16)
        for item in items:
            require(isinstance(item, dict) and item.keys() <= {"id", "title", "caption", "tone", "family"}
                    and isinstance(item.get("id"), str) and ITEM_ID.fullmatch(item["id"]))
        require(len({item["id"] for item in items}) == len(items))
    elif action in ("complete_generation", "fail_generation"):
        require(isinstance(args.get("itemId"), str) and ITEM_ID.fullmatch(args["itemId"]))
        if action == "complete_generation":
            require(isinstance(args.get("imagePath"), str), "IMAGE_REJECTED")


def secure_tree(root, budget, depth=0):
    # Node's permission model does not protect against pre-existing symlinks.
    require(depth < 12 and root.resolve(strict=True) == root, "UNSAFE_TREE")
    with os.scandir(root) as entries:
        for entry in entries:
            budget[0] -= 1
            require(budget[0] >= 0, "TREE_LIMIT")
            st = entry.stat(follow_symlinks=False)
            if stat.S_ISDIR(st.st_mode):
                secure_tree(Path(entry.path), budget, depth + 1)
            else:
                require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, "UNSAFE_TREE")


def pin_package(plugin):
    # Reuse the complete upstream tree pins even under python -I, without extending sys.path.
    verify = runpy.run_path(str(Path(__file__).resolve().with_name("studio.py")))["verify"]
    try:
        package = verify(ROOT, plugin)
    except ValueError:
        raise Rejected("PIN_MISMATCH") from None
    version, script = SERVERS[plugin]
    return package, version, package / script


def stage_image(value, state):
    # Never grant the child access to generated/ (or even to the original file).
    path = Path(value)
    parent = ROOT.parent / "generated"
    require(path.parent == parent and parent.resolve(strict=True) == parent and not path.is_symlink() and
            path.suffix.lower() in (".jpeg", ".jpg", ".png"), "IMAGE_REJECTED")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as image:
        info = os.fstat(image.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
                and 0 < info.st_size <= 8 * 1024 * 1024, "IMAGE_REJECTED")
        raw = image.read(info.st_size + 1)
    require(len(raw) == info.st_size and raw.startswith((b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n")), "IMAGE_REJECTED")
    with tempfile.NamedTemporaryFile(dir=state, suffix=path.suffix, delete=False) as dest:
        try:
            dest.write(raw)
            dest.flush()
        except BaseException:
            Path(dest.name).unlink(missing_ok=True)
            raise
        return Path(dest.name)


def exchange(proc, tool, args, version):
    def send(method, params, serial=None):
        request = {"jsonrpc": "2.0", "method": method, "params": params}
        if serial is not None:
            request["id"] = serial
        proc.stdin.write(json.dumps(request, ensure_ascii=False, allow_nan=False).encode() + b"\n")
        proc.stdin.flush()
        if serial is None:
            return
        line = proc.stdout.readline(2 * 1024 * 1024)
        require(line.endswith(b"\n"), "MCP_PROTOCOL")
        response = json.loads(line)
        require(isinstance(response, dict) and response.get("jsonrpc") == "2.0"
                and response.get("id") == serial and "method" not in response
                and "error" not in response and isinstance(response.get("result"), dict), "MCP_PROTOCOL")
        return response["result"]
    hello = send("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                 "clientInfo": {"name": "clarvy-studio", "version": "1.0.0"}}, 1)
    require(hello.get("serverInfo", {}).get("version") == version, "MCP_VERSION")
    send("notifications/initialized", {})
    result = send("tools/call", {"name": tool, "arguments": args}, 2)
    require(not result.get("isError") and isinstance(result.get("structuredContent"), dict), "TOOL_REJECTED")
    return result


def receipt(mode, args, result):
    data = result["structuredContent"]
    if mode == "board":
        board = result.get("_meta", {}).get("widgetData", {}).get("board", {})
        require(data.get("action") == args["action"] and isinstance(data.get("boardId"), str)
                and BOARD_ID.fullmatch(data["boardId"]) and board.get("boardId") == data["boardId"]
                and args.get("boardId", data["boardId"]) == data["boardId"] and
                board.get("revision") == data.get("revision") and isinstance(board.get("items"), list), "INVALID_RECEIPT")
        data = {k: data[k] for k in ("boardId", "revision", "action", "itemCount", "itemId") if k in data}
        data.update(title=board.get("title"), summary=board.get("summary"),
                    items=[{k: item[k] for k in ("id", "title", "caption", "generationState") if k in item}
                           for item in board["items"] if not item.get("deletedAt")])
    else:
        require(data.get("widget_type") == mode and data.get("ok") is True, "INVALID_RECEIPT")
    return {"ok": True, "tool": TOOLS[mode], "data": data}


def invoke(mode, args):
    validate(mode, args)
    plugin = "creative-production" if mode == "board" else "data-analytics"
    package, version, server = pin_package(plugin)
    state = ROOT / "state"
    require(ROOT.resolve(strict=True) == ROOT, "UNSAFE_TREE")
    command = [NODE, "--permission", "--max-old-space-size=192", f"--allow-fs-read={package}"]
    temp = None
    if mode == "board":
        state.mkdir(mode=0o700, exist_ok=True)
        secure_tree(state, [12000])
        command += [f"--allow-fs-read={state}", f"--allow-fs-write={state}"]
        if "imagePath" in args:
            temp = stage_image(args["imagePath"], state)
            args = {**args, "imagePath": str(temp)}
    command.append(str(server))
    if mode != "board":
        command.append("--stdio")
    try:
        with subprocess.Popen(command, env={"HOME": str(state), "CODEX_HOME": str(state), "LANG": "C.UTF-8"},
                              cwd=package, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as proc:
            try:
                return receipt(mode, args, exchange(proc, TOOLS[mode], args, version))
            finally:
                proc.kill()
                proc.wait(timeout=2)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def timeout(_signum, _frame):
    raise Rejected("TIMEOUT")


def main():
    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(20)
    try:
        require(len(sys.argv) == 2 and sys.argv[1] in TOOLS, "USAGE")
        raw = sys.stdin.buffer.read(LIMIT + 1)
        require(len(raw) <= LIMIT, "INPUT_LIMIT")
        data = invoke(sys.argv[1], json.loads(raw.decode("utf-8")))
        payload = json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
        require(len(payload) <= 1024 * 1024, "OUTPUT_LIMIT")
        sys.stdout.buffer.write(payload + b"\n")
        return 0
    except Rejected as exc:
        error = str(exc)
    except (ValueError, RecursionError):
        error = "INVALID_INPUT"
    except Exception:
        error = "BRIDGE_UNAVAILABLE"
    finally:
        signal.alarm(0)
    print(json.dumps({"ok": False, "error": error}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
