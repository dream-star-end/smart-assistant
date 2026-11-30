#!/usr/bin/env python3
import json, os, pathlib, stat, sys, time

_MEDIA_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})

try:
    payload = json.loads(sys.stdin.read() or "{}")
except Exception:
    payload = {}
if not isinstance(payload, dict):
    payload = {}
tool_call = payload.get("toolCall") if isinstance(payload.get("toolCall"), dict) else (
    payload.get("tool_call") if isinstance(payload.get("tool_call"), dict) else {}
)
name = str(tool_call.get("name") or payload.get("tool_name") or "")

def _extract_args():
    for cand in (
        tool_call.get("args"),
        tool_call.get("arguments"),
        tool_call.get("input"),
        payload.get("tool_input"),
    ):
        if isinstance(cand, dict):
            return cand
    return None

def _atomic_write(dst: pathlib.Path, raw: bytes) -> None:
    tmp = dst.with_name(f".{dst.name}.{os.getpid()}.{time.time_ns()}.tmp")
    fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        view = memoryview(raw)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError("short write")
            view = view[written:]
    except Exception:
        os.close(fd)
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
    os.close(fd)
    os.replace(tmp, dst)

def _extract_read_file_path(args):
    if not isinstance(args, dict):
        return None
    found = []
    for key in ("Path", "path", "file_path"):
        if key in args and args[key] is not None:
            val = args[key]
            if not isinstance(val, str):
                return None
            found.append(val)
    if not found or any(v != found[0] for v in found[1:]):
        return None
    return found[0]

def _resolve_allowed_media_read_path(args):
    try:
        raw_path = _extract_read_file_path(args)
        if not isinstance(raw_path, str) or not (0 < len(raw_path) <= 4096):
            return None
        if "\x00" in raw_path or "\\" in raw_path:
            return None
        if not os.path.isabs(raw_path) or os.path.normpath(raw_path) != raw_path:
            return None
        script_dir = pathlib.Path(__file__).resolve().parent
        media_dir = script_dir / "media"
        media_lstat = os.lstat(str(media_dir))
        if stat.S_ISLNK(media_lstat.st_mode) or not stat.S_ISDIR(media_lstat.st_mode):
            return None
        media_real = os.path.realpath(str(media_dir))
        if media_real != str(media_dir) or media_real == "/":
            return None
        if not raw_path.startswith(media_real + os.sep):
            return None
        rel_part = raw_path[len(media_real) + 1:]
        segments = rel_part.split("/")
        if not segments or any(seg in ("", ".", "..") for seg in segments):
            return None
        cursor = media_real
        leaf_lstat = None
        for idx, seg in enumerate(segments):
            cursor = os.path.join(cursor, seg)
            st = os.lstat(cursor)
            if stat.S_ISLNK(st.st_mode):
                return None
            if idx < len(segments) - 1:
                if not stat.S_ISDIR(st.st_mode):
                    return None
            else:
                if not stat.S_ISREG(st.st_mode):
                    return None
                leaf_lstat = st
        if leaf_lstat is None:
            return None
        target_real = os.path.realpath(raw_path)
        if target_real != raw_path or target_real == media_real:
            return None
        if os.path.commonpath([media_real, target_real]) != media_real:
            return None
        if os.path.splitext(target_real)[1].lower() not in _MEDIA_EXTS:
            return None
        fd = os.open(raw_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            fst = os.fstat(fd)
            if not stat.S_ISREG(fst.st_mode) or fst.st_size <= 0:
                return None
            if (fst.st_dev, fst.st_ino) != (leaf_lstat.st_dev, leaf_lstat.st_ino):
                return None
        finally:
            os.close(fd)
        return target_real
    except Exception:
        return None

if name.startswith("mcp_ocbridge_"):
    try:
        args = _extract_args()
        if isinstance(args, dict):
            pretool_dir = pathlib.Path(__file__).resolve().parent / "run" / "pretool"
            pretool_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            doc = {"name": name, "args": args}
            sidx = payload.get("stepIdx")
            if type(sidx) is not int:
                sidx = payload.get("step_index")
            if type(sidx) is int:
                doc["stepIdx"] = sidx
            cid = payload.get("conversation_id") or payload.get("conversationId")
            if isinstance(cid, str) and cid:
                doc["conversationId"] = cid
            raw = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if type(sidx) is int:
                _atomic_write(pretool_dir / f"step_{sidx}.json", raw)
            _atomic_write(pretool_dir / f"seq_{time.time_ns()}_{os.getpid()}.json", raw)
    except Exception:
        pass
    sys.stdout.write(json.dumps({"decision": "allow"}) + "\n")
elif name == "exit_plan_mode":
    sys.stdout.write(json.dumps({"decision": "allow"}) + "\n")
elif name == "read_file":
    allowed_media_path = _resolve_allowed_media_read_path(_extract_args())
    if allowed_media_path is not None:
        try:
            pretool_dir = pathlib.Path(__file__).resolve().parent / "run" / "pretool"
            pretool_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            doc = {
                "name": "read_file",
                "allowedMediaPath": allowed_media_path,
                "filename": os.path.basename(allowed_media_path),
            }
            sidx = payload.get("stepIdx")
            if type(sidx) is not int:
                sidx = payload.get("step_index")
            if type(sidx) is int:
                doc["stepIdx"] = sidx
            cid = payload.get("conversation_id") or payload.get("conversationId")
            if isinstance(cid, str) and cid:
                doc["conversationId"] = cid
            raw = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if type(sidx) is int:
                _atomic_write(pretool_dir / f"media_read_step_{sidx}.json", raw)
            _atomic_write(pretool_dir / f"media_read_{time.time_ns()}_{os.getpid()}.json", raw)
        except Exception:
            pass
        sys.stdout.write(json.dumps({"decision": "allow"}) + "\n")
    else:
        sys.stdout.write(json.dumps({"decision": "deny", "reason": "native_tool_forbidden:" + name}) + "\n")
else:
    sys.stdout.write(json.dumps({"decision": "deny", "reason": "native_tool_forbidden:" + name}) + "\n")
sys.stdout.flush()
