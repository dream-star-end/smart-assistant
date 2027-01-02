#!/usr/bin/env python3
"""Generate images and videos with Google Flow through the OpenClaude Flow bridge (OCV5-1206).

  oc-flow status
  oc-flow image "a red fox in a snowy field, cinematic photo" --model nano3 --aspect 16:9
  oc-flow image "make the fox blue" --image fox.png
  oc-flow layers character.png --prompt "Split into background, character, foreground"
  oc-flow svg "TOKYO COFFEE minimalist poster" --aspect 3:4 --embed
  oc-flow svg "Separate iris and lashes" --image eye.png --embed
  oc-flow video "a red fox running across a snowy field" --model omni-1.2-flash --duration 5 --aspect 16:9
  oc-flow video "camera smoothly pushes in" --image start.png --end-frame end.png --duration 5
  oc-flow video "character walks through a sunlit forest" --ref hero.png --ref style.png --duration 5
  oc-flow fetch fj_<uuid>

Finished files are saved under /home/agent/.openclaude/generated/ and printed one absolute path
per line. Pricing: 1 Flow credit = 10 platform credits; images are fixed 10 credits/image;
Omni 1.2 Flash: 30 credits/s for the first 10s, then 60 per extra second (15s: 600).
Veo 3.1 Lite is up to 100 credits/clip.
Nothing is charged on failure. On success, stderr prints `# charged: N credits (Flow: M)`.
While queued, stderr prints `# Flow queue: position N of M`.
Failures print one JSON line on stderr ({"ok":false,"code":"FLOW_...",...}) and exit 1.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import json
import math
import os
import re
import signal
import sys
import time
import tempfile
import uuid
from pathlib import Path
from urllib import error, request

# Resolve through the current-bundle symlink once so the running CLI remains
# pinned to one finalized platform revision for its whole invocation.
SELF_ROOT = Path(__file__).resolve().parent.parent

MASTER_ENV = "OPENCLAUDE_V3_MASTER_BASE_URL"
TOKEN_ENV = "OPENCLAUDE_V3_CONTAINER_TOKEN"
AUTH_FILES = (
    Path("/home/agent/.openclaude/container-auth.json"),
    Path.home() / ".openclaude" / "container-auth.json",
)
OUT_DIR_ENV = "OC_FLOW_OUT_DIR"
DEFAULT_OUT_DIR = Path("/home/agent/.openclaude/generated")

TERMINAL = {"succeeded", "failed", "cancelled"}
ACTIVE = {"queued", "dispatched", "running"}

PROMPT_MAX_CHARS = 4000
MAX_SOURCES = 7
MAX_SVG_SOURCES = 14
VEO_LITE_MAX_SOURCES = 3
VEO_LITE_DURATIONS = (4, 6, 8)
VEO_LITE_CHOICES = "/".join(map(str, VEO_LITE_DURATIONS))
MAX_SOURCE_BYTES = 10 * 1024 * 1024

DEFAULT_IMAGE_MODEL = "nano3"
DEFAULT_VIDEO_MODEL = "omni-1.2-flash"
IMAGE_MODELS = ("nano3", "nano-pro", "nano2", "imagen4")
VIDEO_MODELS = ("omni-1.2-flash", "veo-lite")
IMAGE_ASPECTS = ("16:9", "9:16", "1:1", "4:3", "3:4")
VIDEO_ASPECTS = ("16:9", "9:16")

SERVER_TIMEOUT_MIN_SEC = 30
SERVER_TIMEOUT_MAX_SEC = 600
DEFAULT_IMAGE_TIMEOUT_SEC = 240
DEFAULT_VIDEO_TIMEOUT_SEC = 420
# Safety net only: the server ends a queued job itself (FLOW_BUSY) well before this.
QUEUE_WAIT_MAX_SEC = 3700
# A timeout's cancel can race with final settlement: wait briefly if still running.
SETTLE_RECHECK_SEC = 60

JOB_ID_RE = re.compile(r"^fj_[0-9a-f-]{36}$")
EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/svg+xml": "svg",
    "video/mp4": "mp4",
    "video/webm": "webm",
}
RETRYABLE_CODES = {
    "FLOW_BRIDGE_OFFLINE",
    "FLOW_BRIDGE_LOST",
    "FLOW_BUSY",
    "FLOW_TIMEOUT",
    "FLOW_QUOTA_HOURLY",
    "FLOW_MASTER_RESTARTED",
    "FLOW_MASTER_UNAVAILABLE",
}


class FlowFailure(Exception):
    def __init__(self, code: str, message: str, retryable: bool = False, **extra):
        super().__init__(message)
        payload: dict = {
            "ok": False,
            "code": code,
            "message": message,
            "retryable": retryable,
        }
        for key, value in extra.items():
            if value is not None:
                payload[key] = value
        self.payload = payload


def auth() -> tuple[str, str]:
    base = os.environ.get(MASTER_ENV, "").strip().rstrip("/")
    token = os.environ.get(TOKEN_ENV, "").strip()
    if base and token:
        return base, token
    for path in AUTH_FILES:
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        base = str(value.get("masterBaseUrl", "")).strip().rstrip("/")
        token = str(value.get("containerToken", "")).strip()
        if base and token:
            return base, token
    raise FlowFailure("FLOW_NOT_IN_CONTAINER", "oc-flow only works inside an OpenClaude Agent container")


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # do not forward a container bearer outside the master


def call(method: str, path: str, payload: dict | None = None, timeout: int = 60, raw: bool = False):
    base, token = auth()
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = request.Request(
        f"{base}/internal/v3/flow-media{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
            "X-Request-Id": uuid.uuid4().hex,
            **({"Content-Type": "application/json; charset=utf-8"} if data is not None else {}),
        },
    )
    try:
        resp = request.build_opener(NoRedirect()).open(req, timeout=timeout)
    except error.HTTPError as exc:
        body = exc.read(4000).decode("utf-8", "replace")
        try:
            parsed = json.loads(body)
            detail = parsed.get("error", {}) if isinstance(parsed, dict) else {}
        except ValueError:
            detail = {}
        code = detail.get("code") if isinstance(detail, dict) else None
        message = detail.get("message") if isinstance(detail, dict) else None
        if exc.code in (502, 503) and not code:
            code, message = "FLOW_MASTER_UNAVAILABLE", "the platform is restarting; try again shortly"
        retryable = (
            exc.code in (502, 503, 504)
            or (bool(detail.get("retryable")) if isinstance(detail, dict) else False)
        )
        raise FlowFailure(
            str(code or f"HTTP_{exc.code}"),
            str(message or body or f"HTTP {exc.code}"),
            retryable,
        ) from None
    except (error.URLError, TimeoutError, ConnectionError) as exc:
        reason = getattr(exc, "reason", exc)
        raise FlowFailure("FLOW_MASTER_UNAVAILABLE", f"cannot reach the platform: {reason}", True) from None
    if raw:
        return resp
    with resp:
        return json.loads(resp.read().decode("utf-8"))


def encode_source(path_value: str, role: str | None) -> dict:
    path = Path(path_value).expanduser()
    if not path.is_file():
        raise FlowFailure("FLOW_INVALID_INPUT", f"image file not found: {path}")
    size = path.stat().st_size
    if size <= 0:
        raise FlowFailure("FLOW_INVALID_INPUT", f"image file is empty: {path}")
    if size > MAX_SOURCE_BYTES:
        raise FlowFailure("FLOW_INVALID_INPUT", f"image file exceeds 10 MiB: {path}")
    item: dict = {"base64": base64.b64encode(path.read_bytes()).decode("ascii")}
    if role:
        item["role"] = role
    return item


def build_sources(kind: str, ns: argparse.Namespace, effective_model: str) -> list[dict]:
    items: list[tuple[str, str | None]] = []
    images: list[str] = list(getattr(ns, "image", None) or [])
    refs: list[str] = list(getattr(ns, "ref", None) or [])
    end_frame: str | None = getattr(ns, "end_frame", None)

    if kind == "image":
        for p in images:
            items.append((p, "ref"))
        for p in refs:
            items.append((p, "ref"))
    else:
        mode = getattr(ns, "mode", None)
        if end_frame and (len(images) != 1 or refs or mode == "r2v"):
            raise FlowFailure("FLOW_INVALID_INPUT", "--end-frame requires one --image and no --ref (i2v)")
        if mode == "i2v" and (len(images) != 1 or refs):
            raise FlowFailure("FLOW_INVALID_INPUT", "i2v requires one --image, optionally --end-frame")
        if refs and images and mode != "r2v":
            raise FlowFailure("FLOW_INVALID_INPUT", "use --ref for all reference frames or specify --mode r2v")
        if len(images) == 1:
            role = "ref" if getattr(ns, "mode", None) == "r2v" else "initial_frame"
            items.append((images[0], role))
        else:
            for p in images:
                items.append((p, "ref"))
        if end_frame:
            items.append((end_frame, "end_frame"))
        for p in refs:
            items.append((p, "ref"))

    if items and ns.mode in ("t2i", "t2v"):
        raise FlowFailure("FLOW_INVALID_INPUT", f"{ns.mode} does not take input images")
    if len(items) > MAX_SOURCES:
        raise FlowFailure("FLOW_INVALID_INPUT", f"at most {MAX_SOURCES} source images are allowed")
    if kind == "video" and effective_model == "veo-lite" and len(items) > VEO_LITE_MAX_SOURCES:
        raise FlowFailure(
            "FLOW_INVALID_INPUT",
            f"veo-lite accepts at most {VEO_LITE_MAX_SOURCES} source/reference images",
        )
    return [encode_source(p, role) for p, role in items]


def download(job_id: str, files: list[dict], out_dir: Path) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    saved: list[Path] = []
    for f in files:
        idx = int(f["idx"])
        ext = EXT.get(str(f.get("mime")), "bin")
        target = out_dir / f"flow-{job_id}-{idx + 1}.{ext}"
        sha = hashlib.sha256()
        size = 0
        expected = f.get("sha256")
        if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
            raise FlowFailure("FLOW_INVALID_RESPONSE", "missing file checksum", job_id=job_id)
        tmp = None
        try:
            with call("GET", f"/jobs/{job_id}/files/{idx}", timeout=300, raw=True) as resp:
                with tempfile.NamedTemporaryFile(dir=out_dir, suffix=".part", delete=False) as fh:
                    tmp = Path(fh.name)
                    for chunk in iter(lambda: resp.read(1024 * 1024), b""):
                        sha.update(chunk)
                        size += len(chunk)
                        fh.write(chunk)
            if sha.hexdigest() != expected or size != f["bytes"]:
                raise FlowFailure("FLOW_DOWNLOAD_CORRUPT", f"file {idx} failed verification; fetch again",
                                  True, job_id=job_id)
            tmp.replace(target)
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)
        saved.append(target.resolve())
    return saved


def cmd_status(ns: argparse.Namespace) -> int:
    status = call("GET", "/status")
    if ns.json:
        print(json.dumps(status, ensure_ascii=False))
        return 0
    enabled = bool(status.get("enabled"))
    online = bool(status.get("bridge_online"))
    print(f"enabled: {'true' if enabled else 'false'}")
    print(f"bridge_online: {'true' if online else 'false'}")
    pricing = status.get("pricing")
    if isinstance(pricing, dict):
        mult = pricing.get("credit_multiplier")
        img_price = pricing.get("image_price_credits")
        cap = pricing.get("max_video_flow_credits")
        print(
            f"pricing: 1 Flow credit = {mult} credits; image = {img_price} credits; "
            f"video cap = {cap} Flow credits"
        )
    models = status.get("models")
    if isinstance(models, list) and models:
        print("models:")
        for m in models:
            if not isinstance(m, dict):
                continue
            mid = m.get("id", "?")
            kind = m.get("kind", "?")
            label = m.get("label", "")
            extras = []
            if m.get("flowCreditsPerSec") is not None:
                extras.append(f"{m['flowCreditsPerSec']} Flow/s")
                rate = m.get("additionalFlowRate")
                if isinstance(rate, dict) and "afterSec" in rate and "creditsPerSec" in rate:
                    extras.append(f"{rate['creditsPerSec']} Flow/extra s after {rate['afterSec']}s")
            if m.get("estimatedClipFlowCredits") is not None:
                extras.append(f"<= {m['estimatedClipFlowCredits']} Flow/clip")
            if m.get("minDurationSec") is not None and m.get("maxDurationSec") is not None:
                durations = VEO_LITE_CHOICES if mid == "veo-lite" else f"{m['minDurationSec']}-{m['maxDurationSec']}"
                extras.append(f"{durations}s (default {m.get('defaultDurationSec')}s)")
            suffix = f" [{', '.join(extras)}]" if extras else ""
            print(f"  - {mid} ({kind}): {label}{suffix}")
    return 0


def resolve_out_dir(override: str | None = None) -> Path:
    if override:
        return Path(override).expanduser()
    return Path(os.environ.get(OUT_DIR_ENV) or DEFAULT_OUT_DIR)


def deliver(job_id: str, view: dict, as_json: bool, *, out_dir: Path | None = None) -> int:
    """Download a finished job's files and print paths + billing summary (or raise failure)."""
    if view.get("status") != "succeeded":
        err = view.get("error") if isinstance(view.get("error"), dict) else {}
        code = str(view.get("error_code") or err.get("code") or "FLOW_FAILED")
        upstream = view.get("upstream_error_code") or err.get("upstream_error_code")
        message = str(err.get("message") or upstream or view.get("status") or code)
        retryable = bool(err.get("retryable")) or (code in RETRYABLE_CODES)
        raise FlowFailure(
            code,
            message,
            retryable,
            job_id=job_id,
            upstream_error_code=upstream,
        )

    files = view.get("files") or []
    if not files:
        raise FlowFailure(
            "FLOW_RESULT_INVALID",
            "job succeeded without downloadable files",
            False,
            job_id=job_id,
        )

    target_dir = out_dir or resolve_out_dir()
    paths = download(job_id, files, target_dir)

    charged = view.get("debited_credits")
    if charged is None:
        charged = view.get("cost_credits")
    flow_credits = view.get("flow_credits")
    if charged is not None:
        if flow_credits is not None:
            print(f"# charged: {charged} credits (Flow: {flow_credits})", file=sys.stderr, flush=True)
        else:
            print(f"# charged: {charged} credits", file=sys.stderr, flush=True)

    if as_json:
        outputs = []
        svg_file = None
        for f, p in zip(files, paths):
            item = {
                "idx": int(f["idx"]),
                "path": str(p),
                "mime": f.get("mime"),
                "bytes": f.get("bytes"),
                "sha256": f.get("sha256"),
            }
            if f.get("name") is not None:
                item["name"] = f.get("name")
            if f.get("layer_index") is not None:
                item["layer_index"] = f.get("layer_index")
            if f.get("mime") == "image/svg+xml" and svg_file is None:
                svg_file = str(p)
            outputs.append(item)
        result_obj = {
            "ok": True,
            "job_id": job_id,
            "kind": view.get("kind"),
            "mode": view.get("mode"),
            "model": view.get("model"),
            "aspect": view.get("aspect"),
            "duration_sec": view.get("duration_sec"),
            "files": [str(p) for p in paths],
            "outputs": outputs,
            "charged_credits": charged,
            "flow_credits": flow_credits,
            "flow_media_ids": view.get("flow_media_ids") or [],
            "flow_project_id": view.get("flow_project_id"),
        }
        if svg_file is not None:
            result_obj["svg_file"] = svg_file
        print(json.dumps(result_obj, ensure_ascii=False))
    else:
        for p in paths:
            print(p)
    return 0


