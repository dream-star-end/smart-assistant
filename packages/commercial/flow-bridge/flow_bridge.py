#!/usr/bin/env python3
"""Outbound Google Flow bridge (Linux/POSIX, Python 3.9+)."""
import argparse
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import contextlib
import fcntl
import getpass
import hashlib
import http.client
import itertools
import json
import logging
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib import error, parse, request
import xml.etree.ElementTree as ET

API = "/api/flow-bridge/v1"
LOCAL_CLI = Path("/home/agent/.openclaude/bin/oc-flow")
MIB = 1024 * 1024
LIMITS = dict(chunk_max_bytes=4*MIB, result_max_bytes=120*MIB, source_max_bytes=10*MIB,
              max_source_images=14, max_result_files=24)
IMAGES = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}
TOKEN = re.compile(r"fbr_[A-Za-z0-9_-]{20,200}")
JOB = re.compile(r"fj_[0-9a-f-]{36}")
DEFAULT_POOL_CONTAINER = "oc-v5-u3"
POOL_CONTAINER_RE = re.compile(r"^oc-v5-u[1-9][0-9]{0,9}$")
HOST_HEADER_RE = re.compile(
    r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*"
    r"(?::[1-9][0-9]{0,4})?$"
)
IO_ERRORS = (OSError, http.client.HTTPException)
LOG = logging.getLogger("flow-bridge")

# Only free, same-document collection after an acknowledged SENT. WAIT means
# the upstream is still rendering; it never replenishes this per-job budget.
COLLECT_RETRIES = 2
COLLECT_TRANSIENT = ("hover", "menu", "original", "download", "transfer", "save", "driver")
COLLECT_STAGES = COLLECT_TRANSIENT + ("document", "tile", "controls", "identity", "price")

SVG_FORBIDDEN_TAGS = frozenset({
    "script", "iframe", "foreignobject", "object", "embed", "applet",
    "frame", "frameset", "meta", "link", "base", "form", "input",
    "button", "textarea", "select", "handler", "listener",
    "set", "animate", "animatemotion", "animatetransform", "animatecolor",
    "discard", "mpath",
})
SVG_FORBIDDEN_ATTRS = frozenset({
    "srcdoc", "formaction", "action", "ping", "dynsrc", "lowsrc",
})
SVG_URL_ATTRS = frozenset({
    "href", "src", "action", "formaction", "poster", "background", "data",
})
SVG_PAINT_URL_ATTRS = frozenset({
    "fill", "stroke", "filter", "clip-path", "mask",
    "marker-start", "marker-mid", "marker-end", "cursor",
})
_SAFE_SVG_FRAGMENT = re.compile(r"^#[A-Za-z0-9_.:-]+$")
_SAFE_SVG_DATA_URI = re.compile(r"^data:image/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$", re.IGNORECASE)
_SAFE_SVG_COMPANION = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:png|jpe?g|webp)$", re.IGNORECASE)
_SAFE_LAYER_NAME = re.compile(r"[^A-Za-z0-9._-]+")
_XML_BUILTIN_ENTITIES = frozenset({"amp", "lt", "gt", "quot", "apos"})
_XML_ENTITY_REF = re.compile(r"&([A-Za-z_][A-Za-z0-9._-]*);")
_CSS_URL_RE = re.compile(r"url\s*\(([^)]*)\)", re.IGNORECASE)
_CSS_UNSAFE_RE = re.compile(
    r"(?:@import\b|expression\s*\(|(?:java|vb)script\s*:|-moz-binding\s*:|behavior\s*:)",
    re.IGNORECASE,
)


def parse_cli_json(raw):
    """Extract the final CLI result JSON dict even if structlog warning JSON lines precede it."""
    if len(raw) > MIB:
        return None
    try:
        text = raw.decode("utf-8")
    except UnicodeError:
        return None
    stripped = text.strip()
    if not stripped:
        return None
    try:
        val = json.loads(stripped)
        if isinstance(val, dict):
            return val
    except ValueError:
        pass
    dec = json.JSONDecoder()
    idx, n = 0, len(text)
    dicts = []
    while idx < n:
        brace = text.find("{", idx)
        if brace < 0:
            break
        try:
            obj, end = dec.raw_decode(text, brace)
        except ValueError:
            idx = brace + 1
            continue
        if isinstance(obj, dict):
            dicts.append(obj)
        idx = end
    for obj in reversed(dicts):
        if "status" in obj or "error" in obj or "media_id" in obj:
            return obj
    return None


class Failure(Exception):
    """Only stable, non-sensitive codes may leave this process."""


class Cancelled(Exception):
    pass


class NoRedirect(request.HTTPRedirectHandler):
    # urllib otherwise forwards Authorization to the redirect destination.
    def redirect_request(self, *args):
        return None


def resolve_pool_container(value=None):
    if value is None:
        raw = os.environ.get("OC_FLOW_POOL_CONTAINER", "")
        container = raw.strip() if isinstance(raw, str) else ""
        if not container:
            return DEFAULT_POOL_CONTAINER
    else:
        if not isinstance(value, str):
            raise Failure("invalid pool container name")
        container = value.strip()
    if not POOL_CONTAINER_RE.fullmatch(container):
        raise Failure("invalid pool container name")
    return container


def validate_host_header(value):
    if value is None:
        return None
    if not isinstance(value, str):
        raise Failure("invalid host header")
    trimmed = value.strip()
    if not trimmed:
        return None
    if len(trimmed) > 255 or not HOST_HEADER_RE.fullmatch(trimmed):
        raise Failure("invalid host header")
    if ":" in trimmed:
        port = int(trimmed.rsplit(":", 1)[1])
        if not 1 <= port <= 65535:
            raise Failure("invalid host header")
    return trimmed


def _is_local_loopback_http(server):
    if not isinstance(server, str):
        return False
    u = parse.urlsplit(server)
    try:
        port = u.port
    except ValueError:
        return False
    return (
        u.scheme == "http"
        and u.hostname == "127.0.0.1"
        and port is not None
        and 1 <= port <= 65535
        and u.netloc == f"127.0.0.1:{port}"
        and u.username is None
        and u.password is None
        and u.path in ("", "/")
        and not u.query
        and not u.fragment
    )


