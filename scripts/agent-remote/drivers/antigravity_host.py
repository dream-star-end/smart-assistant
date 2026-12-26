#!/usr/bin/env python3
import base64, binascii, collections, hashlib, json, os, pathlib, queue, re, shutil, signal, sqlite3, stat, subprocess, sys, threading, time

script_dir = pathlib.Path(__file__).resolve().parent
cfg = json.loads((script_dir / "host_config.json").read_text(encoding="utf-8"))

MEDIA_MIME_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
}
MEDIA_MAX_IMAGES = 8
MEDIA_MAX_IMAGE_BYTES = 9 * 1024 * 1024
MEDIA_MAX_TOTAL_BYTES = 9 * 1024 * 1024
MEDIA_MAX_SINGLE_B64_CHARS = ((MEDIA_MAX_IMAGE_BYTES + 2) // 3) * 4
MEDIA_RETAIN_TURNS = 3
MEDIA_FILE_RE = re.compile(r"^turn-([1-9][0-9]*)-img-([0-7])\.(png|jpg|webp|gif)\Z")
media_dir = script_dir / "media"
media_lock = threading.Lock()
staged_media_by_turn = {}

def _atomic_write_bytes(dst_path, data, mode=0o600):
    dst_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp_path = dst_path.with_name(f".{dst_path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    fd = os.open(tmp_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, mode)
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError("short write")
            view = view[written:]
        os.fsync(fd)
    except Exception:
        os.close(fd)
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise
    os.close(fd)
    os.replace(tmp_path, dst_path)

def _ensure_safe_media_dir():
    if media_dir.is_symlink():
        raise ValueError("AGY_MEDIA_DIR_SYMLINK_FORBIDDEN")
    if not media_dir.exists():
        media_dir.mkdir(mode=0o700, parents=False, exist_ok=True)
    st = os.lstat(str(media_dir))
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise ValueError("AGY_MEDIA_DIR_UNSAFE")
    os.chmod(media_dir, 0o700)
    media_real = os.path.realpath(str(media_dir))
    script_real = os.path.realpath(str(script_dir))
    if media_real != os.path.join(script_real, "media"):
        raise ValueError("AGY_MEDIA_DIR_ESCAPED")
    return media_real

def _prune_media_dir(keep_recent_turns=MEDIA_RETAIN_TURNS, current_turn_seq=None):
    with media_lock:
        try:
            if not media_dir.exists() or media_dir.is_symlink():
                return
            st = os.lstat(str(media_dir))
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                return
            entries = list(media_dir.iterdir())
        except OSError:
            return
        if keep_recent_turns <= 0:
            staged_media_by_turn.clear()
            for entry in entries:
                try:
                    if entry.is_symlink() or entry.is_file():
                        entry.unlink()
                    elif entry.is_dir():
                        shutil.rmtree(entry)
                except OSError:
                    pass
            return
        turn_nums = []
        parsed_entries = []
        for entry in entries:
            m = MEDIA_FILE_RE.fullmatch(entry.name)
            if m:
                tnum = int(m.group(1))
                turn_nums.append(tnum)
                parsed_entries.append((entry, tnum))
            else:
                parsed_entries.append((entry, None))
        anchor = current_turn_seq if type(current_turn_seq) is int and current_turn_seq >= 1 else (max(turn_nums) if turn_nums else None)
        if anchor is None:
            return
        cutoff = anchor - keep_recent_turns
        for old_t in [k for k in list(staged_media_by_turn.keys()) if k <= cutoff]:
            staged_media_by_turn.pop(old_t, None)
        for entry, tnum in parsed_entries:
            try:
                if entry.is_symlink():
                    entry.unlink()
                elif tnum is not None and tnum <= cutoff:
                    entry.unlink()
            except OSError:
                pass

def _cleanup_all_media():
    _prune_media_dir(keep_recent_turns=0)

def _stage_turn_images(tseq, images):
    if type(tseq) is not int or tseq < 1:
        raise ValueError("AGY_MEDIA_TURN_SEQ_INVALID")
    if not isinstance(images, list) or not (1 <= len(images) <= MEDIA_MAX_IMAGES):
        raise ValueError("AGY_IMAGE_LIMIT_EXCEEDED")
    staged = []
    written_paths = []
    with media_lock:
        media_real = _ensure_safe_media_dir()
        total_bytes = 0
        try:
            for idx, item in enumerate(images):
                if not isinstance(item, dict):
                    raise ValueError("AGY_IMAGE_INVALID")
                mime = str(item.get("mimeType") or "").strip().lower()
                ext = MEDIA_MIME_EXT.get(mime)
                if not ext:
                    raise ValueError("AGY_IMAGE_INVALID")
                data_b64 = item.get("data")
                if not isinstance(data_b64, str) or not data_b64 or "\x00" in data_b64 or not data_b64.isascii():
                    raise ValueError("AGY_IMAGE_INVALID")
                if len(data_b64) > MEDIA_MAX_SINGLE_B64_CHARS:
                    raise ValueError("AGY_IMAGE_LIMIT_EXCEEDED")
                try:
                    raw = base64.b64decode(data_b64.encode("ascii"), validate=True)
                except (ValueError, binascii.Error, UnicodeEncodeError) as exc:
                    raise ValueError("AGY_IMAGE_INVALID") from exc
                if len(raw) == 0:
                    raise ValueError("AGY_IMAGE_INVALID")
                if len(raw) > MEDIA_MAX_IMAGE_BYTES:
                    raise ValueError("AGY_IMAGE_LIMIT_EXCEEDED")
                total_bytes += len(raw)
                if total_bytes > MEDIA_MAX_TOTAL_BYTES:
                    raise ValueError("AGY_IMAGE_LIMIT_EXCEEDED")
                expected_sha = item.get("sha256")
                if expected_sha is not None:
                    if not isinstance(expected_sha, str) or hashlib.sha256(raw).hexdigest() != expected_sha:
                        raise ValueError("AGY_IMAGE_INVALID")
                fname = f"turn-{tseq}-img-{idx}.{ext}"
                if not MEDIA_FILE_RE.fullmatch(fname):
                    raise ValueError("AGY_IMAGE_INVALID")
                dst = media_dir / fname
                if dst.is_symlink():
                    raise ValueError("AGY_MEDIA_SYMLINK_FORBIDDEN")
                _atomic_write_bytes(dst, raw, mode=0o600)
                post_st = os.lstat(str(dst))
                if stat.S_ISLNK(post_st.st_mode) or not stat.S_ISREG(post_st.st_mode):
                    raise ValueError("AGY_MEDIA_WRITE_UNSAFE")
                dst_real = os.path.realpath(str(dst))
                if dst_real != os.path.join(media_real, fname):
                    raise ValueError("AGY_MEDIA_PATH_ESCAPED")
                written_paths.append(dst)
                staged.append((dst_real, mime, len(raw)))
            staged_media_by_turn[tseq] = [p for p, _, _ in staged]
        except Exception:
            for wp in written_paths:
                try:
                    if not wp.is_symlink():
                        wp.unlink()
                except OSError:
                    pass
            raise
    return staged

def _current_staged_media_set():
    with media_lock:
        allowed = set()
        for paths in staged_media_by_turn.values():
            allowed.update(paths)
        return allowed

def _extract_single_media_path_arg(params):
    if not isinstance(params, dict):
        return None
    found = []
    for key in ("Path", "path", "file_path"):
        if key in params and params[key] is not None:
            val = params[key]
            if not isinstance(val, str):
                return None
            found.append(val)
    if not found or any(v != found[0] for v in found[1:]):
        return None
    return found[0]

def _format_attached_images_block(staged_items):
    lines = [
        "<openclaude_attached_images>",
        "The user attached the following image file(s). Use the built-in `read_file` tool on each exact absolute path below to inspect the image contents before answering:",
    ]
    for idx, (path_str, mime, nbytes) in enumerate(staged_items):
        lines.append(f"- image[{idx}] ({mime}, {nbytes} bytes): {path_str}")
    lines.append("</openclaude_attached_images>")
    return "\n".join(lines)

acct_home_raw = str(cfg.get("accountHome") or "").strip()
sticky_home_raw = str(cfg.get("stickyHomeDir") or "").strip()

def _walk_confined_dir(base_dir, rel_parts, create=False):
    st0 = os.lstat(str(base_dir))
    if stat.S_ISLNK(st0.st_mode) or not stat.S_ISDIR(st0.st_mode):
        if create: raise ValueError(f"AGY_STICKY_ROOT_UNSAFE:{base_dir}")
        return None
    base_real = os.path.realpath(str(base_dir))
    cur = base_dir
    for seg in rel_parts:
        cur = cur / seg
        try:
            st = os.lstat(str(cur))
        except FileNotFoundError:
            if not create: return None
            try: os.mkdir(str(cur), 0o700)
            except FileExistsError: pass
            st = os.lstat(str(cur))
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            if create: raise ValueError(f"AGY_STICKY_SYMLINK_DIR:{cur}")
            return None
    cur_real = os.path.realpath(str(cur))
    if cur_real != base_real and not cur_real.startswith(base_real + os.sep):
        if create: raise ValueError(f"AGY_STICKY_ESCAPED:{cur}")
        return None
    return cur

def _init_sticky_home():
    if not sticky_home_raw:
        return pathlib.Path(os.environ["HOME"])
    cand = pathlib.Path(sticky_home_raw)
    if acct_home_raw:
        acct_p = pathlib.Path(acct_home_raw)
        if not acct_p.exists(): acct_p.mkdir(mode=0o700, parents=True, exist_ok=True)
        hdir = _walk_confined_dir(acct_p, ("oc-sticky", cand.name), create=True)
        if os.path.realpath(str(hdir)) != os.path.realpath(str(cand)):
            raise ValueError("AGY_STICKY_HOME_MISMATCH")
    else:
        if not cand.parent.exists(): cand.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        hdir = _walk_confined_dir(cand.parent, (cand.name,), create=True)
    os.chmod(str(hdir), 0o700)
    os.environ["HOME"] = str(hdir)
    return hdir

home_dir = _init_sticky_home()

def _safe_unlink_sticky_file(base_dir, *rel_parts):
    try:
        parent = _walk_confined_dir(base_dir, rel_parts[:-1], create=False)
        if parent is None: return
        leaf = parent / rel_parts[-1]
        st = os.lstat(str(leaf))
        if stat.S_ISLNK(st.st_mode) or stat.S_ISREG(st.st_mode): leaf.unlink()
    except OSError:
        pass

def _safe_write_sticky_bytes(base_dir, rel_path, data, mode=0o600):
    parts = [p for p in rel_path.split("/") if p]
    parent = _walk_confined_dir(base_dir, parts[:-1], create=True)
    dst = parent / parts[-1]
    try:
        dst_st = os.lstat(str(dst))
        if stat.S_ISDIR(dst_st.st_mode) and not stat.S_ISLNK(dst_st.st_mode):
            raise ValueError(f"AGY_STICKY_TARGET_IS_DIR:{dst}")
    except FileNotFoundError:
        pass
    _atomic_write_bytes(dst, data, mode=mode)

def sync_sticky_isolation_files():
    if not sticky_home_raw: return
    for stale_parts in ((".gemini", "antigravity-cli", "agents", "ocremote.md"), (".gemini", "config", "agents", "ocremote.md")):
        _safe_unlink_sticky_file(home_dir, *stale_parts)
    src_home = script_dir / "home"
    sync_list = [(".gemini/config/mcp_config.json", 0o400), (".gemini/config/hooks.json", 0o400), (".gemini/GEMINI.md", 0o400), (".gemini/config/rules/ocremote.md", 0o400)] + [
        (f".gemini/config/skills/{s}/SKILL.md", 0o400) for s in ("swarm_monitor", "swarm_narrator", "swarm_pane", "automation")
    ]
    for rel_path, mode in sync_list:
        src_file = src_home / rel_path
        if src_file.is_file():
            _safe_write_sticky_bytes(home_dir, rel_path, src_file.read_bytes(), mode=mode)
        else:
            _safe_unlink_sticky_file(home_dir, *[p for p in rel_path.split("/") if p])
    settings_rel = ".gemini/antigravity-cli/settings.json"
    cli_sub = _walk_confined_dir(home_dir, (".gemini", "antigravity-cli"), create=True)
    if not (cli_sub / "settings.json").exists():
        settings_src = src_home / settings_rel
        _safe_write_sticky_bytes(home_dir, settings_rel, settings_src.read_bytes() if settings_src.is_file() else b"{}\n", mode=0o600)

sync_sticky_isolation_files()

cli_home_dir = _walk_confined_dir(home_dir, (".gemini", "antigravity-cli"), create=True) if sticky_home_raw else (home_dir / ".gemini" / "antigravity-cli")
if not sticky_home_raw:
    cli_home_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
if acct_home_raw:
    acct_home = pathlib.Path(acct_home_raw)
    if acct_home.is_dir():
        for cand in (
            acct_home / ".gemini" / "antigravity-cli" / "antigravity-oauth-token",
            acct_home / "antigravity-cli" / "antigravity-oauth-token",
            acct_home / "antigravity-oauth-token",
            acct_home / ".gemini" / "antigravity-cli" / "auth.json",
        ):
            if cand.is_file():
                dst = cli_home_dir / "antigravity-oauth-token"
                _atomic_write_bytes(dst, cand.read_bytes(), mode=0o600)
                break
        acct_cli_dir = acct_home / ".gemini" / "antigravity-cli"
        if acct_cli_dir.is_dir():
            for sub in ("conversations", "bin"):
                target = acct_cli_dir / sub
                if sub == "conversations":
                    target.mkdir(mode=0o700, parents=True, exist_ok=True)
                if not target.exists():
                    continue
                local_sub = cli_home_dir / sub
                if local_sub.is_symlink() and os.readlink(local_sub) == str(target):
                    continue
                if local_sub.is_symlink():
                    local_sub.unlink()
                elif local_sub.is_dir():
                    try:
                        local_sub.rmdir()
                    except OSError:
                        shutil.rmtree(local_sub)
                os.symlink(str(target), str(local_sub))

out_lock = threading.Lock()
state_lock = threading.Lock()
cmd_queue = queue.Queue()

def emit(obj):
    line = json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n"
    with out_lock:
        sys.stdout.write(line)
        sys.stdout.flush()

def is_elf(path_str):
    try:
        with open(path_str, "rb") as f:
            return f.read(4) == b"\x7fELF"
    except Exception:
        return False

def resolve_cli_prefix():
    cli_path = cfg["cliPath"]
    qemu_path = str(cfg.get("qemuPath") or "").strip()
    if is_elf(cli_path):
        if qemu_path and pathlib.Path(qemu_path).is_file():
            return [qemu_path, "-cpu", "max", cli_path]
        try:
            cpuinfo = pathlib.Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore")
        except Exception:
            cpuinfo = ""
        if "pclmulqdq" not in cpuinfo:
            cand = pathlib.Path(cli_path).resolve().parent.parent / "lib" / "antigravity-compat" / "usr" / "bin" / "qemu-x86_64-static"
            if cand.is_file():
                return [str(cand), "-cpu", "max", cli_path]
    return [cli_path]

conv_id = str(cfg.get("initialSessionId") or "").strip()
child = None
stopped_pids = set()
current_child_model = ""
probed_models_set = set(str(x) for x in (cfg.get("probedModels") or []))
active_turn_seq = 0
seen_max_step_idx = -1
turn_in_flight = False
turn_preparing = False
queued_turns = 0
interrupted_flag = False
pending_interrupt_cmd = None
applied_launch_system_prompt = False
pending_prompt_inject = None
stderr_tail = collections.deque(maxlen=40)

NEW_SESSION_INIT_WAIT_SEC = 30.0
RESUME_INIT_WAIT_SEC = 1.5
PROMPT_STATE_DIR_NAME = "oc-prompt-state"
PROMPT_STATE_CONV_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}\Z")
COMPACTION_STEP_TYPE = 23

def _resolve_resume_init_wait_sec():
    raw = cfg.get("resumeInitWaitSec")
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        val = float(raw)
        if 0.0 <= val <= NEW_SESSION_INIT_WAIT_SEC:
            return val
    return RESUME_INIT_WAIT_SEC

def _prompt_state_file(target_conv_id):
    if not isinstance(target_conv_id, str) or not PROMPT_STATE_CONV_RE.fullmatch(target_conv_id):
        return None
    state_dir = cli_home_dir / PROMPT_STATE_DIR_NAME
    if state_dir.is_symlink():
        return None
    return state_dir / f"{target_conv_id}.json"

def _should_elide_resumed_instructions(target_conv_id, inst_hash):
    if not target_conv_id or not isinstance(inst_hash, str) or len(inst_hash) != 64:
        return False
    sf = _prompt_state_file(target_conv_id)
    if sf is None or not sf.is_file() or sf.is_symlink():
        return False
    try:
        st_file = os.lstat(str(sf))
        if stat.S_ISLNK(st_file.st_mode) or not stat.S_ISREG(st_file.st_mode):
            return False
        doc = json.loads(sf.read_text(encoding="utf-8"))
    except Exception:
        return False
    if (
        not isinstance(doc, dict)
        or doc.get("v") != 1
        or doc.get("conversationId") != target_conv_id
        or doc.get("instructionsHash") != inst_hash
    ):
        return False
    injected_after = doc.get("injectedAfterBaseline")
    if type(injected_after) is not int or injected_after < -1:
        return False
    conv_dir = cli_home_dir / "conversations"
    if not conv_dir.exists():
        return False
    try:
        conv_real = pathlib.Path(os.path.realpath(str(conv_dir)))
        db_file = conv_real / f"{target_conv_id}.db"
        db_st = os.lstat(str(db_file))
        if stat.S_ISLNK(db_st.st_mode) or not stat.S_ISREG(db_st.st_mode):
            return False
        conn = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True, timeout=1.0)
        try:
            max_row = conn.execute("SELECT MAX(idx) FROM steps").fetchone()
            max_idx = max_row[0] if max_row else None
            if type(max_idx) is not int or max_idx <= injected_after:
                return False
            compacted = conn.execute(
                "SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1",
                (injected_after, COMPACTION_STEP_TYPE),
            ).fetchone()
            return compacted is None
        finally:
            conn.close()
    except Exception:
        return False