def poll_until_done(
    job_id: str,
    timeout_sec: int,
    as_json: bool,
    *,
    owner: bool = True,
    out_dir: Path | None = None,
) -> int:
    def cancel_on_signal(signum, _frame):
        try:
            if owner:
                call("DELETE", f"/jobs/{job_id}", timeout=10)
        except FlowFailure:
            pass
        raise SystemExit(128 + signum)

    prev_int = signal.signal(signal.SIGINT, cancel_on_signal)
    prev_term = signal.signal(signal.SIGTERM, cancel_on_signal)
    try:
        queue_until = time.monotonic() + QUEUE_WAIT_MAX_SEC
        give_up = queue_until + timeout_sec
        deadline: float | None = None
        last_position = None
        view: dict = {}

        while True:
            now = time.monotonic()
            active_limit = deadline if deadline is not None else queue_until
            if now >= active_limit:
                if not owner:
                    raise FlowFailure("FLOW_PENDING", "job is not finished; fetch later", True, job_id=job_id)
                try:
                    left = call("DELETE", f"/jobs/{job_id}", timeout=10)
                except FlowFailure:
                    left = {}
                if left.get("status") == "succeeded":
                    view = left
                    break
                if left.get("status") in ("dispatched", "running") and now < give_up:
                    deadline = now + SETTLE_RECHECK_SEC
                    continue
                if left.get("status") in ("dispatched", "running"):
                    raise FlowFailure(
                        "FLOW_TIMEOUT",
                        f"no result yet; it may still finish — run `oc-flow fetch {job_id}` later",
                        True,
                        job_id=job_id,
                    )
                raise FlowFailure(
                    "FLOW_TIMEOUT",
                    f"no result within {timeout_sec} s",
                    True,
                    job_id=job_id,
                )

            if not view:
                wait = 0
            elif deadline is not None:
                wait = max(1, min(25, int(math.ceil(deadline - now))))
            else:
                wait = 25

            view = call("GET", f"/jobs/{job_id}?wait={wait}", timeout=max(45, wait + 20))
            status = view.get("status")
            if status in TERMINAL:
                break
            if status == "queued":
                position = view.get("queue_position")
                if position and position != last_position:
                    total = view.get("queue_depth") or position
                    print(f"# Flow queue: position {position} of {total}", file=sys.stderr, flush=True)
                    last_position = position
            elif deadline is None:
                deadline = time.monotonic() + timeout_sec

        return deliver(job_id, view, as_json, out_dir=out_dir)
    except FlowFailure as exc:
        exc.payload.setdefault("job_id", job_id)
        raise
    finally:
        signal.signal(signal.SIGINT, prev_int)
        signal.signal(signal.SIGTERM, prev_term)