# Never offer host execution on general-purpose bridges or on the strength of
# a remote job flag alone. Pin both programs to this worker's immutable release.
def studio_programs(server):
    if os.environ.get("OC_FLOW_STUDIO_BROWSER") != "1":
        return None
    if not _is_local_loopback_http(server):
        raise Failure("studio browser requires a local http://127.0.0.1:<port> master")
    here = Path(__file__).resolve().parent
    return (here.joinpath("studio_runner.py").read_text(), here.joinpath("project_seal.js").read_text() + "\n" + here.joinpath("studio_browser.js").read_text())


class Client:
    def __init__(self, server, token, *, pool_container=None, host_header=None):
        self.studio = studio_programs(server)
        self.pool_container = resolve_pool_container(pool_container)
        self.host_header = validate_host_header(host_header)
        self.base = server + API
        self.token = token
        self.session = None
        self.opener = request.build_opener(NoRedirect())

    def open(self, method, path, data=None, headers=None, timeout=25):
        h = {"Authorization": "Bearer " + self.token}
        if self.host_header:
            h["Host"] = self.host_header
        if self.session:
            h["X-Flow-Bridge-Session"] = self.session
        if isinstance(data, dict):
            data = json.dumps(data, ensure_ascii=False).encode()
            h["Content-Type"] = "application/json"
        elif data is not None:
            h["Content-Type"] = "application/octet-stream"
        h.update(headers or {})
        return self.opener.open(request.Request(self.base + path, data, h, method=method), timeout=timeout)

    def call(self, *args, **kwargs):
        with self.open(*args, **kwargs) as r:
            return None if r.status == 204 else json.load(r)


def bounded_int(value, lo, hi):
    if type(value) is not int or not lo <= value <= hi:
        raise Failure("FLOW_INVALID_INPUT")
    return value


def _local_name(tag_or_attr):
    if "}" in tag_or_attr:
        return tag_or_attr.rsplit("}", 1)[1].lower()
    if ":" in tag_or_attr:
        return tag_or_attr.rsplit(":", 1)[1].lower()
    return tag_or_attr.lower()


def _strip_xml_prolog_and_dtd(text):
    """Strip XML declarations, processing instructions, comments, DOCTYPE/ENTITY blocks."""
    if text.startswith("\ufeff"):
        text = text[1:]
    # Remove XML comments and processing instructions (including <?xml-stylesheet ...?>).
    text = re.sub(r"<!--[\s\S]*?-->", "", text)
    text = re.sub(r"<\?[\s\S]*?\?>", "", text)
    # Remove <!DOCTYPE ...> including optional [...] internal subset, plus stray <!ENTITY/<!ELEMENT/<!ATTLIST>.
    out = []
    i, n = 0, len(text)
    upper = text.upper()
    while i < n:
        if upper.startswith("<!DOCTYPE", i) or upper.startswith("<!ENTITY", i) or upper.startswith("<!ELEMENT", i) or upper.startswith("<!ATTLIST", i):
            bracket_depth = 0
            in_quote = None
            j = i + 2
            while j < n:
                ch = text[j]
                if in_quote:
                    if ch == in_quote:
                        in_quote = None
                elif ch in ('"', "'"):
                    in_quote = ch
                elif ch == "[":
                    bracket_depth += 1
                elif ch == "]" and bracket_depth > 0:
                    bracket_depth -= 1
                elif ch == ">" and bracket_depth == 0:
                    j += 1
                    break
                j += 1
            else:
                raise Failure("FLOW_INVALID_SVG")
            i = j
            continue
        out.append(text[i])
        i += 1
    cleaned = "".join(out)
    # Neutralize any custom entity references (&xxe; etc.); keep XML builtins (&amp; &lt; &gt; &quot; &apos;).
    cleaned = _XML_ENTITY_REF.sub(
        lambda m: m.group(0) if m.group(1).lower() in _XML_BUILTIN_ENTITIES else "",
        cleaned,
    )
    return cleaned.strip()


def _is_safe_svg_url(raw_value, *, allow_companion=True):
    compact = re.sub(r"[\x00-\x20]+", "", raw_value)
    if not compact:
        return False
    if _SAFE_SVG_FRAGMENT.fullmatch(compact):
        return True
    if _SAFE_SVG_DATA_URI.fullmatch(compact):
        return True
    if allow_companion and _SAFE_SVG_COMPANION.fullmatch(compact):
        return True
    return False


def _sanitize_svg_css(css_text):
    if not css_text:
        return ""
    if _CSS_UNSAFE_RE.search(css_text):
        # Strip unsafe directives/declarations conservatively.
        css_text = re.sub(r"@import\b[^;{}]*;?", "", css_text, flags=re.IGNORECASE)
        css_text = re.sub(r"[^;{}]*(?:expression\s*\(|(?:java|vb)script\s*:|-moz-binding\s*:|behavior\s*:)[^;{}]*;?", "", css_text, flags=re.IGNORECASE)
    def _filter_url(m):
        inner = m.group(1).strip().strip("\"'")
        return f"url({inner})" if _SAFE_SVG_FRAGMENT.fullmatch(inner) else "none"
    return _CSS_URL_RE.sub(_filter_url, css_text)