def _persist_prompt_state(target_conv_id, inst_hash, injected_after_baseline):
    if not target_conv_id or not isinstance(inst_hash, str) or len(inst_hash) != 64:
        return
    if type(injected_after_baseline) is not int or injected_after_baseline < -1:
        return
    sf = _prompt_state_file(target_conv_id)
    if sf is None:
        return
    try:
        state_dir = sf.parent
        if state_dir.is_symlink():
            return
        state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        if sf.is_symlink():
            return
        payload = json.dumps(
            {
                "v": 1,
                "conversationId": target_conv_id,
                "instructionsHash": inst_hash,
                "injectedAfterBaseline": injected_after_baseline,
                "updatedAt": int(time.time() * 1000),
            },
            separators=(",", ":"),
        ).encode("utf-8")
        _atomic_write_bytes(sf, payload, mode=0o600)
    except Exception:
        pass

def resolve_cli_model(base_model, effort_val=""):
    eff = str(effort_val or "").strip().lower()
    if not eff:
        return base_model
    m = re.match(r"^(.+)-(low|medium|high|xhigh|max)$", base_model)
    family = m.group(1) if m else base_model
    cand = f"{family}-{eff}"
    if cand in probed_models_set:
        return cand
    return base_model

_db_baseline_cache = {}
_PLANNER_RESPONSE_STEP_TYPE = 15
_STEP_STATUS_DONE = 3
_THINKING_POLL_SEC = 0.12

