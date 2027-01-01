#!/usr/bin/env python3
"""OpenClaude Media Studio CLI (`oc-studio`, OCV5-1392).

Drive the platform Media Studio (DAG workflow canvas, image/video/TTS/dialogue/
music/SFX/ambient/STT/upscale/voice-clone/export) directly from any conversation.
All billing, quotas, provider routing, and real-time canvas sync are handled by
the platform master via `/internal/v3/studio/*`.
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import html
from http.client import IncompleteRead
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager, nullcontext
from pathlib import Path
from urllib import error, parse, request

# Pin to one finalized platform revision for the full invocation.
SELF_ROOT = Path(__file__).resolve().parent.parent

MASTER_ENV = "OPENCLAUDE_V3_MASTER_BASE_URL"
TOKEN_ENV = "OPENCLAUDE_V3_CONTAINER_TOKEN"
AUTH_FILE_ENV = "OC_STUDIO_AUTH_FILE"
AUTH_FILES = (
    Path("/home/agent/.openclaude/container-auth.json"),
    Path.home() / ".openclaude" / "container-auth.json",
)
OUT_DIR_ENV = "OC_STUDIO_OUT_DIR"
DEFAULT_OUT_DIR = Path("/home/agent/.openclaude/generated")
INTERNAL_PREFIX = "/internal/v3/studio"

UPLOAD_CEILING_BYTES = 25 * 1024 * 1024
VIDEO_UPLOAD_CEILING_BYTES = 128 * 1024 * 1024
SHA_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._@+=,-]+")

INFLIGHT_STATES = {"queued", "running", "pending"}
INFLIGHT_PROJECT_STATES = {"planning", "running", "composing"}
NON_RETRYABLE_503_CODES = {
    "STUDIO_TOOL_OFF",
    "STUDIO_COMPOSE_OFF",
    "STUDIO_WORKFLOW_OFF",
    "STUDIO_ORCHESTRATOR_OFF",
    "STUDIO_PROVIDER_UNCONFIGURED",
}

MIME_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "audio/ogg": "ogg",
    "audio/flac": "flac",
    "application/x-subrip": "srt",
}
EXT_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
}
MP4_BRAND_RE = re.compile(rb"^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV)$")


class StudioFailure(Exception):
    def __init__(self, code: str, message: str, retryable: bool = False, **extra):
        super().__init__(message)
        self.code = code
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
    override = os.environ.get(AUTH_FILE_ENV)
    candidates = (Path(override).expanduser(),) if override is not None and override.strip() else AUTH_FILES
    for path in candidates:
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        base = str(value.get("masterBaseUrl", "")).strip().rstrip("/")
        token = str(value.get("containerToken", "")).strip()
        if base and token:
            return base, token
    raise StudioFailure(
        "STUDIO_NOT_IN_CONTAINER",
        "oc-studio only works inside an OpenClaude Agent container",
    )


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # never forward container bearer outside the master


def _opener() -> request.OpenerDirector:
    return request.build_opener(NoRedirect())


def call(
    method: str,
    path: str,
    payload: dict | None = None,
    *,
    raw_body: bytes | _UploadStream | None = None,
    headers: dict[str, str] | None = None,
    timeout: int = 60,
    raw_response: bool = False,
):
    base, token = auth()
    req_headers: dict[str, str] = {"Authorization": f"Bearer {token}"}
    data: bytes | _UploadStream | None = None
    if raw_body is not None:
        data = raw_body
        req_headers["Content-Length"] = str(len(raw_body))
    elif payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req_headers["Content-Type"] = "application/json; charset=utf-8"
    if headers:
        req_headers.update(headers)
    req = request.Request(
        f"{base}{INTERNAL_PREFIX}{path}",
        data=data,
        headers=req_headers,
        method=method,
    )
    try:
        resp = _opener().open(req, timeout=timeout)
    except error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")
        except Exception:
            body = ""
        detail: dict = {}
        try:
            parsed = json.loads(body) if body else {}
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict):
                detail = parsed["error"]
        except ValueError:
            detail = {}
        code = detail.get("code") or (
            "STUDIO_MASTER_UNAVAILABLE" if exc.code in (502, 503) else f"HTTP_{exc.code}"
        )
        msg = detail.get("message") or body or f"HTTP {exc.code}"
        if "retryable" in detail and detail["retryable"] is not None:
            retryable = bool(detail["retryable"])
        else:
            retryable = exc.code in (502, 503, 504) and str(code) not in NON_RETRYABLE_503_CODES
        failure = StudioFailure(str(code), str(msg), retryable)
        failure.http_status = exc.code
        raise failure from None
    except (error.URLError, TimeoutError, ConnectionError) as exc:
        reason = getattr(exc, "reason", exc)
        raise StudioFailure(
            "STUDIO_MASTER_UNAVAILABLE",
            f"cannot reach the platform: {reason}",
            True,
        ) from None
    if raw_response:
        return resp
    with resp:
        text = resp.read().decode("utf-8")
        return json.loads(text) if text.strip() else {}


def detect_upload_mime(path: Path, head: bytes) -> str:
    if len(head) >= 8 and head[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if len(head) >= 3 and head[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if len(head) >= 16 and head[4:8] == b"ftyp" and MP4_BRAND_RE.match(head[8:12]):
        return "video/mp4"
    if len(head) >= 12 and head[:4] == b"\x1a\x45\xdf\xa3" and b"webm" in head[:128]:
        return "video/webm"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return "audio/wav"
    if len(head) >= 3 and (head[:3] == b"ID3" or (head[0] == 0xFF and (head[1] & 0xE0) == 0xE0)):
        return "audio/mpeg"
    ext_mime = EXT_MIME.get(path.suffix.lower())
    if ext_mime:
        return ext_mime
    raise StudioFailure(
        "STUDIO_UNSUPPORTED_MEDIA",
        f"unsupported media type for upload (PNG/JPEG/WebP/MP4/WebM/MP3/WAV only): {path}",
    )


class _UploadStream:
    """Send a fixed-length snapshot of the open descriptor, hashing the actual bytes."""

    def __init__(self, file, size: int):
        self.file = file
        self.size = size
        self.digest = hashlib.sha256()

    def __len__(self):
        return self.size

    def __iter__(self):
        remaining = self.size
        while remaining:
            part = self.file.read(min(remaining, 256 * 1024))
            if not part:
                raise StudioFailure("STUDIO_INVALID_INPUT", "file truncated during upload")
            remaining -= len(part)
            self.digest.update(part)
            yield part


def upload_file(project_id: str, file_path: str, name: str | None = None) -> dict:
    p = Path(file_path).expanduser()
    if not p.is_file():
        raise StudioFailure("STUDIO_INVALID_INPUT", f"file not found: {p}")
    with p.open("rb") as file:
        size = os.fstat(file.fileno()).st_size
        if size <= 0:
            raise StudioFailure("STUDIO_INVALID_INPUT", f"file is empty: {p}")
        head = file.read(128)
        mime = detect_upload_mime(p, head)
        limit = VIDEO_UPLOAD_CEILING_BYTES if mime.startswith("video/") else UPLOAD_CEILING_BYTES
        if size > limit:
            raise StudioFailure("STUDIO_UPLOAD_TOO_LARGE", f"file exceeds {limit // 1024 // 1024} MB: {p}")
        if size > UPLOAD_CEILING_BYTES and detect_upload_mime(Path("video"), head) != mime:
            raise StudioFailure("STUDIO_UNSUPPORTED_MEDIA", "large video header does not match its type")
        file.seek(0)
        stream = _UploadStream(file, size)
        res = call(
            "POST", f"/projects/{project_id}/uploads", raw_body=stream,
            headers={"Content-Type": mime, "X-Filename": parse.quote((name or p.name)[:200], safe="")},
            timeout=180,
        )
    asset = res["asset"]
    if asset.get("blobSha") != stream.digest.hexdigest():
        raise StudioFailure("STUDIO_CHECKSUM_MISMATCH", "uploaded bytes do not match project receipt; inspect before retrying")
    return asset


def resolve_out_dir(override: str | None = None) -> Path:
    raw = override or os.environ.get(OUT_DIR_ENV) or str(DEFAULT_OUT_DIR)
    out = Path(raw).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    return out


def download_blob(sha: str, out_dir: Path, filename: str | None = None, *,
                  review_mimes: set[str] | None = None) -> dict:
    clean_sha = sha.strip().lower()
    if not SHA_RE.match(clean_sha):
        raise StudioFailure("STUDIO_INVALID_INPUT", f"invalid blob sha256: {sha}")
    tmp: Path | None = None
    try:
        with call("GET", f"/blobs/{clean_sha}", timeout=300, raw_response=True) as resp:
            mime = str(resp.headers.get("Content-Type", "application/octet-stream")).split(";", 1)[0].strip().lower()
            hdr_sha = str(resp.headers.get("X-Content-SHA256", "")).strip().lower()
            if review_mimes is not None and mime not in review_mimes:
                raise StudioFailure("STUDIO_UNSUPPORTED_MEDIA", "文件类型与选定的音视频素材不一致")
            ext = MIME_EXT.get(mime, "bin")
            if filename:
                safe = SAFE_NAME_RE.sub("_", Path(filename).name).strip("._")[:160] or f"studio-{clean_sha[:12]}.{ext}"
                if "." not in safe:
                    safe = f"{safe}.{ext}"
            else:
                safe = f"studio-{clean_sha[:12]}.{ext}"
            target = out_dir / safe
            hasher = hashlib.sha256()
            size = 0
            with tempfile.NamedTemporaryFile(dir=out_dir, suffix=".part", delete=False) as fh:
                tmp = Path(fh.name)
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    hasher.update(chunk)
                    size += len(chunk)
                    fh.write(chunk)
            digest = hasher.hexdigest()
            if digest != clean_sha or (hdr_sha and hdr_sha != digest):
                raise StudioFailure("STUDIO_CHECKSUM_MISMATCH", f"blob checksum mismatch for {clean_sha}")
            if review_mimes is not None:
                # The staging path ends in .part: never accept a MIME inferred from a filename.
                with tmp.open("rb") as fh:
                    head = fh.read(128)
                sniffed = {b"OggS": "audio/ogg", b"fLaC": "audio/flac"}.get(head[:4])
                if (sniffed or detect_upload_mime(tmp, head)) != mime:
                    raise StudioFailure("STUDIO_UNSUPPORTED_MEDIA", "素材文件头与声明类型不符")
            os.replace(tmp, target)
            tmp = None
            return {"path": str(target.resolve()), "sha": clean_sha, "mime": mime, "bytes": size}
    finally:
        if tmp and tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def ensure_project(project_id: str | None, title: str, aspect: str = "16:9") -> tuple[str, bool]:
    if project_id:
        return project_id, False
    safe_aspect = aspect if aspect in ("16:9", "9:16", "1:1") else "16:9"
    res = call(
        "POST",
        "/projects",
        {"title": title[:80], "aspect": safe_aspect},
    )
    return str(res["project"]["id"]), True


def find_node(view: dict, node_id: str) -> dict | None:
    wf = view.get("workflow") if isinstance(view, dict) else None
    nodes = wf.get("nodes", []) if isinstance(wf, dict) else []
    for n in nodes:
        if isinstance(n, dict) and n.get("id") == node_id:
            return n
    return None


def find_asset(view: dict, asset_id: str) -> dict | None:
    assets = view.get("assets", []) if isinstance(view, dict) else []
    for a in assets:
        if isinstance(a, dict) and a.get("id") == asset_id:
            return a
    return None


def is_project_inflight(view: dict) -> bool:
    proj = view.get("project") if isinstance(view, dict) else None
    if isinstance(proj, dict) and proj.get("status") in INFLIGHT_PROJECT_STATES:
        return True
    for t in view.get("takes") or []:
        if isinstance(t, dict) and t.get("status") in INFLIGHT_STATES:
            return True
    wf = view.get("workflow")
    if isinstance(wf, dict):
        for n in wf.get("nodes") or []:
            if isinstance(n, dict) and n.get("status") in INFLIGHT_STATES:
                return True
    for a in view.get("assets") or []:
        if isinstance(a, dict):
            meta = a.get("meta") if isinstance(a.get("meta"), dict) else {}
            if meta.get("status") in INFLIGHT_STATES:
                return True
            flow = meta.get("flow") if isinstance(meta.get("flow"), dict) else {}
            if flow.get("status") in INFLIGHT_STATES:
                return True
    return False


def workflow_targets(run: dict) -> list[str]:
    # [] is authoritative for a clean dirty run; never fall back to the entire canvas.
    ids = run.get("orderedNodeIds")
    if not isinstance(ids, list) or not all(isinstance(nid, str) and nid for nid in ids):
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "missing run target list; inspect the project",
                            runId=run.get("runId"))
    return ids


def check_node_result(node: dict, run: dict | None, *, fresh_node: bool = False) -> None:
    out = node.get("outputData") or {}
    receipt = out.get("deliveryReceipt")
    active = node.get("activeTakeId")
    run_id = run.get("runId") if run else None
    mismatch = StudioFailure(
        "STUDIO_RESULT_UNCONFIRMED",
        "cannot confirm this node's output; inspect the project and selected take before retrying",
        nodeId=node.get("id"), runId=run_id,
    )
    if node.get("stale") or (out.get("takeId") and active != out["takeId"]):
        raise mismatch
    if receipt is not None:
        if (not isinstance(receipt, dict) or receipt.get("takeId") != active
                or receipt.get("blobSha") != out.get("blobSha")):
            raise mismatch
    if run is None:
        return  # standalone wait: current selection, not proof of a particular run
    if not run_id:
        raise mismatch
    if receipt is None:
        # Old masters do not advertise receipts. Only shortcuts creating a new
        # UUID in this process have no prior output. Never trust a bounded event
        # list, an adopted take, or mere blob existence for a pre-existing node.
        if fresh_node and "deliveryReceiptVersion" not in run:
            return
        raise mismatch
    # Duplicate submissions can legitimately reuse a task from another run.
    # queuedNodeIds and taskIds are appended in lockstep; later waves use runId.
    task = dict(zip(run.get("queuedNodeIds", []), run.get("taskIds", []))).get(node["id"])
    matches = receipt.get("taskId") == task if task else receipt.get("runId") == run_id
    if not matches:
        raise mismatch


def export_take(view: dict, receipt: dict) -> dict | None:
    """Select the acknowledged final, never the first successful project take."""
    reused_id = receipt.get("takeId") if receipt.get("reused") else None
    export_id = receipt.get("exportId") if receipt.get("queued") else None
    if not reused_id and not export_id:
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "no export receipt; inspect the project before retrying")
    if export_id and any(e.get("type") == "compose.failed" and (e.get("payload") or {}).get("exportId") == export_id
                         for e in view.get("events") or []):
        raise StudioFailure("STUDIO_EXPORT_FAILED", "export failed", exportId=export_id)
    for t in view.get("takes") or []:
        if t.get("ownerKind") != "final":
            continue
        if reused_id:
            if t.get("id") != reused_id:
                continue
        elif (t.get("final") or {}).get("exportId") != export_id:
            continue
        if t.get("status") == "failed":
            raise StudioFailure("STUDIO_EXPORT_FAILED", "export failed", takeId=t.get("id"))
        if t.get("status") == "succeeded":
            return t
        # A superseded attempt can be canceled while its replacement is pending.
        break
    if reused_id:
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "acknowledged film unavailable", takeId=reused_id)
    if (view.get("project") or {}).get("status") == "canceled":
        raise StudioFailure("STUDIO_EXPORT_FAILED", "project canceled", exportId=export_id)
    return None


def wait_project(
    project_id: str,
    *,
    node_id: str | None = None,
    node_ids: list[str] | None = None,
    run: dict | None = None,
    fresh_node: bool = False,
    asset_id: str | None = None,
    export_result: dict | None = None,
    timeout_sec: int = 300,
) -> dict:
    deadline = time.monotonic() + max(0, timeout_sec)
    targets = [node_id] if node_id else node_ids
    run_id = run.get("runId") if run else None
    failures = 0
    while True:
        remaining = deadline - time.monotonic()
        poll = 0 if targets == [] or remaining <= 0 else min(25, max(1, int(remaining)))
        try:
            view = call("GET", f"/projects/{project_id}?wait={poll}", timeout=poll + 30)
            failures = 0
        except (StudioFailure, TimeoutError, IncompleteRead, ConnectionError) as exc:
            # Only the read may be retried, never the generating POST or a wrong receipt.
            if isinstance(exc, StudioFailure) and not exc.payload["retryable"]:
                raise
            failures += 1
            if failures > 3 or time.monotonic() >= deadline:
                raise StudioFailure("STUDIO_WAIT_INTERRUPTED", "等待中断，进度已保留，请接续原任务，不要重新生成。",
                                    True, projectId=project_id, nodeId=node_id, runId=run_id, assetId=asset_id) from None
            time.sleep(min(0.5 * 2 ** (failures - 1), max(0, deadline - time.monotonic())))
            continue
        if targets is not None:
            by_id = {n["id"]: n for n in (view.get("workflow") or {}).get("nodes", [])
                     if isinstance(n, dict) and n.get("id")}
            missing = [nid for nid in targets if nid not in by_id]
            if missing:
                raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "missing workflow target; inspect the project",
                                    projectId=project_id, runId=run_id, missingNodes=missing)
            nodes = [by_id[nid] for nid in targets]
            failed = [{"id": n["id"], "kind": n.get("kind"), "status": n["status"], "error": n.get("lastError")}
                      for n in nodes if n.get("status") in ("failed", "canceled")]
            if failed:
                raise StudioFailure(
                    "STUDIO_NODE_FAILED" if node_id else "STUDIO_WORKFLOW_RUN_FAILED",
                    str(failed[0].get("error") or "workflow node failed or canceled"),
                    projectId=project_id, runId=run_id, nodeId=node_id, failedNodes=failed,
                )
            if all(n.get("status") == "succeeded" for n in nodes):
                for n in nodes:
                    check_node_result(n, run, fresh_node=fresh_node)
                return view
        elif asset_id:
            asset = find_asset(view, asset_id)
            if asset:
                meta = asset.get("meta") if isinstance(asset.get("meta"), dict) else {}
                st = str(meta.get("status") or "")
                if asset.get("blobSha") or st in ("succeeded", "failed", "canceled", "ready") or meta.get("cues"):
                    return view
        elif export_result is not None:
            if export_take(view, export_result):
                return view
        else:
            if not is_project_inflight(view):
                return view
        if time.monotonic() >= deadline:
            raise StudioFailure(
                "STUDIO_WAIT_TIMEOUT", "wait expired; inspect progress instead of resubmitting",
                projectId=project_id, nodeId=node_id, assetId=asset_id, runId=run_id,
            )
        if (targets or export_result) and not is_project_inflight(view):
            # An idle node or a queued export with no take cannot activate the server long poll.
            time.sleep(min(1, max(0, deadline - time.monotonic())))


def collect_download_shas(
    view: dict,
    *,
    node_id: str | None = None,
    node_ids: list[str] | None = None,
    asset_id: str | None = None,
) -> list[str]:
    shas: list[str] = []
    if node_id:
        node_ids = [node_id]
    if node_ids is not None:
        wf = view.get("workflow") if isinstance(view, dict) else None
        nodes_by_id = {
            n.get("id"): n
            for n in ((wf.get("nodes") or []) if isinstance(wf, dict) else [])
            if isinstance(n, dict) and n.get("id")
        }
        takes_by_id = {
            t.get("id"): t
            for t in (view.get("takes") or [])
            if isinstance(t, dict) and t.get("id")
        }
        for nid in node_ids:
            node = nodes_by_id.get(nid)
            if not node or node.get("status") != "succeeded":
                continue
            out = node.get("outputData") if isinstance(node.get("outputData"), dict) else {}
            sha = out.get("blobSha")
            if not (isinstance(sha, str) and SHA_RE.match(sha)) and node.get("activeTakeId"):
                t = takes_by_id.get(node.get("activeTakeId"))
                sha = t.get("blobSha") if isinstance(t, dict) and t.get("status") == "succeeded" else None
            if node.get("kind") in ("gen_video", "gen_image") and not (isinstance(sha, str) and SHA_RE.match(sha)):
                raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "missing media result", nodeId=nid)
            if isinstance(sha, str) and SHA_RE.match(sha) and sha not in shas:
                shas.append(sha)
    elif asset_id:
        asset = find_asset(view, asset_id)
        if asset and isinstance(asset.get("blobSha"), str) and SHA_RE.match(asset["blobSha"]):
            shas.append(asset["blobSha"])
    else:
        wf = view.get("workflow") if isinstance(view, dict) else None
        for n in (wf.get("nodes") or []) if isinstance(wf, dict) else []:
            if not isinstance(n, dict) or n.get("status") != "succeeded" or n.get("stale"):
                continue
            check_node_result(n, None)
            out = n.get("outputData") or {}
            sha = out.get("blobSha")
            if isinstance(sha, str) and SHA_RE.match(sha) and sha not in shas:
                shas.append(sha)
    return shas


def final_receipt(downloads: list, results: list) -> str | None:
    """One checksum-verified download of the current, QA-passed cut, never a shot."""
    downloaded = {d["sha"] for d in downloads if d.get("mime") == "video/mp4"
                  and Path(d["path"]).name == f'studio-{d["sha"][:12]}.mp4'}
    cuts = {r["blobSha"] for r in results if r.get("blobSha") in downloaded
            and (r.get("qa") or {}).get("passed") is True}
    return next(iter(cuts)) if len(cuts) == 1 else None


def workflow_final_receipt(view: dict, downloads: list, targets: list | None) -> str | None:
    return final_receipt(downloads, [
        n.get("outputData") or {} for n in (view.get("workflow") or {}).get("nodes") or []
        if n.get("kind") == "compose_cut" and n.get("status") == "succeeded" and not n.get("stale")
        and (targets is None or n.get("id") in targets)
    ])


def emit(data: dict, summary: str, as_json: bool, *, final_sha: str | None = None) -> None:
    if final_sha:
        # Keep the receipt ahead of potentially large workflow details.
        data = {"studioFinalSha256": final_sha, **data}
        summary = f"studioFinalSha256={final_sha}\n" + summary
    if as_json:
        print(json.dumps(data, ensure_ascii=False))
    else:
        print(summary)


def _prepare_shortcut(project_id, auto_title, aspect, node_kind, node_label, node_config, input_files):
    pid, created = ensure_project(project_id, auto_title, aspect=aspect)
    node_id = str(uuid.uuid4())
    upsert_nodes: list[dict] = []
    upsert_edges: list[dict] = []
    run_node_ids: list[str] = []

    y_cursor = 120
    for port, source in input_files or []:
        # A cast source is already an owned, project-scoped upload. Never upload it again.
        asset = source if isinstance(source, dict) else upload_file(pid, source)
        asset_name = asset.get("name") or (Path(source).name if isinstance(source, str) else "角色参考图")
        src_id = str(uuid.uuid4())
        mime = str((asset.get("meta") or {}).get("mime") or "")
        media_kind = "audio" if mime.startswith("audio/") else ("video" if mime.startswith("video/") else "image")
        upsert_nodes.append(
            {
                "id": src_id,
                "kind": "source_asset",
                "label": str(asset_name)[:60],
                "position": {"x": 80, "y": y_cursor},
                "config": {
                    "assetId": asset["id"],
                    "blobSha": asset.get("blobSha") or "",
                    "mediaKind": media_kind,
                    "name": asset_name,
                },
            }
        )
        upsert_edges.append(
            {
                "sourceNodeId": src_id,
                "sourcePort": media_kind,
                "targetNodeId": node_id,
                "targetPort": port,
            }
        )
        run_node_ids.append(src_id)
        y_cursor += 160

    upsert_nodes.append(
        {
            "id": node_id,
            "kind": node_kind,
            "label": node_label[:60],
            "position": {"x": 420 if input_files else 160, "y": 140},
            "config": node_config,
        }
    )
    run_node_ids.append(node_id)

    call("PATCH", f"/projects/{pid}/workflow", {"upsertNodes": upsert_nodes, "upsertEdges": upsert_edges})
    return pid, created, node_id, {
        "mode": "downstream" if input_files else "single",
        "nodeId": run_node_ids[0], "nodeIds": run_node_ids, "operationId": str(uuid.uuid4()),
    }


def _source_key(source: str | dict) -> str:
    if isinstance(source, dict):
        return f"{source['id']}:{source.get('blobSha')}"
    path = Path(source).expanduser()
    if not path.is_file():
        raise StudioFailure("STUDIO_INVALID_INPUT", f"file not found: {path}")
    digest = hashlib.sha256()
    with path.open("rb") as f:
        if os.fstat(f.fileno()).st_size > VIDEO_UPLOAD_CEILING_BYTES:
            raise StudioFailure("STUDIO_UPLOAD_TOO_LARGE", "素材超过单文件上限")
        for data in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(data)
    return digest.hexdigest()


@contextmanager
def _continuation(project_id, identity, resume_only):
    # One work directory and master, not a global result cache. Persist only
    # opaque IDs, never the prompt, input paths, assets or credentials.
    base, _ = auth()
    key = hashlib.sha256(json.dumps([base, str(Path.cwd()), project_id, identity],
                                    sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    root = Path.home() / ".openclaude" / "studio-pending"
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if root.is_symlink():
        raise StudioFailure("STUDIO_INVALID_INPUT", "待接续目录不可为软链接")
    path = root / (key + ".json")
    lease = _motion_lock(path.with_suffix(".lock"))
    if not lease:
        raise StudioFailure("STUDIO_WAIT_ACTIVE", "同一请求仍在等待，未重复提交。")
    with lease:
        saved = None
        if os.path.lexists(path):
            try:
                with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
                    if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                        raise ValueError()
                    saved = json.loads(f.read(8192))
                pid = saved["projectId"]
                if identity[0] == "creative":
                    if not isinstance(saved["assetId"], str) or not saved["assetId"]:
                        raise ValueError()
                else:
                    req = saved["request"]
                    if (not isinstance(req, dict) or not isinstance(req["nodeIds"], list)
                            or not req["nodeIds"] or req["nodeIds"][-1] != saved["nodeId"]
                            or str(uuid.UUID(str(req["operationId"]))) != req["operationId"]):
                        raise ValueError()
                if (not isinstance(pid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", pid)
                        or (project_id and pid != project_id) or saved["key"] != key):
                    raise ValueError()
            except (ValueError, KeyError, OSError, TypeError):
                raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "待接续记录不完整，未重新提交，请核对项目。") from None
        if resume_only and saved is None:
            raise StudioFailure("STUDIO_RECEIPT_MISSING", "未找到匹配的待接续记录；请检查项目、目录和输入，未提交新任务。")
        try:
            yield path, key, saved
        except StudioFailure as exc:
            if exc.code in ("STUDIO_NODE_FAILED", "STUDIO_CREATIVE_FAILED"):
                path.unlink(missing_ok=True)
            elif path.exists():
                exc.payload["continuation"] = ("按原素材 ID 使用 wait --asset 接续，不重交。"
                                              if identity[0] == "creative" and identity[1].get("kind") != "dialogue"
                                              else "保留原项目、目录和输入，在相同命令后加 --resume-only 接续，不重交。")
            raise
        else:
            path.unlink(missing_ok=True)


def _run_node_shortcut(
    *,
    project_id: str | None,
    auto_title: str,
    aspect: str,
    node_kind: str,
    node_label: str,
    node_config: dict,
    input_files: list[tuple[str, str | dict]] | None = None,
    wait: bool = False,
    download: bool = False,
    timeout_sec: int = 300,
    out_dir: str | None = None,
    resume_only: bool = False,
) -> dict:
    pending = nullcontext((None, None, None))
    wait = wait or resume_only
    if wait or download:
        refs = [(port, _source_key(src)) for port, src in input_files or []]
        pending = _continuation(project_id, [node_kind, aspect, node_config, refs], resume_only)
    with pending as (path, key, saved):
        resumed = saved is not None
        if resumed:
            pid, created = saved["projectId"], False
            node_id, body = saved["nodeId"], saved["request"]
            # A missing/late ACK is never a license to send another generation.
            run_res = call("POST", f"/projects/{pid}/workflow/receipt", body)
            if node_id not in workflow_targets(run_res):
                raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "原回执未包含此目标，未重交。")
        else:
            pid, created, node_id, body = _prepare_shortcut(
                project_id, auto_title, aspect, node_kind, node_label, node_config, input_files)
            if path:
                _save_pending(path, {"key": key, "projectId": pid, "nodeId": node_id, "request": body})
            try:
                run_res = call("POST", f"/projects/{pid}/workflow/run", body)
            except StudioFailure as exc:
                if path and getattr(exc, "http_status", None) in (400, 403, 404, 409, 422):
                    path.unlink(missing_ok=True)  # rejected before admission
                raise

        result: dict = {
            "projectId": pid,
            "projectCreated": created,
            "nodeId": node_id,
            "kind": node_kind,
            "run": run_res,
            **({"resumed": True} if resumed else {}),
        }
        if wait or download:
            view = wait_project(pid, node_id=node_id, run=run_res, fresh_node=not resumed, timeout_sec=timeout_sec)
            node = find_node(view, node_id) or {}
            result["status"] = node.get("status")
            result["activeTakeId"] = node.get("activeTakeId")
            result["output"] = node.get("outputData")
            if node.get("lastError"):
                result["error"] = node.get("lastError")
            if download:
                shas = collect_download_shas(view, node_id=node_id)
                target_dir = resolve_out_dir(out_dir)
                result["downloads"] = [download_blob(s, target_dir) for s in shas]
        return result


def _format_shortcut_summary(res: dict) -> str:
    lines = [
        f"projectId={res['projectId']} nodeId={res.get('nodeId', '')} status={res.get('status', 'queued')}"
    ]
    if res.get("activeTakeId"):
        lines.append(f"takeId={res['activeTakeId']}")
    out = res.get("output") if isinstance(res.get("output"), dict) else {}
    if out.get("blobSha"):
        lines.append(f"blobSha={out['blobSha']}")
    for d in res.get("downloads") or []:
        lines.append(d["path"])
    return "\n".join(lines)


def _run_creative_shortcut(
    *,
    project_id: str | None,
    auto_title: str,
    job: dict,
    shared_audio: bool = False,
    wait: bool = False,
    download: bool = False,
    timeout_sec: int = 300,
    out_dir: str | None = None,
    resume_only: bool = False,
) -> dict:
    wait = wait or resume_only
    pending = _continuation(project_id, ["creative", job, shared_audio], resume_only) if wait or download else nullcontext((None, None, None))
    with pending as (path, key, saved):
        if saved:
            pid, asset_id, created = saved["projectId"], saved["assetId"], False
        else:
            pid, created = ensure_project(project_id, auto_title)
            body: dict = {"job": job, "confirmed": True}
            if shared_audio:
                body["sharedAudio"] = True
            submitted = call("POST", f"/projects/{pid}/creative", body)
            asset_id = str(submitted.get("assetId") or "")
            if not asset_id:
                raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "未收到素材编号，请核对项目。")
            if path:
                _save_pending(path, {"key": key, "projectId": pid, "assetId": asset_id})
        result: dict = {
            "projectId": pid,
            "projectCreated": created,
            "assetId": asset_id,
            "kind": job.get("kind"),
            **({"resumed": True} if saved else {}),
        }
        if wait or download:
            view = wait_project(pid, asset_id=asset_id, timeout_sec=timeout_sec)
            asset = find_asset(view, asset_id) or {}
            meta = asset.get("meta") if isinstance(asset.get("meta"), dict) else {}
            result["status"] = meta.get("status") or ("succeeded" if asset.get("blobSha") or meta.get("cues") else "running")
            result["blobSha"] = asset.get("blobSha")
            if meta.get("cues"):
                result["cues"] = meta["cues"]
                if isinstance(meta.get("captionProof"), dict):
                    result["captionProof"] = meta["captionProof"]
            if meta.get("error"):
                result["error"] = meta["error"]
            if result["status"] == "failed":
                raise StudioFailure(
                    "STUDIO_CREATIVE_FAILED",
                    str(meta.get("error") or "creative job failed"),
                    projectId=pid,
                    assetId=asset_id,
                )
            if download and asset.get("blobSha"):
                target_dir = resolve_out_dir(out_dir)
                result["downloads"] = [download_blob(str(asset["blobSha"]), target_dir)]
        return result


def cmd_status(ns: argparse.Namespace) -> None:
    data = call("GET", "/status")
    if not data.get("enabled"):
        emit(data, f"媒体工坊未开通 ({data.get('reason', 'STUDIO_NOT_ENABLED')})", ns.json)
        return
    kinds = ((data.get("providers") or {}).get("kinds")) or []
    ready = [k.get("kind") for k in kinds if k.get("state") == "ready"]
    sound = (data.get("creative") or {}).get("sound")
    if sound:
        ready.append("OpenAI Sound（音效、环境音、器乐" + ("、旁白" if sound.get("voice") else "") + "）")
    tpls = data.get("templates") or {}
    tpl_cnt = len(tpls.get("builtins") or []) + len(tpls.get("mine") or [])
    summary = (
        f"媒体工坊已就绪 · 可用通道: {', '.join(ready) or '无'} · "
        f"模板: {tpl_cnt} · 节点类型: {len(data.get('nodeKinds') or [])}"
    )
    emit(data, summary, ns.json)


def cmd_projects(ns: argparse.Namespace) -> None:
    qs: dict[str, str] = {}
    if ns.limit is not None:
        qs["limit"] = str(ns.limit)
    if ns.before:
        qs["before"] = ns.before
    suffix = f"?{parse.urlencode(qs)}" if qs else ""
    data = call("GET", f"/projects{suffix}")
    rows = data.get("projects") or []
    lines = [f"共 {len(rows)} 个工坊项目:"]
    for p in rows:
        lines.append(f"- {p['id']} [{p.get('status')}] {p.get('title') or '(未命名)'} ({p.get('aspect')})")
    emit(data, "\n".join(lines), ns.json)


def cmd_create(ns: argparse.Namespace) -> None:
    body: dict = {}
    if ns.title is not None:
        body["title"] = ns.title
    if ns.brief is not None:
        body["brief"] = ns.brief
    if ns.aspect is not None:
        body["aspect"] = ns.aspect
    if ns.target_sec is not None:
        body["targetSec"] = ns.target_sec
    if ns.budget is not None:
        body["budgetCredits"] = ns.budget
    if ns.autonomy is not None:
        body["autonomy"] = ns.autonomy
    data = call("POST", "/projects", body)
    pid = data["project"]["id"]
    if ns.template:
        wf = call("POST", f"/projects/{pid}/workflow/apply-template", {"templateId": ns.template, "replace": True})
        data["workflow"] = wf
    summary = f"已创建项目 {pid} · {data['project'].get('title') or '(未命名)'}"
    if ns.template:
        summary += f" · 已套用模板 {ns.template}"
    emit(data, summary, ns.json)


def cmd_inspect(ns: argparse.Namespace) -> None:
    suffix = f"?wait={max(0, min(25, ns.wait))}" if ns.wait else ""
    data = call("GET", f"/projects/{ns.project_id}{suffix}", timeout=(ns.wait or 0) + 30)
    proj = data.get("project") or {}
    nodes = ((data.get("workflow") or {}).get("nodes")) or []
    takes = data.get("takes") or []
    summary = (
        f"项目 {proj.get('id')} [{proj.get('status')}] {proj.get('title') or '(未命名)'} · "
        f"节点 {len(nodes)} · 版本 {len(takes)} · 积分已用 {proj.get('spentCredits', '0')}/{proj.get('budgetCredits', '0')}"
    )
    emit(data, summary, ns.json)


def cmd_update(ns: argparse.Namespace) -> None:
    body: dict = {}
    if ns.expected_rev is not None:
        body["expectedRev"] = ns.expected_rev
    if ns.title is not None:
        body["title"] = ns.title
    if ns.brief is not None:
        body["brief"] = ns.brief
    if ns.aspect is not None:
        body["aspect"] = ns.aspect
    if ns.target_sec is not None:
        body["targetSec"] = ns.target_sec
    if ns.budget is not None:
        body["budgetCredits"] = ns.budget
    if ns.autonomy is not None:
        body["autonomy"] = ns.autonomy
    if ns.director_model is not None:
        body["directorModel"] = ns.director_model
    if ns.cast_file:
        if ns.expected_rev is None:
            raise StudioFailure("STUDIO_INVALID_INPUT", "--cast-file requires --expected-rev from inspect")
        try:
            body["cast"] = json.loads(Path(ns.cast_file).expanduser().read_text(encoding="utf-8"))
        except OSError as exc:
            raise StudioFailure("STUDIO_INVALID_INPUT", f"cannot read --cast-file: {exc}") from exc
        if not isinstance(body["cast"], list):
            raise StudioFailure("STUDIO_INVALID_INPUT", "--cast-file must contain a JSON array")
    data = call("PATCH", f"/projects/{ns.project_id}", body)
    p = data.get("project") or {}
    if ns.cast_file and not isinstance((p.get("settings") or {}).get("cast"), list):
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "cast not saved; inspect the project before retrying")
    emit(data, f"已更新项目 {p.get('id')} rev={p.get('rev')}", ns.json)


def cmd_delete(ns: argparse.Namespace) -> None:
    data = call("DELETE", f"/projects/{ns.project_id}")
    emit(data, f"已删除项目 {ns.project_id}", ns.json)


def cmd_lifecycle(ns: argparse.Namespace) -> None:
    data = call("POST", f"/projects/{ns.project_id}/{ns.action}", {})
    proj = data.get("project") or {}
    emit(data, f"项目 {ns.project_id} 执行 {ns.action} → status={proj.get('status')}", ns.json)


def cmd_templates(ns: argparse.Namespace) -> None:
    if ns.tpl_action == "list":
        data = call("GET", "/templates")
        builtins = data.get("builtins") or []
        mine = data.get("mine") or []
        lines = [f"内置模板 {len(builtins)} 个，自定义模板 {len(mine)} 个:"]
        for t in builtins + mine:
            lines.append(f"- {t['id']} · {t.get('name')} ({t.get('category', '')})")
        emit(data, "\n".join(lines), ns.json)
        return
    if ns.tpl_action == "save":
        body: dict = {"name": ns.name}
        if ns.description:
            body["description"] = ns.description
        if ns.category:
            body["category"] = ns.category
        if ns.project:
            body["projectId"] = ns.project
        if ns.graph_json:
            body["graph"] = json.loads(ns.graph_json)
        data = call("POST", "/templates", body)
        t = data.get("template") or {}
        emit(data, f"已保存模板 {t.get('id')} · {t.get('name')}", ns.json)
        return
    if ns.tpl_action == "delete":
        data = call("DELETE", f"/templates/{ns.template_id}")
        emit(data, f"已删除模板 {ns.template_id}", ns.json)


def _studio_uuid(value: str, flag: str) -> str:
    try:
        parsed = str(uuid.UUID(value))
        if value.lower() == parsed:
            return parsed
    except (AttributeError, TypeError, ValueError):
        pass
    raise StudioFailure("STUDIO_INVALID_INPUT", f"{flag} requires a UUID")


def cmd_workflow(ns: argparse.Namespace) -> None:
    if ns.wf_action == "get":
        data = call("GET", f"/projects/{ns.project_id}/workflow")
        nodes = data.get("nodes") or []
        edges = data.get("edges") or []
        lines = [f"项目 {ns.project_id} 工作流: {len(nodes)} 节点, {len(edges)} 连线"]
        for n in nodes:
            lines.append(f"- {n['id']} ({n['kind']}) [{n.get('status')}] {n.get('label', '')}")
        emit(data, "\n".join(lines), ns.json)
        return
    if ns.wf_action == "patch":
        if ns.patch_file:
            patch = json.loads(Path(ns.patch_file).expanduser().read_text(encoding="utf-8"))
        elif ns.patch_json:
            patch = json.loads(ns.patch_json)
        else:
            raise StudioFailure("STUDIO_INVALID_INPUT", "provide --patch-json or --patch-file")
        data = call("PATCH", f"/projects/{ns.project_id}/workflow", patch)
        emit(data, f"已更新项目 {ns.project_id} 工作流: {len(data.get('nodes') or [])} 节点", ns.json)
        return
    if ns.wf_action == "apply-template":
        data = call(
            "POST",
            f"/projects/{ns.project_id}/workflow/apply-template",
            {"templateId": ns.template_id, "replace": not ns.append},
        )
        emit(data, f"已对项目 {ns.project_id} 套用模板 {ns.template_id}", ns.json)
        return
    if ns.wf_action == "select-take":
        data = call(
            "POST",
            f"/projects/{ns.project_id}/workflow/nodes/{ns.node_id}/select-take",
            {"takeId": ns.take_id},
        )
        emit(data, f"节点 {ns.node_id} 已采纳版本 {ns.take_id}", ns.json)
        return
    if ns.wf_action == "run":
        body: dict = {"mode": ns.mode}
        if ns.node:
            body["nodeId"] = ns.node
        if ns.nodes:
            body["nodeIds"] = [x.strip() for x in ns.nodes.split(",") if x.strip()]
        if ns.receipt_only and not ns.operation_id:
            raise StudioFailure("STUDIO_INVALID_INPUT", "--receipt-only requires the original --operation-id")
        if ns.expected_revision is not None:
            if ns.mode != "single" or not ns.node or ns.nodes:
                raise StudioFailure("STUDIO_INVALID_INPUT", "--expected-revision requires --mode single --node <compose-id>")
            body["expectedRevisionId"] = _studio_uuid(ns.expected_revision, "--expected-revision")
        if ns.operation_id is not None:
            body["operationId"] = _studio_uuid(ns.operation_id, "--operation-id")
        if ns.restrict_to_node_ids:
            if ns.mode != "dirty" or not (str(body.get("nodeId", "")).strip() or body.get("nodeIds")):
                raise StudioFailure("STUDIO_INVALID_INPUT", "--restrict-to-node-ids requires dirty mode and explicit --node or --nodes")
            body["restrictToNodeIds"] = True
        # Older servers must fail closed rather than treating lookup as a fresh run.
        endpoint = "receipt" if ns.receipt_only else "run"
        run_res = call("POST", f"/projects/{ns.project_id}/workflow/{endpoint}", body)
        out: dict = {"projectId": ns.project_id, "run": run_res}
        if ns.wait or ns.download:
            target_ids = workflow_targets(run_res)
            view = wait_project(ns.project_id, node_ids=target_ids, run=run_res, timeout_sec=ns.timeout)
            out["workflow"] = view.get("workflow")
            if ns.download:
                shas = collect_download_shas(view, node_ids=target_ids)
                target_dir = resolve_out_dir(ns.out_dir)
                out["downloads"] = [download_blob(s, target_dir) for s in shas]
        lines = [f"runId={run_res.get('runId')} queued={len(run_res.get('queuedNodeIds') or [])}"]
        for d in out.get("downloads") or []:
            lines.append(d["path"])
        receipt = workflow_final_receipt(view, out["downloads"], target_ids) if ns.download else None
        emit(out, "\n".join(lines), ns.json, final_sha=receipt)


def _cast_rows(ns: argparse.Namespace) -> tuple[dict, list[dict]]:
    if not ns.project:
        raise StudioFailure("STUDIO_INVALID_INPUT", "--cast requires --project")
    view = call("GET", f"/projects/{ns.project}")
    project = view.get("project") or {}
    if project.get("id") != ns.project:
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "请核实角色所属项目")
    cast = (project.get("settings") or {}).get("cast") or []
    rows = []
    for ref in ns.cast:
        key, sep, stage = ref.partition(":")
        role = next((r for r in cast if r["id"] == key), None)
        if not role:
            raise StudioFailure("STUDIO_INVALID_INPUT", f"未知角色 {key}，请核对 project.settings.cast")
        stages = role.get("stages", [])
        if not sep and len(stages) > 1:
            raise StudioFailure("STUDIO_INVALID_INPUT", f"{key} 有多个阶段，请指定 --cast {key}:阶段ID")
        variant = next((s for s in stages if s["id"] == stage), None) if sep else next(iter(stages), None)
        if sep and not variant:
            raise StudioFailure("STUDIO_INVALID_INPUT", f"未知角色阶段 {ref}")
        full = f"{key}:{variant['id']}" if variant else key
        if any(r["ref"] == full for r in rows):
            raise StudioFailure("STUDIO_INVALID_INPUT", f"重复的角色 {full}")
        rows.append({**role, **(variant or {}), "ref": full})
    return view, rows


def _cast_visual(ns: argparse.Namespace, cfg: dict, inputs: list, port: str) -> None:
    if not ns.cast:
        return
    view, roles = _cast_rows(ns)
    notes = []
    for role in roles:
        fields = [role["name"], f'{role["age"]}岁' if "age" in role else None,
                  role.get("identity"), role.get("hair"), role.get("costume")]
        notes.append("，".join(f for f in fields if f))
        if not role.get("assetId"):
            continue
        if port == "image_ref" and (ns.image or ns.end_frame):
            raise StudioFailure("STUDIO_INVALID_INPUT", "定妆图不能混接首尾帧；请先用 image --cast 合成年代对应的首帧")
        asset = _review_row(view.get("assets"), role["assetId"], ns.project)
        if (asset.get("kind") != "upload" or not SHA_RE.fullmatch(asset.get("blobSha") or "")
                or (asset.get("meta") or {}).get("mime") not in ("image/png", "image/webp", "image/jpeg")):
            raise StudioFailure("STUDIO_INVALID_INPUT", f'{role["name"]} 的定妆图不可用，请重新绑定本项目图片')
        inputs.append((port, asset))
    cfg["castRefs"] = [r["ref"] for r in roles]
    cfg["castSummary"] = "；".join(notes)
    cfg["prompt"] += "\n本镜人物设定（保持身份特征，年龄和造型以本镜为准）：" + cfg["castSummary"]


def cmd_image(ns: argparse.Namespace) -> None:
    refs = [("image", p) for p in (ns.ref or [])]
    cfg: dict = {"prompt": ns.prompt, "aspect": ns.aspect}
    _cast_visual(ns, cfg, refs, "image")
    cfg["mode"] = "i2i" if refs else "t2i"
    if ns.model:
        cfg["model"] = ns.model
    if ns.provider:
        cfg["provider"] = ns.provider
    res = _run_node_shortcut(
        project_id=ns.project,
        auto_title=f"生图 · {ns.prompt[:32]}",
        aspect=ns.aspect,
        node_kind="gen_image",
        node_label=ns.prompt[:36] or "图像生成",
        node_config=cfg,
        input_files=refs,
        wait=ns.wait,
        resume_only=ns.resume_only,
        download=ns.download,
        timeout_sec=ns.timeout,
        out_dir=ns.out_dir,
    )
    emit(res, _format_shortcut_summary(res), ns.json)


def check_explicit_duration(ns: argparse.Namespace, op: str) -> None:
    # Reject invalid user input before creating a project, uploading or patching.
    # The master's selected provider remains the authority on unpinned requests.
    if ns.duration is None:
        return
    if ns.duration <= 0:
        raise StudioFailure("STUDIO_INVALID_INPUT", "--duration must be positive")
    if not ns.model:
        return
    kinds = (call("GET", "/status").get("providers") or {}).get("kinds") or []
    providers = [p for k in kinds if k.get("kind") == "video" for p in k.get("providers", [])
                 if not ns.provider or p.get("id") == ns.provider]
    for state in ("ready", "offline"):
        for p in providers:
            if p.get("state") != state:
                continue
            for model in p.get("models", []):
                if model.get("id") != ns.model or op not in model.get("ops", []):
                    continue
                pricing = model.get("pricing") or {}
                lo = pricing.get("minSec") or 1
                hi = pricing.get("maxSec")
                if ns.end_frame and model.get("maxEndFrameSec"):
                    cap = model["maxEndFrameSec"]
                    hi = min(hi, cap) if hi else cap
                step = model.get("durationStep") or 1
                if ns.duration < lo or (hi and ns.duration > hi) or (ns.duration - lo) % step:
                    raise StudioFailure("STUDIO_INVALID_INPUT", f"--duration {ns.duration} is unavailable for {ns.model}",
                                        minSec=lo, maxSec=hi, durationStep=step)
                return
    raise StudioFailure("STUDIO_INVALID_INPUT", f"{ns.model} is unavailable for {op}")


def cmd_video(ns: argparse.Namespace) -> None:
    inputs: list[tuple[str, str | dict]] = []
    if ns.image:
        inputs.append(("image", ns.image))
    if ns.end_frame:
        inputs.append(("image_end", ns.end_frame))
    for p in ns.ref or []:
        inputs.append(("image_ref", p))
    cfg: dict = {"prompt": ns.prompt, "aspect": ns.aspect, "durationSec": ns.duration}
    _cast_visual(ns, cfg, inputs, "image_ref")
    mode = "i2v" if inputs else "t2v"
    check_explicit_duration(ns, "video.from_image" if inputs else "video.from_text")
    # JSON null overrides the canvas template's fixed duration. clipDuration()
    # resolves the default only after the actual model and end-frame mode are known.
    cfg["mode"] = mode
    if ns.model:
        cfg["model"] = ns.model
    if ns.provider:
        cfg["provider"] = ns.provider
    res = _run_node_shortcut(
        project_id=ns.project,
        auto_title=f"视频 · {ns.prompt[:32]}",
        aspect=ns.aspect,
        node_kind="gen_video",
        node_label=ns.prompt[:36] or "视频生成",
        node_config=cfg,
        input_files=inputs,
        wait=ns.wait,
        resume_only=ns.resume_only,
        download=ns.download,
        timeout_sec=ns.timeout,
        out_dir=ns.out_dir,
    )
    emit(res, _format_shortcut_summary(res), ns.json)


def _sound_duration(ns: argparse.Namespace, cfg: dict, limit: int = 60) -> None:
    if ns.channel == "sound":
        cfg["channel"] = "sound"
        if ns.seconds is not None:
            if not 1 <= ns.seconds <= limit:
                raise StudioFailure("STUDIO_INVALID_INPUT", f"Sound --seconds must be 1..{limit}")
            cfg["seconds"] = ns.seconds
    elif limit == 60 and ns.seconds is not None:
        raise StudioFailure("STUDIO_INVALID_INPUT", "--seconds requires --channel sound")


def cmd_voices(ns: argparse.Namespace) -> None:
    qs: dict[str, str] = {}
    if ns.query is not None and ns.query.strip():
        qs["q"] = ns.query.strip()
    if ns.channel:
        qs["channel"] = ns.channel
    if ns.limit is not None:
        qs["limit"] = str(ns.limit)
    if ns.include_unavailable:
        qs["includeUnavailable"] = "1"
    suffix = f"?{parse.urlencode(qs)}" if qs else ""
    data = call("GET", f"/voices{suffix}")
    voices = data.get("voices") or []
    total = data.get("total", len(voices))
    mode = data.get("mode", "list")
    channels = data.get("channels") or {}
    ch_parts = []
    for ch in ("minimax", "gemini", "openai", "edge"):
        info = channels.get(ch)
        if isinstance(info, dict):
            tag = "ready" if info.get("ready") else "off"
            ch_parts.append(f"{ch}:{tag}({info.get('count', 0)})")
    header = f"音色目录 ({mode}) · 返回 {len(voices)}/{total} 个"
    if ch_parts:
        header += f" · 通道: {', '.join(ch_parts)}"
    lines = [header]
    for v in voices:
        if not isinstance(v, dict):
            continue
        ch = v.get("channel", "")
        vid = v.get("id", "")
        name = v.get("name", "")
        src = v.get("source", "")
        ready_str = "ready" if v.get("ready") else "unavailable"
        desc_list = v.get("description") if isinstance(v.get("description"), list) else []
        desc = " / ".join(str(x) for x in desc_list if x)
        score = v.get("score")
        score_str = f" score={score:.3f}" if isinstance(score, (int, float)) else ""
        lines.append(f"- [{ch}] {vid} | {name} ({src}, {ready_str}{score_str}){f' — {desc}' if desc else ''}")
    emit(data, "\n".join(lines), ns.json)


def cmd_tts(ns: argparse.Namespace) -> None:
    cfg: dict = {"text": ns.text}
    if ns.cast:
        if len(ns.cast) != 1 or ns.channel or ns.voice:
            raise StudioFailure("STUDIO_INVALID_INPUT", "逐句配音请选择一个 --cast，不要覆盖 --channel 或 --voice")
        _, roles = _cast_rows(ns)
        role = roles[0]
        voice = role.get("voice")
        if not voice:
            raise StudioFailure("STUDIO_INVALID_INPUT", f'{role["name"]} 尚未绑定声线')
        ns.channel, ns.voice = voice["channel"], voice["id"]
        ns.style = ns.style if ns.style is not None else voice.get("style")
        ns.speed = ns.speed if ns.speed is not None else voice.get("speed")
        if ns.speed is not None and (ns.channel != "minimax" or not 0.5 <= ns.speed <= 2):
            raise StudioFailure("STUDIO_INVALID_INPUT", "--speed 只适用于 MiniMax（0.5–2），Gemini/OpenAI 请在 --style 描述节奏")
        if ns.style and (ns.channel == "edge" or len(ns.style.encode("utf-16-le")) > 240):
            raise StudioFailure("STUDIO_INVALID_INPUT", "--style 最长 120 字，Edge 不支持情绪控制")
        cfg["castRefs"] = [role["ref"]]
    ns.channel = ns.channel or "gemini"
    cfg["channel"] = ns.channel
    _sound_duration(ns, cfg)
    if ns.channel == "sound":
        if ns.voice not in (None, "auto", "female", "male") or ns.speed is not None:
            raise StudioFailure("STUDIO_INVALID_INPUT", "Sound: --voice auto|female|male; no --speed or voice ID")
        cfg["soundVoice"] = ns.voice or "auto"
    elif ns.voice:
        cfg["voice"] = ns.voice
        cfg["voiceId"] = ns.voice
    if ns.style:
        cfg["style"] = ns.style
        cfg["emotion"] = ns.style
    if ns.speed is not None:
        cfg["speed"] = ns.speed
    res = _run_node_shortcut(
        project_id=ns.project,
        auto_title=f"配音 · {ns.text[:28]}",
        aspect="16:9",
        node_kind="gen_tts",
        node_label=f'{role["name"]} · {ns.text[:32]}' if ns.cast else f"配音 ({ns.channel})",
        node_config=cfg,
        wait=ns.wait,
        resume_only=ns.resume_only,
        download=ns.download,
        timeout_sec=ns.timeout,
        out_dir=ns.out_dir,
    )
    emit(res, _format_shortcut_summary(res), ns.json)


def cmd_dialogue(ns: argparse.Namespace) -> None:
    if ns.cast:
        if len(ns.cast) != 2 or ns.voice or ns.voice2:
            raise StudioFailure("STUDIO_INVALID_INPUT", "按 A/B 顺序指定两次 --cast，不要覆盖 --voice/--voice2")
        _, roles = _cast_rows(ns)
        if any(r.get("voice", {}).get("channel") != "gemini" for r in roles):
            raise StudioFailure("STUDIO_INVALID_INPUT", "双人对白需要两个 Gemini 声线，其他通道请使用 tts 分句生成")
        ns.voice, ns.voice2 = (r["voice"]["id"] for r in roles)
        if ns.style is None:
            ns.style = "；".join(f'{part}: {r["voice"]["style"]}' for part, r in zip("AB", roles) if r["voice"].get("style"))
    style_len = len((ns.style or "").strip().encode("utf-16-le")) // 2
    if style_len > 120:
        raise StudioFailure("STUDIO_INVALID_INPUT",
                            f"--style 长度为 {style_len}，上限 120，请缩短表演说明。未提交生成，未扣费。",
                            field="style", actual=style_len, limit=120)
    job: dict = {
        "kind": "dialogue",
        "prompt": ns.script,
        "voice": ns.voice or "Kore",
        "voice2": ns.voice2 or "Puck",
    }
    if ns.style:
        job["style"] = ns.style
    if ns.shot:
        job["shotId"] = ns.shot
    use_shared_audio = bool(ns.shared_audio)
    if not use_shared_audio:
        try:
            st = call("GET", "/status")
            creative = st.get("creative") if isinstance(st, dict) else None
            if isinstance(creative, dict) and creative.get("sharedAudio") is True:
                use_shared_audio = True
        except StudioFailure:
            pass
    res = _run_creative_shortcut(
        project_id=ns.project,
        auto_title=f"对话 · {ns.script[:28]}",
        job=job,
        shared_audio=use_shared_audio,
        wait=ns.wait,
        resume_only=ns.resume_only,
        download=ns.download,
        timeout_sec=ns.timeout,
        out_dir=ns.out_dir,
    )
    lines = [f"projectId={res['projectId']} assetId={res['assetId']} status={res.get('status', 'queued')}"]
    if res.get("blobSha"):
        lines.append(f"blobSha={res['blobSha']}")
    for d in res.get("downloads") or []:
        lines.append(d["path"])
    emit(res, "\n".join(lines), ns.json)


def cmd_music(ns: argparse.Namespace) -> None:
    instrumental = not (ns.vocal or bool(ns.lyrics))
    cfg: dict = {"prompt": ns.prompt, "instrumental": instrumental}
    if ns.channel == "sound" and not instrumental:
        raise StudioFailure("STUDIO_INVALID_INPUT", "Sound music is instrumental only; omit --lyrics and --vocal")
    _sound_duration(ns, cfg)
    if ns.channel:
        cfg["channel"] = ns.channel
    if ns.style:
        cfg["style"] = ns.style
    if ns.bpm is not None:
        cfg["bpm"] = ns.bpm
    if ns.lyrics:
        cfg["lyrics"] = ns.lyrics
    res = _run_node_shortcut(
        project_id=ns.project,
        auto_title=f"配乐 · {ns.prompt[:28]}",
        aspect="16:9",
        node_kind="gen_music",
        node_label=ns.prompt[:36] or "AI 原创配乐",
        node_config=cfg,
        wait=ns.wait,
        resume_only=ns.resume_only,
        download=ns.download,
        timeout_sec=ns.timeout,
        out_dir=ns.out_dir,
    )
    emit(res, _format_shortcut_summary(res), ns.json)


def cmd_music_search(ns: argparse.Namespace) -> None:
    qs: dict[str, str] = {"provider": ns.provider}
    for key, val in (
        ("text", ns.text),
        ("moods", ns.moods),
        ("genres", ns.genres),
        ("bpmMin", ns.bpm_min),
        ("bpmMax", ns.bpm_max),
        ("minSec", ns.min_sec),
        ("maxSec", ns.max_sec),
        ("vocals", ns.vocals),
        ("limit", ns.limit),
        ("cursor", ns.cursor),
    ):
        if val is not None and val != "":
            qs[key] = str(val)
    data = call("GET", f"/music/search?{parse.urlencode(qs)}")
    tracks = data.get("tracks") or data.get("items") or []
    lines = [f"曲库检索命中 {len(tracks)} 首 ({ns.provider}):"]
    for t in tracks:
        lines.append(f"- {t.get('id')} · {t.get('title')} ({t.get('artist') or ''})")
    emit(data, "\n".join(lines), ns.json)


def cmd_music_use(ns: argparse.Namespace) -> None:
    data = call(
        "POST",
        f"/projects/{ns.project_id}/music",
        {"providerId": ns.provider, "trackId": ns.track_id},
    )
    emit(data, f"项目 {ns.project_id} 已绑定曲目 {ns.track_id} ({ns.provider})", ns.json)


def cmd_sfx(ns: argparse.Namespace) -> None:
    cfg = {"prompt": ns.prompt, "seconds": ns.seconds, "mode": "sfx"}
    _sound_duration(ns, cfg, 15)
    res = _run_node_shortcut(
        project_id=ns.project,
        auto_title=f"音效 · {ns.prompt[:28]}",
        aspect="16:9",
        node_kind="gen_sfx",
        node_label=ns.prompt[:36] or "AI 音效",
        node_config=cfg,
        wait=ns.wait,
        resume_only=ns.resume_only,
        download=ns.download,
        timeout_sec=ns.timeout,
        out_dir=ns.out_dir,
    )
    emit(res, _format_shortcut_summary(res), ns.json)


def cmd_ambient(ns: argparse.Namespace) -> None:
    cfg = {"sound": ns.sound, "seconds": ns.seconds, "mode": "ambient"}
    _sound_duration(ns, cfg, 15)
    res = _run_node_shortcut(
        project_id=ns.project,
        auto_title=f"环境音 · {ns.sound}",
        aspect="16:9",
        node_kind="gen_sfx",
        node_label=f"环境音 · {ns.sound}",
        node_config=cfg,
        wait=ns.wait,
        resume_only=ns.resume_only,
        download=ns.download,
        timeout_sec=ns.timeout,
        out_dir=ns.out_dir,
    )
    emit(res, _format_shortcut_summary(res), ns.json)


def cmd_voice_create(ns: argparse.Namespace) -> None:
    pid, created = ensure_project(ns.project, f"音色 · {ns.name}")
    body: dict = {"mode": ns.mode, "name": ns.name}
    if ns.preview_text:
        body["previewText"] = ns.preview_text
    if ns.mode == "design":
        if not ns.prompt:
            raise StudioFailure("STUDIO_INVALID_INPUT", "--prompt is required for mode=design")
        body["prompt"] = ns.prompt
    else:
        sample_id = ns.sample_asset
        if ns.sample_file:
            sample_id = upload_file(pid, ns.sample_file)["id"]
        if not sample_id:
            raise StudioFailure("STUDIO_INVALID_INPUT", "--sample-asset or --sample-file is required for mode=clone")
        body["sampleAssetId"] = sample_id
        body["consent"] = bool(ns.consent)
    data = call("POST", f"/projects/{pid}/voices", body)
    data["projectId"] = pid
    data["projectCreated"] = created
    if ns.wait:
        view = wait_project(pid, asset_id=data.get("assetId"), timeout_sec=ns.timeout)
        asset = find_asset(view, str(data.get("assetId") or "")) or {}
        data["asset"] = asset
    emit(data, f"projectId={pid} voiceAssetId={data.get('assetId')}", ns.json)


def cmd_stt(ns: argparse.Namespace) -> None:
    pid, _ = ensure_project(ns.project, "字幕识别")
    source_id = ns.source_id
    if ns.file:
        source_id = upload_file(pid, ns.file)["id"]
    if not source_id:
        raise StudioFailure("STUDIO_INVALID_INPUT", "provide --source-id or --file")
    res = _run_creative_shortcut(
        project_id=pid,
        auto_title="字幕识别",
        job={"kind": "captions", "sourceId": source_id},
        wait=ns.wait,
        download=False,
        timeout_sec=ns.timeout,
    )
    cues = res.get("cues") or []
    summary = f"projectId={res['projectId']} assetId={res['assetId']} cues={len(cues)}"
    emit(res, summary, ns.json)


def cmd_upscale(ns: argparse.Namespace) -> None:
    pid, _ = ensure_project(ns.project, f"超分 · {ns.scale}")
    source_id = ns.source_id
    uploaded_mime = ""
    if ns.file:
        up = upload_file(pid, ns.file)
        source_id = up["id"]
        uploaded_mime = str((up.get("meta") or {}).get("mime") or "")
    if not source_id:
        raise StudioFailure("STUDIO_INVALID_INPUT", "provide --source-id or --file")
    if not ns.file:
        try:
            res = _run_creative_shortcut(
                project_id=pid,
                auto_title=f"超分 · {ns.scale}",
                job={"kind": "upscale", "sourceId": source_id, "scale": ns.scale},
                wait=ns.wait,
                download=ns.download,
                timeout_sec=ns.timeout,
                out_dir=ns.out_dir,
            )
            lines = [f"projectId={res['projectId']} assetId={res['assetId']} status={res.get('status', 'queued')}"]
            for d in res.get("downloads") or []:
                lines.append(d["path"])
            emit(res, "\n".join(lines), ns.json)
            return
        except StudioFailure as err:
            if err.payload.get("code") not in ("STUDIO_TOOL_OFF", "STUDIO_FLOW_GONE"):
                raise

    # Local/non-Flow fallback: run 0-credit FFmpeg sandbox via DAG proc_upscale node.
    media_kind = "video" if uploaded_mime.startswith("video/") else "image"
    src_cfg: dict = {"assetId": source_id, "mediaKind": media_kind, "name": "超分输入素材"}
    if not uploaded_mime:
        proj_view = call("GET", f"/projects/{pid}")
        matched_asset = False
        for asset in proj_view.get("assets") or []:
            if asset.get("id") == source_id:
                matched_asset = True
                mime = str((asset.get("meta") or {}).get("mime") or "")
                if mime.startswith("video/") or asset.get("kind") == "video":
                    media_kind = "video"
                break
        if not matched_asset:
            for take in proj_view.get("takes") or []:
                if take.get("id") == source_id and take.get("blobSha"):
                    mime = str((take.get("meta") or {}).get("mime") or "")
                    if mime.startswith("video/") or take.get("ownerKind") == "shot_video":
                        media_kind = "video"
                    src_cfg = {
                        "blobSha": take["blobSha"],
                        "mediaKind": media_kind,
                        "name": "超分输入素材",
                    }
                    break
        src_cfg["mediaKind"] = media_kind
    src_node_id = str(uuid.uuid4())
    up_node_id = str(uuid.uuid4())
    call(
        "PATCH",
        f"/projects/{pid}/workflow",
        {
            "upsertNodes": [
                {
                    "id": src_node_id,
                    "kind": "source_asset",
                    "label": "超分输入素材",
                    "position": {"x": 80, "y": 120},
                    "config": src_cfg,
                },
                {
                    "id": up_node_id,
                    "kind": "proc_upscale",
                    "label": f"画质超分 ({ns.scale})",
                    "position": {"x": 440, "y": 120},
                    "config": {"scale": ns.scale},
                },
            ],
            "upsertEdges": [
                {
                    "sourceNodeId": src_node_id,
                    "sourcePort": media_kind,
                    "targetNodeId": up_node_id,
                    "targetPort": media_kind,
                }
            ],
        },
    )
    run_res = call("POST", f"/projects/{pid}/workflow/run", {"mode": "downstream", "nodeId": src_node_id})
    out: dict = {"projectId": pid, "nodeId": up_node_id, "run": run_res}
    if ns.wait or ns.download:
        view = wait_project(pid, node_id=up_node_id, run=run_res, fresh_node=True, timeout_sec=ns.timeout)
        node = find_node(view, up_node_id) or {}
        out["node"] = node
        out["status"] = node.get("status")
        out["activeTakeId"] = node.get("activeTakeId")
        out["output"] = node.get("outputData")
        if ns.download:
            shas = collect_download_shas(view, node_id=up_node_id)
            target_dir = resolve_out_dir(ns.out_dir)
            out["downloads"] = [download_blob(s, target_dir) for s in shas]
    emit(out, _format_shortcut_summary(out), ns.json)


def cmd_extract_frame(ns: argparse.Namespace) -> None:
    if not ns.video_node and not ns.blob_sha:
        raise StudioFailure("STUDIO_INVALID_INPUT", "provide --video-node or --blob-sha")
    if ns.blob_sha and not SHA_RE.match(ns.blob_sha.strip().lower()):
        raise StudioFailure("STUDIO_INVALID_INPUT", f"invalid blob sha256: {ns.blob_sha}")
    pid = ns.project_id
    extract_id = str(uuid.uuid4())
    upsert_nodes: list[dict] = []
    upsert_edges: list[dict] = []
    source_node_id = ns.video_node
    run_mode = "single"
    run_seed = extract_id
    if not source_node_id:
        source_node_id = str(uuid.uuid4())
        upsert_nodes.append(
            {
                "id": source_node_id,
                "kind": "source_asset",
                "label": "源视频",
                "position": {"x": 80, "y": 120},
                "config": {"blobSha": ns.blob_sha.strip().lower(), "mediaKind": "video", "name": "源视频"},
            }
        )
        run_mode = "downstream"
        run_seed = source_node_id
    cfg: dict = {"position": ns.position, "offsetSec": ns.offset_sec, "timeSec": ns.time_sec}
    upsert_nodes.append(
        {
            "id": extract_id,
            "kind": "proc_extract_frame",
            "label": f"视频抽帧 ({ns.position})",
            "position": {"x": 440, "y": 120},
            "config": cfg,
        }
    )
    upsert_edges.append(
        {
            "sourceNodeId": source_node_id,
            "sourcePort": "video",
            "targetNodeId": extract_id,
            "targetPort": "video",
        }
    )
    call(
        "PATCH",
        f"/projects/{pid}/workflow",
        {"upsertNodes": upsert_nodes, "upsertEdges": upsert_edges},
    )
    run_res = call(
        "POST",
        f"/projects/{pid}/workflow/run",
        {"mode": run_mode, "nodeId": run_seed},
    )
    out: dict = {"projectId": pid, "nodeId": extract_id, "run": run_res}
    if ns.wait or ns.download:
        view = wait_project(pid, node_id=extract_id, run=run_res, fresh_node=True, timeout_sec=ns.timeout)
        node = find_node(view, extract_id) or {}
        out["node"] = node
        out["status"] = node.get("status")
        out["activeTakeId"] = node.get("activeTakeId")
        out["output"] = node.get("outputData")
        if ns.download:
            shas = collect_download_shas(view, node_id=extract_id)
            target_dir = resolve_out_dir(ns.out_dir)
            out["downloads"] = [download_blob(s, target_dir) for s in shas]
    emit(out, _format_shortcut_summary(out), ns.json)


def cmd_place(ns: argparse.Namespace) -> None:
    body: dict = {
        "assetId": ns.asset_id,
        "offsetSec": ns.offset_sec,
        "gainDb": ns.gain_db,
    }
    if ns.shot:
        body["shotId"] = ns.shot
    if ns.remove:
        body["remove"] = True
    data = call("POST", f"/projects/{ns.project_id}/creative-place", body)
    emit(data, f"项目 {ns.project_id} 音轨已更新 assetId={ns.asset_id}", ns.json)


def cmd_master(ns: argparse.Namespace) -> None:
    pid = _studio_uuid(ns.project_id, "project_id")
    source = {"masterAssetId": _studio_uuid(ns.master_asset, "--master-asset")}
    if ns.preview_asset:
        source["previewAssetId"] = _studio_uuid(ns.preview_asset, "--preview-asset")
    if ns.previous_take and not ns.pin:
        raise StudioFailure("STUDIO_INVALID_INPUT", "--previous-take requires --pin")
    if ns.pin:
        source["pinPreviousTakeId"] = _studio_uuid(ns.previous_take, "--previous-take") if ns.previous_take else None
    try:
        doc = json.loads(Path(ns.timeline_file).expanduser().read_text(encoding="utf-8"))
    except OSError as exc:
        raise StudioFailure("STUDIO_INVALID_INPUT", f"cannot read --timeline-file: {exc}") from None
    if not isinstance(doc, dict) or not doc.get("clips") or not isinstance(doc.get("audioTracks"), list):
        raise StudioFailure("STUDIO_INVALID_INPUT", "provide a timeline object with non-empty clips and audioTracks")
    revision = ns.expected_revision or doc.get("revisionId")
    if revision is not None:
        revision = _studio_uuid(revision, "--expected-revision")
    if doc.get("revisionId") and doc["revisionId"] != revision:
        raise StudioFailure("STUDIO_INVALID_INPUT", "timeline.revisionId conflicts with --expected-revision")
    result = call("PATCH", f"/projects/{pid}/workflow",
                  {"importMaster": source, "timeline": doc, "expectedRevisionId": revision})
    timeline = result.get("timeline") or {}
    node_id = timeline.get("composeNodeId")
    node = next((n for n in result.get("nodes", []) if n.get("id") == node_id), {})
    output = node.get("outputData") or {}
    receipt = result.get("finalDelivery") or {}
    if (not node_id or not timeline.get("revisionId") or node.get("kind") != "compose_cut"
            or node.get("status") != "succeeded" or not node.get("activeTakeId")
            or output.get("takeId") != node["activeTakeId"] or not SHA_RE.fullmatch(str(output.get("blobSha")))
            or output.get("revisionId") != timeline["revisionId"]
            or output.get("masterAssetId") != source["masterAssetId"]
            or output.get("previewAssetId") != source.get("previewAssetId")
            or (ns.preview_asset and not SHA_RE.fullmatch(str(output.get("previewSha"))))
            or (ns.pin and any(receipt.get(k) != v for k, v in {
                "composeNodeId": node_id, "takeId": output.get("takeId"), "revisionId": timeline["revisionId"],
                "blobSha": output.get("blobSha"), "previewSha": output.get("previewSha"),
            }.items()))):
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "master import not confirmed; inspect before retrying")
    out = {"projectId": pid, "composeNodeId": node_id, "timeline": timeline, "master": output}
    if ns.pin:
        out["finalDelivery"] = receipt
    emit(out, f"已导入{'并锁定' if ns.pin else ''}母版，合成节点 {node_id} · 剪辑 {timeline['revisionId']}", ns.json)


def cmd_upload(ns: argparse.Namespace) -> None:
    asset = upload_file(ns.project_id, ns.file, ns.name)
    emit({"asset": asset}, f"已上传素材 assetId={asset['id']} blobSha={asset.get('blobSha')}", ns.json)


def cmd_wait(ns: argparse.Namespace) -> None:
    if ns.run_id and not ns.node:
        raise StudioFailure("STUDIO_INVALID_INPUT", "--run-id requires --node")
    view = wait_project(
        ns.project_id,
        node_id=ns.node,
        run={"runId": ns.run_id} if ns.run_id else None,
        asset_id=ns.asset,
        timeout_sec=ns.timeout,
    )
    out: dict = {"projectId": ns.project_id, "view": view}
    if ns.node:
        out["selection"] = {"runId": ns.run_id} if ns.run_id else {"scope": "current_selection"}
    if ns.download:
        shas = collect_download_shas(view, node_id=ns.node, asset_id=ns.asset)
        target_dir = resolve_out_dir(ns.out_dir)
        out["downloads"] = [download_blob(s, target_dir) for s in shas]
    proj = view.get("project") or {}
    lines = [f"projectId={ns.project_id} status={proj.get('status')}"]
    if ns.node:
        lines.append(f"node={ns.node} runId={ns.run_id}" if ns.run_id else f"node={ns.node} current selection")
    for d in out.get("downloads") or []:
        lines.append(d["path"])
    receipt = workflow_final_receipt(view, out["downloads"], [ns.node] if ns.node else None) if ns.download and not ns.asset else None
    emit(out, "\n".join(lines), ns.json, final_sha=receipt)


def cmd_export(ns: argparse.Namespace) -> None:
    body = {"resolution": ns.resolution, "subtitles": ns.subtitles, "deliveryReceiptVersion": 1}
    if ns.compose_node is not None:
        body["composeNodeId"] = _studio_uuid(ns.compose_node, "--compose-node")
    if ns.revision is not None:
        body["revisionId"] = _studio_uuid(ns.revision, "--revision")
    res = call("POST", f"/projects/{ns.project_id}/export", body)
    if ((res.get("nodeId") and ns.compose_node and res["nodeId"] != body["composeNodeId"])
            or (res.get("revisionId") and ns.revision and res["revisionId"] != body["revisionId"])):
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "export receipt does not match requested cut")
    out: dict = {"projectId": ns.project_id, "export": res}
    if ns.wait or ns.download:
        if res.get("nodeId") and res.get("runId"):
            view = wait_project(ns.project_id, node_id=res["nodeId"], run=res, timeout_sec=ns.timeout)
            node = find_node(view, res["nodeId"]) or {}
            result = node.get("outputData") or {}
            if (node.get("kind") != "compose_cut" or result.get("resolution") != ns.resolution
                    or result.get("subtitles") != ns.subtitles):
                raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "export format changed", runId=res["runId"])
        else:
            view = wait_project(ns.project_id, export_result=res, timeout_sec=ns.timeout)
            result = export_take(view, res) or {}
        if ns.revision or ns.compose_node:
            final = result.get("final") or {}
            revision = result.get("revisionId") or final.get("revisionId") or res.get("revisionId")
            node_id = res.get("nodeId") or final.get("composeNodeId") or res.get("composeNodeId")
            if ((ns.revision and revision != body["revisionId"]) or
                    (ns.compose_node and node_id != body["composeNodeId"])):
                raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "cannot verify requested cut; inspect the project before retrying")
        out["view"] = view
        sha = result.get("blobSha")
        if not isinstance(sha, str) or not SHA_RE.fullmatch(sha):
            raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "missing export file", projectId=ns.project_id)
        if ns.download:
            out["downloads"] = [download_blob(sha, resolve_out_dir(ns.out_dir))]
    lines = [f"projectId={ns.project_id} export={json.dumps(res, ensure_ascii=False)}"]
    for d in out.get("downloads") or []:
        lines.append(d["path"])
    receipt = final_receipt(out["downloads"], [result]) if ns.download else None
    emit(out, "\n".join(lines), ns.json, final_sha=receipt)


def cmd_download(ns: argparse.Namespace) -> None:
    target_dir = resolve_out_dir(ns.out_dir)
    info = download_blob(ns.sha, target_dir, ns.filename)
    emit(info, info["path"], ns.json)


def _review_row(rows: object, key: str, project_id: str) -> dict:
    matches = [r for r in rows if isinstance(r, dict) and r.get("id") == key] if isinstance(rows, list) else []
    if len(matches) != 1 or matches[0].get("projectId", project_id) != project_id:
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "找不到本项目的唯一选中版本，请刷新后核实")
    return matches[0]


def _review_source(view: dict, project_id: str, node_id: str | None, asset_id: str | None) -> tuple[str, set[str]]:
    invalid = StudioFailure("STUDIO_RESULT_UNCONFIRMED", "素材未就绪、已过期或版本不符，请核对当前项目")
    project = view.get("project") if isinstance(view, dict) else None
    if not isinstance(project, dict) or project.get("id") != project_id:
        raise invalid
    allowed = {m for m in MIME_EXT if m.startswith(("video/", "audio/"))}
    out: dict = {}
    configured_sha = None
    take_id = None
    if node_id:
        wf = view.get("workflow")
        node = _review_row(wf.get("nodes") if isinstance(wf, dict) else None, node_id, project_id)
        if node.get("status") != "succeeded" or node.get("stale") is not False:
            raise invalid
        out = node["outputData"] if node.get("outputData") is not None else {}
        if not isinstance(out, dict):
            raise invalid
        check_node_result(node, None)
        take_id = node.get("activeTakeId")
        if out.get("activeTakeId", take_id) != take_id:
            raise invalid
        kind = node.get("kind")
        if kind == "source_asset":
            config = node.get("config")
            if not isinstance(config, dict):
                raise invalid
            asset_id = config.get("assetId") or None
            configured_sha = config.get("blobSha") or None
            if out.get("assetId", asset_id) != asset_id:
                raise invalid
        elif kind == "compare_select":
            asset_id = out.get("assetId")
        elif kind not in ("gen_video", "compose_cut", "gen_tts", "gen_music", "gen_sfx", "qa_inspect", "proc_upscale"):
            raise StudioFailure("STUDIO_UNSUPPORTED_MEDIA", "请选择音频或视频，不要选择字幕或图片")
        if kind in ("gen_video", "compose_cut", "qa_inspect", "proc_upscale"):
            allowed = {m for m in allowed if m.startswith("video/")}
        elif kind in ("gen_tts", "gen_music", "gen_sfx"):
            allowed = {m for m in allowed if m.startswith("audio/")}
        if "mediaKind" in out:
            allowed = {m for m in allowed if m.split("/")[0] == out["mediaKind"]}
        if "mime" in out:
            allowed = {m for m in allowed if m == out["mime"]}
    # Project assets and takes, never a caller-supplied URL, config SHA or arbitrary blob.
    if bool(take_id) == bool(asset_id):
        raise invalid
    if take_id:
        source = _review_row(view.get("takes"), take_id, project_id)
        if source.get("status") != "succeeded":
            raise invalid
    else:
        source = _review_row(view.get("assets"), asset_id, project_id)
        meta = source.get("meta")
        if not isinstance(meta, dict) or meta.get("status", "succeeded") != "succeeded":
            raise invalid
        flow = meta.get("flow")
        if isinstance(flow, dict) and flow.get("status", "succeeded") != "succeeded":
            raise invalid
        allowed = {m for m in allowed if m == meta.get("mime")}
    sha = source.get("blobSha")
    if (not isinstance(sha, str) or not SHA_RE.fullmatch(sha)
            or out.get("blobSha", sha) != sha or configured_sha not in (None, sha)):
        raise invalid
    if not allowed:
        raise StudioFailure("STUDIO_UNSUPPORTED_MEDIA", "仅支持音频或 MP4、WebM 视频")
    return sha, allowed


def cmd_review_input(ns: argparse.Namespace) -> None:
    selected = (ns.node or []) + (ns.asset or [])
    if len(selected) != 1:
        raise StudioFailure("STUDIO_INVALID_INPUT", "只选择一个节点或素材")
    pid, key = ns.project_id, selected[0]
    try:
        if any(str(uuid.UUID(s)) != s for s in (pid, key)):
            raise ValueError
    except ValueError:
        raise StudioFailure("STUDIO_INVALID_INPUT", "请使用项目、节点或素材的完整小写 UUID") from None
    view = call("GET", f"/projects/{pid}")
    sha, allowed = _review_source(view, pid, key if ns.node else None, key if ns.asset else None)
    info = download_blob(sha, resolve_out_dir(), f"studio-review-{sha}", review_mimes=allowed)
    kind = info["mime"].split("/")[0]
    result = {"projectId": pid, ("nodeId" if ns.node else "assetId"): key, **info,
              "mediaKind": kind, "reviewed": False}
    if kind == "video":
        result["nextTool"] = {"name": "video_understanding.get_metadata", "arguments": {"path": info["path"]}}
        guidance = ("Codex 有视频工具时先用此路径调用 video_understanding.get_metadata，再用返回的 source_ref "
                    '调用 video_understanding.video_view。has_audio 为真且支持音频时传 modalities=["frames","audio"]，否则只传 ["frames"]。'
                    "按 start/end 分窗；有 next_cursor 时其余参数不变，用 cursor 续页。")
    else:
        guidance = ("文件路径不会给模型附入原声。听音只用本轮实际附入的音频；字幕按授权使用 proc_stt 并核对 "
                    "captionProof；oc-studio analyze 仅提供波形等信号，不是试听。")
    result["guidance"] = "仅下载并校验 SHA-256，未审片、未听音。" + guidance
    emit(result, f"{info['path']} ({info['mime']}, sha={sha})\n{result['guidance']}", ns.json)


# Leave room for history and tools: 6 MiB becomes 8 MiB base64 on the wire.
REVIEW_BYTES = 6 * 1024 * 1024


def _review_probe(path: Path) -> tuple[float, bool]:
    probe = subprocess.run([
        "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm",
        "-show_entries", "format=duration:stream=codec_type", "-of", "json", str(path),
    ], capture_output=True, timeout=15, check=True)
    data = json.loads(probe.stdout)
    streams = {s["codec_type"] for s in data["streams"]}
    duration = float(data["format"]["duration"])
    if "video" not in streams or not 0 < duration < float("inf"):
        raise ValueError("not a timed video")
    return duration, "audio" in streams


def cmd_review_copy(ns: argparse.Namespace) -> None:
    target = None
    try:
        src = Path(ns.file).expanduser().resolve(strict=True)
        if not src.is_file() or src.suffix.lower() not in (".mp4", ".mov", ".webm"):
            raise ValueError("invalid source")
        duration, audio = _review_probe(src)
        if src.stat().st_size <= REVIEW_BYTES:
            preview = src
        else:
            # Leave headroom for the muxer, VBV burst and AAC overhead.
            rate = min(1800, int(REVIEW_BYTES * 8 * 0.82 / duration / 1000) - (96 if audio else 0))
            if rate < 160:
                raise ValueError("use targeted frame review")
            with tempfile.NamedTemporaryFile(prefix="studio-review-", suffix=".mp4",
                                             dir=Path.cwd(), delete=False) as fh:
                target = Path(fh.name)
            subprocess.run([
                "ffmpeg", "-nostdin", "-v", "error", "-y", "-protocol_whitelist", "file",
                "-format_whitelist", "mov,matroska,webm", "-i", str(src), "-map", "0:v:0", "-map", "0:a:0?",
                "-map_metadata", "-1", "-vf",
                "fps=12,scale=854:854:force_original_aspect_ratio=decrease:force_divisible_by=2",
                "-c:v", "libx264", "-preset", "veryfast", "-threads", "2", "-pix_fmt", "yuv420p",
                "-b:v", f"{rate}k", "-maxrate", f"{rate}k", "-bufsize", f"{rate}k",
                "-c:a", "aac", "-ac", "2", "-b:a", "96k", "-fs", str(REVIEW_BYTES), str(target),
            ], timeout=120, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            actual, has_audio = _review_probe(target)
            if abs(actual - duration) > 0.2 or audio != has_audio or target.stat().st_size > REVIEW_BYTES:
                raise ValueError("incomplete preview")
            preview = target
        result = {"reviewPath": str(preview), "originalPath": str(src), "bytes": preview.stat().st_size,
                  "durationSec": duration, "hasAudio": audio}
        emit(result, f"审片专用（勿交付副本）：{preview}", ns.json)
        target = None
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        raise StudioFailure("STUDIO_REVIEW_COPY_UNAVAILABLE",
                            "无法生成完整限长审片副本。改用 analyze 和多点抽帧，不要重做或整片重传。") from exc
    finally:
        if target is not None:
            target.unlink(missing_ok=True)


def cmd_align(ns: argparse.Namespace) -> None:
    pid = _studio_uuid(ns.project_id, "project_id")
    aid = _studio_uuid(ns.stt_asset, "--stt-asset")
    if not (0 <= ns.offset_sec < 600) or (ns.replace_manual and not ns.apply):
        raise StudioFailure("STUDIO_INVALID_INPUT", "--offset-sec 须在 [0,600)；--replace-manual 只用于 --apply")
    try:
        with Path(ns.script_file).expanduser().open(encoding="utf-8-sig") as file:
            script = file.read(32001)
    except (OSError, UnicodeError) as exc:
        raise StudioFailure("STUDIO_INVALID_INPUT", "--script-file 须为可读的 UTF-8 文本") from exc
    if len(script) > 32000 or not script.strip():
        raise StudioFailure("STUDIO_INVALID_INPUT", "剧本须为 1–32000 字符的文本文件")
    view = call("GET", f"/projects/{pid}")
    meta = (find_asset(view, aid) or {}).get("meta") or {}
    job = meta.get("job") or {}
    if job.get("kind") != "captions" or not job.get("sourceId") or not meta.get("cues"):
        raise StudioFailure("STUDIO_INVALID_INPUT", "请指定本项目已完成的 stt 识别字幕 assetId")
    source_id = job["sourceId"]
    sources = [a for a in (view.get("assets") or []) if a.get("id") == source_id]
    sources.extend(t for t in (view.get("takes") or []) if t.get("id") == source_id and t.get("status") == "succeeded")
    sha = sources[0].get("blobSha") if len(sources) == 1 else None
    if not isinstance(sha, str) or not SHA_RE.fullmatch(sha) or meta.get("sourceBlobSha", sha) != sha:
        raise StudioFailure("STUDIO_SOURCE_CHANGED", "识别原声缺失、已变更或不唯一，请核对识别版本")
    alignment = {"script": script, "cues": meta["cues"], "offsetSec": ns.offset_sec}
    data = call("POST", f"/projects/{pid}/analyze", {"blobSha": sha, "captionAlignment": alignment})
    proposal = data.get("captionAlignment") or {}
    cues = (proposal.get("captionTrack") or {}).get("cues")
    if data.get("blobSha") != sha or not cues:
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "未取得原声对应的建议字幕轨，未写入")
    timeline = (view.get("workflow") or {}).get("timeline")
    if not isinstance(timeline, dict) or not all(isinstance(timeline.get(k), list) for k in ("clips", "audioTracks")):
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "时间线不完整，无法核对剪辑版本")
    manual = timeline.get("captionTrack")
    result = {"projectId": pid, "sttAsset": aid, "blobSha": sha, "revisionId": timeline.get("revisionId"),
              "hasManualTrack": manual is not None, **proposal}
    # Bind the entire cut (also legacy timelines without revisions) to the exact reviewed text and waveform.
    digest = hashlib.sha256(json.dumps([result, timeline], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    result.update(previewId=digest, applied=False)
    if ns.apply is not None:
        if ns.apply != digest:
            raise StudioFailure("STUDIO_REVISION_CHANGED", "预览或剪辑已变化，未写入。请重新预览。")
        if manual is not None and not ns.replace_manual:
            raise StudioFailure("STUDIO_MANUAL_CAPTIONS", "已有手工字幕，未覆盖。仅在明确获准时加 --replace-manual。")
        track = {**(manual or {}), "cues": cues}
        patch = {"timeline": {**timeline, "captionTrack": track}, "expectedRevisionId": timeline.get("revisionId")}
        saved = call("PATCH", f"/projects/{pid}/workflow", patch).get("timeline") or {}
        if not saved.get("revisionId") or saved.get("captionTrack") != track:
            raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "未确认保存，请先核对 timeline get，勿重复提交。")
        result.update(applied=True, revisionId=saved["revisionId"])
    rows = [f"{c['startSec']:.3f}–{c['endSec']:.3f} {c['speaker']}：{c['text']}" for c in cues]
    for note in proposal.get("review", []):
        rows[note["index"]] += " ⚠ " + "、".join(note["reasons"])
    rows.append(f"已保存 revisionId={result['revisionId']}" if result["applied"] else
                f"仅预览（已有手工字幕：{'是' if manual else '否'}），审听确认后再 --apply {digest}")
    emit(result, "\n".join(rows), ns.json)


def cmd_analyze(ns: argparse.Namespace) -> None:
    if bool(ns.node) == bool(ns.blob_sha):
        raise StudioFailure("STUDIO_INVALID_INPUT", "provide either --node or --blob-sha")
    body: dict = {"nodeId": ns.node.strip()} if ns.node else {}
    if ns.blob_sha:
        sha = ns.blob_sha.strip().lower()
        if not SHA_RE.match(sha):
            raise StudioFailure("STUDIO_INVALID_INPUT", f"invalid blob sha256: {ns.blob_sha}")
        body["blobSha"] = sha
    if ns.buckets is not None:
        if not (1 <= ns.buckets <= 4000):
            raise StudioFailure("STUDIO_INVALID_INPUT", "--buckets must be 1..4000")
        body["buckets"] = ns.buckets
    data = call("POST", f"/projects/{ns.project_id}/analyze", body)
    probe = data.get("probe") if isinstance(data.get("probe"), dict) else {}
    audio = data.get("audio") if isinstance(data.get("audio"), dict) else None
    trim = data.get("suggestedTrim") if isinstance(data.get("suggestedTrim"), dict) else {}
    res_str = f"{probe.get('width')}x{probe.get('height')} @ {probe.get('fps') or '?'}fps" if probe.get("hasVideo") else "无视频流"
    lines = [
        f"媒体探针 projectId={ns.project_id} blobSha={data.get('blobSha')}",
        f"- 时长: {probe.get('durationSec', 0)}s | 分辨率: {res_str} | 音频状态: {'有音频' if probe.get('hasAudio') else '无音频'}",
        f"- 建议裁剪点: {trim.get('inSec', 0)}s .. {trim.get('outSec', probe.get('durationSec', 0))}s",
    ]
    if audio:
        peaks_ts = ", ".join(f"{t}s" for t in (audio.get("peakTimestampsSec") or [])[:8]) or "无"
        lines.append(f"- 首尾静音: 首 {audio.get('leadingSilenceSec', 0)}s / 尾 {audio.get('trailingSilenceSec', 0)}s | 能量峰值: {peaks_ts}")
    emit(data, "\n".join(lines), ns.json)


def cmd_dub(ns: argparse.Namespace) -> None:
    """Adopt an auditioned line, not the latest output of a possibly rerun node."""
    pid = ns.project_id
    expected = _studio_uuid(ns.expected_revision, "--expected-revision")
    node_id = _studio_uuid(ns.node, "--node")
    take_id = _studio_uuid(ns.take, "--take")
    view = call("GET", f"/projects/{pid}")
    workflow = view.get("workflow") or {}
    tl = workflow.get("timeline") or {}
    if tl.get("revisionId") != expected:
        raise StudioFailure("STUDIO_REVISION_CHANGED", "剪辑版本已改变，请核对时间线后重新选择台词")
    node = _review_row(workflow.get("nodes"), node_id, pid)
    if node.get("kind") != "gen_tts" or node.get("activeTakeId") != take_id:
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "请指定已试听的配音节点及其当前 take")
    sha, _ = _review_source(view, pid, node_id, None)
    take = _review_row(view.get("takes"), take_id, pid)
    ms = take.get("durationMs") or (node.get("outputData") or {}).get("durationMs")
    if not isinstance(ms, (float, int)) or not 100 <= ms <= 600000:
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "配音缺少有效时长，请先分析音频")
    if not ns.track.strip() or len(ns.track) > 64:
        raise StudioFailure("STUDIO_INVALID_INPUT", "--track 需要 1–64 字符的单句音轨 ID")
    tracks = tl["audioTracks"]
    previous = next((t for t in tracks if t["id"] == ns.track), None)
    if previous:
        if previous.get("kind") != "voice" or ns.start_sec is not None:
            raise StudioFailure("STUDIO_INVALID_INPUT", "仅可原位替换 voice 轨，请勿同时指定 --start-sec")
        line = {**previous}
        for key in ("inSec", "outSec", "blobSha"):
            line.pop(key, None)
    else:
        if ns.start_sec is None or not 0 <= ns.start_sec < 600:
            raise StudioFailure("STUDIO_INVALID_INPUT", "新台词需要 --start-sec 0..600；替换请核对 --track")
        if not tracks and tl.get("audioMode") != "manual" and any(
                e.get("targetPort") == "audio" and e.get("targetNodeId") == tl.get("composeNodeId")
                for e in workflow.get("edges", [])):
            raise StudioFailure("STUDIO_INVALID_INPUT", "合成仍引用自动音轨，先用 timeline set 保留这些音轨，避免换音时丢失")
        line = {"id": ns.track, "kind": "voice", "startSec": ns.start_sec, "gain": 1}
    line.update(nodeId=node_id, takeId=take_id, durationSec=ms / 1000, label=node.get("label") or "对白")
    overlaps = []
    for track in tracks:
        if track is previous or track.get("kind") != "voice" or track.get("muted") or track.get("gain", 1) <= 0:
            continue
        # An extracted single line can point into a full-length dialogue recording.
        span = (track.get("outSec") or track["durationSec"]) - (track.get("inSec") or 0)
        if max(line["startSec"], track["startSec"]) + 0.0005 < min(
                line["startSec"] + line["durationSec"], track["startSec"] + span):
            overlaps.append(track["id"])
    result = {"projectId": pid, "previous": previous, "line": line, "blobSha": sha, "overlaps": overlaps}
    if ns.preview:
        emit(result, f"未写入。{line['label']} 从 {line['startSec']}s 起，长 {line['durationSec']}s；重叠对白：{overlaps}", ns.json)
        return
    if overlaps and not ns.allow_overlap:
        raise StudioFailure("STUDIO_INVALID_INPUT", "换音将与其他对白重叠，试听确认后可用 --allow-overlap", overlaps=overlaps)
    if previous:
        tracks[tracks.index(previous)] = line
    else:
        tracks.append(line)
    tl.update(audioMode="manual", editSummary="逐句配音 · " + line["label"])
    data = call("PATCH", f"/projects/{pid}/workflow", {"timeline": tl, "expectedRevisionId": expected})
    saved = data.get("timeline") or {}
    if not saved.get("revisionId") or not any(t.get("id") == ns.track and t.get("takeId") == take_id
                                             for t in saved.get("audioTracks", [])):
        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "换音写入未确认，请核对时间线，不要重拍")
    emit({**result, "timeline": saved}, f"已保存对白：{line['label']}，剪辑版本：{saved['revisionId']}", ns.json)


def cmd_timeline(ns: argparse.Namespace) -> None:
    if ns.tl_action == "get":
        data = call("GET", f"/projects/{ns.project_id}/workflow")
        tl = data.get("timeline") if isinstance(data, dict) and isinstance(data.get("timeline"), dict) else {"clips": [], "audioTracks": []}
        clips = tl.get("clips") if isinstance(tl.get("clips"), list) else []
        tracks = tl.get("audioTracks") if isinstance(tl.get("audioTracks"), list) else []
        lines = [f"项目 {ns.project_id} 时间轴: {len(clips)} 视频片段, {len(tracks)} 音轨 (resolution={tl.get('resolution', '1080p')}, subtitles={tl.get('subtitles', 'burn')})"]
        for idx, c in enumerate(clips):
            if isinstance(c, dict):
                lines.append(f"- clip[{idx}] {c.get('id', '')} {c.get('label', '')}: {c.get('inSec', 0)}s..{c.get('outSec', c.get('durationSec', 0))}s")
        for idx, t in enumerate(tracks):
            if isinstance(t, dict):
                lines.append(f"- audio[{idx}] {t.get('id', '')} ({t.get('kind', '')}) {t.get('label', '')}: start={t.get('startSec', 0)}s dur={t.get('durationSec', 0)}s")
        history = data.get("cutHistory") if isinstance(data, dict) and isinstance(data.get("cutHistory"), list) else []
        if tl.get("revisionId"):
            lines.append(f"当前版本: {tl['revisionId']}")
        for rev in history:
            if isinstance(rev, dict):
                lines.append(f"- 版本 {rev.get('revisionId', '')} {rev.get('createdAt', '')} {rev.get('label', '')} {rev.get('composeNodeId', '')}")
        emit({"projectId": ns.project_id, "timeline": tl, "cutHistory": history}, "\n".join(lines), ns.json)
        return
    if ns.tl_action == "restore":
        patch = {
            "restoreRevisionId": _studio_uuid(ns.revision, "--revision"),
            "expectedRevisionId": _studio_uuid(ns.expected_revision, "--expected-revision"),
        }
        data = call("PATCH", f"/projects/{ns.project_id}/workflow", patch)
        saved = data.get("timeline") if isinstance(data, dict) else None
        if not isinstance(saved, dict) or not saved.get("revisionId"):
            raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "restore not confirmed; inspect timeline before retrying")
        emit({"projectId": ns.project_id, "timeline": saved}, f"已恢复剪辑，当前版本: {saved['revisionId']}", ns.json)
        return
    if ns.tl_action == "set":
        if bool(ns.timeline_json) == bool(ns.timeline_file):
            raise StudioFailure("STUDIO_INVALID_INPUT", "provide either --timeline-json or --timeline-file")
        raw_text = Path(ns.timeline_file).expanduser().read_text(encoding="utf-8") if ns.timeline_file else str(ns.timeline_json)
        parsed = json.loads(raw_text)
        if not isinstance(parsed, dict):
            raise StudioFailure("STUDIO_INVALID_INPUT", "timeline must be a JSON object")
        patch = {"timeline": parsed}
        if parsed.get("revisionId") is not None:
            parsed["revisionId"] = _studio_uuid(parsed["revisionId"], "timeline.revisionId")
        if ns.expected_revision is not None:
            expected = _studio_uuid(ns.expected_revision, "--expected-revision")
            if parsed.get("revisionId") and parsed["revisionId"] != expected:
                raise StudioFailure("STUDIO_INVALID_INPUT", "timeline.revisionId conflicts with --expected-revision")
            patch["expectedRevisionId"] = expected
        for field in ("clipMode", "audioMode"):
            if field in parsed and parsed[field] not in ("manual", "auto"):
                raise StudioFailure("STUDIO_INVALID_INPUT", f"{field} must be manual or auto")
        if "exportMode" in parsed and parsed["exportMode"] != "timeline":
            raise StudioFailure("STUDIO_INVALID_INPUT", "exportMode must be timeline when present")
        if "keepVideoAudio" in parsed and not isinstance(parsed["keepVideoAudio"], bool):
            raise StudioFailure("STUDIO_INVALID_INPUT", "keepVideoAudio must be a boolean")
        data = call("PATCH", f"/projects/{ns.project_id}/workflow", patch)
        saved = data.get("timeline") if isinstance(data, dict) else None
        if not isinstance(saved, dict):
            raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "timeline write not confirmed; inspect timeline before retrying")
        clips = saved.get("clips") if isinstance(saved.get("clips"), list) else []
        tracks = saved.get("audioTracks") if isinstance(saved.get("audioTracks"), list) else []
        emit({"projectId": ns.project_id, "timeline": saved}, f"已更新项目 {ns.project_id} 时间轴: {len(clips)} 视频片段, {len(tracks)} 音轨", ns.json)


MOTION_RESOLUTIONS = {(1280, 720), (1920, 1080), (2560, 1440), (3840, 2160), (720, 1280), (1080, 1920), (1440, 2560), (2160, 3840), (720, 720), (1080, 1080), (1440, 1440), (2160, 2160)}
MOTION_THEMES = {
    "dark": ("radial-gradient(circle at 18% 18%, #1e293b 0%, #0f172a 55%, #090d16 100%)", "rgba(15, 23, 42, 0.82)", "rgba(148, 163, 184, 0.22)", "#f8fafc", "#cbd5e1", "#3b82f6", "rgba(59, 130, 246, 0.16)"),
    "light": ("linear-gradient(145deg, #f8fafc 0%, #eef2f6 58%, #e2e8f0 100%)", "rgba(255, 255, 255, 0.88)", "rgba(15, 23, 42, 0.12)", "#0f172a", "#475569", "#2563eb", "rgba(37, 99, 235, 0.12)"),
    "cinema": ("radial-gradient(circle at 50% 24%, #182232 0%, #0b0f17 64%, #05070b 100%)", "rgba(11, 15, 23, 0.86)", "rgba(226, 232, 240, 0.2)", "#f1f5f9", "#94a3b8", "#60a5fa", "rgba(96, 165, 250, 0.15)"),
}


def _esc_html(val: str) -> str:
    return html.escape(val, quote=True).replace("`", "&#96;")


def _esc_js(val: str) -> str:
    return json.dumps(val)[1:-1].replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")


def _find_headless_shell() -> str | None:
    bases: list[Path] = []
    pw_env = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "").strip()
    if pw_env:
        bases.append(Path(pw_env))
    bases.extend([
        Path("/usr/local/share/ms-playwright"),
        Path.home() / ".cache" / "hyperframes" / "chrome",
        Path.home() / ".cache" / "ms-playwright",
    ])
    for base in bases:
        if not base.is_dir():
            continue
        direct = base / "chrome-headless-shell"
        if direct.is_file() and os.access(direct, os.X_OK):
            return str(direct)
        try:
            for cand in sorted(base.glob("chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell"), reverse=True):
                if cand.is_file() and os.access(cand, os.X_OK):
                    return str(cand)
        except OSError:
            continue
    return None


def _motion_ff_tool(name: str) -> str | None:
    override = os.environ.get(f"HYPERFRAMES_{name.upper()}_PATH")
    if override is not None:
        # Never silently override a broken caller selection with a different build.
        candidate = override.strip()
    else:
        candidate = shutil.which(name)
    if not candidate or not os.path.isabs(candidate) or not os.access(candidate, os.X_OK):
        return None
    try:
        proc = subprocess.run([candidate, "-version"], capture_output=True, timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return candidate if proc.returncode == 0 and proc.stdout.startswith(f"{name} version ".encode()) else None


def _motion_preflight() -> dict:
    node_bin, node_ver = shutil.which("node"), None
    if node_bin:
        try:
            proc = subprocess.run([node_bin, "--version"], capture_output=True, text=True, timeout=5, check=False)
            node_ver = proc.stdout.strip().splitlines()[0] if proc.returncode == 0 and proc.stdout.strip() else None
        except OSError:
            node_ver = None
    chrome_path: str | None = None
    headless_shell = False
    browser_override = os.environ.get("HYPERFRAMES_BROWSER_PATH")
    if browser_override is None:
        browser_override = os.environ.get("CHROME_PATH")
    if browser_override is not None:
        cp = Path(browser_override.strip())
        if browser_override.strip() and cp.is_file() and os.access(cp, os.X_OK):
            chrome_path = str(cp)
            headless_shell = "headless-shell" in cp.name or "headless_shell" in str(cp)
    else:
        hs = _find_headless_shell()
        if hs:
            chrome_path = hs
            headless_shell = True
        else:
            chrome_path = next((shutil.which(c) for c in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser") if shutil.which(c)), None)
            if not chrome_path:
                chrome_path = next((f for f in ("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium") if Path(f).is_file() and os.access(f, os.X_OK)), None)
    ffmpeg_path, ffprobe_path = _motion_ff_tool("ffmpeg"), _motion_ff_tool("ffprobe")
    npx_path, hf_path = shutil.which("npx"), shutil.which("hyperframes")
    deps = {"node": node_ver, "chrome": chrome_path, "ffmpeg": ffmpeg_path,
            "ffprobe": ffprobe_path, "npx": npx_path or hf_path}
    missing = [key for key, path in deps.items() if not path]
    ready = len(missing) == 0
    guidance = (
        "HyperFrames (Apache-2.0) 渲染依赖已就绪（支持 chrome-headless-shell beginFrame 极速渲染）。"
        if ready and headless_shell
        else "HyperFrames (Apache-2.0) 渲染依赖已就绪。"
        if ready
        else f"缺少包装渲染依赖 ({', '.join(missing)})：请确认容器已安装 Node.js、无头 Chromium/Chrome、ffmpeg、ffprobe 与 hyperframes/npx (Apache-2.0)。"
    )
    return {
        "engine": {"name": "hyperframes", "license": "Apache-2.0", "cliPackage": "hyperframes"},
        "ready": ready, "missing": missing, "nodeVersion": node_ver, "chromePath": chrome_path,
        "headlessShell": headless_shell, "ffmpegPath": ffmpeg_path, "ffprobePath": ffprobe_path, "npxPath": npx_path,
        "hyperframesPath": hf_path, "guidance": guidance,
    }


def _motion_cli_prefix(preflight: dict) -> list[str]:
    if preflight.get("hyperframesPath"):
        return [str(preflight["hyperframesPath"])]
    return [str(preflight["npxPath"]), "--yes", "hyperframes"]


def _motion_run_env(preflight: dict) -> dict[str, str]:
    run_env = dict(os.environ)
    if preflight.get("chromePath"):
        run_env.setdefault("HYPERFRAMES_BROWSER_PATH", str(preflight["chromePath"]))
        run_env.setdefault("CHROME_PATH", str(preflight["chromePath"]))
    for name in ("ffmpeg", "ffprobe"):
        run_env[f"HYPERFRAMES_{name.upper()}_PATH"] = str(preflight[f"{name}Path"])
    return run_env


def _build_motion_files(*, template: str, title: str, subtitle: str | None, accent: str | None, metrics: list[tuple[str, str]], duration: float, width: int, height: int, fps: int, theme: str) -> tuple[str, str, str]:
    clean_title = title.strip()
    if not clean_title or len(clean_title) > 200:
        raise StudioFailure("STUDIO_INVALID_INPUT", "--title must be 1..200 non-empty characters")
    if not (0.5 <= duration <= 30.0):
        raise StudioFailure("STUDIO_INVALID_INPUT", "--duration must be between 0.5 and 30 seconds")
    if (width, height) not in MOTION_RESOLUTIONS:
        raise StudioFailure("STUDIO_INVALID_INPUT", f"unsupported resolution {width}x{height} (use 16:9, 9:16, or 1:1)")
    comp_id = f"hf-{template.replace('_', '-')}"
    bg, surface, border, ink, muted, acc_col, acc_soft = MOTION_THEMES[theme]
    t_html = _esc_html(clean_title)
    s_html = _esc_html(subtitle.strip()) if subtitle and subtitle.strip() else ""
    a_html = _esc_html(accent.strip()) if accent and accent.strip() else ""
    if template == "title_card":
        body = '<div class="hf-hero">' + (f'<div class="hf-eyebrow hf-anim-item">{a_html}</div>' if a_html else "") + f'<h1 class="hf-title hf-anim-item">{t_html}</h1><div class="hf-rule hf-anim-item"></div>' + (f'<p class="hf-subtitle hf-anim-item">{s_html}</p>' if s_html else "") + "</div>"
    elif template == "callout_card":
        body = '<div class="hf-callout-wrap"><div class="hf-callout-card hf-anim-item">' + (f'<span class="hf-pill hf-anim-item">{a_html}</span>' if a_html else "") + f'<h2 class="hf-callout-title hf-anim-item">{t_html}</h2>' + (f'<p class="hf-callout-sub hf-anim-item">{s_html}</p>' if s_html else "") + "</div></div>"
    elif template == "highlight_caption":
        body = '<div class="hf-caption-dock"><div class="hf-caption-bar hf-anim-item">' + (f'<span class="hf-caption-tag hf-anim-item">{a_html}</span>' if a_html else "") + f'<div class="hf-caption-copy"><div class="hf-caption-title hf-anim-item">{t_html}</div>' + (f'<div class="hf-caption-sub hf-anim-item">{s_html}</div>' if s_html else "") + "</div></div></div>"
    else:
        cards = "".join(f'<div class="hf-metric-card hf-anim-item"><div class="hf-metric-val">{_esc_html(v)}</div><div class="hf-metric-lbl">{_esc_html(k)}</div></div>' for k, v in metrics)
        body = '<div class="hf-data-panel"><div class="hf-data-head">' + (f'<div class="hf-eyebrow hf-anim-item">{a_html}</div>' if a_html else "") + f'<h2 class="hf-data-title hf-anim-item">{t_html}</h2>' + (f'<p class="hf-data-sub hf-anim-item">{s_html}</p>' if s_html else "") + "</div>" + (f'<div class="hf-metrics-grid">{cards}</div>' if cards else "") + "</div>"
    dur = round(duration, 3)
    enter_d, exit_d = round(min(0.55, dur * 0.35), 3), round(min(0.4, dur * 0.25), 3)
    exit_s = round(max(enter_d, dur - exit_d), 3)
    css = (
        f":root {{ --hf-bg:{bg}; --hf-surface:{surface}; --hf-border:{border}; --hf-ink:{ink}; --hf-muted:{muted}; --hf-accent:{acc_col}; --hf-accent-soft:{acc_soft}; --hf-font-sans: Noto Sans CJK SC, PingFang SC, sans-serif; }} "
        f"* {{ box-sizing:border-box; }} html, body {{ margin:0; width:{width}px; height:{height}px; overflow:hidden; background:#090d16; color:var(--hf-ink); font-family:var(--hf-font-sans); }} "
        f"#stage {{ position:relative; width:{width}px; height:{height}px; overflow:hidden; background:var(--hf-bg); }} .hf-safe {{ position:absolute; inset:0; padding:8%; display:flex; flex-direction:column; }} "
        ".hf-hero { margin:auto 0; max-width:84%; display:flex; flex-direction:column; gap:2vmin; } .hf-eyebrow { align-self:flex-start; padding:0.7vmin 1.8vmin; border-radius:999px; background:var(--hf-accent-soft); border:1px solid var(--hf-border); color:var(--hf-accent); font-size:2.8vmin; font-weight:600; } "
        ".hf-title { margin:0; font-size:6.8vmin; line-height:1.16; font-weight:700; } .hf-rule { width:9vmin; height:0.45vmin; border-radius:999px; background:var(--hf-accent); } "
        ".hf-subtitle, .hf-callout-sub, .hf-caption-sub, .hf-data-sub, .hf-metric-lbl { margin:0; font-size:2.9vmin; color:var(--hf-muted); } .hf-callout-wrap { margin-top:auto; display:flex; } "
        ".hf-callout-card { max-width:74%; padding:3.2vmin 3.8vmin; border-radius:2.2vmin; background:var(--hf-surface); border:1px solid var(--hf-border); border-left:0.6vmin solid var(--hf-accent); display:flex; flex-direction:column; gap:1.3vmin; } "
        ".hf-pill { align-self:flex-start; padding:0.55vmin 1.5vmin; border-radius:0.8vmin; background:var(--hf-accent-soft); color:var(--hf-accent); font-size:2.7vmin; font-weight:600; } .hf-callout-title { margin:0; font-size:4.4vmin; font-weight:700; } "
        ".hf-caption-dock { margin-top:auto; display:flex; justify-content:center; } .hf-caption-bar { display:inline-flex; align-items:center; gap:2vmin; max-width:90%; padding:1.8vmin 3vmin; border-radius:1.6vmin; background:var(--hf-surface); border:1px solid var(--hf-border); } "
        ".hf-caption-tag { padding:0.65vmin 1.5vmin; border-radius:0.9vmin; background:var(--hf-accent); color:#fff; font-size:2.7vmin; font-weight:700; } .hf-caption-title { font-size:3.5vmin; font-weight:700; } "
        ".hf-data-panel { margin:auto 0; display:flex; flex-direction:column; gap:3.2vmin; } .hf-data-title { margin:0; font-size:5.2vmin; font-weight:700; } "
        ".hf-metrics-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(22vmin, 1fr)); gap:2.2vmin; } .hf-metric-card { padding:2.6vmin 2.8vmin; border-radius:1.8vmin; background:var(--hf-surface); border:1px solid var(--hf-border); display:flex; flex-direction:column; gap:0.9vmin; } .hf-metric-val { font-size:5vmin; font-weight:700; color:var(--hf-accent); }"
    )
    html_doc = (
        f'<!doctype html>\n<html lang="zh-CN">\n<head>\n  <meta charset="utf-8" />\n  <meta name="viewport" content="width={width}, height={height}" />\n  <title>{t_html}</title>\n'
        f'  <script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js"></script>\n  <style>{css}</style>\n</head>\n<body>\n'
        f'  <div id="stage" data-composition-id="{_esc_html(comp_id)}" data-start="0" data-width="{width}" data-height="{height}" data-duration="{dur}" data-fps="{fps}">\n'
        f'    <section id="hf-scene-root" class="hf-safe clip" data-start="0" data-duration="{dur}" data-track-index="0">{body}</section>\n  </div>\n'
        f'  <script>\n    (function () {{\n      var compId = "{_esc_js(comp_id)}";\n      var nodes = Array.prototype.slice.call(document.querySelectorAll(".hf-anim-item"));\n      window.__timelines = window.__timelines || {{}};\n'
        f'      if (window.gsap && typeof window.gsap.timeline === "function") {{\n        var tl = window.gsap.timeline({{ paused: true }});\n        if (nodes.length > 0) {{\n'
        f'          tl.fromTo(nodes, {{ y: 12, opacity: 0.92 }}, {{ y: 0, opacity: 1, duration: {enter_d}, stagger: 0.05, ease: "power3.out" }}, 0);\n'
        f'          if ({exit_d} > 0.05 && {exit_s} < {dur}) tl.to(nodes, {{ y: -10, opacity: 0.85, duration: {exit_d}, ease: "power2.in" }}, {exit_s});\n        }}\n        window.__timelines[compId] = tl;\n'
        f'      }} else {{\n        window.__timelines[compId] = {{ paused: true, duration: function () {{ return {dur}; }}, seek: function () {{ return this; }}, progress: function () {{ return this; }} }};\n      }}\n    }})();\n  </script>\n</body>\n</html>\n'
    )
    manifest = {
        "$schema": "https://hyperframes.heygen.com/schema/hyperframes.json",
        "engine": {"name": "hyperframes", "license": "Apache-2.0", "cliPackage": "hyperframes"},
        "entryFile": "index.html",
        "composition": {"id": comp_id, "template": template, "width": width, "height": height, "fps": fps, "durationSec": dur, "theme": theme, "safeAreaPct": 8},
        "paths": {"blocks": "compositions", "components": "compositions/components", "assets": "assets"},
    }
    return comp_id, html_doc, json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"


def _motion_render(preflight: dict, source: Path, target: Path, quality: str, fmt: str, fps: int | None,
                   *, locks: tuple[int, ...] = ()) -> None:
    argv = [*_motion_cli_prefix(preflight), "render", str(source), "--quality", quality,
            "--format", fmt, "--output", str(target)]
    if fps:
        argv.extend(["--fps", str(fps)])
    # Keep the serial lock through the renderer even if the queue worker dies.
    env = _motion_run_env(preflight)
    if locks:
        env.pop(TOKEN_ENV, None)
        env.pop(AUTH_FILE_ENV, None)
    with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                          env=env, start_new_session=bool(locks), pass_fds=locks) as proc:
        try:
            stdout, stderr = proc.communicate(timeout=1800 if locks else 300)
        except subprocess.TimeoutExpired:
            if locks:
                os.killpg(proc.pid, signal.SIGKILL)
            else:
                proc.kill()
            proc.wait()
            raise StudioFailure("STUDIO_MOTION_RENDER_TIMEOUT", "HyperFrames render timed out") from None
        if proc.returncode or not target.is_file():
            detail = (stderr or stdout or f"exit {proc.returncode}").strip()[-600:]
            raise StudioFailure("STUDIO_MOTION_RENDER_FAILED", f"HyperFrames render failed: {detail}")


def _motion_source(source: Path, snapshot: Path | None = None) -> str:
    """Fingerprint a self-contained project. Render a verified copy, never a mutable queue entry."""
    if source.resolve() != source or not (source / "index.html").is_file():
        raise StudioFailure("STUDIO_INVALID_INPUT", "A local HyperFrames project with index.html is required")
    h = hashlib.sha256()
    for base, dirs, files, fd in os.fwalk(source):
        dirs[:] = sorted(set(dirs) - {".git", ".hyperframes"})  # HyperFrames writes its own history
        rel = Path(base).relative_to(source)
        if snapshot:
            (snapshot / rel).mkdir(exist_ok=True)
        for name in dirs:
            if not stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                raise StudioFailure("STUDIO_INVALID_INPUT", "Queued projects cannot contain symlinks")
        for name in sorted(files):
            if not stat.S_ISREG(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                raise StudioFailure("STUDIO_INVALID_INPUT", "Queued projects require regular files")
            with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as src:
                digest = hashlib.sha256()
                with (snapshot / rel / name).open("xb") if snapshot else nullcontext() as dst:
                    for chunk in iter(lambda: src.read(1024 * 1024), b""):
                        digest.update(chunk)
                        if snapshot:
                            dst.write(chunk)
            h.update(os.fsencode(rel / name) + b"\0" + digest.digest())
    return h.hexdigest()


def _motion_digest(video: Path, fmt: str) -> str:
    with os.fdopen(os.open(video, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as fh:
        if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode) or detect_upload_mime(Path("video"), fh.read(128)) != "video/" + fmt:
            raise StudioFailure("STUDIO_MOTION_RENDER_FAILED", "Unexpected video format")
        fh.seek(0)
        digest = hashlib.sha256()
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
        return digest.hexdigest()


def _motion_save(path: Path, job: dict, status: str, **updates) -> None:
    job.update(status=status, updatedAt=int(time.time()), **updates)
    _save_pending(path, job)


def _save_pending(path: Path, job: dict) -> None:
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as fh:
        json.dump(job, fh)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(fh.name, path)
    fd = os.open(path.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)  # upload intent must survive a crash before the POST
    finally:
        os.close(fd)


def _motion_lock(path: Path, *, wait: bool = False):
    fh = os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), "r+b")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        return fh
    except BlockingIOError:
        fh.close()
        return None


def _motion_worker(path: Path, job: dict, target: Path, preflight: dict, lease: int) -> None:
    req = job["request"]
    try:
        with _motion_lock(path.parent / "render.lock", wait=True) as serial:
            _motion_save(path, job, "running", startedAt=int(time.time()))
            with tempfile.TemporaryDirectory(dir=path.parent) as snapshot, \
                    tempfile.TemporaryDirectory(dir=target.parent, prefix=".motion-") as stage:
                if _motion_source(Path(req["dir"]), Path(snapshot)) != req["sourceSha"]:
                    raise StudioFailure("STUDIO_MOTION_SOURCE_CHANGED", "Project changed while queued")
                video = Path(stage) / target.name
                _motion_render(preflight, Path(snapshot), video, req["quality"], req["format"], req["fps"],
                               locks=(lease, serial.fileno()))
                if not stat.S_ISREG(video.lstat().st_mode) or video.stat().st_nlink != 1:
                    raise StudioFailure("STUDIO_MOTION_RENDER_FAILED", "Invalid render output")
                # Persist the checksum before no-clobber publication, so a local result is
                # recoverable even if interrupted between linking it and saving the receipt.
                _motion_save(path, job, "running", outputSha256=_motion_digest(video, req["format"]))
                os.link(video, target, follow_symlinks=False)
                job.update(outputPath=str(target))
                if req["projectId"]:
                    _motion_save(path, job, "uploading", uploadStarted=True)
                    asset = upload_file(req["projectId"], str(video))
                    if not asset.get("id") or asset.get("blobSha") != job["outputSha256"]:
                        raise StudioFailure("STUDIO_RESULT_UNCONFIRMED", "Upload receipt did not match the render")
                    job.update(assetId=asset["id"], blobSha=asset["blobSha"])
                _motion_save(path, job, "succeeded")
    except Exception as exc:
        # Never persist arbitrary child stderr, request bodies, tokens or signed URLs.
        code = exc.code if isinstance(exc, StudioFailure) else "STUDIO_MOTION_QUEUE_ERROR"
        _motion_save(path, job, "failed", code=code)


def _motion_dispatch(path: Path, job: dict, target: Path, lease: int) -> None:
    if os.path.lexists(target):
        raise StudioFailure("STUDIO_INVALID_INPUT", "Queued renders require a new output file")
    preflight = _motion_preflight()
    if not preflight["ready"]:
        raise StudioFailure("STUDIO_MOTION_DEPS_MISSING", preflight["guidance"], missing=preflight["missing"])
    credentials = auth() if job["request"]["projectId"] else None
    # Bound detached waiters per container. A waiting job keeps only its own invocation's
    # credentials and toolchain in memory; no background scan/replay under another caller.
    for i in range(16):
        slot = _motion_lock(path.parent / f"slot-{i}.lock")
        if slot:
            break
    else:
        raise StudioFailure("STUDIO_MOTION_QUEUE_FULL", "Local render queue full", retryable=True)
    with slot:
        _motion_save(path, job, "queued", queuedAt=int(time.time()))
        ready, notify = os.pipe()
        if os.fork() == 0:
            try:
                os.setsid()
                with open(os.devnull, "r+b") as null:
                    for fd in range(3):
                        os.dup2(null.fileno(), fd)
                # Drop the dispatch gate, shell pipes and any unrelated caller locks.
                first = 3
                for fd in sorted((slot.fileno(), lease, notify)):
                    os.closerange(first, fd)
                    first = fd + 1
                os.closerange(first, os.sysconf("SC_OPEN_MAX"))
                if credentials:
                    os.environ[MASTER_ENV], os.environ[TOKEN_ENV] = credentials
                os.write(notify, b"1")
                os.close(notify)
                _motion_worker(path, job, target, preflight, lease)
            finally:
                os._exit(0)
        os.close(notify)
        with os.fdopen(ready, "rb") as signal_pipe:
            if not signal_pipe.read(1):
                raise StudioFailure("STUDIO_MOTION_QUEUE_ERROR", "Worker did not detach", jobId=job["jobId"])


def _motion_queue(ns: argparse.Namespace) -> dict:
    root = Path.home() / ".openclaude" / "studio-motion"
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if root.resolve() != root or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise StudioFailure("STUDIO_MOTION_QUEUE_ERROR", "A private local queue directory is required")
    out = resolve_out_dir().resolve()
    submitting = ns.motion_action == "render"
    if submitting:
        source = Path(ns.dir).expanduser().resolve()
        take = ns.take if ns.take is not None else 1
        dest = Path(ns.out).expanduser() if ns.out else None
        if take < 1 or out.is_relative_to(source) or root.is_relative_to(source) or source.is_relative_to(root):
            raise StudioFailure("STUDIO_INVALID_INPUT", "Use an isolated project directory and positive --take")
        if dest and (".." in dest.parts or dest.parent.resolve() != out or dest.suffix != "." + ns.format):
            raise StudioFailure("STUDIO_INVALID_INPUT", "--out must be a matching video directly in generated/")
        req = {"dir": str(source), "sourceSha": _motion_source(source), "quality": ns.quality,
               "format": ns.format, "fps": ns.fps, "take": take, "outDir": str(out),
               "name": dest.name if dest else None,
               "projectId": _studio_uuid(ns.project, "--project") if ns.project else None}
        job_id = hashlib.sha256(json.dumps(req, sort_keys=True).encode()).hexdigest()
    else:
        job_id = ns.job_id
        if not SHA_RE.fullmatch(job_id):
            raise StudioFailure("STUDIO_INVALID_INPUT", "Invalid motion job ID")
    path = root / f"{job_id}.json"
    with _motion_lock(root / "dispatch.lock", wait=True):
        exists = os.path.lexists(path)
        if not exists and not submitting:
            raise StudioFailure("STUDIO_MOTION_JOB_NOT_FOUND", "Unknown local render job")
        # Test ownership before reading the receipt: an owner exiting between read
        # and lock acquisition must never turn its just-finished POST into a retry.
        with (_motion_lock(root / f"{job_id}.lock") or nullcontext()) as lease:
            if exists:
                with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as fh:
                    job = json.loads(fh.read(65536))
                req = job["request"]
                if job["jobId"] != job_id or hashlib.sha256(json.dumps(req, sort_keys=True).encode()).hexdigest() != job_id:
                    raise StudioFailure("STUDIO_MOTION_QUEUE_ERROR", "Mismatched job receipt")
            else:
                job = {"jobId": job_id, "request": req}
            fmt = req["format"]
            name = req["name"] or f"motion-{job_id[:24]}.{fmt}"
            if (req["outDir"] != str(out) or Path(name).name != name or Path(name).suffix != "." + fmt
                    or fmt not in ("mp4", "webm") or req["quality"] not in ("draft", "looks", "delivery")
                    or req["fps"] not in (None, 24, 25, 30)):
                raise StudioFailure("STUDIO_MOTION_QUEUE_ERROR", "Invalid render request or different output root")
            if req["projectId"]:
                _studio_uuid(req["projectId"], "--project")
            target = out / name
            if exists and lease and job["status"] in ("queued", "running", "uploading"):
                job.update(status="interrupted", interruptedDuring=job["status"])
            resumable = bool(lease and job.get("status") == "interrupted" and not job.get("uploadStarted")
                             and job["interruptedDuring"] in ("queued", "running") and not os.path.lexists(target))
            if ns.motion_action == "resume":
                if not resumable:
                    raise StudioFailure("STUDIO_MOTION_NOT_RESUMABLE", "Only interrupted local renders can resume")
                if _motion_source(Path(req["dir"])) != req["sourceSha"]:
                    raise StudioFailure("STUDIO_MOTION_SOURCE_CHANGED", "Original project has changed")
                job = {"jobId": job_id, "request": req}
            if not exists or ns.motion_action == "resume":
                if not lease:
                    raise StudioFailure("STUDIO_MOTION_QUEUE_ERROR", "Job lease unavailable")
                _motion_dispatch(path, job, target, lease.fileno())
                resumable = False
    job.pop("outputPath", None)
    if job.get("outputSha256"):
        try:
            job["outputAvailable"] = _motion_digest(target, fmt) == job["outputSha256"]
        except (OSError, StudioFailure):
            job["outputAvailable"] = False
        if job["outputAvailable"]:
            job["outputPath"] = str(target)
    if job["status"] in ("queued", "running", "uploading"):
        job["elapsedSec"] = max(0, int(time.time()) - job["queuedAt"])
    return {"ok": True, **job, "projectId": req["projectId"], "canResume": resumable,
            "reused": submitting and exists}


def cmd_motion(ns: argparse.Namespace) -> None:
    if ns.motion_action in ("status", "resume") or getattr(ns, "queue", False):
        try:
            job = _motion_queue(ns)
        except (OSError, ValueError, KeyError, TypeError) as exc:
            raise StudioFailure("STUDIO_MOTION_QUEUE_ERROR", f"Cannot open render queue: {exc}") from None
        summary = f"jobId={job['jobId']} status={job['status']}"
        for key in ("outputPath", "assetId", "blobSha", "code"):
            if job.get(key):
                summary += f"\n{key}={job[key]}"
        if job["canResume"]:
            summary += f"\noc-studio motion resume {job['jobId']}"
        emit(job, summary, ns.json)
        return
    if ns.motion_action == "preflight":
        info = _motion_preflight()
        status_label = "READY" if info["ready"] else f"MISSING ({', '.join(info['missing'])})"
        browser_tag = f"{info['chromePath']} (headless-shell)" if info["chromePath"] and info.get("headlessShell") else (info["chromePath"] or "missing")
        summary = f"HyperFrames (Apache-2.0) preflight: {status_label}\n- node: {info['nodeVersion'] or 'missing'} | browser: {browser_tag} | ffmpeg: {info['ffmpegPath'] or 'missing'} | ffprobe: {info['ffprobePath'] or 'missing'} | hyperframes: {info['hyperframesPath'] or info['npxPath'] or 'missing'}\n- guidance: {info['guidance']}"
        emit(info, summary, ns.json)
        return
    if ns.motion_action == "scaffold":
        metrics: list[tuple[str, str]] = []
        for raw_m in ns.metric or []:
            k, sep, v = str(raw_m).partition("=")
            if not sep or not k.strip() or not v.strip():
                raise StudioFailure("STUDIO_INVALID_INPUT", f"invalid --metric {raw_m!r}; expected key=value")
            metrics.append((k.strip()[:80], v.strip()[:80]))
        if len(metrics) > 8:
            raise StudioFailure("STUDIO_INVALID_INPUT", "at most 8 --metric items are supported")
        comp_id, html_doc, manifest_text = _build_motion_files(template=ns.template, title=ns.title, subtitle=ns.subtitle, accent=ns.accent, metrics=metrics, duration=ns.duration, width=ns.width, height=ns.height, fps=ns.fps, theme=ns.theme)
        out_dir = Path(ns.out_dir).expanduser().resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        html_path, manifest_path = out_dir / "index.html", out_dir / "hyperframes.json"
        html_path.write_text(html_doc, encoding="utf-8")
        manifest_path.write_text(manifest_text, encoding="utf-8")
        res = {"ok": True, "engine": "hyperframes", "license": "Apache-2.0", "compositionId": comp_id, "template": ns.template, "outDir": str(out_dir), "htmlPath": str(html_path), "manifestPath": str(manifest_path), "width": ns.width, "height": ns.height, "fps": ns.fps, "durationSec": round(ns.duration, 3), "theme": ns.theme}
        emit(res, f"已生成 HyperFrames 包装工程 ({comp_id}): {html_path}", ns.json)
        return
    if ns.motion_action == "check":
        if str(ns.dir).startswith("-"):
            raise StudioFailure("STUDIO_INVALID_INPUT", "paths must not start with '-'")
        proj_dir = Path(ns.dir).expanduser().resolve()
        if not proj_dir.is_dir() or not (proj_dir / "index.html").is_file():
            raise StudioFailure("STUDIO_INVALID_INPUT", f"HyperFrames project index.html not found in: {proj_dir}")
        preflight = _motion_preflight()
        if not preflight["ready"]:
            raise StudioFailure("STUDIO_MOTION_DEPS_MISSING", preflight["guidance"], missing=preflight["missing"], preflight=preflight)
        argv = [*_motion_cli_prefix(preflight), "check", str(proj_dir)]
        if ns.snapshots:
            argv.append("--snapshots")
        proc = subprocess.run(argv, capture_output=True, text=True, check=False, env=_motion_run_env(preflight), timeout=180)
        output_text = (proc.stdout or proc.stderr or "").strip()
        if proc.returncode != 0:
            raise StudioFailure("STUDIO_MOTION_CHECK_FAILED", f"HyperFrames check failed: {output_text[-600:]}")
        out_data = {
            "ok": True, "engine": "hyperframes", "license": "Apache-2.0",
            "dir": str(proj_dir), "snapshots": bool(ns.snapshots),
            "headlessShell": bool(preflight.get("headlessShell")),
            "summary": output_text[-2000:],
        }
        emit(out_data, output_text or f"HyperFrames check passed: {proj_dir}", ns.json)
        return
    if ns.motion_action == "render":
        if ns.take is not None:
            raise StudioFailure("STUDIO_INVALID_INPUT", "--take requires --queue")
        if str(ns.dir).startswith("-") or (ns.out and str(ns.out).startswith("-")):
            raise StudioFailure("STUDIO_INVALID_INPUT", "paths must not start with '-'")
        proj_dir = Path(ns.dir).expanduser().resolve()
        if not proj_dir.is_dir() or not (proj_dir / "index.html").is_file():
            raise StudioFailure("STUDIO_INVALID_INPUT", f"HyperFrames project index.html not found in: {proj_dir}")
        preflight = _motion_preflight()
        if not preflight["ready"]:
            raise StudioFailure("STUDIO_MOTION_DEPS_MISSING", preflight["guidance"], missing=preflight["missing"], preflight=preflight)
        fmt = getattr(ns, "format", "mp4") or "mp4"
        out_path = Path(ns.out).expanduser().resolve() if ns.out else (resolve_out_dir(None) / f"motion-{int(time.time())}-{uuid.uuid4().hex[:8]}.{fmt}").resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        _motion_render(preflight, proj_dir, out_path, ns.quality, fmt, ns.fps)
        out_data: dict = {
            "ok": True, "engine": "hyperframes", "license": "Apache-2.0",
            "dir": str(proj_dir), "quality": ns.quality, "format": fmt,
            "headlessShell": bool(preflight.get("headlessShell")),
            "outputPath": str(out_path),
        }
        lines = [f"渲染完成: {out_path}"]
        if ns.project:
            asset = upload_file(ns.project, str(out_path))
            out_data.update({"projectId": ns.project, "assetId": asset["id"], "blobSha": asset.get("blobSha"), "asset": asset})
            lines.append(f"已上传至项目 {ns.project}: assetId={asset['id']} blobSha={asset.get('blobSha')}")
        emit(out_data, "\n".join(lines), ns.json)


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="Output machine-readable JSON")

    wait_opts = argparse.ArgumentParser(add_help=False)
    wait_opts.add_argument("--wait", action="store_true", help="Wait for completion")
    wait_opts.add_argument("--download", action="store_true", help="Wait and download outputs to generated/")
    wait_opts.add_argument("--timeout", type=int, default=300, help="Wait timeout seconds (default 300)")
    wait_opts.add_argument("--out-dir", help="Download directory (default /home/agent/.openclaude/generated)")

    parser = argparse.ArgumentParser(
        prog="oc-studio",
        description="OpenClaude Media Studio CLI — projects, DAG workflows, media generation & export",
    )
    parser.add_argument("--json", action="store_true", default=False, help="Output machine-readable JSON")
    subparsers = parser.add_subparsers(dest="command", required=True)

    p = subparsers.add_parser("status", parents=[common], help="Check Media Studio status, providers & templates")
    p.set_defaults(func=cmd_status)

    p = subparsers.add_parser("projects", parents=[common], help="List Media Studio projects")
    p.add_argument("--limit", type=int)
    p.add_argument("--before")
    p.set_defaults(func=cmd_projects)

    p = subparsers.add_parser("create", parents=[common], help="Create a Media Studio project (optionally apply template)")
    p.add_argument("--title")
    p.add_argument("--brief")
    p.add_argument("--aspect", choices=("16:9", "9:16", "1:1"))
    p.add_argument("--target-sec", type=int)
    p.add_argument("--budget", type=int)
    p.add_argument("--autonomy", choices=("max", "confirm"))
    p.add_argument("--template", help="Workflow template ID to apply immediately")
    p.set_defaults(func=cmd_create)

    p = subparsers.add_parser("inspect", parents=[common], help="Inspect project details, workflow & takes")
    p.add_argument("project_id")
    p.add_argument("--wait", type=int, default=0, help="Long-poll seconds (0..25)")
    p.set_defaults(func=cmd_inspect)

    p = subparsers.add_parser("update", parents=[common], help="Update project metadata/settings")
    p.add_argument("project_id")
    p.add_argument("--title")
    p.add_argument("--brief")
    p.add_argument("--aspect", choices=("16:9", "9:16", "1:1"))
    p.add_argument("--target-sec", type=int)
    p.add_argument("--budget", type=int)
    p.add_argument("--autonomy", choices=("max", "confirm"))
    p.add_argument("--director-model")
    p.add_argument("--cast-file", help="Replace project cast from a JSON array (requires --expected-rev)")
    p.add_argument("--expected-rev", type=int)
    p.set_defaults(func=cmd_update)

    p = subparsers.add_parser("delete", parents=[common], help="Delete a Media Studio project")
    p.add_argument("project_id")
    p.set_defaults(func=cmd_delete)

    p = subparsers.add_parser("lifecycle", parents=[common], help="Run project lifecycle action (start/approve/pause/resume/cancel)")
    p.add_argument("action", choices=("start", "approve", "pause", "resume", "cancel"))
    p.add_argument("project_id")
    p.set_defaults(func=cmd_lifecycle)

    p_tpl = subparsers.add_parser("templates", parents=[common], help="Manage workflow templates")
    tpl_sub = p_tpl.add_subparsers(dest="tpl_action", required=True)
    pt = tpl_sub.add_parser("list", parents=[common], help="List built-in and custom templates")
    pt.set_defaults(func=cmd_templates)
    pt = tpl_sub.add_parser("save", parents=[common], help="Save a reusable workflow template")
    pt.add_argument("--name", required=True)
    pt.add_argument("--description")
    pt.add_argument("--category")
    pt.add_argument("--project")
    pt.add_argument("--graph-json")
    pt.set_defaults(func=cmd_templates)
    pt = tpl_sub.add_parser("delete", parents=[common], help="Delete a custom template")
    pt.add_argument("template_id")
    pt.set_defaults(func=cmd_templates)

    p_wf = subparsers.add_parser("workflow", parents=[common], help="Inspect, patch, apply template, or run DAG workflow")
    wf_sub = p_wf.add_subparsers(dest="wf_action", required=True)
    pw = wf_sub.add_parser("get", parents=[common], help="Get project workflow graph")
    pw.add_argument("project_id")
    pw.set_defaults(func=cmd_workflow)
    pw = wf_sub.add_parser("patch", parents=[common], help="Patch workflow nodes/edges/timeline")
    pw.add_argument("project_id")
    pw.add_argument("--patch-json")
    pw.add_argument("--patch-file")
    pw.set_defaults(func=cmd_workflow)
    pw = wf_sub.add_parser("apply-template", parents=[common], help="Apply workflow template to project")
    pw.add_argument("project_id")
    pw.add_argument("template_id")
    pw.add_argument("--append", action="store_true", help="Append instead of replacing graph")
    pw.set_defaults(func=cmd_workflow)
    pw = wf_sub.add_parser("run", parents=[common, wait_opts], help="Run DAG workflow nodes")
    pw.add_argument("project_id")
    pw.add_argument("--mode", choices=("dirty", "single", "downstream"), default="dirty")
    pw.add_argument("--node", help="Target node ID")
    pw.add_argument("--nodes", help="Comma-separated node IDs")
    pw.add_argument("--receipt-only", action="store_true", help="Look up the original request; never submit a run")
    pw.add_argument("--expected-revision", help="Require this saved cut revision for one compose node")
    pw.add_argument("--operation-id", help="Idempotency UUID for this exact run; not a user confirmation")
    pw.add_argument("--restrict-to-node-ids", action="store_true", help="Dirty mode: refuse to expand beyond explicit node IDs")
    pw.set_defaults(func=cmd_workflow)
    pw = wf_sub.add_parser("select-take", parents=[common], help="Adopt a take on a workflow node")
    pw.add_argument("project_id")
    pw.add_argument("node_id")
    pw.add_argument("take_id")
    pw.set_defaults(func=cmd_workflow)

    p = subparsers.add_parser("image", parents=[common, wait_opts], help="Generate or edit an image via Studio DAG")
    p.add_argument("prompt")
    p.add_argument("--project")
    p.add_argument("--model")
    p.add_argument("--provider")
    p.add_argument("--aspect", default="16:9", choices=("16:9", "9:16", "1:1", "4:3", "3:4"))
    p.add_argument("--ref", action="append", help="Reference image path (repeatable)")
    p.add_argument("--cast", action="append", help="Project character ID[:stage] to bind (repeatable)")
    p.add_argument("--resume-only", action="store_true", help="Wait on an interrupted identical shortcut, never submit")
    p.set_defaults(func=cmd_image)

    p = subparsers.add_parser("video", parents=[common, wait_opts], help="Generate a video (t2v/i2v/first+end/ref) via Studio DAG")
    p.add_argument("prompt")
    p.add_argument("--project")
    p.add_argument("--model")
    p.add_argument("--provider")
    p.add_argument("--aspect", default="16:9", choices=("16:9", "9:16", "1:1"))
    p.add_argument("--duration", type=int, help="Seconds (default: selected model’s duration)")
    p.add_argument("--image", help="First frame image path")
    p.add_argument("--end-frame", help="End frame image path")
    p.add_argument("--ref", action="append", help="Reference image path (repeatable)")
    p.add_argument("--cast", action="append", help="Project character ID[:stage] to bind (repeatable)")
    p.add_argument("--resume-only", action="store_true", help="Wait on an interrupted identical shortcut, never submit")
    p.set_defaults(func=cmd_video)

    p = subparsers.add_parser(
        "voices",
        parents=[common],
        help="Browse or semantically search voices across MiniMax (327+ & custom), Gemini (30), OpenAI (13) & Edge",
    )
    p.add_argument("--query", "-q", help="Semantic or keyword query (Chinese/English, <=200 chars)")
    p.add_argument(
        "--channel",
        default="all",
        choices=("all", "minimax", "gemini", "openai", "edge"),
        help="Filter by voice channel (default: all)",
    )
    p.add_argument("--limit", type=int, help="Max results (1..500; default 20 with --query, 500 without)")
    p.add_argument(
        "--include-unavailable",
        action="store_true",
        help="Include channels that are currently not ready/configured",
    )
    p.set_defaults(func=cmd_voices)

    p = subparsers.add_parser(
        "tts",
        parents=[common, wait_opts],
        help="Generate narration/voiceover via --channel minimax|gemini|openai|edge|sound (use 'oc-studio voices' to find voices)",
    )
    p.add_argument("text")
    p.add_argument("--project")
    p.add_argument(
        "--channel",
        choices=("gemini", "openai", "edge", "minimax", "sound"),
        help="Voice channel: minimax | gemini | openai | edge | sound",
    )
    p.add_argument("--seconds", type=int, help="Sound only: target duration, 1..60 seconds")
    p.add_argument("--voice", help="Voice ID / name (run 'oc-studio voices --query ...' to browse or search)")
    p.add_argument("--style")
    p.add_argument("--speed", type=float)
    p.add_argument("--cast", action="append", help="Speak this line in the project's ID[:stage] voice; --download to audition")
    p.add_argument("--resume-only", action="store_true", help="Wait on an interrupted identical shortcut, never submit")
    p.set_defaults(func=cmd_tts)

    p = subparsers.add_parser("dialogue", parents=[common, wait_opts], help="Generate Gemini A:/B: dual-speaker dialogue")
    p.add_argument("script", help="Dialogue script with A: and B: lines")
    p.add_argument("--project")
    p.add_argument("--voice")
    p.add_argument("--voice2")
    p.add_argument("--cast", action="append", help="Bind two Gemini ID[:stage] voices in A/B order (repeat twice)")
    p.add_argument("--style")
    p.add_argument("--shot")
    p.add_argument("--shared-audio", action="store_true")
    p.add_argument("--resume-only", action="store_true", help="Wait on an interrupted identical shortcut, never submit")
    p.set_defaults(func=cmd_dialogue)

    p = subparsers.add_parser("music", parents=[common, wait_opts], help="Generate AI original music (Flow Music / Lyria)")
    p.add_argument("prompt")
    p.add_argument("--project")
    p.add_argument("--channel", choices=("flow-music", "api", "sound"))
    p.add_argument("--seconds", type=int, help="Sound only: target duration, 1..60 seconds")
    p.add_argument("--style")
    p.add_argument("--bpm", type=int)
    p.add_argument("--lyrics")
    p.add_argument("--vocal", action="store_true")
    p.add_argument("--resume-only", action="store_true", help="Wait on an interrupted identical shortcut, never submit")
    p.set_defaults(func=cmd_music)

    p = subparsers.add_parser("music-search", parents=[common], help="Search platform or personal music library")
    p.add_argument("--provider", default="music-catalog")
    p.add_argument("--text")
    p.add_argument("--moods")
    p.add_argument("--genres")
    p.add_argument("--bpm-min", type=int)
    p.add_argument("--bpm-max", type=int)
    p.add_argument("--min-sec", type=int)
    p.add_argument("--max-sec", type=int)
    p.add_argument("--vocals", choices=("true", "false"))
    p.add_argument("--limit", type=int)
    p.add_argument("--cursor")
    p.set_defaults(func=cmd_music_search)

    p = subparsers.add_parser("music-use", parents=[common], help="Bind a library track to a project")
    p.add_argument("project_id")
    p.add_argument("track_id")
    p.add_argument("--provider", default="music-catalog")
    p.set_defaults(func=cmd_music_use)

    p = subparsers.add_parser("sfx", parents=[common, wait_opts], help="Generate AI sound effect (ElevenLabs or OpenAI Sound)")
    p.add_argument("prompt")
    p.add_argument("--project")
    p.add_argument("--seconds", type=int, default=5)
    p.add_argument("--channel", choices=("sound",), help="Use OpenAI Sound instead of the default provider")
    p.add_argument("--resume-only", action="store_true", help="Wait on an interrupted identical shortcut, never submit")
    p.set_defaults(func=cmd_sfx)

    p = subparsers.add_parser("ambient", parents=[common, wait_opts], help="Ambient audio (local by default; --channel sound uses a subscription)")
    p.add_argument("sound", choices=("rain", "wind", "sea", "chime", "impact"))
    p.add_argument("--project")
    p.add_argument("--seconds", type=int, default=5)
    p.add_argument("--channel", choices=("sound",), help="Use OpenAI Sound instead of the default provider")
    p.add_argument("--resume-only", action="store_true", help="Wait on an interrupted identical shortcut, never submit")
    p.set_defaults(func=cmd_ambient)

    p = subparsers.add_parser("voice-create", parents=[common], help="Design or clone a MiniMax custom voice")
    p.add_argument("--project")
    p.add_argument("--mode", required=True, choices=("design", "clone"))
    p.add_argument("--name", required=True)
    p.add_argument("--prompt")
    p.add_argument("--preview-text")
    p.add_argument("--sample-asset")
    p.add_argument("--sample-file")
    p.add_argument("--consent", action="store_true")
    p.add_argument("--wait", action="store_true")
    p.add_argument("--timeout", type=int, default=180)
    p.set_defaults(func=cmd_voice_create)

    p = subparsers.add_parser("stt", parents=[common], help="Extract timed subtitles from audio or video; check captionProof for optional Codex review")
    p.add_argument("--project")
    p.add_argument("--source-id")
    p.add_argument("--file")
    p.add_argument("--wait", action="store_true")
    p.add_argument("--timeout", type=int, default=180)
    p.set_defaults(func=cmd_stt)

    p = subparsers.add_parser("upscale", parents=[common, wait_opts], help="Upscale a Flow or local video/image (1080p/4k)")
    p.add_argument("--project")
    p.add_argument("--source-id")
    p.add_argument("--file")
    p.add_argument("--scale", default="1080p", choices=("1080p", "4k"))
    p.set_defaults(func=cmd_upscale)

    p = subparsers.add_parser("extract-frame", parents=[common, wait_opts], help="Extract last/first/middle/timestamp frame from a video (0 credits)")
    p.add_argument("project_id")
    p.add_argument("--video-node", help="Upstream video workflow node ID")
    p.add_argument("--blob-sha", help="Existing video blob sha256 in the project")
    p.add_argument("--position", default="last", choices=("last", "first", "middle", "timestamp"))
    p.add_argument("--offset-sec", type=float, default=0.08)
    p.add_argument("--time-sec", type=float, default=0.0)
    p.set_defaults(func=cmd_extract_frame)

    p = subparsers.add_parser("place", parents=[common], help="Place or remove an audio asset on the timeline")
    p.add_argument("project_id")
    p.add_argument("asset_id")
    p.add_argument("--shot")
    p.add_argument("--offset-sec", type=float, default=0.0)
    p.add_argument("--gain-db", type=float, default=0.0)
    p.add_argument("--remove", action="store_true")
    p.set_defaults(func=cmd_place)

    p = subparsers.add_parser("upload", parents=[common], help="Upload an image/video/audio file to a project")
    p.add_argument("project_id")
    p.add_argument("file")
    p.add_argument("--name")
    p.set_defaults(func=cmd_upload)

    p = subparsers.add_parser("master", parents=[common], help="Import an editable cut and its uploaded MP4 master atomically")
    p.add_argument("project_id")
    p.add_argument("--timeline-file", required=True, help="Timeline JSON (clips/audioTracks: nodeId + optional takeId, or assetId)")
    p.add_argument("--master-asset", required=True, help="Project upload UUID of the MP4 master")
    p.add_argument("--preview-asset", help="Project upload UUID of the MP4 preview")
    p.add_argument("--expected-revision", help="Current timeline revision UUID (required after the first edit)")
    p.add_argument("--pin", action="store_true", help="Also set this master as final delivery")
    p.add_argument("--previous-take", help="Existing pinned take UUID when explicitly replacing it with --pin")
    p.set_defaults(func=cmd_master)

    p = subparsers.add_parser("review-input", parents=[common], help="Prepare one verified project file for review (no inference)")
    p.add_argument("project_id")
    selection = p.add_mutually_exclusive_group(required=True)
    selection.add_argument("--node", action="append", metavar="ID", help="A current workflow node")
    selection.add_argument("--asset", action="append", metavar="ID", help="A project asset")
    p.set_defaults(func=cmd_review_input)

    p = subparsers.add_parser("review-copy", parents=[common], help="Prepare a byte-bounded local review video (no provider calls)")
    p.add_argument("file", help="MP4, MOV or WebM source; keep the original for delivery")
    p.set_defaults(func=cmd_review_copy)

    p = subparsers.add_parser("align", parents=[common], help="预览剧本、人声和 STT 对齐结果；仅显式 --apply 才保存")
    p.add_argument("project_id")
    p.add_argument("--script-file", required=True, help="UTF-8，每行 角色：台词")
    p.add_argument("--stt-asset", required=True, help="本项目 stt 的识别字幕 assetId")
    p.add_argument("--offset-sec", type=float, default=0, help="原声在成片时间轴的开始秒数，仅适用于连续不变速的原声")
    p.add_argument("--apply", metavar="PREVIEW_ID", help="复核整轨后，使用预览返回的 previewId 保存")
    p.add_argument("--replace-manual", action="store_true", help="明确允许替换本版手工字幕文字和时间；保留样式")
    p.set_defaults(func=cmd_align)

    p = subparsers.add_parser("analyze", parents=[common], help="Analyze media probe info & audio envelope trim points (0 credits)")
    p.add_argument("project_id")
    p.add_argument("--node", help="Workflow node ID to analyze")
    p.add_argument("--blob-sha", help="64-hex blob sha256 to analyze")
    p.add_argument("--buckets", type=int, help="Waveform envelope bucket count (1..4000)")
    p.set_defaults(func=cmd_analyze)

    p_tl = subparsers.add_parser("timeline", parents=[common], help="Inspect or update project editing timeline (clips & audioTracks)")
    tl_sub = p_tl.add_subparsers(dest="tl_action", required=True)
    ptl = tl_sub.add_parser("get", parents=[common], help="Get project timeline clips and audioTracks")
    ptl.add_argument("project_id")
    ptl.set_defaults(func=cmd_timeline)
    ptl = tl_sub.add_parser("set", parents=[common], help="Set project timeline via JSON string or file")
    ptl.add_argument("project_id")
    ptl.add_argument("--timeline-json", help="Timeline JSON object string")
    ptl.add_argument("--timeline-file", help="Path to timeline JSON file")
    ptl.add_argument("--expected-revision", help="Only update this current revision UUID")
    ptl.set_defaults(func=cmd_timeline)
    ptl = tl_sub.add_parser("restore", parents=[common], help="Restore a chosen cut against the current revision; does not render")
    ptl.add_argument("project_id")
    ptl.add_argument("--revision", required=True, help="Revision UUID to restore")
    ptl.add_argument("--expected-revision", required=True, help="Current revision UUID from timeline get")
    ptl.set_defaults(func=cmd_timeline)
    ptl = tl_sub.add_parser("dub", parents=[common], help="Adopt an auditioned TTS line without regenerating the video")
    ptl.add_argument("project_id")
    ptl.add_argument("--track", required=True, help="ID of the existing single-line voice track, or a new ID")
    ptl.add_argument("--node", required=True, help="Auditioned gen_tts node UUID")
    ptl.add_argument("--take", required=True, help="Take UUID actually auditioned")
    ptl.add_argument("--expected-revision", required=True, help="Current revision UUID from timeline get")
    ptl.add_argument("--start-sec", type=float, help="Required for new lines only")
    ptl.add_argument("--preview", action="store_true", help="Show old/new placement and overlaps without saving")
    ptl.add_argument("--allow-overlap", action="store_true", help="Allow intentional overlaps with voice tracks")
    ptl.set_defaults(func=cmd_dub)

    p_mo = subparsers.add_parser("motion", parents=[common], help="Apache-2.0 HyperFrames motion graphics workflow (preflight/scaffold/check/render/status/resume)")
    mo_sub = p_mo.add_subparsers(dest="motion_action", required=True)
    pmo = mo_sub.add_parser("preflight", parents=[common], help="Check local node, headless chrome/chromium, ffmpeg, ffprobe & hyperframes readiness")
    pmo.set_defaults(func=cmd_motion)
    pmo = mo_sub.add_parser("scaffold", parents=[common], help="Scaffold a self-contained HyperFrames HTML + manifest project")
    pmo.add_argument("--template", required=True, choices=("title_card", "callout_card", "highlight_caption", "data_card"))
    pmo.add_argument("--title", required=True)
    pmo.add_argument("--subtitle")
    pmo.add_argument("--accent")
    pmo.add_argument("--metric", action="append", help="Metric k=v pair for data_card (repeatable)")
    pmo.add_argument("--duration", type=float, default=4.0)
    pmo.add_argument("--width", type=int, default=1920)
    pmo.add_argument("--height", type=int, default=1080)
    pmo.add_argument("--fps", type=int, default=30, choices=(24, 25, 30))
    pmo.add_argument("--theme", default="dark", choices=("dark", "light", "cinema"))
    pmo.add_argument("--out-dir", required=True)
    pmo.set_defaults(func=cmd_motion)
    pmo = mo_sub.add_parser("check", parents=[common], help="Run HyperFrames lint, runtime, WCAG contrast & craft check on a project directory")
    pmo.add_argument("dir")
    pmo.add_argument("--snapshots", action="store_true", help="Capture frame snapshots during check")
    pmo.set_defaults(func=cmd_motion)
    pmo = mo_sub.add_parser("render", parents=[common], help="Render a HyperFrames project directory to MP4/WebM (optionally upload to project)")
    pmo.add_argument("dir")
    pmo.add_argument("--quality", default="looks", choices=("draft", "looks", "delivery"))
    pmo.add_argument("--format", default="mp4", choices=("mp4", "webm"))
    pmo.add_argument("--fps", type=int, choices=(24, 25, 30))
    pmo.add_argument("--out", help="Target output video path")
    pmo.add_argument("--project", help="Optional project ID to auto-upload rendered video")
    pmo.add_argument("--queue", action="store_true", help="Detach and serialize locally; --out must be a new file in generated/")
    pmo.add_argument("--take", type=int, help="Explicit new queued take (default 1); same input and take reuse a receipt")
    pmo.set_defaults(func=cmd_motion)
    for action, help_text in (("status", "Look up a queued render and its output"),
                              ("resume", "Resume only an interrupted local render; never repeat an upload")):
        pmo = mo_sub.add_parser(action, parents=[common], help=help_text)
        pmo.add_argument("job_id")
        pmo.set_defaults(func=cmd_motion)

    p = subparsers.add_parser("wait", parents=[common], help="Wait for project/node/asset tasks to settle")
    p.add_argument("project_id")
    target = p.add_mutually_exclusive_group()
    target.add_argument("--node", help="Wait for the selected version; pair with --run-id to require a specific run")
    target.add_argument("--asset")
    p.add_argument("--run-id", help="Require the node's successful output to match this workflow run")
    p.add_argument("--timeout", type=int, default=300)
    p.add_argument("--download", action="store_true")
    p.add_argument("--out-dir")
    p.set_defaults(func=cmd_wait)

    p = subparsers.add_parser("export", parents=[common, wait_opts], help="Export an existing edit in the chosen format")
    p.add_argument("project_id")
    p.add_argument("--resolution", default="1080p", choices=("1080p", "720p", "vertical"))
    p.add_argument("--subtitles", default="burn", choices=("burn", "srt", "none"))
    p.add_argument("--compose-node", help="Target compose_cut node UUID")
    p.add_argument("--revision", help="Require this timeline revision UUID")
    p.set_defaults(func=cmd_export)

    p = subparsers.add_parser("download", parents=[common], help="Download a Media Studio blob by sha256 to generated/")
    p.add_argument("sha")
    p.add_argument("--out-dir")
    p.add_argument("--filename")
    p.set_defaults(func=cmd_download)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    ns = parser.parse_args(argv)
    try:
        ns.func(ns)
        return 0
    except StudioFailure as exc:
        print(json.dumps(exc.payload, ensure_ascii=False), file=sys.stderr)
        return 1
    except json.JSONDecodeError as exc:
        err = StudioFailure("STUDIO_INVALID_JSON", f"invalid JSON input: {exc}")
        print(json.dumps(err.payload, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