def sanitize_svg_bytes(raw):
    """Strictly sanitize an SVG document against XSS, XXE, and external resource loading."""
    if not isinstance(raw, (bytes, bytearray)) or not raw or b"\x00" in raw:
        raise Failure("FLOW_INVALID_SVG")
    try:
        text = raw.decode("utf-8")
    except UnicodeError:
        raise Failure("FLOW_INVALID_SVG") from None
    cleaned = _strip_xml_prolog_and_dtd(text)
    if not cleaned:
        raise Failure("FLOW_INVALID_SVG")
    try:
        root = ET.fromstring(cleaned)
    except ET.ParseError:
        raise Failure("FLOW_INVALID_SVG") from None
    if _local_name(root.tag) != "svg":
        raise Failure("FLOW_INVALID_SVG")

    def _clean_elem(elem):
        # Clean children in place, dropping any forbidden element and its entire subtree.
        for child in list(elem):
            if _local_name(child.tag) in SVG_FORBIDDEN_TAGS:
                elem.remove(child)
            else:
                _clean_elem(child)
        # Clean attributes.
        tag_local = _local_name(elem.tag)
        for attr in list(elem.attrib):
            local = _local_name(attr)
            val = elem.attrib[attr]
            if local.startswith("on") or local in SVG_FORBIDDEN_ATTRS:
                del elem.attrib[attr]
                continue
            if local in SVG_URL_ATTRS:
                allow_comp = tag_local == "image"
                if not _is_safe_svg_url(val, allow_companion=allow_comp):
                    del elem.attrib[attr]
                else:
                    compact = re.sub(r"[\x00-\x20]+", "", val)
                    elem.attrib[attr] = compact
                continue
            if local == "style":
                safe_css = _sanitize_svg_css(val).strip()
                if safe_css:
                    elem.attrib[attr] = safe_css
                else:
                    del elem.attrib[attr]
                continue
            if local in SVG_PAINT_URL_ATTRS and "url(" in val.lower():
                elem.attrib[attr] = _sanitize_svg_css(val)
                continue
            if re.search(r"(?:java|vb)script\s*:", re.sub(r"[\x00-\x20]+", "", val), re.IGNORECASE):
                del elem.attrib[attr]
        if tag_local == "style" and elem.text:
            elem.text = _sanitize_svg_css(elem.text)

    _clean_elem(root)
    ET.register_namespace("", "http://www.w3.org/2000/svg")
    ET.register_namespace("xlink", "http://www.w3.org/1999/xlink")
    return ET.tostring(root, encoding="utf-8", xml_declaration=False)


def safe_layer_name(name, fallback):
    if not isinstance(name, str) or not name.strip():
        return fallback
    leaf = name.replace("\\", "/").rsplit("/", 1)[-1].strip().strip(".")
    cleaned = _SAFE_LAYER_NAME.sub("_", leaf).strip("._")[:128]
    if not cleaned or cleaned in (".", ".."):
        return fallback
    return cleaned


def mime_of(head):
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:8] == b"ftyp":
        return "video/mp4"
    if head.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm"
    try:
        snippet = head.decode("utf-8", "ignore")
    except Exception:
        return None
    try:
        snippet = _strip_xml_prolog_and_dtd(snippet)
    except Failure:
        return None
    if re.match(r"^<svg(?:[\s>/]|$)", snippet, re.IGNORECASE):
        return "image/svg+xml"
    return None