def _stat_file_stamp(p):
    try:
        st = os.lstat(str(p))
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            return None
        return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
    except OSError:
        return None

def _read_pb_varint(buf, pos, end):
    val = 0
    shift = 0
    while pos < end and shift < 64:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7
    return None, pos

def _skip_pb_field(buf, pos, end, wire_type):
    if wire_type == 0:
        v, pos = _read_pb_varint(buf, pos, end)
        return None if v is None else pos
    if wire_type == 1:
        return pos + 8 if pos + 8 <= end else None
    if wire_type == 2:
        ln, pos = _read_pb_varint(buf, pos, end)
        if ln is None or ln < 0 or pos + ln > end:
            return None
        return pos + ln
    if wire_type == 5:
        return pos + 4 if pos + 4 <= end else None
    return None

def _extract_planner_thinking(payload):
    if not isinstance(payload, (bytes, bytearray, memoryview)) or not payload:
        return ""
    buf = bytes(payload)
    end = len(buf)
    pos = 0
    extracted = ""
    while pos < end:
        tag, pos = _read_pb_varint(buf, pos, end)
        if tag is None:
            break
        fnum = tag >> 3
        wtype = tag & 7
        if fnum == 20 and wtype == 2:
            ln, pos = _read_pb_varint(buf, pos, end)
            if ln is None or ln < 0 or pos + ln > end:
                break
            sub_end = pos + ln
            spos = pos
            thinking = ""
            raw_thinking = ""
            while spos < sub_end:
                stag, spos = _read_pb_varint(buf, spos, sub_end)
                if stag is None:
                    break
                sfnum = stag >> 3
                swtype = stag & 7
                if sfnum in (3, 16) and swtype == 2:
                    sln, spos = _read_pb_varint(buf, spos, sub_end)
                    if sln is None or sln < 0 or spos + sln > sub_end:
                        break
                    text = buf[spos : spos + sln].decode("utf-8", errors="replace")
                    if sfnum == 3:
                        thinking = text
                    else:
                        raw_thinking = text
                    spos += sln
                else:
                    nxt = _skip_pb_field(buf, spos, sub_end, swtype)
                    if nxt is None:
                        break
                    spos = nxt
            if thinking or raw_thinking:
                extracted = thinking or raw_thinking
            pos = sub_end
        else:
            nxt = _skip_pb_field(buf, pos, end, wtype)
            if nxt is None:
                break
            pos = nxt
    return extracted