def run(kind: str, ns: argparse.Namespace) -> int:
    prompt = ns.prompt.strip()
    if not prompt:
        raise FlowFailure("FLOW_INVALID_INPUT", "prompt must not be empty")
    if len(prompt) > PROMPT_MAX_CHARS:
        raise FlowFailure("FLOW_INVALID_INPUT", f"prompt exceeds {PROMPT_MAX_CHARS} characters")
    if ns.timeout <= 0:
        raise FlowFailure("FLOW_INVALID_INPUT", "--timeout must be a positive integer")

    effective_model = ns.model or (DEFAULT_IMAGE_MODEL if kind == "image" else DEFAULT_VIDEO_MODEL)
    if kind == "video" and ns.duration is not None:
        if effective_model == "veo-lite":
            if ns.duration not in VEO_LITE_DURATIONS:
                raise FlowFailure("FLOW_INVALID_INPUT", f"veo-lite --duration must be {VEO_LITE_CHOICES} seconds")
        else:
            if ns.duration < 3 or ns.duration > 15:
                raise FlowFailure(
                    "FLOW_INVALID_INPUT",
                    f"{effective_model} --duration must be 3..15 seconds",
                )

    sources = build_sources(kind, ns, effective_model)
    if ns.mode in ("i2i", "i2v", "r2v") and not sources:
        raise FlowFailure("FLOW_INVALID_INPUT", f"--mode {ns.mode} requires at least one source image")

    status = call("GET", "/status")
    if not status.get("enabled"):
        raise FlowFailure("FLOW_NOT_ENABLED", "Google Flow is not enabled for this account")
    if not status.get("bridge_online"):
        raise FlowFailure(
            "FLOW_BRIDGE_OFFLINE",
            "Google Flow bridge is offline; retry shortly or contact the administrator",
            True,
        )

    payload: dict = {
        "kind": kind,
        "prompt": prompt,
        "timeout_sec": max(SERVER_TIMEOUT_MIN_SEC, min(SERVER_TIMEOUT_MAX_SEC, ns.timeout)),
    }
    if ns.model:
        payload["model"] = ns.model
    if ns.aspect:
        payload["aspect"] = ns.aspect
    if ns.mode:
        payload["mode"] = ns.mode
    if kind == "video" and ns.duration is not None:
        payload["duration_sec"] = ns.duration
    if sources:
        payload["sources"] = sources
    session_key = (os.environ.get("OPENCLAUDE_SESSION_KEY") or os.environ.get("OC_SESSION_KEY") or "").strip()
    if session_key:
        payload["session_key"] = session_key[:256]

    submitted = call("POST", "/jobs", payload, timeout=120)
    job_id = str(submitted.get("job_id") or "")
    if not JOB_ID_RE.match(job_id):
        raise FlowFailure("FLOW_INVALID_RESPONSE", f"unexpected job_id from gateway: {job_id!r}")

    print(f"# Flow job: {job_id} (use fetch to retrieve, do not resubmit)", file=sys.stderr, flush=True)
    return poll_until_done(job_id, ns.timeout, ns.json)