class Assignment:
    def __init__(self, client, job, stop, beat, limits):
        self.client, self.job, self.stop = client, job, stop
        self.prefix = "/jobs/" + job["job_id"]
        self.headers = {"X-Job-Nonce": job["job_nonce"]}
        self.beat, self.limits = beat, limits
        self.cancel = threading.Event()
        self.done = threading.Event()
        self.deadline = time.monotonic() + bounded_int(job["timeout_sec"], 1, 600)

    def guard(self):
        if self.cancel.is_set() or self.stop.is_set():
            raise Cancelled()
        if time.monotonic() >= self.deadline:
            raise Failure("FLOW_TIMEOUT")

    def heartbeat(self):
        r = self.client.call("POST", self.prefix + "/heartbeat", {"job_nonce": self.job["job_nonce"]},
                             self.headers, timeout=8)
        if r.get("cancel") is not False:
            self.cancel.set()
            raise Cancelled()

    def heartbeat_loop(self):
        last = time.monotonic()
        while not self.done.wait(self.beat):
            try:
                self.heartbeat()
                last = time.monotonic()
            except Cancelled:
                return
            except IO_ERRORS + (ValueError,) as exc:
                if (isinstance(exc, error.HTTPError) and 400 <= exc.code < 500) or time.monotonic()-last > 45:
                    self.cancel.set()
                    return

    def source(self, idx, ref, root):
        if ref.get("idx") != idx or ref.get("mime") not in IMAGES:
            raise Failure("FLOW_INVALID_SOURCE")
        size = bounded_int(ref["bytes"], 1, self.limits["source_max_bytes"])
        path = root / ("src-%d.%s" % (idx, IMAGES[ref["mime"]]))
        sha = hashlib.sha256()
        with path.open("xb") as f:
            for attempt in range(4):
                self.guard()
                start = f.tell()
                h = dict(self.headers)
                if start:
                    h["Range"] = "bytes=%d-" % start
                try:
                    with self.client.open("GET", self.prefix + "/sources/%d" % idx, headers=h, timeout=12) as r:
                        if start and r.status == 200:  # server ignored Range: replace, never append
                            f.seek(0)
                            f.truncate()
                            sha = hashlib.sha256()
                        elif r.status == 206:
                            if r.headers.get("Content-Range") != f"bytes {start}-{size-1}/{size}":
                                raise Failure("FLOW_INVALID_RANGE")
                        elif r.status != 200:
                            raise Failure("FLOW_INVALID_SOURCE")
                        while True:
                            self.guard()
                            block = r.read1(64*1024)
                            if not block:
                                break
                            if f.tell() + len(block) > size:
                                raise Failure("FLOW_INVALID_SOURCE")
                            f.write(block)
                            sha.update(block)
                except error.HTTPError as exc:
                    if exc.code < 500:
                        raise
                except IO_ERRORS:
                    pass  # resume only the already written prefix
                if f.tell() == size:
                    break
                if attempt == 3:
                    raise Failure("FLOW_SOURCE_INCOMPLETE")
        if sha.hexdigest() != ref["sha256"]:
            raise Failure("FLOW_SOURCE_CORRUPT")
        with path.open("rb") as f:
            if mime_of(f.read(16)) != ref["mime"]:
                raise Failure("FLOW_INVALID_SOURCE_MIME")
        return path

    def invoke(self, cli, argv, root):
        self.guard()
        env = {**os.environ, "GFLOW_CLI_OUTPUT_DIR": str(root), "GFLOW_CLI_EXIT_CODES": "1"}
        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            p = subprocess.Popen([cli, *argv], cwd=root, env=env, start_new_session=True,
                                 stdin=subprocess.DEVNULL, stdout=out, stderr=err)
            try:
                while p.poll() is None:
                    self.guard()
                    self.cancel.wait(0.1)
            finally:
                if p.returncode is None:
                    # The wrapper can spawn Xvfb, a Python CLI and a browser. Signal the group.
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(p.pid, signal.SIGTERM)
                    try:
                        p.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        pass
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(p.pid, signal.SIGKILL)
                    p.wait()
            self.guard()
            for stream in (out, err):
                stream.seek(0)
                val = parse_cli_json(stream.read(MIB + 1))
                if val is not None:
                    return p.returncode, val
            raise Failure("FLOW_CLI_INVALID_JSON")

    def studio_action(self, params, sources, output):
        runner, program = self.client.studio
        cap = self.limits["result_max_bytes"]
        req = dict(job=params, program=program, maxBytes=cap)
        raw_container = getattr(self.client, "pool_container", None)
        container = resolve_pool_container(
            raw_container if isinstance(raw_container, str) else DEFAULT_POOL_CONTAINER
        )
        # Binary sources follow the bounded JSON header. No nonce, token, user-selected
        # paths, executable, agent id or URL cross this boundary.
        cmd = ["/usr/bin/docker", "exec", "-i", "--user", "1000", container,
               "/usr/bin/python3", "-I", "-B", "-c", runner]
        self.guard()
        # Repeated communicate(None, timeout=...) does not keep a partially
        # written stdin pipe registered on Linux. Feed one anonymous file to
        # one process, so cancellation ticks cannot strand a large frame.
        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as body, contextlib.ExitStack() as stack:
            body.write(json.dumps(req).encode() + b"\n")
            for src in sources:
                with src.open("rb") as f:
                    shutil.copyfileobj(f, body)
            body.seek(0)
            self.guard()
            p = stack.enter_context(subprocess.Popen(
                cmd, stdin=body, stdout=out, stderr=subprocess.DEVNULL,
            ))
            try:
                while True:
                    self.guard()
                    if out.tell() > cap + 4096:
                        raise ValueError()
                    try:
                        p.wait(timeout=0.5)
                        break
                    except subprocess.TimeoutExpired:
                        continue
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait()
            if p.returncode or out.tell() > cap + 4096:
                raise ValueError()
            out.seek(0)
            result = json.loads(out.readline(4096))
            if not isinstance(result, dict):
                raise ValueError()
            if result.get("code") == "OK" and params["step"] == "collect":
                with output.open("xb") as dest:
                    shutil.copyfileobj(out, dest)
            return result

    def studio_generate(self, sources, output):
        if not getattr(self.client, "studio", None):
            raise Failure("FLOW_STUDIO_BROWSER_OFFLINE")
        j = self.job
        video = j["kind"] == "video"
        inputs = []
        for i, src in enumerate(sources):
            role = j["source_refs"][i].get("role")
            if j["mode"] == "i2v":
                role = role or ("initial_frame" if i == 0 else "end_frame")
            inputs.append(dict(role=role, ext=src.suffix[1:], size=src.stat().st_size))
        deadline = int((time.time() + self.deadline - time.monotonic() - 2) * 1000)
        slot = bounded_int(j["pool_slot"], 1, 4) if "pool_slot" in j else None
        # source() verified the bytes for each role independently. Only send the
        # equality bit into this one pooled project, never a hash for asset lookup.
        if (slot and j["mode"] == "i2v" and
                [s["role"] for s in inputs] == ["initial_frame", "end_frame"] and
                j["source_refs"][0].get("sha256") and
                j["source_refs"][0]["sha256"] == j["source_refs"][1].get("sha256")):
            inputs[1]["sameAsFirst"] = True
        params = dict(step="prepare", slot=slot, kind=j["kind"], mode=j["mode"], model=j["model"],
                      aspect=j["aspect"], inputs=inputs, marker=os.urandom(16).hex(),
                      cap=j["max_flow_credits"] if video else 0, seconds=j.get("duration_sec"),
                      deadline=deadline)

        def preflight_failure(result, phase):
            # The worker boundary is untrusted. Never persist a raw browser error,
            # URL, project, filename, marker, prompt or other page-derived text.
            if result.get("code") not in ("SETUP", "BUSY"):
                return
            step = result.get("phase")
            if not isinstance(step, str) or not re.fullmatch(
                    r"resume|begin|finish|(?:first|end|source)_(?:picker|upload|attach)", step):
                step = phase
            category = result.get("stage")
            if category not in ("resume", "editor", "direct", "settings", "model", "mode", "duration", "aspect",
                                "quantity", "credits", "picker", "attach", "frame_binding", "prompt", "permit"):
                category = "runner"
            disposition = "returned" if result.get("returned") is True else "unchanged"
            details = {}
            if slot and result["code"] == "SETUP":
                reason = result.get("reason")
                if category == "credits" and reason in ("QUOTE_UNREADABLE", "QUOTE_OVER_CAP", "QUOTE_CHANGED"):
                    details["upstream_error_code"] = reason
                elif (phase == "prepare" and (step == "resume" or category == "resume") and
                        category in ("resume", "editor") and reason == "RESUME_TIMEOUT"):
                    details["upstream_error_code"] = reason
                elif reason is None and category in ("aspect", "duration", "model", "mode", "quantity",
                                                       "picker", "attach", "frame_binding", "prompt", "settings"):
                    details["upstream_error_code"] = "CHECK_" + category.upper()
                # Only a confirmed, untouched, pre-submit project is eligible.
                if phase == "prepare" and not inputs and result.get("empty_seal"):
                    details.update(flow_project_id=result["project"], empty_seal=result["empty_seal"])
            quote_error = details.get("upstream_error_code")
            LOG.warning("%s: studio_preflight phase=%s stage=%s editor=%s%s", j["job_id"], step, category,
                        disposition, " reason=" + quote_error if quote_error else "")
            if details:
                return dict(ok=False, error_code="FLOW_STUDIO_BROWSER_SETUP", **details)

        sent = False
        stage = "submit"
        retries = 0
        try:
            ready = self.studio_action(params, sources, output)
            code = ready.get("code")
            failure = preflight_failure(ready, "prepare")
            if failure:
                return failure
            if code == "CONSENT":
                raise Failure("FLOW_CLI_EXIT_46")
            if code in ("BUSY", "LOGIN", "SETUP"):
                raise Failure("FLOW_STUDIO_BROWSER_" + code)
            project = ready.get("project")
            if code != "READY" or not isinstance(project, str) or not re.fullmatch(r"[\w-]{8,128}", project, re.ASCII):
                raise ValueError()
            quote = bounded_int(ready["quote"], 0, params["cap"])
            self.heartbeat()  # fresh server acknowledgement immediately before the only submission
            self.guard()
            now = int(time.time() * 1000)
            if deadline - now < 15000:
                raise ValueError()
            sent = True
            submitted = self.studio_action(dict(params, step="submit", project=project, quote=quote,
                                                prompt=j["prompt"], deadline=min(deadline, now + 20000)), [], output)
            if submitted.get("code") in ("LOGIN", "BUSY", "SETUP"):
                sent = False
                failure = preflight_failure(submitted, "submit")
                if failure:
                    return failure
                raise Failure("FLOW_STUDIO_BROWSER_" + submitted["code"])
            if submitted.get("code") != "SENT":
                raise ValueError()
            params.update(step="collect", project=project, before=bounded_int(submitted["before"], 0, 10000))
            stage = "tile"
            while True:
                self.cancel.wait(3)
                self.guard()
                if int(time.time() * 1000) >= deadline:
                    raise Failure("FLOW_TIMEOUT")
                stage = "runner"
                result = self.studio_action(params, [], output)
                category = result.get("stage")
                if category in COLLECT_STAGES:
                    stage = category
                if result.get("code") == "OK":
                    mid = result.get("mediaId")
                    media_ids = (
                        [mid]
                        if isinstance(mid, str) and re.fullmatch(r"[A-Za-z0-9_-]{8,128}", mid)
                        else []
                    )
                    stage = "upload"
                    media = self.upload(0, output, j["kind"])
                    if retries:
                        LOG.info("%s: studio_collect recovered retries=%d", j["job_id"], retries)
                    return dict(ok=True, files=[media],
                                flow_credits=quote, flow_media_ids=media_ids, flow_project_id=project,
                                **({"project_seal": result["seal"]} if slot and result.get("seal") else {}))
                if (result.get("code") == "RETRY" and stage in COLLECT_TRANSIENT and
                        retries < COLLECT_RETRIES and deadline - int(time.time() * 1000) > 8000):
                    retries += 1
                    LOG.warning("%s: studio_collect stage=%s retry=%d", j["job_id"], stage, retries)
                    continue
                if result.get("code") != "WAIT":
                    raise ValueError()
        except (Failure, KeyError, TypeError, ValueError) + IO_ERRORS as exc:
            if sent:
                LOG.warning("%s: studio_post_submit stage=%s retries=%d", j["job_id"], stage, retries)
                raise Failure("FLOW_STUDIO_BROWSER_UNCERTAIN") from None
            if isinstance(exc, Failure) and str(exc).startswith(("FLOW_STUDIO_BROWSER_", "FLOW_CLI_EXIT_")):
                raise
            raise Failure("FLOW_STUDIO_BROWSER_SETUP") from None

    def generate(self, cli, profile, root):
        j = self.job
        kind, mode = j["kind"], j["mode"]
        if mode not in {"image": ("i2i", "t2i", "layers", "svg"), "video": ("i2v", "r2v", "t2v")}.get(kind, ()):
            raise Failure("FLOW_INVALID_INPUT")
        refs = j["source_refs"]
        if mode == "layers":
            if len(refs) != 1:
                raise Failure("FLOW_INVALID_INPUT")
        elif mode == "svg":
            if len(refs) > min(14, self.limits["max_source_images"]):
                raise Failure("FLOW_INVALID_INPUT")
            if sum(1 for r in refs if r.get("role") == "base") > 1:
                raise Failure("FLOW_INVALID_INPUT")
        else:
            if len(refs) > min(7, self.limits["max_source_images"]) or bool(refs) != (mode in ("i2i", "i2v", "r2v")):
                raise Failure("FLOW_INVALID_INPUT")
        if "pool_slot" in j and j.get("studio_browser") is not True:
            raise Failure("FLOW_INVALID_INPUT")
        if mode in ("layers", "svg") and j.get("studio_browser") is True:
            raise Failure("FLOW_INVALID_INPUT")
        sources = [self.source(i, r, root) for i, r in enumerate(refs)]
        if mode == "layers":
            return self._generate_layers(cli, profile, root, sources[0])
        if mode == "svg":
            return self._generate_svg(cli, profile, root, sources, refs)
        output = root / ("result.mp4" if kind == "video" else "result.png")
        args = [kind, mode, "--profile", profile, "--model", j["model"], "--aspect", j["aspect"],
                "--count", "1", "--json", "--out-file", str(output), "--project-name", j["job_id"]]
        if kind == "video":
            cap = bounded_int(j["max_flow_credits"], 1, 2**31-1)
            args += ["--duration", str(bounded_int(j["duration_sec"], 3, 15)), "--max-credits", str(cap)]
        if mode == "i2v":
            frames = {}
            for i, (src, ref) in enumerate(zip(sources, refs)):
                role = ref.get("role") or ("initial_frame" if i == 0 else "end_frame")
                if role not in ("initial_frame", "end_frame") or role in frames:
                    raise Failure("FLOW_INVALID_FRAMES")
                frames[role] = src
            if "initial_frame" not in frames:
                raise Failure("FLOW_INVALID_FRAMES")
            for role, src in frames.items():
                args += ["--" + role.replace("_", "-"), str(src)]
        else:
            for src in sources:
                args += ["--ref", str(src)]
        if j.get("studio_browser") is True:
            return self.studio_generate(sources, output)
        # End option parsing before tenant text, including prompts like '--help'.
        rc, data = self.invoke(cli, args + ["--", j["prompt"]], root)
        detail = data.get("error") or {}
        quote = data.get("quoted_credits", detail.get("quoted_credits"))
        project = data.get("project_id")
        if rc == 6 and kind == "video":
            ids = detail.get("completed_media_ids", data.get("completed_media_ids"))
            # Some gflow MediaDownloadError sites expose the finished media_id as operation_id.
            if not ids and detail.get("class") == "MediaDownloadError" and detail.get("operation_id"):
                ids = [detail["operation_id"]]
            if not isinstance(ids, list) or not 1 <= len(ids) <= self.limits["max_result_files"]:
                raise Failure("FLOW_RECOVERY_IDS_MISSING")
            files = []
            for i, mid in enumerate(ids):
                if not isinstance(mid, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,200}", mid):
                    raise Failure("FLOW_RECOVERY_INVALID_ID")
                dest = root / ("recovery-%d" % i)
                dest.mkdir()
                rc, saved = self.invoke(cli, ["data", "download", "--profile", profile, "--out",
                                              str(dest), "--json", "--", mid], root)
                if rc or saved.get("media_id") != mid:
                    raise Failure("FLOW_FREE_DOWNLOAD_FAILED")
                files.append(self.output_path(saved.get("path"), dest))
                project = project or saved.get("project_id")
        elif rc != 0 or data.get("status") != "ok":
            raise Failure("FLOW_CLI_EXIT_%d" % rc)
        else:
            items = data.get("images") if kind == "image" else [data]
            if not isinstance(items, list) or len(items) != 1:
                raise Failure("FLOW_INVALID_RESULT")
            files = [self.output_path(items[0].get("local_path"), root)]
            valid_image = (kind == "image" and files[0].parent == output.parent
                           and files[0].stem == output.stem
                           and files[0].suffix.lower() in (".png", ".jpg", ".jpeg", ".webp"))
            if files[0] != output and not valid_image:
                raise Failure("FLOW_INVALID_RESULT_PATH")
            mid = items[0].get("media_name" if kind == "image" else "media_id")
            ids = [mid] if mid else []
        if quote is not None:
            bounded_int(quote, 0, 2**31-1)
            if kind == "video" and quote > cap:
                raise Failure("FLOW_QUOTE_EXCEEDS_CAP")
        return dict(ok=True, files=[self.upload(i, p, kind) for i, p in enumerate(files)],
                    flow_credits=quote if kind == "video" else 0, flow_media_ids=ids, flow_project_id=project)

    def _generate_layers(self, cli, profile, root, source):
        j = self.job
        out_dir = root / "layers"
        out_dir.mkdir()
        args = ["image", "layers", "--profile", profile, "--out-dir", str(out_dir), "--json"]
        prompt = (j.get("prompt") or "").strip()
        if prompt:
            args += ["--prompt", prompt]
        rc, data = self.invoke(cli, args + ["--", str(source)], root)
        if rc != 0 or data.get("status") != "ok":
            raise Failure("FLOW_CLI_EXIT_%d" % rc)
        raw_layers = data.get("layers")
        if not isinstance(raw_layers, list) or not 1 <= len(raw_layers) <= self.limits["max_result_files"]:
            raise Failure("FLOW_INVALID_RESULT")
        ordered = sorted(
            enumerate(raw_layers),
            key=lambda pair: pair[1].get("index") if isinstance(pair[1], dict) and type(pair[1].get("index")) is int else pair[0],
        )
        uploaded = []
        ids = []
        for pos, (_, item) in enumerate(ordered):
            if not isinstance(item, dict):
                raise Failure("FLOW_INVALID_RESULT")
            path = self.output_path(item.get("path"), root)
            layer_idx = item.get("index") if type(item.get("index")) is int and item.get("index") >= 0 else pos
            name = safe_layer_name(path.name, f"layer_{layer_idx:02d}.png")
            uploaded.append(self.upload(pos, path, "image", allow_svg=False, layer_index=layer_idx, name=name))
            mid = item.get("media_id")
            if isinstance(mid, str) and mid and mid not in ids:
                ids.append(mid)
        return dict(
            ok=True,
            files=uploaded,
            flow_credits=0,
            flow_media_ids=ids,
            flow_project_id=data.get("project_id"),
        )

    def _generate_svg(self, cli, profile, root, sources, refs):
        j = self.job
        prompt = (j.get("prompt") or "").strip()
        if not prompt:
            raise Failure("FLOW_INVALID_INPUT")
        out_dir = root / "svg"
        out_dir.mkdir()
        args = ["image", "svg", "--profile", profile, "--out-dir", str(out_dir), "--json"]
        if j.get("aspect"):
            args += ["--aspect", j["aspect"]]
        embed_svg = j.get("embed_svg", True)
        if not isinstance(embed_svg, bool):
            raise Failure("FLOW_INVALID_INPUT")
        args.append("--embed" if embed_svg else "--no-embed")
        base_seen = False
        for src, ref in zip(sources, refs):
            if ref.get("role") == "base" and not base_seen:
                args += ["--image", str(src)]
                base_seen = True
            else:
                args += ["--ref", str(src)]
        rc, data = self.invoke(cli, args + ["--", prompt], root)
        if rc != 0 or data.get("status") != "ok":
            raise Failure("FLOW_CLI_EXIT_%d" % rc)
        svg_path = self.output_path(data.get("svg_path"), root)
        raw_layers = data.get("layers")
        if raw_layers is None:
            raw_layers = []
        if not isinstance(raw_layers, list):
            raise Failure("FLOW_INVALID_RESULT")
        layer_entries = []
        for item in raw_layers:
            if not isinstance(item, dict):
                raise Failure("FLOW_INVALID_RESULT")
            p_raw = item.get("path")
            if p_raw:
                layer_entries.append((self.output_path(p_raw, root), item))
        if 1 + len(layer_entries) > self.limits["max_result_files"]:
            raise Failure("FLOW_INVALID_RESULT")
        uploaded = [
            self.upload(
                0,
                svg_path,
                "image",
                allow_svg=True,
                layer_index=0,
                name=safe_layer_name(svg_path.name, "layered.svg"),
            )
        ]
        ids = []
        top_mid = data.get("media_id")
        if isinstance(top_mid, str) and top_mid:
            ids.append(top_mid)
        for pos, (lpath, item) in enumerate(layer_entries, start=1):
            fname = safe_layer_name(item.get("filename") or lpath.name, f"layer_{pos:02d}.png")
            uploaded.append(self.upload(pos, lpath, "image", allow_svg=False, layer_index=pos, name=fname))
            mid = item.get("media_id")
            if isinstance(mid, str) and mid and mid not in ids:
                ids.append(mid)
        return dict(
            ok=True,
            files=uploaded,
            flow_credits=0,
            flow_media_ids=ids,
            flow_project_id=data.get("project_id"),
        )

    @staticmethod
    def output_path(value, root):
        if not isinstance(value, str):
            raise Failure("FLOW_MISSING_RESULT")
        path = (root / value).resolve()
        if root not in path.parents or not path.is_file():
            raise Failure("FLOW_INVALID_RESULT_PATH")
        return path

    def upload(self, idx, path, kind, *, allow_svg=False, layer_index=None, name=None):
        raw_size = bounded_int(path.stat().st_size, 1, self.limits["result_max_bytes"])
        with path.open("rb") as f:
            mime = mime_of(f.read(4096))
        if not mime or mime.split("/")[0] != kind:
            raise Failure("FLOW_INVALID_RESULT_MIME")
        if mime == "image/svg+xml":
            if not allow_svg:
                raise Failure("FLOW_INVALID_RESULT_MIME")
            clean_bytes = sanitize_svg_bytes(path.read_bytes())
            size = bounded_int(len(clean_bytes), 1, self.limits["result_max_bytes"])
            sha, count = hashlib.sha256(), 0
            step = self.limits["chunk_max_bytes"]
            for offset in range(0, size, step):
                chunk = clean_bytes[offset:offset + step]
                self.guard()
                headers = {**self.headers, "X-Chunk-Sha256": hashlib.sha256(chunk).hexdigest()}
                for attempt in range(3):
                    try:
                        self.client.call("PUT", self.prefix + "/files/%d/chunks/%d" % (idx, count), chunk, headers)
                        break
                    except IO_ERRORS as exc:
                        if attempt == 2 or isinstance(exc, error.HTTPError) and exc.code < 500:
                            raise
                        self.guard()
                sha.update(chunk)
                count += 1
        else:
            size = raw_size
            sha, count = hashlib.sha256(), 0
            with path.open("rb") as f:
                for chunk in iter(lambda: f.read(self.limits["chunk_max_bytes"]), b""):
                    self.guard()
                    headers = {**self.headers, "X-Chunk-Sha256": hashlib.sha256(chunk).hexdigest()}
                    # This PUT overwrites the same numbered chunk on the server.
                    for attempt in range(3):
                        try:
                            self.client.call("PUT", self.prefix + "/files/%d/chunks/%d" % (idx, count), chunk, headers)
                            break
                        except IO_ERRORS as exc:
                            if attempt == 2 or isinstance(exc, error.HTTPError) and exc.code < 500:
                                raise
                            self.guard()
                    sha.update(chunk)
                    count += 1
        meta = dict(idx=idx, bytes=size, mime=mime, sha256=sha.hexdigest(), chunks=count)
        if layer_index is not None:
            meta["layer_index"] = layer_index
        if name is not None:
            meta["name"] = name
        return meta

    def execute(self, cli, profile):
        self.heartbeat()  # synchronous fence: NEVER generate on an unacknowledged dispatch
        thread = threading.Thread(target=self.heartbeat_loop, daemon=True)
        thread.start()
        try:
            try:
                with tempfile.TemporaryDirectory(prefix="flow-job-") as tmp:
                    result = self.generate(cli, profile, Path(tmp).resolve())
            except (Failure, KeyError, TypeError, ValueError) + IO_ERRORS as exc:
                code = str(exc) if isinstance(exc, Failure) else "FLOW_WORKER_ERROR"
                LOG.warning("%s: %s", self.job["job_id"], code)
                result = dict(ok=False, error_code=code)
            if not self.cancel.is_set() and not self.stop.is_set():
                # Never convert an ambiguous result ACK into a failure or another generation.
                self.client.call("POST", self.prefix + "/result", {**result, "job_nonce": self.job["job_nonce"]},
                                 self.headers)
        finally:
            self.done.set()
            thread.join()