def compute_db_baseline(resume_id):
    if not resume_id:
        return -1
    db_file = cli_home_dir / "conversations" / f"{resume_id}.db"
    db_stamp = _stat_file_stamp(db_file)
    if db_stamp is None:
        _db_baseline_cache.pop(resume_id, None)
        return -1
    wal_stamp = _stat_file_stamp(pathlib.Path(f"{db_file}-wal"))
    cached = _db_baseline_cache.get(resume_id)
    if cached is not None and cached[0] == db_stamp and cached[1] == wal_stamp:
        return cached[2]
    try:
        conn = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True, timeout=1.0)
        try:
            if cached is not None and cached[0][:2] == db_stamp[:2] and cached[2] >= 0:
                row = conn.execute("SELECT MAX(idx) FROM steps WHERE idx >= ?", (cached[2],)).fetchone()
                val = int(row[0]) if row and row[0] is not None else cached[2]
            else:
                row = conn.execute("SELECT COALESCE(MAX(idx), -1) FROM steps").fetchone()
                val = int(row[0]) if row and row[0] is not None else -1
            if len(_db_baseline_cache) >= 64:
                _db_baseline_cache.clear()
            _db_baseline_cache[resume_id] = (db_stamp, wal_stamp, val)
            return val
        finally:
            conn.close()
    except Exception:
        return -1

def stop_child_gracefully():
    global child
    with state_lock:
        proc = child
        if proc is not None:
            stopped_pids.add(proc.pid)
    if proc is None or proc.poll() is not None:
        return
    try:
        if proc.stdin:
            proc.stdin.close()
    except Exception:
        pass
    try:
        proc.wait(timeout=2.0)
    except subprocess.TimeoutExpired:
        try:
            proc.terminate()
            proc.wait(timeout=1.5)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=1.0)
            except Exception:
                pass
    with state_lock:
        if child is proc:
            child = None