def _ensure_flow_ready() -> None:
    status = call("GET", "/status")
    if not status.get("enabled"):
        raise FlowFailure("FLOW_NOT_ENABLED", "Google Flow is not enabled for this account")
    if not status.get("bridge_online"):
        raise FlowFailure(
            "FLOW_BRIDGE_OFFLINE",
            "Google Flow bridge is offline; retry shortly or contact the administrator",
            True,
        )


def _submit_and_wait(payload: dict, timeout_sec: int, as_json: bool, out_dir: Path | None) -> int:
    session_key = (os.environ.get("OPENCLAUDE_SESSION_KEY") or os.environ.get("OC_SESSION_KEY") or "").strip()
    if session_key:
        payload["session_key"] = session_key[:256]

    submitted = call("POST", "/jobs", payload, timeout=120)
    job_id = str(submitted.get("job_id") or "")
    if not JOB_ID_RE.match(job_id):
        raise FlowFailure("FLOW_INVALID_RESPONSE", f"unexpected job_id from gateway: {job_id!r}")

    print(f"# Flow job: {job_id} (use fetch to retrieve, do not resubmit)", file=sys.stderr, flush=True)
    return poll_until_done(job_id, timeout_sec, as_json, out_dir=out_dir)


def cmd_layers(ns: argparse.Namespace) -> int:
    prompt = (ns.prompt or "").strip()
    if len(prompt) > PROMPT_MAX_CHARS:
        raise FlowFailure("FLOW_INVALID_INPUT", f"prompt exceeds {PROMPT_MAX_CHARS} characters")
    if ns.timeout <= 0:
        raise FlowFailure("FLOW_INVALID_INPUT", "--timeout must be a positive integer")
    sources = [encode_source(ns.image_path, "base")]
    _ensure_flow_ready()
    payload: dict = {
        "kind": "image",
        "mode": "layers",
        "model": DEFAULT_IMAGE_MODEL,
        "prompt": prompt,
        "sources": sources,
        "timeout_sec": max(SERVER_TIMEOUT_MIN_SEC, min(SERVER_TIMEOUT_MAX_SEC, ns.timeout)),
    }
    return _submit_and_wait(payload, ns.timeout, ns.json, resolve_out_dir(ns.out_dir))