def work(client, cli, profiles, stop):
    # The CLI remains single-file, regardless of the number of profiles.
    # Parallelism is only negotiated for the four independent service windows.
    offered_width = 4 if client.studio else 1
    with ThreadPoolExecutor(max_workers=offered_width) as executor:
        _poll_jobs(client, cli, profiles, stop, offered_width, executor)


def _poll_jobs(client, cli, profiles, stop, offered_width, executor):
    # Lane zero covers the CLI and personal editor. A cancelled job can still
    # be unwinding on this worker when the hub next offers the same slot.
    lanes = [threading.Lock() for _ in range(5)]

    def execute(job, profile, beat, limits):
        lane = bounded_int(job["pool_slot"], 1, 4) if job.get("studio_browser") is True and "pool_slot" in job else 0
        with lanes[lane]:
            if stop.is_set():
                return
            try:
                # Fence *after* locking: an expired assignment must not submit.
                Assignment(client, job, stop, beat, limits).execute(cli, profile)
            except Cancelled:
                LOG.info("%s: cancelled or stopping", job["job_id"])

    rotation = itertools.cycle(profiles)
    width = 1
    pending = set()
    delay = 1
    while not stop.is_set():
        try:
            if len(pending) >= width:
                wait(pending, return_when=FIRST_COMPLETED)
            for task in tuple(pending):
                if task.done():
                    pending.remove(task)
                    task.result()
            if stop.is_set():
                break
            if not client.session:
                hello = client.call("POST", "/hello", {
                    "bridge_version": "1.2-flow-pool" if client.studio else "1.0",
                    "hostname_hash": hashlib.sha256(socket.gethostname().encode()).hexdigest(),
                    "max_concurrency": offered_width, "profiles": profiles,
                })
                beat = bounded_int(hello["heartbeat_sec"], 1, 30)
                hold = bounded_int(hello["poll_hold_sec"], 1, 60)
                offered = hello.get("limits") or {}
                limits = {k: min(v, bounded_int(offered.get(k, v), 1, 2**31-1)) for k, v in LIMITS.items()}
                # Fail back to serial on mixed versions or an explicit cap of 1.
                width = 1
                if client.studio and hello.get("pool_parallel") is True:
                    width = min(offered_width, bounded_int(hello.get("max_concurrency", 1), 1, 32))
                client.session = hello["session_id"]
                LOG.info("registered; profiles=%d, capacity=%d", len(profiles), width)
            msg = client.call("POST", "/poll", {}, timeout=hold + 10)
            if msg is not None:
                job = msg["job"]
                if not JOB.fullmatch(job["job_id"]) or not job["job_nonce"]:
                    raise Failure("FLOW_INVALID_ASSIGNMENT")
                if width == 1:
                    execute(job, next(rotation), beat, limits)
                else:
                    pending.add(executor.submit(execute, job, next(rotation), beat, limits))
            delay = 1
        except error.HTTPError as exc:
            if exc.code in (401, 403, 409, 429):
                raise Failure("FLOW_AUTH_OR_SESSION_REJECTED_HTTP_%d" % exc.code) from None
            try:
                code = json.loads(exc.read(4096)).get("error", {}).get("code")
            except (ValueError, AttributeError):
                code = None
            if code == "SESSION_UNKNOWN":
                # Do not change the session used by a live assignment or replay
                # any of its work under a new registration.
                if pending:
                    wait(pending)
                    pending.clear()
                client.session = None
            elif exc.code == 410:
                continue
            elif exc.code < 500:
                raise Failure("FLOW_HTTP_%d" % exc.code) from None
            stop.wait(delay)
            delay = min(30, delay*2)
        except IO_ERRORS:
            LOG.warning("connection interrupted; polling again without replaying any job")
            stop.wait(delay)
            delay = min(30, delay*2)