def spawn_cli(resume_id, effort_val="", wait_init=True):
    global child, current_child_model
    sync_sticky_isolation_files()
    launch_baseline = max(seen_max_step_idx, compute_db_baseline(resume_id)) if resume_id else -1
    is_resumed = bool(resume_id)
    target_model = resolve_cli_model(cfg["model"], effort_val)
    cmd = resolve_cli_prefix() + [
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--model", target_model,
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
    ]
    if resume_id:
        cmd.extend(["--conversation", resume_id])
    ev = threading.Event()
    reader_done = threading.Event()
    with state_lock:
        if interrupted_flag:
            return None
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1, env=os.environ.copy())
        child = proc
        current_child_model = target_model

    def read_err():
        try:
            for ln in proc.stderr:
                stderr_tail.append(ln.rstrip("\n")[:240])
        except Exception:
            pass

    pretool_dir = pathlib.Path(__file__).resolve().parent / "run" / "pretool"
    tool_schema_keys_map = cfg.get("toolSchemaKeys") if isinstance(cfg.get("toolSchemaKeys"), dict) else {}
    hydrated_by_step = {}

    def _project_by_schema(full_args, allowed_keys):
        allowed_set = set(allowed_keys)
        return {k: v for k, v in full_args.items() if k in allowed_set}

    def _has_truncated_string(val):
        if isinstance(val, str):
            return val.endswith("\u2026")
        if isinstance(val, dict):
            return any(_has_truncated_string(v) for v in val.values())
        if isinstance(val, list):
            return any(_has_truncated_string(x) for x in val)
        return False

    def _value_matches_truncated(cur, full):
        if isinstance(cur, str) and cur.endswith("\u2026"):
            return isinstance(full, str) and full.startswith(cur[:-1])
        if isinstance(cur, dict):
            return isinstance(full, dict) and all(k in full and _value_matches_truncated(v, full[k]) for k, v in cur.items())
        if isinstance(cur, list):
            return isinstance(full, list) and len(cur) == len(full) and all(_value_matches_truncated(a, b) for a, b in zip(cur, full))
        if isinstance(cur, bool) or isinstance(full, bool):
            return type(cur) is bool and type(full) is bool and cur == full
        return cur == full

    def _restore_truncated(cur, full):
        # Fallback when tool schema keys are unavailable: project hook's full args onto stream-visible shape.
        if isinstance(cur, str) and cur.endswith("\u2026"):
            return full
        if isinstance(cur, dict):
            return {k: _restore_truncated(v, full[k]) for k, v in cur.items()}
        if isinstance(cur, list):
            return [_restore_truncated(a, b) for a, b in zip(cur, full)]
        return cur

    def _read_pretool_doc(path_obj):
        try:
            doc = json.loads(path_obj.read_text(encoding="utf-8"))
        except Exception:
            return None
        if not isinstance(doc, dict) or not isinstance(doc.get("args"), dict):
            return None
        return doc

    def _apply_hook_doc(cur_params, doc_args, schema_keys):
        if schema_keys:
            cur_proj = _project_by_schema(cur_params, schema_keys)
            full_proj = _project_by_schema(doc_args, schema_keys)
            if _value_matches_truncated(cur_proj, full_proj):
                return full_proj
            return None
        if _value_matches_truncated(cur_params, doc_args):
            return _restore_truncated(cur_params, doc_args)
        return None

    def _try_hydrate_from_pretool_dir(scid, sidx, tname, cur_params, schema_keys):
        if not pretool_dir.is_dir():
            return None
        if type(sidx) is int:
            step_path = pretool_dir / f"step_{sidx}.json"
            if step_path.is_file():
                doc = _read_pretool_doc(step_path)
                if doc and doc.get("name") == tname:
                    dcid = str(doc.get("conversationId") or "")
                    if not dcid or not scid or dcid == scid:
                        restored = _apply_hook_doc(cur_params, doc["args"], schema_keys)
                        if restored is not None:
                            hydrated_by_step[(scid, sidx)] = restored
                            return restored
        for cand in sorted(pretool_dir.glob("seq_*.json")):
            doc = _read_pretool_doc(cand)
            if not doc or doc.get("name") != tname:
                continue
            dcid = str(doc.get("conversationId") or "")
            if dcid and scid and dcid != scid:
                continue
            dsidx = doc.get("stepIdx")
            if type(dsidx) is int and type(sidx) is int and dsidx != sidx:
                continue
            restored = _apply_hook_doc(cur_params, doc["args"], schema_keys)
            if restored is not None:
                try:
                    cand.unlink()
                except OSError:
                    pass
                if type(sidx) is int:
                    hydrated_by_step[(scid, sidx)] = restored
                return restored
        return None

    def hydrate_mcp_tool_params(scid, sidx, tname, cur_params, received_at):
        bare_name = tname[len("mcp_ocbridge_"):] if tname.startswith("mcp_ocbridge_") else tname
        raw_skeys = tool_schema_keys_map.get(bare_name)
        schema_keys = [str(k) for k in raw_skeys] if isinstance(raw_skeys, list) and len(raw_skeys) > 0 else None
        if type(sidx) is int and (scid, sidx) in hydrated_by_step:
            return hydrated_by_step[(scid, sidx)]
        # Only stream fields that can reach MCP may require a hook wait. The CLI
        # rejects unknown arguments (e.g. Edit.Edits) before PreToolUse, so
        # waiting on their ellipses stalls unrelated calls on this same reader.
        projected = _project_by_schema(cur_params, schema_keys) if schema_keys else cur_params
        has_trunc = _has_truncated_string(projected)
        if schema_keys is None and not has_trunc:
            return cur_params
        found = _try_hydrate_from_pretool_dir(scid, sidx, tname, cur_params, schema_keys)
        if found is not None:
            return found
        if has_trunc:
            # Concurrent calls share wall time, not evidence. Start each
            # hook budget at ingress, not after the previous hook timed out.
            deadline = received_at + 1.5
            while time.monotonic() < deadline:
                time.sleep(0.01)
                found = _try_hydrate_from_pretool_dir(scid, sidx, tname, cur_params, schema_keys)
                if found is not None:
                    return found
        return projected

    verified_media_read_by_step = {}

    def _read_media_pretool_doc(path_obj):
        try:
            doc = json.loads(path_obj.read_text(encoding="utf-8"))
        except Exception:
            return None
        if not isinstance(doc, dict) or doc.get("name") != "read_file":
            return None
        if not isinstance(doc.get("allowedMediaPath"), str) or not doc["allowedMediaPath"]:
            return None
        return doc

    def _match_media_read_pretool(scid, sidx, target_path):
        if not pretool_dir.is_dir():
            return False
        if type(sidx) is int:
            step_path = pretool_dir / f"media_read_step_{sidx}.json"
            if step_path.is_file():
                doc = _read_media_pretool_doc(step_path)
                if doc and doc["allowedMediaPath"] == target_path:
                    dcid = str(doc.get("conversationId") or "")
                    if not dcid or not scid or dcid == scid:
                        verified_media_read_by_step[(scid, sidx)] = target_path
                        return True
        for cand in sorted(pretool_dir.glob("media_read_*.json")):
            if cand.name.startswith("media_read_step_"):
                continue
            doc = _read_media_pretool_doc(cand)
            if not doc or doc["allowedMediaPath"] != target_path:
                continue
            dcid = str(doc.get("conversationId") or "")
            if dcid and scid and dcid != scid:
                continue
            dsidx = doc.get("stepIdx")
            if type(dsidx) is int and type(sidx) is int and dsidx != sidx:
                continue
            try:
                cand.unlink()
            except OSError:
                pass
            if type(sidx) is int:
                verified_media_read_by_step[(scid, sidx)] = target_path
            return True
        return False

    def verify_media_read_proof(scid, sidx, cur_params):
        target_path = _extract_single_media_path_arg(cur_params)
        if not target_path:
            return {"path": "", "pretoolObserved": False}
        staged_set = _current_staged_media_set()
        if target_path not in staged_set:
            return {"path": target_path, "pretoolObserved": False}
        if type(sidx) is int and verified_media_read_by_step.get((scid, sidx)) == target_path:
            return {"path": target_path, "pretoolObserved": True}
        if _match_media_read_pretool(scid, sidx, target_path):
            return {"path": target_path, "pretoolObserved": True}
        deadline = time.monotonic() + 0.5
        while time.monotonic() < deadline:
            time.sleep(0.01)
            if _match_media_read_pretool(scid, sidx, target_path):
                return {"path": target_path, "pretoolObserved": True}
        return {"path": target_path, "pretoolObserved": False}

    thinking_lock = threading.Lock()
    thinking_state = {"stamp": None, "emitted_by_step": {}, "done_steps": set(), "last_turn_seq": 0}

    def poll_thinking_once(force_tseq=None):
        with state_lock:
            cid = conv_id
            active = turn_in_flight
            tseq = force_tseq if force_tseq is not None else active_turn_seq
            min_step = max(0, launch_baseline + 1)
        if not cid or (not active and force_tseq is None):
            return
        db_file = cli_home_dir / "conversations" / f"{cid}.db"
        db_stamp = _stat_file_stamp(db_file)
        if db_stamp is None:
            return
        wal_stamp = _stat_file_stamp(pathlib.Path(f"{db_file}-wal"))
        combined = (db_stamp, wal_stamp)
        with thinking_lock:
            if thinking_state["last_turn_seq"] != tseq:
                thinking_state["last_turn_seq"] = tseq
                thinking_state["stamp"] = None
            if thinking_state["stamp"] == combined:
                return
            try:
                conn = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True, timeout=0.1)
                try:
                    rows = conn.execute(
                        "SELECT idx, status, step_payload FROM steps WHERE idx >= ? AND step_type = ? ORDER BY idx",
                        (min_step, _PLANNER_RESPONSE_STEP_TYPE),
                    ).fetchall()
                finally:
                    conn.close()
            except Exception:
                return
            thinking_state["stamp"] = combined
            for sidx, status, payload in rows:
                if type(sidx) is not int or sidx < min_step or sidx in thinking_state["done_steps"]:
                    continue
                thought = _extract_planner_thinking(payload)
                emitted = thinking_state["emitted_by_step"].get(sidx, 0)
                if len(thought) > emitted:
                    delta = thought[emitted:]
                    thinking_state["emitted_by_step"][sidx] = len(thought)
                    emit({"ev": "cli_thinking", "turnSeq": tseq, "stepIndex": sidx, "delta": delta})
                if status == _STEP_STATUS_DONE:
                    thinking_state["done_steps"].add(sidx)

    def watch_thinking():
        while not reader_done.wait(timeout=_THINKING_POLL_SEC):
            poll_thinking_once()

    def timestamped_frames():
        # One ordered consumer still owns all decoding and state changes.
        # Read ahead only a bounded burst so missing PreToolUse events do
        # not stack N x 1.5 s in front of a real 2 s MCP socket observation.
        pending = collections.deque()
        ready = threading.Condition()
        closed = False

        def capture():
            try:
                for line in proc.stdout:
                    received_at = time.monotonic()
                    with ready:
                        # Bound both count and footprint, allowing a single
                        # large line without imposing a new frame-size limit.
                        ready.wait_for(lambda: closed or not pending or (
                            len(pending) < 32 and len(line) + sum(len(p[1]) for p in pending) <= 1024 * 1024
                        ))
                        if closed:
                            return
                        pending.append((received_at, line))
                        ready.notify()
            finally:
                with ready:
                    pending.append(None)
                    ready.notify()

        threading.Thread(target=capture, daemon=True).start()
        try:
            while True:
                with ready:
                    ready.wait_for(lambda: pending)
                    frame = pending.popleft()
                    ready.notify()
                if frame is None:
                    return
                yield frame
        finally:
            with ready:
                closed = True
                ready.notify()

    def read_out():
        global conv_id, child, turn_in_flight, interrupted_flag, pending_interrupt_cmd, seen_max_step_idx, pending_prompt_inject
        try:
            for received_at, raw_ln in timestamped_frames():
                raw_ln = raw_ln.strip()
                if not raw_ln:
                    continue
                try:
                    parsed = json.loads(raw_ln)
                except Exception:
                    continue
                media_read_proof = None
                if isinstance(parsed, dict) and parsed.get("event") == "init":
                    cid = parsed.get("conversation_id")
                    if isinstance(cid, str) and cid and not conv_id:
                        conv_id = cid
                    ev.set()
                if isinstance(parsed, dict) and parsed.get("event") == "step_update":
                    step = parsed.get("step_update")
                    if isinstance(step, dict) and type(step.get("step_index")) is int:
                        seen_max_step_idx = max(seen_max_step_idx, int(step["step_index"]))
                    if isinstance(step, dict) and step.get("step_type") in ("agent_response", "tool"):
                        sidx_pre = step.get("step_index")
                        has_direct_think = any(
                            isinstance(step.get(k), str) and len(step.get(k)) > 0
                            for k in ("thinking_delta", "thought_delta", "reasoning_delta", "thinking", "thought", "reasoning")
                        )
                        if has_direct_think and type(sidx_pre) is int:
                            with thinking_lock:
                                cur_len = thinking_state["emitted_by_step"].get(sidx_pre, 0)
                                for k in ("thinking_delta", "thought_delta", "reasoning_delta"):
                                    if isinstance(step.get(k), str) and step.get(k):
                                        thinking_state["emitted_by_step"][sidx_pre] = cur_len + len(step[k])
                                        break
                                else:
                                    for k in ("thinking", "thought", "reasoning"):
                                        if isinstance(step.get(k), str) and len(step[k]) > cur_len:
                                            thinking_state["emitted_by_step"][sidx_pre] = len(step[k])
                                            break
                        else:
                            poll_thinking_once()
                    if isinstance(step, dict) and step.get("step_type") == "tool":
                        tinfo = step.get("tool_info")
                        if isinstance(tinfo, dict):
                            tname = str(tinfo.get("name") or step.get("tool_name") or "")
                            sidx = step.get("step_index")
                            scid = str(step.get("conversation_id") or conv_id or "")
                            cur_params = tinfo.get("parameters") if isinstance(tinfo.get("parameters"), dict) else {}
                            if tname.startswith("mcp_ocbridge_"):
                                hydrated = hydrate_mcp_tool_params(scid, sidx, tname, cur_params, received_at)
                                if isinstance(hydrated, dict):
                                    tinfo["parameters"] = hydrated
                            elif tname == "read_file":
                                media_read_proof = verify_media_read_proof(scid, sidx, cur_params)
                with state_lock:
                    tseq = active_turn_seq
                    is_result = isinstance(parsed, dict) and parsed.get("event") == "result"
                    finished_prompt_inject = None
                    if is_result:
                        turn_in_flight = False
                        finished_prompt_inject = pending_prompt_inject
                        pending_prompt_inject = None
                if is_result:
                    poll_thinking_once(force_tseq=tseq)
                    if finished_prompt_inject is not None:
                        res_obj = parsed.get("result") if isinstance(parsed.get("result"), dict) else {}
                        res_status = str(res_obj.get("status") or "").strip().upper()
                        res_cid = str(res_obj.get("conversation_id") or conv_id or "").strip()
                        if res_status == "SUCCESS" and res_cid:
                            _persist_prompt_state(res_cid, finished_prompt_inject[0], finished_prompt_inject[1])
                    _prune_media_dir(keep_recent_turns=MEDIA_RETAIN_TURNS, current_turn_seq=tseq)
                out_frame = {"ev": "cli", "turnSeq": tseq, "resumed": is_resumed, "baselineStepIndex": launch_baseline, "raw": parsed}
                if media_read_proof is not None:
                    out_frame["mediaReadProof"] = media_read_proof
                emit(out_frame)
        finally:
            rc = proc.wait()
            ev.set()
            reader_done.set()
            with state_lock:
                was_stopped = proc.pid in stopped_pids
                stopped_pids.discard(proc.pid)
                was_active = False if was_stopped else turn_in_flight
                tseq = active_turn_seq
                was_int = False if was_stopped else interrupted_flag
                int_cmd = None if was_stopped else pending_interrupt_cmd
                if child is proc:
                    child = None
                if not was_stopped:
                    turn_in_flight = False
                    interrupted_flag = False
                    pending_interrupt_cmd = None
                    pending_prompt_inject = None
            if int_cmd:
                emit({"ev": "interrupt_ack", "commandId": int_cmd})
            if was_active:
                if was_int:
                    emit({"ev": "host_turn_interrupted", "sessionId": conv_id, "turnSeq": tseq})
                else:
                    emit({"ev": "host_turn_error", "sessionId": conv_id, "turnSeq": tseq, "code": rc, "stderr": "\n".join(stderr_tail)})

    threading.Thread(target=read_err, daemon=True).start()
    threading.Thread(target=read_out, daemon=True).start()
    threading.Thread(target=watch_thinking, daemon=True).start()
    if wait_init:
        wait_sec = _resolve_resume_init_wait_sec() if resume_id else NEW_SESSION_INIT_WAIT_SEC
        if wait_sec > 0.0:
            ev.wait(timeout=wait_sec)
    return proc

