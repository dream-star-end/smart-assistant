#!/usr/bin/env python3
"""Pre-publish dual-viewport visual QA runner for site-design-craft.

Runs offline static precheck, starts a temporary loopback preview server when
given a local target, drives `oc-browser` non-destructively across desktop and
mobile viewports, captures PNG screenshots, and emits a structured JSON report.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import mimetypes
import os
from pathlib import Path
import posixpath
import re
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
from typing import Any
from urllib import error as urlerror, parse as urlparse, request as urlrequest

import sys

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from _qa_dom_probes import (
    DESKTOP_DOM_CHECK_JS,
    FULL_A11Y_FALLBACK_JS,
    MOBILE_DOM_CHECK_JS,
)
from _qa_playwright_runners import (
    BROWSER_JS_CMD,
    CONTROL_TRACKER_INSTALL_JS,
    EXTERNAL_FONT_RE,
    FAVICON_404_RE,
    MAX_FULL_SCREENSHOT_HEIGHT,
    NEXT_ACTION_BROWSER,
    OVERSEAS_IMAGE_CDN_RE,
    _build_desktop_consolidated_script,
    _build_mobile_consolidated_script,
    _builtin_static_audit,
    _run_playwright_file,
    run_browser_cmd,
)

def parse_viewport(spec: str) -> tuple[int, int]:
    cleaned = spec.strip().lower().replace("×", "x")
    m = re.fullmatch(r"(\d+)x(\d+)", cleaned)
    if not m:
        raise ValueError(f"invalid viewport specification: {spec!r} (expected WxH, e.g. 1440x900)")
    w, h = int(m.group(1)), int(m.group(2))
    if w < 100 or h < 100 or w > 8000 or h > 8000:
        raise ValueError(f"viewport dimensions out of range: {w}x{h}")
    return w, h


def sanitize_slug(value: str | None) -> str:
    if not value:
        return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "-", value.strip()).strip("-.")
    return cleaned[:64] or datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")


def resolve_out_dir(out_dir_arg: str | None, slug: str | None) -> Path:
    if out_dir_arg:
        out_path = Path(out_dir_arg).expanduser().resolve()
        out_path.mkdir(parents=True, exist_ok=True)
        return out_path
    folder_name = sanitize_slug(slug)
    preferred_root = Path("/home/agent/.openclaude/generated/site-qa")
    try:
        target = preferred_root / folder_name
        target.mkdir(parents=True, exist_ok=True)
        return target.resolve()
    except OSError:
        fallback = Path.home() / ".openclaude" / "generated" / "site-qa" / folder_name
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback.resolve()


def _resolve_binary(explicit: str | None, default_name: str) -> tuple[str | None, str | None]:
    if explicit is not None:
        raw = explicit.strip()
        if not raw:
            return None, f"{default_name} binary path is empty"
        cand = Path(raw).expanduser()
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand.resolve()), None
        found = shutil.which(raw)
        if found:
            return found, None
        return None, f"{default_name} binary not found or not executable: {raw}"
    found = shutil.which(default_name)
    return (found, None) if found else (None, f"{default_name} not found in PATH")


def _try_import_oc_site_audit(oc_site_bin: str | None) -> tuple[Any, str | None]:
    candidates: list[Path] = []
    env_audit = (os.environ.get("OC_SITE_AUDIT_PY") or "").strip()
    if env_audit:
        candidates.append(Path(env_audit).expanduser())
    script_path = Path(__file__).resolve()
    if len(script_path.parents) >= 5:
        candidates.append(script_path.parents[4] / "platform-runtime" / "entrypoint" / "oc_site_audit.py")
    if oc_site_bin:
        try:
            candidates.append(Path(oc_site_bin).resolve().parent.parent / "entrypoint" / "oc_site_audit.py")
        except OSError:
            pass
    candidates.append(Path(os.sep, "run", "oc", "platform", "current", "entrypoint", "oc_site_audit.py"))

    seen: set[str] = set()
    for cand in candidates:
        try:
            resolved = cand.resolve()
        except OSError:
            resolved = cand
        key = str(resolved)
        if key in seen or not cand.is_file():
            continue
        seen.add(key)
        try:
            spec = importlib.util.spec_from_file_location("_oc_site_audit_shared", cand)
            if spec is None or spec.loader is None:
                continue
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            if callable(getattr(mod, "audit_site_target", None)):
                return mod, key
        except Exception:
            continue
    return None, None


def run_static_audit(
    target_path: str,
    api_path: str | None,
    oc_site_bin: str | None,
) -> tuple[dict[str, Any], str]:
    mod, mod_path = _try_import_oc_site_audit(oc_site_bin)
    if mod is not None:
        try:
            res = mod.audit_site_target(target_path, api_path=api_path)
            if isinstance(res, dict) and "findings" in res and "counts" in res:
                return res, mod_path or "imported"
        except Exception:
            pass
    return _builtin_static_audit(target_path), "builtin"


def allocate_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_for_http_ready(url: str, timeout_s: float = 15.0, proc: subprocess.Popen | None = None) -> bool:
    opener = urlrequest.build_opener(urlrequest.ProxyHandler({}))
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            return False
        try:
            with opener.open(urlrequest.Request(url, method="GET"), timeout=1.5) as resp:
                if resp.status < 500:
                    return True
        except urlerror.HTTPError as exc:
            if exc.code < 500:
                return True
        except Exception:
            pass
        time.sleep(0.15)
    return False


class LocalPreviewServer:
    """Manages either an `oc-site dev` child process or a built-in read-only HTTP server."""

    def __init__(self, target: Path, api_path: str | None, oc_site_bin: str | None) -> None:
        self.target = target.resolve()
        self.api_path = api_path
        self.oc_site_bin = oc_site_bin
        self.port = allocate_free_port()
        self.url = f"http://127.0.0.1:{self.port}/"
        self.backend = "none"
        self._proc: subprocess.Popen | None = None
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> str:
        if self.oc_site_bin and self._try_start_oc_site_dev():
            return self.url
        self._start_builtin_httpd()
        return self.url

    def _try_start_oc_site_dev(self) -> bool:
        cmd = [self.oc_site_bin, "dev", str(self.target), "--host", "127.0.0.1", "--port", str(self.port)]
        if self.api_path:
            cmd.extend(["--api", self.api_path])
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        except OSError:
            return False
        self._proc = proc
        if wait_for_http_ready(self.url, timeout_s=15.0, proc=proc):
            self.backend = "oc-site-dev"
            return True
        self._stop_proc()
        self.port = allocate_free_port()
        self.url = f"http://127.0.0.1:{self.port}/"
        return False

    def _start_builtin_httpd(self) -> None:
        target = self.target
        is_single_file = target.is_file()
        root_dir = target.parent if is_single_file else target

        class SafeStaticHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def _safe_file(self, base: Path, cand: Path) -> Path | None:
                try:
                    if cand.is_symlink() or not cand.is_file():
                        return None
                    real = cand.resolve()
                    return real if real.is_relative_to(base) else None
                except OSError:
                    return None

            def _send_file(self, fpath: Path, send_body: bool, forced_ct: str | None = None) -> None:
                try:
                    data = fpath.read_bytes()
                except OSError:
                    self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR)
                    return
                ctype = forced_ct or mimetypes.guess_type(str(fpath))[0] or "application/octet-stream"
                if ctype.startswith("text/") and "charset=" not in ctype:
                    ctype = f"{ctype}; charset=utf-8"
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                if send_body:
                    self.wfile.write(data)

            def _serve(self, send_body: bool) -> None:
                req_path = urlparse.unquote(urlparse.urlsplit(self.path).path or "/")
                rel = posixpath.normpath(req_path).lstrip("/")
                if is_single_file:
                    if rel in ("", "index.html"):
                        self._send_file(target, send_body, "text/html; charset=utf-8")
                    elif rel == "favicon.ico":
                        self.send_response(HTTPStatus.NO_CONTENT)
                        self.end_headers()
                    else:
                        self.send_error(HTTPStatus.NOT_FOUND)
                    return
                parts = [p for p in rel.split("/") if p]
                if any(p in (".", "..") or p.startswith(".env") or p in SKIP_DIRS or p in SKIP_FILES for p in parts):
                    self.send_error(HTTPStatus.NOT_FOUND)
                    return
                cand = root_dir.joinpath(*parts) if parts else (root_dir / "index.html")
                if cand.is_dir():
                    cand = cand / "index.html"
                resolved = self._safe_file(root_dir, cand)
                if resolved is not None:
                    self._send_file(resolved, send_body)
                    return
                if rel == "favicon.ico":
                    self.send_response(HTTPStatus.NO_CONTENT)
                    self.end_headers()
                    return
                if parts and "." not in parts[-1]:
                    spa_idx = self._safe_file(root_dir, root_dir / "index.html")
                    if spa_idx is not None:
                        self._send_file(spa_idx, send_body, "text/html; charset=utf-8")
                        return
                self.send_error(HTTPStatus.NOT_FOUND)

            def do_GET(self) -> None:
                self._serve(True)

            def do_HEAD(self) -> None:
                self._serve(False)

        httpd = ThreadingHTTPServer(("127.0.0.1", self.port), SafeStaticHandler)
        httpd.daemon_threads = True
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self._httpd = httpd
        self._thread = thread
        self.backend = "python-http"
        if not wait_for_http_ready(self.url, timeout_s=5.0):
            self.stop()
            raise RuntimeError("local static preview server failed to become ready")

    def _stop_proc(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None or proc.poll() is not None:
            return
        for sig, wait_s in ((signal.SIGTERM, 3.0), (signal.SIGKILL, 2.0)):
            try:
                os.killpg(proc.pid, sig)
            except OSError:
                try:
                    proc.terminate() if sig == signal.SIGTERM else proc.kill()
                except OSError:
                    pass
            try:
                proc.wait(timeout=wait_s)
                return
            except subprocess.TimeoutExpired:
                continue

    def stop(self) -> None:
        self._stop_proc()
        if self._httpd is not None:
            try:
                self._httpd.shutdown()
            except Exception:
                pass
            try:
                self._httpd.server_close()
            except Exception:
                pass
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None


def is_human_takeover(proc: subprocess.CompletedProcess[str]) -> bool:
    return "under human takeover" in f"{proc.stderr}\n{proc.stdout}".lower()


def parse_tab_list(output: str) -> list[tuple[int, bool, str]]:
    dedup: dict[int, tuple[int, bool, str]] = {}
    in_ignored = False
    for line in output.splitlines():
        stripped = line.strip()
        if stripped.startswith("### "):
            in_ignored = stripped[4:].strip().lower() not in ("result", "open tabs")
            continue
        if in_ignored:
            continue
        m = re.match(r"^(?:-\s*)?(\d+)\s*:\s*(\(current\)\s*)?(.*)$", stripped)
        if m:
            idx = int(m.group(1))
            dedup[idx] = (idx, bool(m.group(2)), m.group(3).strip())
    return [dedup[k] for k in sorted(dedup)]


def extract_json_payload(stdout: str) -> dict[str, Any]:
    text = stdout.strip()
    if not text:
        raise ValueError("empty browser JS output")
    candidates: list[str] = []
    rm = re.search(r"###\s+Result\s*\r?\n([\s\S]*?)(?:\r?\n###\s+|\Z)", text)
    if rm:
        candidates.append(rm.group(1).strip())
    for fm in re.finditer(r"```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```", text):
        candidates.append(fm.group(1).strip())
    candidates.append(text)

    for raw in candidates:
        s = raw.strip()
        if not s:
            continue
        try:
            val = json.loads(s)
            if isinstance(val, str):
                val = json.loads(val)
            if isinstance(val, dict):
                return val
        except ValueError:
            pass
        start = s.find("{")
        while start != -1:
            depth = 0
            in_str = False
            esc = False
            for i in range(start, len(s)):
                ch = s[i]
                if in_str:
                    if esc:
                        esc = False
                    elif ch == "\\":
                        esc = True
                    elif ch == '"':
                        in_str = False
                elif ch == '"':
                    in_str = True
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        try:
                            val = json.loads(s[start : i + 1])
                            if isinstance(val, dict):
                                return val
                        except ValueError:
                            pass
                        break
            start = s.find("{", start + 1)
    raise ValueError(f"failed to parse JSON object from browser output: {text[:200]!r}")


def parse_console_errors(stdout: str) -> list[str]:
    text = stdout.strip()
    if not text:
        return []
    sm = re.search(r"###\s+Result\s*\r?\n([\s\S]*?)(?:\r?\n###\s+|\Z)", text)
    body = sm.group(1) if sm else text
    errors: list[str] = []
    in_code = False
    for raw_line in body.splitlines():
        line = raw_line.strip()
        if line.startswith("```"):
            in_code = not in_code
            continue
        if in_code or not line or line.startswith("### "):
            continue
        if re.match(r"^(?:Total messages:|Returning\s+\d+|No console\b|Note:)", line, re.IGNORECASE):
            continue
        if "404" in line and FAVICON_404_RE.search(line):
            continue
        errors.append(line)
    return errors


def parse_network_requests(stdout: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    text = stdout.strip()
    if not text:
        return [], []
    sm = re.search(r"###\s+Result\s*\r?\n([\s\S]*?)(?:\r?\n###\s+|\Z)", text)
    body = sm.group(1) if sm else text
    failed: list[dict[str, Any]] = []
    blocked_fonts: list[dict[str, Any]] = []
    seen_failed: set[tuple[str, int | None]] = set()
    seen_fonts: set[str] = set()
    pw_re = re.compile(r"^(?:\d+\.\s*)?\[([A-Z]+)\]\s+(\S+)\s*=>\s*\[(\d{3}|[A-Z_]+)\](?:\s*(.*))?$")
    alt_re = re.compile(r"\b(https?://\S+)")
    status_re = re.compile(r"(?:\[(\d{3})\]|\b([45]\d{2})\b)")

    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("### ") or line.startswith("Note:"):
            continue
        method, url, status_code, status_text = "GET", "", None, ""
        m = pw_re.match(line)
        if m:
            method, url, raw_st, status_text = m.group(1), m.group(2), m.group(3), (m.group(4) or "").strip()
            status_code = int(raw_st) if raw_st.isdigit() else 0
            if not raw_st.isdigit():
                status_text = f"{raw_st} {status_text}".strip()
        else:
            um = alt_re.search(line)
            if not um:
                continue
            url = um.group(1).rstrip(",;)")
            st_m = status_re.search(line)
            if st_m:
                code_str = st_m.group(1) or st_m.group(2)
                if code_str and code_str.isdigit():
                    status_code = int(code_str)
        if not url:
            continue
        if EXTERNAL_FONT_RE.search(url) and url not in seen_fonts:
            seen_fonts.add(url)
            blocked_fonts.append({"method": method, "url": url, "status": status_code})
        is_failed = (status_code is not None and (status_code == 0 or status_code >= 400)) or (
            "net::err_" in line.lower() or "failed" in line.lower()
        )
        if is_failed and not (status_code == 404 and FAVICON_404_RE.search(url)):
            key = (url, status_code)
            if key not in seen_failed:
                seen_failed.add(key)
                failed.append({"method": method, "url": url, "status": status_code, "statusText": status_text})
    return failed, blocked_fonts


def _looks_like_tab_list_conversion(stdout: str, parsed_tabs: list[tuple[int, bool, str]]) -> bool:
    if not parsed_tabs:
        return False
    lower = stdout.lower()
    return not any(tok in lower for tok in ("opened with pid", "### page", "page url:", "page.goto("))


def _format_control_result(ctrl: dict[str, Any], raw: dict[str, Any] | None, click_err: str | None = None) -> dict[str, Any]:
    if click_err:
        return {
            "targetId": ctrl["targetId"],
            "kind": ctrl["kind"],
            "label": ctrl["label"],
            "clicked": False,
            "stateChanged": False,
            "newConsoleErrors": 0,
            "passed": False,
            "reason": click_err,
        }
    info = raw or {}
    state_changed = bool(info.get("stateChanged"))
    new_errors = int(info.get("newConsoleErrors") or 0)
    passed = state_changed and new_errors == 0
    return {
        "targetId": ctrl["targetId"],
        "kind": ctrl["kind"],
        "label": ctrl["label"],
        "clicked": bool(info.get("clicked", True)),
        "stateChanged": state_changed,
        "changedFields": list(info.get("changedFields") or [])[:6],
        "newConsoleErrors": new_errors,
        "passed": passed,
        "reason": "ok" if passed else ("console_error_on_click" if new_errors > 0 else "no_dom_or_aria_change"),
    }


def run_browser_qa(
    oc_browser_bin: str,
    target_url: str,
    out_dir: Path,
    desktop_size: tuple[int, int],
    mobile_size: tuple[int, int],
) -> dict[str, Any]:
    dw, dh = desktop_size
    mw, mh = mobile_size
    desktop_png = out_dir / f"desktop-{dw}x{dh}.png"
    desktop_mid_png = out_dir / "desktop-mid.png"
    desktop_full_png = out_dir / "desktop-full.png"
    mobile_png = out_dir / f"mobile-{mw}x{mh}.png"
    opened_exclusive = False
    qa_tab_index: int | None = None
    original_tab_index: int | None = None

    def open_isolated_tab(existing_tabs: list[tuple[int, bool, str]]) -> tuple[int | None, int, str | None]:
        orig_idx = next((t[0] for t in existing_tabs if t[1]), existing_tabs[0][0])
        existing_ids = {t[0] for t in existing_tabs}
        new_res = run_browser_cmd(oc_browser_bin, ["tab-new", target_url])
        if is_human_takeover(new_res):
            return None, orig_idx, "browser is currently under human takeover"
        if new_res.returncode != 0:
            err = (new_res.stderr or new_res.stdout).strip()[:300]
            return None, orig_idx, f"oc-browser tab-new failed (exit {new_res.returncode}): {err}"
        after_tabs = parse_tab_list(new_res.stdout)
        if not after_tabs:
            tl = run_browser_cmd(oc_browser_bin, ["tab-list"])
            if tl.returncode == 0:
                after_tabs = parse_tab_list(tl.stdout)
        new_ids = [t[0] for t in after_tabs if t[0] not in existing_ids]
        cur_ids = [t[0] for t in after_tabs if t[1]]
        chosen = new_ids[-1] if new_ids else (cur_ids[-1] if cur_ids else max(existing_ids) + 1)
        return chosen, orig_idx, None

    try:
        probe = run_browser_cmd(oc_browser_bin, ["tab-list"])
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"ok": False, "fallbackReason": f"failed to invoke oc-browser: {exc}"}
    if is_human_takeover(probe):
        return {"ok": False, "fallbackReason": "browser is currently under human takeover"}

    existing_tabs = parse_tab_list(probe.stdout) if probe.returncode == 0 else []
    try:
        if probe.returncode == 0 and existing_tabs:
            qa_tab_index, original_tab_index, tab_err = open_isolated_tab(existing_tabs)
            if tab_err:
                return {"ok": False, "fallbackReason": tab_err}
        else:
            open_res = run_browser_cmd(oc_browser_bin, ["open", target_url], extra_env={"OPENCLAUDE_BROWSER_OPEN_IF_IDLE": "1"})
            if is_human_takeover(open_res):
                return {"ok": False, "fallbackReason": "browser is currently under human takeover"}
            if open_res.returncode != 0:
                err = (open_res.stderr or open_res.stdout).strip()[:300]
                return {"ok": False, "fallbackReason": f"oc-browser open failed (exit {open_res.returncode}): {err}"}
            race_tabs = parse_tab_list(open_res.stdout)
            if _looks_like_tab_list_conversion(open_res.stdout, race_tabs):
                qa_tab_index, original_tab_index, tab_err = open_isolated_tab(race_tabs)
                if tab_err:
                    return {"ok": False, "fallbackReason": tab_err}
            else:
                opened_exclusive = True

        # 1) Consolidated Desktop Pass (resize + DOM check + 3 screenshots + a11y + form smoke + click tracker)
        axe_path = None
        if os.environ.get("OC_QA_FORCE_FALLBACK_A11Y") != "1":
            for cand in (
                Path(os.environ["OC_QA_AXE_PATH"]) if os.environ.get("OC_QA_AXE_PATH") else None,
                Path(__file__).resolve().parent / "vendor" / "axe.min.js",
                Path("/opt/openclaude/node_modules/axe-core/axe.min.js"),
            ):
                if cand is not None and cand.is_file():
                    axe_path = cand
                    break
        desktop_js = _build_desktop_consolidated_script(dw, dh, desktop_png, desktop_mid_png, desktop_full_png, axe_path)
        r_desk = _run_playwright_file(oc_browser_bin, desktop_js, timeout=45.0)
        if is_human_takeover(r_desk):
            return {"ok": False, "fallbackReason": "browser is currently under human takeover"}

        desktop_metrics: dict[str, Any] = {}
        a11y_audit: dict[str, Any] = {}
        form_results: list[dict[str, Any]] = []
        used_consolidated = False
        if r_desk.returncode == 0:
            try:
                desk_bundle = extract_json_payload(r_desk.stdout)
                if isinstance(desk_bundle.get("desktopMetrics"), dict):
                    desktop_metrics = desk_bundle["desktopMetrics"]
                    a11y_audit = desk_bundle.get("a11yAudit") or {}
                    form_results = list(desk_bundle.get("formResults") or [])
                    used_consolidated = True
            except ValueError:
                used_consolidated = False

        if not used_consolidated:
            # Graceful fallback to individual CLI commands if run-code is unavailable
            for label, cmd_args in (("desktop resize", ["resize", str(dw), str(dh)]), ("desktop DOM check", [BROWSER_JS_CMD, DESKTOP_DOM_CHECK_JS])):
                res = run_browser_cmd(oc_browser_bin, cmd_args)
                if is_human_takeover(res):
                    return {"ok": False, "fallbackReason": "browser is currently under human takeover"}
                if res.returncode != 0:
                    return {"ok": False, "fallbackReason": f"{label} failed: {(res.stderr or res.stdout).strip()[:300]}"}
                if label == "desktop DOM check":
                    desktop_metrics = extract_json_payload(res.stdout)
            r_ds = run_browser_cmd(oc_browser_bin, ["screenshot", f"--filename={desktop_png}"])
            if is_human_takeover(r_ds):
                return {"ok": False, "fallbackReason": "browser is currently under human takeover"}
            run_browser_cmd(oc_browser_bin, ["screenshot", f"--filename={desktop_full_png}", "--full-page"], timeout=25.0)
            r_fb = run_browser_cmd(oc_browser_bin, [BROWSER_JS_CMD, FULL_A11Y_FALLBACK_JS], timeout=25.0)
            if r_fb.returncode == 0:
                try:
                    a11y_audit = extract_json_payload(r_fb.stdout)
                except ValueError:
                    a11y_audit = {}
            run_browser_cmd(oc_browser_bin, [BROWSER_JS_CMD, CONTROL_TRACKER_INSTALL_JS], timeout=12.0)

        # 2) Execute real `oc-browser click` on 1-3 desktop interactive controls
        smoke_candidates = desktop_metrics.get("smokeCandidates") or {}
        desktop_controls = list(smoke_candidates.get("controls") or [])[:3]
        desktop_click_errors: dict[str, str] = {}
        for ctrl in desktop_controls:
            r_click = run_browser_cmd(oc_browser_bin, ["click", ctrl["selector"]], timeout=12.0)
            if is_human_takeover(r_click):
                return {"ok": False, "fallbackReason": "browser is currently under human takeover"}
            if r_click.returncode != 0:
                desktop_click_errors[ctrl["targetId"]] = f"click_failed: {(r_click.stderr or r_click.stdout).strip()[:120]}"

        # 3) Consolidated Mobile Pass (collect desktop click results + scroll to top + mobile resize + DOM + screenshot)
        mobile_js = _build_mobile_consolidated_script(mw, mh, mobile_png)
        r_mob = _run_playwright_file(oc_browser_bin, mobile_js, timeout=30.0)
        if is_human_takeover(r_mob):
            return {"ok": False, "fallbackReason": "browser is currently under human takeover"}

        mobile_metrics: dict[str, Any] = {}
        raw_ctrl_results: dict[str, Any] = {}
        if r_mob.returncode == 0:
            try:
                mob_bundle = extract_json_payload(r_mob.stdout)
                mobile_metrics = mob_bundle.get("mobileMetrics") or {}
                raw_ctrl_results = mob_bundle.get("desktopControlResults") or {}
            except ValueError:
                pass
        if not mobile_metrics:
            run_browser_cmd(oc_browser_bin, [BROWSER_JS_CMD, "() => { window.scrollTo(0, 0); return { ok: true }; }"], timeout=10.0)
            for label, cmd_args in (("mobile resize", ["resize", str(mw), str(mh)]), ("mobile DOM check", [BROWSER_JS_CMD, MOBILE_DOM_CHECK_JS])):
                res = run_browser_cmd(oc_browser_bin, cmd_args)
                if is_human_takeover(res):
                    return {"ok": False, "fallbackReason": "browser is currently under human takeover"}
                if res.returncode != 0:
                    return {"ok": False, "fallbackReason": f"{label} failed: {(res.stderr or res.stdout).strip()[:300]}"}
                if label == "mobile DOM check":
                    mobile_metrics = extract_json_payload(res.stdout)
            r_ms = run_browser_cmd(oc_browser_bin, ["screenshot", f"--filename={mobile_png}"])
            if is_human_takeover(r_ms):
                return {"ok": False, "fallbackReason": "browser is currently under human takeover"}

        control_results: list[dict[str, Any]] = [
            _format_control_result(ctrl, raw_ctrl_results.get(ctrl["targetId"]), desktop_click_errors.get(ctrl["targetId"]))
            for ctrl in desktop_controls
        ]

        # 4) Optional real `oc-browser click` on mobile nav toggle if <3 controls tested so far
        mobile_nav_toggle = mobile_metrics.get("mobileNavToggle")
        if mobile_nav_toggle and len(control_results) < 3:
            r_mclick = run_browser_cmd(oc_browser_bin, ["click", mobile_nav_toggle["selector"]], timeout=12.0)
            if is_human_takeover(r_mclick):
                return {"ok": False, "fallbackReason": "browser is currently under human takeover"}
            if r_mclick.returncode != 0:
                control_results.append(
                    _format_control_result(
                        mobile_nav_toggle,
                        None,
                        f"click_failed: {(r_mclick.stderr or r_mclick.stdout).strip()[:120]}",
                    )
                )
            else:
                r_mread = run_browser_cmd(
                    oc_browser_bin,
                    [BROWSER_JS_CMD, "async () => { await new Promise((r) => setTimeout(r, 80)); return { results: window.__ocQaControlResults || {} }; }"],
                    timeout=10.0,
                )
                m_raw = {}
                if r_mread.returncode == 0:
                    try:
                        m_raw = (extract_json_payload(r_mread.stdout).get("results") or {}).get(mobile_nav_toggle["targetId"]) or {}
                    except ValueError:
                        m_raw = {}
                control_results.append(_format_control_result(mobile_nav_toggle, m_raw))

        # 5) Console errors & network requests
        r_console = run_browser_cmd(oc_browser_bin, ["console", "error"])
        console_errors = parse_console_errors(r_console.stdout) if r_console.returncode == 0 else []

        r_reqs = run_browser_cmd(oc_browser_bin, ["requests", "--static"])
        if r_reqs.returncode != 0:
            r_reqs = run_browser_cmd(oc_browser_bin, ["requests"])
        failed_requests, blocked_font_requests = parse_network_requests(r_reqs.stdout) if r_reqs.returncode == 0 else ([], [])

        interactive_smoke = {
            "controlsTested": len(control_results),
            "controlsPassed": sum(1 for c in control_results if c.get("passed")),
            "controls": control_results,
            "formsTested": len(form_results),
            "formsPassed": sum(1 for f in form_results if f.get("passed")),
            "forms": form_results,
        }

        return {
            "ok": True,
            "fallbackReason": None,
            "screenshots": {
                "desktop": str(desktop_png) if (desktop_png.is_file() and desktop_png.stat().st_size > 0) else None,
                "desktopMid": str(desktop_mid_png) if (desktop_mid_png.is_file() and desktop_mid_png.stat().st_size > 0) else None,
                "desktopFull": str(desktop_full_png) if (desktop_full_png.is_file() and desktop_full_png.stat().st_size > 0) else None,
                "mobile": str(mobile_png) if (mobile_png.is_file() and mobile_png.stat().st_size > 0) else None,
            },
            "viewports": {"desktop": desktop_metrics, "mobile": mobile_metrics},
            "interactiveIntegrity": desktop_metrics.get("interactiveIntegrity") or {},
            "interactiveSmoke": interactive_smoke,
            "a11yAudit": a11y_audit,
            "antiSlopExtended": desktop_metrics.get("antiSlopExtended") or {},
            "consoleErrors": console_errors,
            "failedRequests": failed_requests,
            "blockedFontRequests": blocked_font_requests,
        }
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        return {"ok": False, "fallbackReason": f"browser QA execution failed: {exc}"}
    finally:
        if opened_exclusive:
            try:
                run_browser_cmd(oc_browser_bin, ["close"], timeout=15.0)
            except Exception:
                pass
        elif qa_tab_index is not None:
            try:
                run_browser_cmd(oc_browser_bin, ["tab-close", str(qa_tab_index)], timeout=15.0)
            except Exception:
                pass
            if original_tab_index is not None:
                try:
                    run_browser_cmd(oc_browser_bin, ["tab-select", str(original_tab_index)], timeout=15.0)
                except Exception:
                    pass


def evaluate_gates(
    static_audit: dict[str, Any] | None,
    browser_result: dict[str, Any] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    hard: list[dict[str, Any]] = []
    warns: list[dict[str, Any]] = []

    def push(bucket: list[dict[str, Any]], code: str, scope: str, message: str, **extra: Any) -> None:
        item: dict[str, Any] = {"code": code, "scope": scope, "message": message}
        for k, v in extra.items():
            if v is not None:
                item[k] = v
        bucket.append(item)

    static_codes: set[str] = set()
    if static_audit:
        for f in static_audit.get("findings") or []:
            sev = str(f.get("severity", "")).lower()
            code = str(f.get("code", "STATIC_ISSUE"))
            static_codes.add(code)
            if sev == "error":
                push(hard, code, "static", str(f.get("message", "")), file=f.get("file"))
            elif sev == "warn":
                push(warns, code, "static", str(f.get("message", "")), file=f.get("file"))

    if browser_result and browser_result.get("ok"):
        shots = browser_result.get("screenshots") or {}
        if not shots.get("desktop"):
            push(hard, "SCREENSHOT_MISSING", "desktop", "desktop PNG screenshot was not written or is empty")
        if not shots.get("mobile"):
            push(hard, "SCREENSHOT_MISSING", "mobile", "mobile PNG screenshot was not written or is empty")
        if not shots.get("desktopFull"):
            push(warns, "FULL_SCREENSHOT_MISSING", "desktop", "desktop full-page PNG screenshot was not written or is empty")

        vp = browser_result.get("viewports") or {}
        desk, mob = vp.get("desktop") or {}, vp.get("mobile") or {}
        if desk.get("overflowX"):
            push(hard, "DESKTOP_HORIZONTAL_OVERFLOW", "desktop", f"desktop horizontal overflow: scrollWidth={desk.get('scrollWidth')} > innerWidth={desk.get('innerWidth')}")
        if mob.get("overflowX"):
            push(hard, "MOBILE_HORIZONTAL_OVERFLOW", "mobile", f"mobile horizontal overflow: scrollWidth={mob.get('scrollWidth')} > innerWidth={mob.get('innerWidth')}")
        if desk.get("brokenImages"):
            imgs = desk["brokenImages"]
            push(hard, "BROKEN_IMAGES", "desktop", f"{len(imgs)} broken image(s) detected", detail=imgs)
        if desk.get("overseasImageHotlinks") and "OVERSEAS_IMAGE_HOTLINK" not in static_codes:
            hotlinks = desk["overseasImageHotlinks"]
            push(hard, "OVERSEAS_IMAGE_HOTLINK", "desktop", f"{len(hotlinks)} overseas image hotlink(s) in DOM", detail=hotlinks[:5])
        if desk.get("externalFontLinks"):
            links = desk["externalFontLinks"]
            push(hard, "EXTERNAL_FONT_CDN", "desktop", f"external font CDN link(s) in DOM: {', '.join(links[:5])}", detail=links)
        if browser_result.get("blockedFontRequests"):
            reqs = browser_result["blockedFontRequests"]
            push(hard, "BLOCKED_FONT_REQUEST", "network", f"{len(reqs)} blocked external font CDN request(s)", detail=reqs)
        if desk.get("placeholderHits"):
            hits = desk["placeholderHits"]
            push(hard, "PLACEHOLDER_COPY", "desktop", f"placeholder copy visible on page: {', '.join(hits)}", detail=hits)
        if mob.get("smallTouchTargets"):
            targets = mob["smallTouchTargets"]
            push(hard, "MOBILE_SMALL_TOUCH_TARGET", "mobile", f"{len(targets)} mobile button/CTA target(s) smaller than 44x44px", detail=targets)
        if browser_result.get("consoleErrors"):
            errs = browser_result["consoleErrors"]
            push(hard, "CONSOLE_ERROR", "console", f"{len(errs)} console error(s) captured", detail=errs)
        if browser_result.get("failedRequests"):
            reqs = browser_result["failedRequests"]
            push(hard, "FAILED_REQUEST", "network", f"{len(reqs)} failed HTTP request(s) (4xx/5xx)", detail=reqs)

        # Interactive integrity warnings
        integrity = browser_result.get("interactiveIntegrity") or {}
        if (integrity.get("deadLinkCount") or 0) > 0:
            push(
                warns,
                "DEAD_LINKS",
                "desktop",
                f"{integrity['deadLinkCount']} dead anchor link(s) detected in DOM (href=\"#\" / empty / javascript:void)",
                detail=(integrity.get("deadLinks") or [])[:5],
            )
        if (integrity.get("orphanButtonCount") or 0) > 0:
            push(
                warns,
                "ORPHAN_BUTTONS",
                "desktop",
                f"{integrity['orphanButtonCount']} suspicious orphan <button> element(s) with no click/ARIA/data binding",
                detail=(integrity.get("orphanButtons") or [])[:5],
            )

        # Interactive smoke & form checks
        smoke = browser_result.get("interactiveSmoke") or {}
        failed_ctrls = [c for c in (smoke.get("controls") or []) if not c.get("passed")]
        if failed_ctrls:
            push(
                warns,
                "INTERACTIVE_SMOKE_FAILED",
                "interactive",
                f"{len(failed_ctrls)}/{smoke.get('controlsTested', len(failed_ctrls))} interactive control(s) showed no DOM/ARIA state change or raised errors on click",
                detail=failed_ctrls,
            )
        failed_forms = [f for f in (smoke.get("forms") or []) if not f.get("passed")]
        if failed_forms:
            push(
                hard,
                "FAKE_FORM_NO_RESPONSE",
                "interactive",
                f"{len(failed_forms)}/{smoke.get('formsTested', len(failed_forms))} form(s) have no working submit handler or feedback",
                detail=failed_forms,
            )

        if not desk.get("h1Text"):
            push(warns, "H1_MISSING", "desktop", "page has no visible <h1> heading")
        elif desk.get("h1AboveFold") is False:
            push(warns, "H1_BELOW_FOLD", "desktop", "primary <h1> heading is below the desktop fold")
        if mob.get("h1Text") and mob.get("h1AboveFold") is False:
            push(warns, "MOBILE_H1_BELOW_FOLD", "mobile", "primary <h1> heading is below the mobile fold")
        if desk.get("primaryCtaAboveFold") is False:
            push(warns, "PRIMARY_CTA_BELOW_FOLD", "desktop", "no primary CTA button/link is visible above the desktop fold")

        slop = desk.get("slopMarkers") or {}
        if slop.get("glowBlobs"):
            push(warns, "AI_SLOP_GLOW_BLOB", "desktop", f"detected {len(slop['glowBlobs'])} blur(>=40px) glow blob element(s)", detail=slop["glowBlobs"])
        if slop.get("gradientH1"):
            push(warns, "AI_SLOP_GRADIENT_H1", "desktop", "detected background-clip: text gradient heading on <h1>")
        if slop.get("fontSynthesisWeightNone"):
            push(warns, "FONT_SYNTHESIS_WEIGHT_NONE", "desktop", "font-synthesis-weight: none detected in styles")

        # Extended anti-slop warnings
        ext_slop = browser_result.get("antiSlopExtended") or {}
        if (ext_slop.get("nestedCards") or {}).get("flagged"):
            nc = ext_slop["nestedCards"]
            push(warns, "ANTI_SLOP_NESTED_CARDS", "desktop", f"detected {nc['count']} nested card(s) inside outer cards", detail=nc.get("samples"))
        if (ext_slop.get("emojiAbuse") or {}).get("flagged"):
            em = ext_slop["emojiAbuse"]
            push(warns, "ANTI_SLOP_EMOJI_ABUSE", "desktop", f"excessive emoji usage (headings={em.get('headingEmojiCount')}, total={em.get('totalEmojiCount')})", detail=em.get("samples"))
        if (ext_slop.get("transitionAll") or {}).get("flagged"):
            ta = ext_slop["transitionAll"]
            push(warns, "ANTI_SLOP_TRANSITION_ALL", "desktop", f"detected {ta['count']} element(s) with computed transition-property: all", detail=ta.get("samples"))
        if (ext_slop.get("numberedCardStack") or {}).get("flagged"):
            ns_card = ext_slop["numberedCardStack"]
            push(warns, "ANTI_SLOP_NUMBERED_CARDS", "desktop", f"detected {ns_card['count']} stacked 01/02/03 numbered markers", detail=ns_card.get("samples"))
        if (ext_slop.get("uniformThreeColTextGrids") or {}).get("flagged"):
            ug = ext_slop["uniformThreeColTextGrids"]
            push(
                warns,
                "ANTI_SLOP_UNIFORM_3COL_TEXT_CARDS",
                "desktop",
                f"detected {ug.get('gridCount')} uniform 3-column text-only card grid(s) ({ug.get('textOnlyCardCount')} cards, {ug.get('consecutiveTextOnlyScreens')} consecutive text-only screens)",
                detail=ug,
            )

        # Full-page accessibility & WCAG contrast audit
        a11y = browser_result.get("a11yAudit") or {}
        contrast_viols = int(a11y.get("contrastViolations") or 0)
        total_a11y_viols = int(a11y.get("totalViolations") or 0)
        if contrast_viols > 0:
            c_details = [v for v in (a11y.get("violations") or []) if v.get("rule") == "color-contrast"]
            push(
                warns,
                "LOW_CONTRAST",
                "a11y",
                f"{contrast_viols} WCAG 2.1 contrast violation(s) found by {a11y.get('engine', 'a11y')}",
                detail=c_details[:10],
            )
        elif not a11y or a11y.get("engine") in (None, "", "unavailable"):
            low_contrast = [s for s in (desk.get("contrastSamples") or []) if isinstance(s, dict) and s.get("pass") is False]
            if low_contrast:
                push(warns, "LOW_CONTRAST", "desktop", f"{len(low_contrast)} text sample(s) below WCAG 2.1 contrast threshold", detail=low_contrast)

        non_contrast_viols = max(0, total_a11y_viols - contrast_viols)
        if non_contrast_viols > 0:
            nc_details = [v for v in (a11y.get("violations") or []) if v.get("rule") != "color-contrast"]
            push(
                warns,
                "A11Y_VIOLATIONS",
                "a11y",
                f"{non_contrast_viols} accessibility violation(s) (image-alt / button-name / heading-order) found by {a11y.get('engine', 'a11y')}",
                detail=nc_details[:10],
            )

    return hard, warns


def build_summary_metrics(
    static_audit: dict[str, Any] | None,
    browser_result: dict[str, Any] | None,
    elapsed_sec: float,
) -> dict[str, Any]:
    has_browser = bool(browser_result and browser_result.get("ok"))
    vp = (browser_result.get("viewports") or {}) if has_browser else {}
    desk = vp.get("desktop") or {}
    mob = vp.get("mobile") or {}
    integrity = (browser_result.get("interactiveIntegrity") or {}) if has_browser else {}
    smoke = (browser_result.get("interactiveSmoke") or {}) if has_browser else {}
    a11y = (browser_result.get("a11yAudit") or {}) if has_browser else {}
    ext_slop = (browser_result.get("antiSlopExtended") or {}) if has_browser else {}
    slop = desk.get("slopMarkers") or {}

    static_findings = (static_audit.get("findings") or []) if static_audit else []
    static_hotlinks = sum(1 for f in static_findings if f.get("code") == "OVERSEAS_IMAGE_HOTLINK")
    dom_hotlinks = len(desk.get("overseasImageHotlinks") or []) if has_browser else 0
    overseas_hotlinks = max(static_hotlinks, dom_hotlinks)

    static_dead_links = sum(1 for f in static_findings if f.get("code") == "DEAD_LINK_PLACEHOLDER")
    dom_dead_links = int(integrity.get("deadLinkCount") or 0) if has_browser else 0
    dead_links = dom_dead_links if has_browser else static_dead_links

    base_slop_flags = sum(
        1 for flag in (
            bool(slop.get("glowBlobs")),
            bool(slop.get("gradientH1")),
            bool(slop.get("fontSynthesisWeightNone")),
        )
        if flag
    )
    anti_slop_flags = int(ext_slop.get("totalFlags") or 0) + base_slop_flags

    return {
        "bundle_bytes": int(((static_audit or {}).get("stats") or {}).get("totalBytes") or 0),
        "image_count": int(desk.get("imageCount") or 0) if has_browser else 0,
        "overseas_hotlinks": overseas_hotlinks,
        "broken_images": len(desk.get("brokenImages") or []) if has_browser else 0,
        "dead_links": dead_links,
        "orphan_buttons": int(integrity.get("orphanButtonCount") or 0) if has_browser else 0,
        "interactive_checks_total": int(smoke.get("controlsTested") or 0) if has_browser else 0,
        "interactive_checks_passed": int(smoke.get("controlsPassed") or 0) if has_browser else 0,
        "form_checks_total": int(smoke.get("formsTested") or 0) if has_browser else 0,
        "form_checks_passed": int(smoke.get("formsPassed") or 0) if has_browser else 0,
        "a11y_engine": str(a11y.get("engine") or "none") if has_browser else "none",
        "a11y_violations": int(a11y.get("totalViolations") or 0) if has_browser else 0,
        "contrast_violations": int(a11y.get("contrastViolations") or 0) if has_browser else 0,
        "anti_slop_flags": anti_slop_flags,
        "console_errors": len(browser_result.get("consoleErrors") or []) if has_browser else 0,
        "failed_requests": len(browser_result.get("failedRequests") or []) if has_browser else 0,
        "overflow_desktop": bool(desk.get("overflowX")) if has_browser else False,
        "overflow_mobile": bool(mob.get("overflowX")) if has_browser else False,
        "page_height_px": int(desk.get("scrollHeight") or 0) if has_browser else 0,
        "elapsed_sec": round(elapsed_sec, 2),
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="site_visual_qa.py",
        description="Run pre-publish static audit and dual-viewport oc-browser visual QA for a site.",
    )
    parser.add_argument("target", nargs="?", help="Local static build directory or single HTML file")
    parser.add_argument("--url", help="Already running local or test URL (alternative to target)")
    parser.add_argument("--api", help="Optional backend handler path forwarded to oc-site dev")
    parser.add_argument("--out-dir", dest="out_dir", help="Output directory for desktop/mobile PNG screenshots")
    parser.add_argument("--slug", help="Slug used for naming the default output directory")
    parser.add_argument("--desktop", default="1440x900", help="Desktop viewport WxH (default: 1440x900)")
    parser.add_argument("--mobile", default="390x844", help="Mobile viewport WxH (default: 390x844)")
    parser.add_argument("--no-browser", dest="no_browser", action="store_true", help="Run offline static audit only")
    parser.add_argument("--oc-browser-bin", dest="oc_browser_bin", default=None, help="Override oc-browser binary path")
    parser.add_argument("--oc-site-bin", dest="oc_site_bin", default=None, help="Override oc-site binary path")
    parser.add_argument("--strict", action="store_true", help="Exit non-zero when warnings are present")
    parser.add_argument("--json", dest="json_output", action="store_true", help="Emit compact JSON output to stdout")
    return parser


def main(argv: list[str] | None = None) -> int:
    started = time.monotonic()
    parser = build_parser()
    ns = parser.parse_args(argv)
    if not ns.target and not ns.url:
        parser.error("either a local target path or --url is required")
    try:
        desktop_size = parse_viewport(ns.desktop)
        mobile_size = parse_viewport(ns.mobile)
    except ValueError as exc:
        parser.error(str(exc))

    oc_site_bin, _ = _resolve_binary(ns.oc_site_bin, "oc-site")
    static_audit: dict[str, Any] | None = None
    audit_source: str | None = None
    target_path: Path | None = None
    if ns.target:
        target_path = Path(ns.target).expanduser()
        static_audit, audit_source = run_static_audit(str(target_path), ns.api, oc_site_bin)

    mode = "static_fallback"
    visual_checked = False
    fallback_reason: str | None = None
    qa_url: str | None = ns.url
    browser_result: dict[str, Any] | None = None

    if ns.no_browser:
        fallback_reason = "skipped via --no-browser"
    else:
        oc_browser_bin, bin_err = _resolve_binary(ns.oc_browser_bin, "oc-browser")
        if not oc_browser_bin:
            fallback_reason = bin_err or "oc-browser binary not found"
        elif not qa_url and (target_path is None or not target_path.exists()):
            fallback_reason = f"target path does not exist: {ns.target}"
        else:
            out_dir = resolve_out_dir(ns.out_dir, ns.slug)
            server: LocalPreviewServer | None = None
            try:
                if not qa_url and target_path is not None:
                    server = LocalPreviewServer(target_path, ns.api, oc_site_bin)
                    qa_url = server.start()
                assert qa_url is not None
                browser_result = run_browser_qa(oc_browser_bin, qa_url, out_dir, desktop_size, mobile_size)
                if browser_result.get("ok"):
                    mode = "browser"
                    visual_checked = True
                    fallback_reason = None
                else:
                    fallback_reason = str(browser_result.get("fallbackReason") or "browser QA failed")
            except Exception as exc:
                fallback_reason = f"local preview server error: {exc}"
            finally:
                if server is not None:
                    server.stop()

    hard_issues, warnings = evaluate_gates(static_audit, browser_result)
    ok = len(hard_issues) == 0 and (not ns.strict or len(warnings) == 0)
    has_browser = bool(browser_result and browser_result.get("ok"))
    elapsed_sec = time.monotonic() - started
    summary_metrics = build_summary_metrics(static_audit, browser_result, elapsed_sec)

    report = {
        "ok": ok,
        "mode": mode,
        "visualChecked": visual_checked,
        "fallbackReason": fallback_reason,
        "auditSource": audit_source,
        "url": qa_url,
        "screenshots": browser_result["screenshots"] if has_browser else {"desktop": None, "desktopMid": None, "desktopFull": None, "mobile": None},
        "staticAudit": static_audit,
        "viewports": browser_result["viewports"] if has_browser else {"desktop": None, "mobile": None},
        "interactiveIntegrity": browser_result.get("interactiveIntegrity", {}) if has_browser else {},
        "interactiveSmoke": browser_result.get("interactiveSmoke", {}) if has_browser else {},
        "a11yAudit": browser_result.get("a11yAudit", {}) if has_browser else {},
        "antiSlopExtended": browser_result.get("antiSlopExtended", {}) if has_browser else {},
        "consoleErrors": browser_result.get("consoleErrors", []) if has_browser else [],
        "failedRequests": browser_result.get("failedRequests", []) if has_browser else [],
        "blockedFontRequests": browser_result.get("blockedFontRequests", []) if has_browser else [],
        "hardGateIssues": hard_issues,
        "warnings": warnings,
        "summary_metrics": summary_metrics,
        "nextAction": NEXT_ACTION_BROWSER,
    }
    print(json.dumps(report, ensure_ascii=False, indent=None if ns.json_output else 2))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