def private_file(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        f.write(value + "\n")
    os.replace(f.name, path)


def start_ticks(pid):
    # Linux /proc stat field 22, counting from the end of the parenthesized comm.
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]


def pid_of(state):
    # flock lives for the entire run. A leftover PID after a crash is not a process to signal.
    with (state / "lock").open("a+") as lk:
        try:
            fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return None
        except BlockingIOError:
            try:
                pid, ticks = (state / "pid").read_text().split()
                return int(pid) if start_ticks(int(pid)) == ticks else None
            except (FileNotFoundError, ValueError):
                return None


def server_url(value):
    u = parse.urlsplit(value)
    if (not u.hostname or u.username is not None or u.password is not None or u.path not in ("", "/")
            or u.query or u.fragment or not (u.scheme == "https" or u.scheme == "http"
                                             and u.hostname in ("localhost", "127.0.0.1", "::1"))):
        raise Failure("server must be an HTTPS origin (HTTP only for loopback tests)")
    return value.rstrip("/")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("start", "run", "stop", "status", "set-token", "check"))
    parser.add_argument("--server", help="master origin, e.g. https://master.example.org")
    parser.add_argument("--state-dir", type=Path, default=Path.home() / ".flow-bridge")
    parser.add_argument("--profiles", default="default", help="comma-separated gflow profiles")
    parser.add_argument("--flow-cli", default=str(LOCAL_CLI) if LOCAL_CLI.is_file() else "gflow")
    parser.add_argument("--pool-container", default=None,
                        help="docker container name for Flow service pool (default: env OC_FLOW_POOL_CONTAINER or oc-v5-u3)")
    parser.add_argument("--host-header", default=None,
                        help="optional HTTP Host header for local reverse-proxy routing, e.g. claudeai.chat")
    ns = parser.parse_args()
    os.umask(0o077)
    state = ns.state_dir.expanduser().resolve()
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    if state.stat().st_mode & 0o077:
        raise Failure("state-dir must be private (chmod 700)")
    if ns.command in ("status", "stop"):
        pid = pid_of(state)
        if ns.command == "status":
            print("running pid=%s" % pid if pid else "stopped")
            return 0 if pid else 1
        if pid:
            # Pin the process identity across the final check and signal (Linux 5.3+).
            fd = os.pidfd_open(pid)
            try:
                if pid_of(state) == pid:
                    signal.pidfd_send_signal(fd, signal.SIGTERM)
            finally:
                os.close(fd)
            for _ in range(320):
                if pid_of(state) != pid:
                    break
                time.sleep(0.1)
            else:
                raise Failure("stop requested; worker has not exited")
        print("stopped")
        return 0
    if ns.command == "set-token":
        token = (getpass.getpass("Bridge token: ") if sys.stdin.isatty() else sys.stdin.readline()).strip()
        if not TOKEN.fullmatch(token):
            raise Failure("invalid fbr_ token")
        private_file(state / "token", token)
        print("token saved; restart worker to use it")
        return 0

    token_path = state / "token"
    if not token_path.is_file() or token_path.stat().st_mode & 0o077:
        raise Failure("missing or non-private token; use set-token")
    token = token_path.read_text().strip()
    if not TOKEN.fullmatch(token):
        raise Failure("invalid token file")
    saved = state / "server"
    server = server_url(ns.server or (saved.read_text().strip() if saved.is_file() else ""))
    if ns.server:
        private_file(saved, server)
    profiles = [s.strip() for s in ns.profiles.split(",")]
    if not 1 <= len(profiles) <= 32 or not all(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}", s)
                                               for s in profiles) or len(set(profiles)) != len(profiles):
        raise Failure("invalid or duplicate profiles")
    pool_container = resolve_pool_container(ns.pool_container)
    host_header = validate_host_header(ns.host_header)
    cli = shutil.which(ns.flow_cli)
    if not cli:
        raise Failure("upstream flow CLI not executable (use --flow-cli)")
    cli = os.path.abspath(cli)
    if ns.command == "check":
        print("local configuration OK; no hello, generation or upstream login performed")
        return 0
    if ns.command == "start":
        if pid_of(state):
            raise Failure("already running")
        child_cmd = [sys.executable, str(Path(__file__).resolve()), "run",
                     "--state-dir", str(state), "--profiles", ns.profiles, "--flow-cli", cli]
        if ns.pool_container is not None:
            child_cmd += ["--pool-container", pool_container]
        if host_header is not None:
            child_cmd += ["--host-header", host_header]
        with (state / "bridge.log").open("ab") as log:
            child = subprocess.Popen(child_cmd,
                                     stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        for _ in range(50):
            if child.poll() is not None:
                raise Failure("worker exited; check bridge.log")
            if pid_of(state) == child.pid:
                print("started pid=%d (local process; see bridge.log for registration)" % child.pid)
                return 0
            time.sleep(0.1)
        raise Failure("worker start not confirmed; check status")
    with (state / "lock").open("a+") as lk:
        try:
            fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Failure("already running") from None
        stop = threading.Event()
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: stop.set())
        private_file(state / "pid", "%d %s" % (os.getpid(), start_ticks(os.getpid())))
        try:
            work(Client(server, token, pool_container=pool_container, host_header=host_header), cli, profiles, stop)
        finally:
            (state / "pid").unlink(missing_ok=True)
    return 0


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        sys.exit(main())
    except (Failure, KeyError, ValueError, OSError) as exc:
        # Never log upstream JSON, bearer, process args or tenant content.
        LOG.error("%s", exc if isinstance(exc, Failure) else type(exc).__name__)
        sys.exit(1)