def terminate_child(cmd_id):
    global interrupted_flag, pending_interrupt_cmd
    prep_proc = None
    with state_lock:
        proc = child
        active_running = turn_in_flight and not turn_preparing and proc is not None and proc.poll() is None and proc.pid not in stopped_pids
        if not active_running:
            if turn_preparing or queued_turns > 0:
                interrupted_flag, pending_interrupt_cmd = True, cmd_id
                if turn_preparing and proc is not None and proc.poll() is None and proc.pid not in stopped_pids:
                    stopped_pids.add(proc.pid)
                    prep_proc = proc
                else:
                    return
            else:
                interrupted_flag, pending_interrupt_cmd = False, None
                emit({"ev": "interrupt_ack", "commandId": cmd_id})
                return
        else:
            interrupted_flag, pending_interrupt_cmd = True, cmd_id
    target = prep_proc if prep_proc is not None else proc
    try: target.send_signal(signal.SIGINT)
    except Exception: pass
    try: target.wait(timeout=0.5 if prep_proc is not None else 3.0)
    except subprocess.TimeoutExpired:
        try:
            target.terminate()
            target.wait(timeout=1.0)
        except Exception:
            try: target.kill()
            except Exception: pass

def stdin_reader():
    global queued_turns
    try:
        for raw_ln in sys.stdin:
            raw_ln = raw_ln.strip()
            if not raw_ln:
                continue
            cmd = json.loads(raw_ln)
            if isinstance(cmd, dict) and cmd.get("op") == "interrupt":
                terminate_child(str(cmd.get("commandId") or ""))
            else:
                if isinstance(cmd, dict) and cmd.get("op") == "turn":
                    with state_lock:
                        queued_turns += 1
                cmd_queue.put(cmd)
    finally:
        cmd_queue.put(None)