def cmd_svg(ns: argparse.Namespace) -> int:
    prompt = (ns.prompt or "").strip()
    if not prompt:
        raise FlowFailure("FLOW_INVALID_INPUT", "prompt must not be empty")
    if len(prompt) > PROMPT_MAX_CHARS:
        raise FlowFailure("FLOW_INVALID_INPUT", f"prompt exceeds {PROMPT_MAX_CHARS} characters")
    if ns.timeout <= 0:
        raise FlowFailure("FLOW_INVALID_INPUT", "--timeout must be a positive integer")
    sources: list[dict] = []
    if ns.image:
        sources.append(encode_source(ns.image, "base"))
    for ref_path in (ns.ref or []):
        sources.append(encode_source(ref_path, "ref"))
    if len(sources) > MAX_SVG_SOURCES:
        raise FlowFailure(
            "FLOW_INVALID_INPUT",
            f"svg accepts at most {MAX_SVG_SOURCES} combined source images (--image + --ref)",
        )
    _ensure_flow_ready()
    payload: dict = {
        "kind": "image",
        "mode": "svg",
        "model": DEFAULT_IMAGE_MODEL,
        "prompt": prompt,
        "embed_svg": bool(ns.embed),
        "timeout_sec": max(SERVER_TIMEOUT_MIN_SEC, min(SERVER_TIMEOUT_MAX_SEC, ns.timeout)),
    }
    if ns.aspect:
        payload["aspect"] = ns.aspect
    if sources:
        payload["sources"] = sources
    return _submit_and_wait(payload, ns.timeout, ns.json, resolve_out_dir(ns.out_dir))


