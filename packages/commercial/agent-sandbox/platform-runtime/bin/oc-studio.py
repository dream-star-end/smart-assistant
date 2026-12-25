#!/usr/bin/env python3
"""OpenClaude Media Studio CLI (`oc-studio`, OCV5-1392).

Drive the platform Media Studio (DAG workflow canvas, image/video/TTS/dialogue/
music/SFX/ambient/STT/upscale/voice-clone/export) directly from any conversation.
All billing, quotas, provider routing, and real-time canvas sync are handled by
the platform master via `/internal/v3/studio/*`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import time
import uuid
from pathlib import Path
from urllib import error, parse, request

# Pin to one finalized platform revision for the full invocation.
SELF_ROOT = Path(__file__).resolve().parent.parent

MASTER_ENV = "OPENCLAUDE_V3_MASTER_BASE_URL"
TOKEN_ENV = "OPENCLAUDE_V3_CONTAINER_TOKEN"
AUTH_FILES = (
    Path("/home/agent/.openclaude/container-auth.json"),
    Path.home() / ".openclaude" / "container-auth.json",
)
OUT_DIR_ENV = "OC_STUDIO_OUT_DIR"
DEFAULT_OUT_DIR = Path("/home/agent/.openclaude/generated")
INTERNAL_PREFIX = "/internal/v3/studio"

UPLOAD_CEILING_BYTES = 25 * 1024 * 1024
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
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
}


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
    for path in AUTH_FILES:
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
    raw_body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: int = 60,
    raw_response: bool = False,
):
    base, token = auth()
    req_headers: dict[str, str] = {"Authorization": f"Bearer {token}"}
    data: bytes | None = None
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
        raise StudioFailure(str(code), str(msg), retryable) from None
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
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return "audio/wav"
    if len(head) >= 3 and (head[:3] == b"ID3" or (head[0] == 0xFF and (head[1] & 0xE0) == 0xE0)):
        return "audio/mpeg"
    ext_mime = EXT_MIME.get(path.suffix.lower())
    if ext_mime:
        return ext_mime
    raise StudioFailure(
        "STUDIO_UNSUPPORTED_MEDIA",
        f"unsupported media type for upload (PNG/JPEG/WebP/MP3/WAV only): {path}",
    )


def upload_file(project_id: str, file_path: str, name: str | None = None) -> dict:
    p = Path(file_path).expanduser()
    if not p.is_file():
        raise StudioFailure("STUDIO_INVALID_INPUT", f"file not found: {p}")
    size = p.stat().st_size
    if size <= 0:
        raise StudioFailure("STUDIO_INVALID_INPUT", f"file is empty: {p}")
    if size > UPLOAD_CEILING_BYTES:
        raise StudioFailure("STUDIO_UPLOAD_TOO_LARGE", f"file exceeds 25 MB: {p}")
    data = p.read_bytes()
    mime = detect_upload_mime(p, data[:16])
    fname = parse.quote((name or p.name)[:200], safe="")
    res = call(
        "POST",
        f"/projects/{project_id}/uploads",
        raw_body=data,
        headers={"Content-Type": mime, "X-Filename": fname},
        timeout=180,
    )
    return res["asset"]


def resolve_out_dir(override: str | None = None) -> Path:
    raw = override or os.environ.get(OUT_DIR_ENV) or str(DEFAULT_OUT_DIR)
    out = Path(raw).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    return out


def download_blob(sha: str, out_dir: Path, filename: str | None = None) -> dict:
    clean_sha = sha.strip().lower()
    if not SHA_RE.match(clean_sha):
        raise StudioFailure("STUDIO_INVALID_INPUT", f"invalid blob sha256: {sha}")
    tmp: Path | None = None
    try:
        with call("GET", f"/blobs/{clean_sha}", timeout=300, raw_response=True) as resp:
            mime = str(resp.headers.get("Content-Type", "application/octet-stream")).split(";", 1)[0].strip().lower()
            hdr_sha = str(resp.headers.get("X-Content-SHA256", "")).strip().lower()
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


def wait_project(
    project_id: str,
    *,
    node_id: str | None = None,
    asset_id: str | None = None,
    export_wait: bool = False,
    timeout_sec: int = 300,
) -> dict:
    deadline = time.monotonic() + max(5, timeout_sec)
    last_view: dict = {}
    while True:
        remain = int(deadline - time.monotonic())
        poll = min(25, max(0, remain))
        view = call("GET", f"/projects/{project_id}?wait={poll}", timeout=poll + 30)
        last_view = view
        if node_id:
            node = find_node(view, node_id)
            if node and node.get("status") not in INFLIGHT_STATES and node.get("status") != "idle":
                return view
        elif asset_id:
            asset = find_asset(view, asset_id)
            if asset:
                meta = asset.get("meta") if isinstance(asset.get("meta"), dict) else {}
                st = str(meta.get("status") or "")
                if asset.get("blobSha") or st in ("succeeded", "failed", "canceled", "ready") or meta.get("cues"):
                    return view
        elif export_wait:
            finals = [
                t
                for t in (view.get("takes") or [])
                if isinstance(t, dict) and t.get("ownerKind") == "final"
            ]
            if finals and not any(t.get("status") in INFLIGHT_STATES for t in finals):
                return view
            if not is_project_inflight(view):
                return view
        else:
            if not is_project_inflight(view):
                return view
        if time.monotonic() >= deadline:
            return last_view


def collect_download_shas(
    view: dict,
    *,
    node_id: str | None = None,
    node_ids: list[str] | None = None,
    asset_id: str | None = None,
    export_only: bool = False,
) -> list[str]:
    shas: list[str] = []
    if node_id:
        node = find_node(view, node_id)
        if node:
            out = node.get("outputData") if isinstance(node.get("outputData"), dict) else {}
            sha = out.get("blobSha")
            if isinstance(sha, str) and SHA_RE.match(sha):
                shas.append(sha)
            elif node.get("activeTakeId"):
                for t in view.get("takes") or []:
                    if isinstance(t, dict) and t.get("id") == node.get("activeTakeId") and t.get("blobSha"):
                        shas.append(str(t["blobSha"]))
    elif node_ids is not None:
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
                sha = t.get("blobSha") if isinstance(t, dict) else None
            if isinstance(sha, str) and SHA_RE.match(sha) and sha not in shas:
                shas.append(sha)
    elif asset_id:
        asset = find_asset(view, asset_id)
        if asset and isinstance(asset.get("blobSha"), str) and SHA_RE.match(asset["blobSha"]):
            shas.append(asset["blobSha"])
    elif export_only:
        for t in view.get("takes") or []:
            if (
                isinstance(t, dict)
                and t.get("ownerKind") == "final"
                and t.get("status") == "succeeded"
                and isinstance(t.get("blobSha"), str)
                and SHA_RE.match(t["blobSha"])
            ):
                shas.append(t["blobSha"])
                break
    else:
        wf = view.get("workflow") if isinstance(view, dict) else None
        for n in (wf.get("nodes") or []) if isinstance(wf, dict) else []:
            out = n.get("outputData") if isinstance(n, dict) and isinstance(n.get("outputData"), dict) else {}
            sha = out.get("blobSha")
            if isinstance(sha, str) and SHA_RE.match(sha) and sha not in shas:
                shas.append(sha)
    return shas


def emit(data: dict, summary: str, as_json: bool) -> None:
    if as_json:
        print(json.dumps(data, ensure_ascii=False))
    else:
        print(summary)


def _run_node_shortcut(
    *,
    project_id: str | None,
    auto_title: str,
    aspect: str,
    node_kind: str,
    node_label: str,
    node_config: dict,
    input_files: list[tuple[str, str]] | None = None,
    wait: bool = False,
    download: bool = False,
    timeout_sec: int = 300,
    out_dir: str | None = None,
) -> dict:
    pid, created = ensure_project(project_id, auto_title, aspect=aspect)
    node_id = str(uuid.uuid4())
    upsert_nodes: list[dict] = []
    upsert_edges: list[dict] = []
    run_node_ids: list[str] = []

    y_cursor = 120
    for port, fpath in input_files or []:
        asset = upload_file(pid, fpath)
        src_id = str(uuid.uuid4())
        mime = str((asset.get("meta") or {}).get("mime") or "")
        media_kind = "audio" if mime.startswith("audio/") else "image"
        upsert_nodes.append(
            {
                "id": src_id,
                "kind": "source_asset",
                "label": str(asset.get("name") or Path(fpath).name)[:60],
                "position": {"x": 80, "y": y_cursor},
                "config": {
                    "assetId": asset["id"],
                    "blobSha": asset.get("blobSha") or "",
                    "mediaKind": media_kind,
                    "name": asset.get("name") or Path(fpath).name,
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
    run_res = call(
        "POST",
        f"/projects/{pid}/workflow/run",
        {"mode": "single" if not input_files else "downstream", "nodeId": run_node_ids[0], "nodeIds": run_node_ids},
    )

    result: dict = {
        "projectId": pid,
        "projectCreated": created,
        "nodeId": node_id,
        "kind": node_kind,
        "run": run_res,
    }
    if wait or download:
        view = wait_project(pid, node_id=node_id, timeout_sec=timeout_sec)
        node = find_node(view, node_id) or {}
        result["status"] = node.get("status")
        result["activeTakeId"] = node.get("activeTakeId")
        result["output"] = node.get("outputData")
        if node.get("lastError"):
            result["error"] = node.get("lastError")
        if node.get("status") == "failed":
            raise StudioFailure(
                "STUDIO_NODE_FAILED",
                str(node.get("lastError") or "workflow node failed"),
                projectId=pid,
                nodeId=node_id,
            )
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
) -> dict:
    pid, created = ensure_project(project_id, auto_title)
    body: dict = {"job": job, "confirmed": True}
    if shared_audio:
        body["sharedAudio"] = True
    submitted = call("POST", f"/projects/{pid}/creative", body)
    asset_id = str(submitted.get("assetId") or "")
    result: dict = {
        "projectId": pid,
        "projectCreated": created,
        "assetId": asset_id,
        "kind": job.get("kind"),
    }
    if wait or download:
        view = wait_project(pid, asset_id=asset_id, timeout_sec=timeout_sec)
        asset = find_asset(view, asset_id) or {}
        meta = asset.get("meta") if isinstance(asset.get("meta"), dict) else {}
        result["status"] = meta.get("status") or ("succeeded" if asset.get("blobSha") or meta.get("cues") else "running")
        result["blobSha"] = asset.get("blobSha")
        if meta.get("cues"):
            result["cues"] = meta["cues"]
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
    data = call("PATCH", f"/projects/{ns.project_id}", body)
    p = data.get("project") or {}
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
        run_res = call("POST", f"/projects/{ns.project_id}/workflow/run", body)
        out: dict = {"projectId": ns.project_id, "run": run_res}
        if ns.wait or ns.download:
            view = wait_project(ns.project_id, node_id=ns.node, timeout_sec=ns.timeout)
            out["workflow"] = view.get("workflow")
            ordered_ids = [
                str(x)
                for x in (run_res.get("orderedNodeIds") or [])
                if isinstance(x, str) and x
            ]
            target_ids = ordered_ids or ([ns.node] if ns.node else [])
            wf_nodes = ((view.get("workflow") or {}).get("nodes")) or []
            target_set = set(target_ids)
            failed_nodes = [
                {
                    "id": n.get("id"),
                    "kind": n.get("kind"),
                    "status": n.get("status"),
                    "error": n.get("lastError"),
                }
                for n in wf_nodes
                if isinstance(n, dict)
                and (not target_set or n.get("id") in target_set)
                and n.get("status") in ("failed", "canceled")
            ]
            if ns.download:
                shas = collect_download_shas(
                    view,
                    node_id=ns.node if not ordered_ids else None,
                    node_ids=ordered_ids if ordered_ids else None,
                )
                target_dir = resolve_out_dir(ns.out_dir)
                out["downloads"] = [download_blob(s, target_dir) for s in shas]
            if failed_nodes:
                first_err = next((f.get("error") for f in failed_nodes if f.get("error")), None)
                raise StudioFailure(
                    "STUDIO_WORKFLOW_RUN_FAILED",
                    str(first_err or f"{len(failed_nodes)} workflow node(s) failed or canceled"),
                    projectId=ns.project_id,
                    runId=run_res.get("runId"),
                    failedNodes=failed_nodes,
                )
        lines = [f"runId={run_res.get('runId')} queued={len(run_res.get('queuedNodeIds') or [])}"]
        for d in out.get("downloads") or []:
            lines.append(d["path"])
        emit(out, "\n".join(lines), ns.json)


def cmd_image(ns: argparse.Namespace) -> None:
    refs = [("image", p) for p in (ns.ref or [])]
    cfg: dict = {"prompt": ns.prompt, "aspect": ns.aspect, "mode": "i2i" if refs else "t2i"}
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
        download=ns.download,
        timeout_sec=ns.timeout,
        out_dir=ns.out_dir,
    )
    emit(res, _format_shortcut_summary(res), ns.json)


def cmd_video(ns: argparse.Namespace) -> None:
    inputs: list[tuple[str, str]] = []
    if ns.image:
        inputs.append(("image", ns.image))
    if ns.end_frame:
        inputs.append(("image_end", ns.end_frame))
    for p in ns.ref or []:
        inputs.append(("image_ref", p))
    mode = "i2v" if inputs else "t2v"
    cfg: dict = {
        "prompt": ns.prompt,
        "aspect": ns.aspect,
        "durationSec": ns.duration,
        "mode": mode,
    }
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


def cmd_tts(ns: argparse.Namespace) -> None:
    cfg: dict = {"text": ns.text, "channel": ns.channel}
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
        node_label=f"配音 ({ns.channel})",
        node_config=cfg,
        wait=ns.wait,
        download=ns.download,
        timeout_sec=ns.timeout,
        out_dir=ns.out_dir,
    )
    emit(res, _format_shortcut_summary(res), ns.json)


def cmd_dialogue(ns: argparse.Namespace) -> None:
    job: dict = {
        "kind": "dialogue",
        "prompt": ns.script,
        "voice": ns.voice,
        "voice2": ns.voice2,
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
        view = wait_project(pid, node_id=up_node_id, timeout_sec=ns.timeout)
        node = find_node(view, up_node_id) or {}
        out["node"] = node
        out["status"] = node.get("status")
        out["activeTakeId"] = node.get("activeTakeId")
        out["output"] = node.get("outputData")
        if node.get("status") in ("failed", "canceled"):
            raise StudioFailure(
                "STUDIO_NODE_FAILED",
                str(node.get("lastError") or f"upscale node {node.get('status')}"),
                projectId=pid,
                nodeId=up_node_id,
            )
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
        view = wait_project(pid, node_id=extract_id, timeout_sec=ns.timeout)
        node = find_node(view, extract_id) or {}
        out["node"] = node
        out["status"] = node.get("status")
        out["activeTakeId"] = node.get("activeTakeId")
        out["output"] = node.get("outputData")
        if node.get("status") in ("failed", "canceled"):
            raise StudioFailure(
                "STUDIO_NODE_FAILED",
                str(node.get("lastError") or f"extract-frame node {node.get('status')}"),
                projectId=pid,
                nodeId=extract_id,
            )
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


def cmd_upload(ns: argparse.Namespace) -> None:
    asset = upload_file(ns.project_id, ns.file, ns.name)
    emit({"asset": asset}, f"已上传素材 assetId={asset['id']} blobSha={asset.get('blobSha')}", ns.json)


def cmd_wait(ns: argparse.Namespace) -> None:
    view = wait_project(
        ns.project_id,
        node_id=ns.node,
        asset_id=ns.asset,
        timeout_sec=ns.timeout,
    )
    out: dict = {"projectId": ns.project_id, "view": view}
    if ns.download:
        shas = collect_download_shas(view, node_id=ns.node, asset_id=ns.asset)
        target_dir = resolve_out_dir(ns.out_dir)
        out["downloads"] = [download_blob(s, target_dir) for s in shas]
    proj = view.get("project") or {}
    lines = [f"projectId={ns.project_id} status={proj.get('status')}"]
    for d in out.get("downloads") or []:
        lines.append(d["path"])
    emit(out, "\n".join(lines), ns.json)


def cmd_export(ns: argparse.Namespace) -> None:
    res = call(
        "POST",
        f"/projects/{ns.project_id}/export",
        {"resolution": ns.resolution, "subtitles": ns.subtitles},
    )
    out: dict = {"projectId": ns.project_id, "export": res}
    if ns.wait or ns.download:
        view = wait_project(ns.project_id, export_wait=True, timeout_sec=ns.timeout)
        out["view"] = view
        if ns.download:
            shas = collect_download_shas(view, export_only=True)
            target_dir = resolve_out_dir(ns.out_dir)
            out["downloads"] = [download_blob(s, target_dir) for s in shas]
    lines = [f"projectId={ns.project_id} export={json.dumps(res, ensure_ascii=False)}"]
    for d in out.get("downloads") or []:
        lines.append(d["path"])
    emit(out, "\n".join(lines), ns.json)


def cmd_download(ns: argparse.Namespace) -> None:
    target_dir = resolve_out_dir(ns.out_dir)
    info = download_blob(ns.sha, target_dir, ns.filename)
    emit(info, info["path"], ns.json)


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
    p.set_defaults(func=cmd_image)

    p = subparsers.add_parser("video", parents=[common, wait_opts], help="Generate a video (t2v/i2v/first+end/ref) via Studio DAG")
    p.add_argument("prompt")
    p.add_argument("--project")
    p.add_argument("--model")
    p.add_argument("--provider")
    p.add_argument("--aspect", default="16:9", choices=("16:9", "9:16", "1:1"))
    p.add_argument("--duration", type=int, default=5)
    p.add_argument("--image", help="First frame image path")
    p.add_argument("--end-frame", help="End frame image path")
    p.add_argument("--ref", action="append", help="Reference image path (repeatable)")
    p.set_defaults(func=cmd_video)

    p = subparsers.add_parser("tts", parents=[common, wait_opts], help="Generate narration/voiceover (Gemini/OpenAI/Edge/MiniMax)")
    p.add_argument("text")
    p.add_argument("--project")
    p.add_argument("--channel", default="gemini", choices=("gemini", "openai", "edge", "minimax", "sound"))
    p.add_argument("--seconds", type=int, help="Sound only: target duration, 1..60 seconds")
    p.add_argument("--voice")
    p.add_argument("--style")
    p.add_argument("--speed", type=float)
    p.set_defaults(func=cmd_tts)

    p = subparsers.add_parser("dialogue", parents=[common, wait_opts], help="Generate Gemini A:/B: dual-speaker dialogue")
    p.add_argument("script", help="Dialogue script with A: and B: lines")
    p.add_argument("--project")
    p.add_argument("--voice", default="Kore")
    p.add_argument("--voice2", default="Puck")
    p.add_argument("--style")
    p.add_argument("--shot")
    p.add_argument("--shared-audio", action="store_true")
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
    p.set_defaults(func=cmd_sfx)

    p = subparsers.add_parser("ambient", parents=[common, wait_opts], help="Ambient audio (local by default; --channel sound uses a subscription)")
    p.add_argument("sound", choices=("rain", "wind", "sea", "chime", "impact"))
    p.add_argument("--project")
    p.add_argument("--seconds", type=int, default=5)
    p.add_argument("--channel", choices=("sound",), help="Use OpenAI Sound instead of the default provider")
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

    p = subparsers.add_parser("stt", parents=[common], help="Extract timestamped subtitle cues (Gemini STT)")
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

    p = subparsers.add_parser("upload", parents=[common], help="Upload an image/audio file to a project")
    p.add_argument("project_id")
    p.add_argument("file")
    p.add_argument("--name")
    p.set_defaults(func=cmd_upload)

    p = subparsers.add_parser("wait", parents=[common], help="Wait for project/node/asset tasks to settle")
    p.add_argument("project_id")
    p.add_argument("--node")
    p.add_argument("--asset")
    p.add_argument("--timeout", type=int, default=300)
    p.add_argument("--download", action="store_true")
    p.add_argument("--out-dir")
    p.set_defaults(func=cmd_wait)

    p = subparsers.add_parser("export", parents=[common, wait_opts], help="Request a free film export re-compose")
    p.add_argument("project_id")
    p.add_argument("--resolution", default="1080p", choices=("1080p", "720p", "vertical"))
    p.add_argument("--subtitles", default="burn", choices=("burn", "srt", "none"))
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