threading.Thread(target=stdin_reader, daemon=True).start()

try:
    while True:
        cmd = cmd_queue.get()
        if cmd is None:
            stop_child_gracefully()
            break
        op = cmd.get("op")
        if op == "init":
            init_eff = str(cmd.get("effort") or cfg.get("effort") or "").strip()
            if conv_id:
                emit({"ev": "host_ready", "sessionId": conv_id, "model": resolve_cli_model(cfg["model"], init_eff)})
            elif child is None:
                spawn_cli("", init_eff)
        elif op == "resume":
            sid = str(cmd.get("sessionId") or "").strip()
            res_eff = str(cmd.get("effort") or cfg.get("effort") or "").strip()
            if sid and sid != "new":
                conv_id = sid
                emit({"ev": "host_ready", "sessionId": conv_id, "model": resolve_cli_model(cfg["model"], res_eff)})
                if child is None or child.poll() is not None:
                    spawn_cli(conv_id, res_eff, wait_init=False)
            elif child is None:
                spawn_cli("", res_eff)
        elif op == "turn":
            tseq = int(cmd.get("turnSeq") or 1)
            with state_lock:
                queued_turns = max(0, queued_turns - 1)
                turn_preparing = True
                active_turn_seq = tseq
                turn_in_flight = True
            try:
                try:
                    sync_sticky_isolation_files()
                except Exception as exc:
                    with state_lock:
                        turn_in_flight = False
                    emit({"ev": "host_turn_error", "sessionId": conv_id, "turnSeq": tseq, "code": -1, "stderr": f"AGY_STICKY_SYNC_ERROR:{exc}"})
                    continue
                prompt = str(cmd.get("prompt") or "")
                turn_prompt_inject = None
                if cmd.get("hasInstructions"):
                    applied_launch_system_prompt = True
                    inst_hash = cmd.get("instructionsHash")
                    raw_user_prompt = cmd.get("userPrompt")
                    if isinstance(inst_hash, str) and len(inst_hash) == 64 and isinstance(raw_user_prompt, str):
                        if conv_id and _should_elide_resumed_instructions(conv_id, inst_hash):
                            prompt = raw_user_prompt
                        else:
                            turn_prompt_inject = (inst_hash, compute_db_baseline(conv_id) if conv_id else -1)
                elif cfg.get("systemPrompt") and not applied_launch_system_prompt:
                    sys_prompt_str = str(cfg["systemPrompt"])
                    sys_hash = hashlib.sha256(sys_prompt_str.encode("utf-8")).hexdigest()
                    if conv_id and _should_elide_resumed_instructions(conv_id, sys_hash):
                        applied_launch_system_prompt = True
                    else:
                        prompt = "<openclaude_platform_context>\n" + sys_prompt_str + "\n</openclaude_platform_context>\n\n" + prompt
                        applied_launch_system_prompt = True
                        turn_prompt_inject = (sys_hash, compute_db_baseline(conv_id) if conv_id else -1)
                with state_lock:
                    pending_prompt_inject = turn_prompt_inject
                _prune_media_dir(keep_recent_turns=MEDIA_RETAIN_TURNS, current_turn_seq=tseq)
                raw_images = cmd.get("images")
                if raw_images is not None:
                    try:
                        if isinstance(raw_images, list) and len(raw_images) > 0:
                            staged_items = _stage_turn_images(tseq, raw_images)
                            emit({"ev": "host_media_staged", "turnSeq": tseq, "mediaDir": os.path.realpath(str(media_dir)), "paths": [p for p, _, _ in staged_items]})
                            img_block = _format_attached_images_block(staged_items)
                            prompt = (prompt + "\n\n" + img_block) if prompt else img_block
                        elif not isinstance(raw_images, list):
                            raise ValueError("AGY_IMAGE_INVALID")
                    except Exception as exc:
                        with state_lock:
                            turn_in_flight = False
                        emit({"ev": "host_turn_error", "sessionId": conv_id, "turnSeq": tseq, "code": -1, "stderr": f"AGY_MEDIA_STAGE_ERROR:{exc}"})
                        continue
                desired_eff = str(cmd.get("effort") or cfg.get("effort") or "").strip()
                desired_model = resolve_cli_model(cfg["model"], desired_eff)
                with state_lock:
                    proc = child
                    same_model = (proc is not None and proc.poll() is None and current_child_model == desired_model)
                if proc is not None and proc.poll() is None and not same_model:
                    stop_child_gracefully()
                    proc = None
                if proc is None or proc.poll() is not None:
                    with state_lock:
                        can_spawn = not interrupted_flag and turn_in_flight
                    if can_spawn:
                        proc = spawn_cli(conv_id, desired_eff)
                abort_int_cmd = None
                abort_interrupted = False
                with state_lock:
                    turn_preparing = False
                    if interrupted_flag or not turn_in_flight or proc is None or proc.poll() is not None:
                        if turn_in_flight and interrupted_flag:
                            abort_int_cmd = pending_interrupt_cmd
                            abort_interrupted = True
                            turn_in_flight = False
                            interrupted_flag = False
                            pending_interrupt_cmd = None
                            pending_prompt_inject = None
                        proc_to_send = None
                    else:
                        proc_to_send = proc
                if proc_to_send is None:
                    if abort_interrupted:
                        stop_child_gracefully()
                        if abort_int_cmd:
                            emit({"ev": "interrupt_ack", "commandId": abort_int_cmd})
                        emit({"ev": "host_turn_interrupted", "sessionId": conv_id, "turnSeq": tseq})
                    continue
                try:
                    proc_to_send.stdin.write(json.dumps({"event": "user", "message": {"content": prompt}}, ensure_ascii=False, separators=(",", ":")) + "\n")
                    proc_to_send.stdin.flush()
                except Exception as exc:
                    with state_lock:
                        turn_in_flight = False
                        pending_prompt_inject = None
                    emit({"ev": "host_turn_error", "sessionId": conv_id, "turnSeq": tseq, "code": -1, "stderr": str(exc)})
            finally:
                with state_lock:
                    turn_preparing = False
finally:
    stop_child_gracefully()
    _cleanup_all_media()