def cmd_fetch(ns: argparse.Namespace) -> int:
    if not JOB_ID_RE.match(ns.job_id):
        raise FlowFailure("FLOW_INVALID_INPUT", "job_id must look like fj_<uuid>")
    out_dir = resolve_out_dir(getattr(ns, "out_dir", None))
    if ns.wait:
        timeout_sec = ns.timeout if ns.timeout is not None else DEFAULT_VIDEO_TIMEOUT_SEC
        if timeout_sec <= 0:
            raise FlowFailure("FLOW_INVALID_INPUT", "--timeout must be a positive integer")
        return poll_until_done(ns.job_id, timeout_sec, ns.json, owner=False, out_dir=out_dir)
    view = call("GET", f"/jobs/{ns.job_id}?wait=25", timeout=60)
    if view.get("status") in ACTIVE:
        raise FlowFailure(
            "FLOW_PENDING",
            "the job has not finished yet; try again shortly (or pass --wait)",
            True,
            job_id=ns.job_id,
        )
    return deliver(ns.job_id, view, ns.json, out_dir=out_dir)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="oc-flow",
        description=__doc__.split("\n\n")[0],
        epilog="Output: absolute file paths in generated/ (one per line); stderr prints `# charged: N credits (Flow: M)`.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    status_p = subparsers.add_parser("status", help="check Google Flow availability, pricing, and models")
    status_p.add_argument("--json", action="store_true", help="print raw JSON status")

    image_p = subparsers.add_parser("image", help="text-to-image or image-to-image via Google Flow (10 credits/image)")
    image_p.add_argument("prompt", help="what to generate (any language, <= 4000 chars)")
    image_p.add_argument("--model", choices=IMAGE_MODELS, default=None, help=f"image model (default: {DEFAULT_IMAGE_MODEL})")
    image_p.add_argument("--aspect", choices=IMAGE_ASPECTS, default=None, help="aspect ratio (default: 16:9)")
    image_p.add_argument("--mode", choices=("t2i", "i2i"), default=None, help="optional mode override")
    image_p.add_argument(
        "--image",
        action="append",
        default=[],
        metavar="PATH",
        help="source/reference image for editing (repeatable, png/jpg/webp <= 10 MiB, up to 7 total)",
    )
    image_p.add_argument(
        "--ref",
        action="append",
        default=[],
        metavar="PATH",
        help="additional reference image (repeatable, counts toward 7-image limit)",
    )
    image_p.add_argument("--timeout", type=int, default=DEFAULT_IMAGE_TIMEOUT_SEC, help="seconds to wait once running")
    image_p.add_argument("--json", action="store_true", help="print one JSON line instead of paths")

    video_p = subparsers.add_parser(
        "video",
        help="text/image/reference-to-video via Google Flow (Omni 1.2 Flash 30 credits/s for first 10s then 60/extra s; Veo 3.1 Lite <= 100 credits)",
    )
    video_p.add_argument("prompt", help="what to generate (any language, <= 4000 chars)")
    video_p.add_argument("--model", choices=VIDEO_MODELS, default=None, help=f"video model (default: {DEFAULT_VIDEO_MODEL})")
    video_p.add_argument("--aspect", choices=VIDEO_ASPECTS, default=None, help="aspect ratio (default: 16:9)")
    video_p.add_argument(
        "--duration",
        type=int,
        default=None,
        metavar="SEC",
        help=f"clip duration in seconds (omni-1.2-flash: 3-15, default 5; veo-lite: {VEO_LITE_CHOICES}, default 6)",
    )
    video_p.add_argument("--mode", choices=("t2v", "i2v", "r2v"), default=None, help="optional mode override")
    video_p.add_argument(
        "--image",
        action="append",
        default=[],
        metavar="PATH",
        help="initial frame image for i2v (png/jpg/webp <= 10 MiB)",
    )
    video_p.add_argument(
        "--end-frame",
        dest="end_frame",
        default=None,
        metavar="PATH",
        help="optional ending frame image for first+last frame i2v",
    )
    video_p.add_argument(
        "--ref",
        action="append",
        default=[],
        metavar="PATH",
        help="reference image for r2v (repeatable; max 7 total for omni-1.2-flash, max 3 for veo-lite)",
    )
    video_p.add_argument("--timeout", type=int, default=DEFAULT_VIDEO_TIMEOUT_SEC, help="seconds to wait once running")
    video_p.add_argument("--json", action="store_true", help="print one JSON line instead of paths")

    layers_p = subparsers.add_parser(
        "layers",
        help="decompose an image into aligned background + transparent RGBA PNG layers via Nano Banana 3 (10 credits)",
    )
    layers_p.add_argument("image_path", help="source image path (png/jpg/webp <= 10 MiB)")
    layers_p.add_argument(
        "--prompt",
        default="",
        help="optional guidance describing which layers to separate (<= 4000 chars)",
    )
    layers_p.add_argument("--out-dir", dest="out_dir", default=None, metavar="DIR", help="output directory")
    layers_p.add_argument("--timeout", type=int, default=DEFAULT_IMAGE_TIMEOUT_SEC, help="seconds to wait once running")
    layers_p.add_argument("--json", action="store_true", help="print one JSON line instead of paths")

    svg_p = subparsers.add_parser(
        "svg",
        help="generate a structured layered SVG + companion RGBA PNG layers via Nano Banana 3 (10 credits)",
    )
    svg_p.add_argument("prompt", help="what to generate or how to structure layers (<= 4000 chars)")
    svg_p.add_argument(
        "--image",
        default=None,
        metavar="PATH",
        help="optional base image to convert into SVG layers (png/jpg/webp <= 10 MiB)",
    )
    svg_p.add_argument(
        "--ref",
        action="append",
        default=[],
        metavar="PATH",
        help=f"additional reference image (repeatable, combined --image + --ref <= {MAX_SVG_SOURCES})",
    )
    svg_p.add_argument("--aspect", choices=IMAGE_ASPECTS, default=None, help="aspect ratio (default: 16:9)")
    svg_p.add_argument(
        "--embed",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="inline companion layer rasters as base64 data URIs inside the SVG (default: --embed)",
    )
    svg_p.add_argument("--out-dir", dest="out_dir", default=None, metavar="DIR", help="output directory")
    svg_p.add_argument("--timeout", type=int, default=DEFAULT_IMAGE_TIMEOUT_SEC, help="seconds to wait once running")
    svg_p.add_argument("--json", action="store_true", help="print one JSON line instead of paths")

    fetch_p = subparsers.add_parser("fetch", help="download an earlier Flow job's files by job_id")
    fetch_p.add_argument("job_id", help="Flow job id (fj_<uuid>)")
    fetch_p.add_argument("--wait", action="store_true", help="keep waiting if the job is still running")
    fetch_p.add_argument("--timeout", type=int, default=None, help="seconds to wait when --wait is set")
    fetch_p.add_argument("--out-dir", dest="out_dir", default=None, metavar="DIR", help="output directory")
    fetch_p.add_argument("--json", action="store_true", help="print one JSON line instead of paths")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    ns = parser.parse_args(argv)
    try:
        if ns.command == "status":
            return cmd_status(ns)
        if ns.command == "fetch":
            return cmd_fetch(ns)
        if ns.command == "layers":
            return cmd_layers(ns)
        if ns.command == "svg":
            return cmd_svg(ns)
        return run(ns.command, ns)
    except FlowFailure as exc:
        print(json.dumps(exc.payload, ensure_ascii=False), file=sys.stderr)
        return 1
    except (OSError, http.client.HTTPException, ValueError, KeyError) as exc:
        print(json.dumps({"ok": False, "code": "FLOW_IO_ERROR", "message": type(exc).__name__,
                          "hint": "If already submitted, use fetch; do not repeat generation."}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
