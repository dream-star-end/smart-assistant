"""oc_site_ext — extension helpers for oc-site CLI (source detection, esbuild, probe, dev, logs, db-backup, cron)."""

from __future__ import annotations

from http import client as http_client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from urllib import error as urlerror, parse, request as urlrequest

NODE_BUILTIN_MODULES = {
    "assert", "async_hooks", "buffer", "child_process", "cluster", "console",
    "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain",
    "events", "fs", "http", "http2", "https", "inspector", "module", "net",
    "os", "path", "perf_hooks", "process", "punycode", "querystring", "readline",
    "repl", "stream", "string_decoder", "sys", "test", "timers",
    "tls", "trace_events", "tty", "url", "util", "v8", "vm", "wasi",
    "worker_threads", "zlib",
}

ESBUILD_CANDIDATES = (
    "/opt/openclaude/node_modules/.bin/esbuild",
    "/opt/openclaude/openclaude/node_modules/.bin/esbuild",
    "/opt/openclaude/openclaude-v5/node_modules/.bin/esbuild",
    "/usr/local/bin/esbuild",
    "/usr/bin/esbuild",
)

TSX_CANDIDATES = (
    "/opt/openclaude/node_modules/.bin/tsx",
    "/opt/openclaude/openclaude/node_modules/.bin/tsx",
    "/opt/openclaude/openclaude-v5/node_modules/.bin/tsx",
)

IMPORT_SPEC_RE = re.compile(
    r"""(?:^|[\s;])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)""",
    re.MULTILINE,
)


BUILD_OUTPUT_DIR_NAMES = ("dist", "build", "out", "public", ".next")
API_ENTRY_CANDIDATES = (
    "server/api.mjs",
    "api/index.mjs",
    "server/api.ts",
    "api/index.ts",
    "server/api.js",
    "api/index.js",
)
DB_BACKUP_MAX_BYTES = 264 * 1024 * 1024
MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024


def _resolve_safe_regular_subpath(root_dir: Path, rel: str) -> Path | None:
    try:
        if root_dir.is_symlink() or not root_dir.is_dir():
            return None
        root_real = root_dir.resolve()
        if not root_real.is_dir():
            return None
        rel_path = Path(rel)
        if rel_path.is_absolute() or not rel_path.parts:
            return None
        cur = root_dir
        parts = rel_path.parts
        for idx, part in enumerate(parts):
            if part in ("", ".", ".."):
                return None
            cur = cur / part
            if cur.is_symlink():
                return None
            if idx < len(parts) - 1:
                if not cur.is_dir():
                    return None
            elif not cur.is_file():
                return None
        resolved = cur.resolve()
        if resolved == root_real or not resolved.is_relative_to(root_real):
            return None
        return resolved
    except OSError:
        return None


def _has_symlink_component(root_dir: Path, rel: str) -> bool:
    cur = root_dir
    for part in Path(rel).parts:
        if part in ("", ".", ".."):
            return False
        cur = cur / part
        if cur.is_symlink():
            return True
        if not cur.exists():
            return False
    return False


def _has_api_candidate(root: Path) -> bool:
    return any(_resolve_safe_regular_subpath(root, rel) is not None for rel in API_ENTRY_CANDIDATES)


def detect_source_dir(target_path: Path, explicit_source_dir: str | None = None) -> str | None:
    if explicit_source_dir:
        cand = Path(explicit_source_dir).expanduser()
        if not cand.exists() or not cand.is_dir():
            return str(cand.resolve())
        return str(cand.resolve())
    raw_base = target_path if target_path.is_dir() else target_path.parent
    resolved = target_path.resolve()
    base = resolved if resolved.is_dir() else resolved.parent
    if base.name in BUILD_OUTPUT_DIR_NAMES and not raw_base.parent.is_symlink():
        parent = base.parent
        if not parent.is_symlink() and ((parent / "package.json").is_file() or (parent / "src").is_dir() or _has_api_candidate(parent)):
            return str(parent)
    if (base / "package.json").is_file() or (base / "src").is_dir():
        return str(base)
    if resolved.is_dir():
        return str(base)
    return None


def discover_parent_api_source(
    target_root: Path,
    explicit_source_dir: str | None,
    reserved_api_files: tuple[str, ...],
    error_cls: type[Exception],
    max_single_bytes: int = MAX_SINGLE_FILE_BYTES,
) -> tuple[str, Path, bytes] | None:
    if not explicit_source_dir and target_root.name not in BUILD_OUTPUT_DIR_NAMES:
        return None
    if explicit_source_dir:
        raw_src = Path(explicit_source_dir).expanduser()
        if raw_src.is_symlink():
            print(f"[oc-site] skipped symlink parent API root: {raw_src}", file=sys.stderr)
            return None
        src_root = raw_src
    else:
        if target_root.is_symlink() or target_root.parent.is_symlink():
            return None
        src_str = detect_source_dir(target_root, None)
        if not src_str:
            return None
        src_root = Path(src_str)
    if src_root.is_symlink() or not src_root.is_dir():
        return None
    src_real = src_root.resolve()
    if src_real == target_root.resolve() or not src_real.is_dir():
        return None
    hits: list[tuple[str, Path]] = []
    for rel in reserved_api_files:
        resolved = _resolve_safe_regular_subpath(src_root, rel)
        if resolved is not None:
            hits.append((f"../{rel}", resolved))
        elif _has_symlink_component(src_root, rel) and ((src_root / rel).is_symlink() or (src_root / rel).exists()):
            print(f"[oc-site] skipped symlink parent API handler: {src_root / rel}", file=sys.stderr)
    if len(hits) > 1:
        labels = ", ".join(lbl for lbl, _ in hits)
        raise error_cls("INVALID_BUNDLE", f"conflicting parent project server api handler sources: {labels}")
    if not hits:
        return None
    label, api_real = hits[0]
    data = api_real.read_bytes()
    if len(data) > max_single_bytes:
        raise error_cls("INVALID_BUNDLE", f"api handler exceeds 25 MiB: {api_real}")
    print(
        f"[oc-site] auto-discovered parent project API handler: {api_real} (pass --no-api to publish static-only)",
        file=sys.stderr,
    )
    return (label, api_real, data)


def find_esbuild_command() -> list[str] | None:
    for cand in ESBUILD_CANDIDATES:
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return [cand]
    which_esbuild = shutil.which("esbuild")
    if which_esbuild:
        return [which_esbuild]
    npx = shutil.which("npx")
    if npx:
        return [npx, "--no-install", "esbuild"]
    return None


def api_needs_bundling(api_path: Path, raw_bytes: bytes) -> bool:
    ext = api_path.suffix.lower()
    if ext in (".ts", ".mts", ".tsx", ".cts", ".jsx", ".js", ".cjs"):
        # .ts always needs bundling; .js/.cjs may use CommonJS or relative/npm deps
        if ext in (".ts", ".mts", ".tsx", ".cts"):
            return True
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return False
    for match in IMPORT_SPEC_RE.finditer(text):
        spec = (match.group(1) or match.group(2) or "").strip()
        if not spec:
            continue
        if spec.startswith("node:"):
            continue
        base_pkg = spec.split("/", 1)[0]
        if base_pkg in NODE_BUILTIN_MODULES and not spec.startswith("."):
            continue
        return True
    return False


def bundle_api_source(api_path: Path, raw_bytes: bytes, error_cls: type[Exception], max_bytes: int = MAX_SINGLE_FILE_BYTES) -> bytes:
    if not api_needs_bundling(api_path, raw_bytes):
        return raw_bytes
    cmd = find_esbuild_command()
    if not cmd:
        if api_path.suffix.lower() in (".ts", ".mts", ".tsx"):
            raise error_cls("ESBUILD_UNAVAILABLE", "esbuild is required to bundle TypeScript server API handlers")
        return raw_bytes
    with tempfile.TemporaryDirectory(prefix="oc-site-esbuild-") as tmp_dir:
        out_file = Path(tmp_dir) / "api.mjs"
        full_cmd = [
            *cmd,
            str(api_path),
            "--bundle",
            "--format=esm",
            "--platform=node",
            "--external:better-sqlite3",
            "--external:node:*",
            f"--outfile={out_file}",
        ]
        proc = subprocess.run(full_cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0 or not out_file.is_file():
            detail = (proc.stderr or proc.stdout or "esbuild failed").strip()[:1000]
            raise error_cls("API_BUNDLE_FAILED", f"esbuild failed for {api_path.name}: {detail}")
        bundled = out_file.read_bytes()
        if len(bundled) > max_bytes:
            raise error_cls("INVALID_BUNDLE", f"bundled api handler exceeds {max_bytes} bytes")
        return bundled


def _is_loopback_url(raw_url: str) -> bool:
    try:
        host = (parse.urlparse(raw_url).hostname or "").lower()
        return host in ("127.0.0.1", "localhost", "::1")
    except Exception:
        return False


def _probe_public_health(site_url: str, slug: str) -> dict:
    base = site_url.rstrip("/")
    last_status: int | None = None
    last_detail = ""
    for suffix in ("/api/health", "/api/__oc_probe"):
        probe_url = f"{base}{suffix}"
        req = urlrequest.Request(probe_url, method="GET", headers={"Accept": "application/json"})
        try:
            with urlrequest.urlopen(req, timeout=5) as resp:
                status = int(resp.status)
                print(
                    f"[oc-site] live API probe OK: slug={slug} url={probe_url} status={status}",
                    file=sys.stderr,
                )
                return {"ok": True, "url": probe_url, "apiStatus": status}
        except urlerror.HTTPError as err:
            last_status = int(err.code)
            raw_body = err.read().decode("utf-8", errors="replace")
            last_detail = raw_body[:300]
            if last_status >= 500 or "API_NOT_CONFIGURED" in last_detail:
                break
            if suffix == "/api/health" and last_status == 404:
                continue
            print(
                f"[oc-site] live API probe OK (sandbox reachable): slug={slug} url={probe_url} status={last_status}",
                file=sys.stderr,
            )
            return {"ok": True, "url": probe_url, "apiStatus": last_status}
        except (urlerror.URLError, TimeoutError, OSError) as exc:
            last_detail = str(exc)
            break

    print(
        f"[oc-site] WARNING: live API probe abnormal: slug={slug} status={last_status} detail={last_detail}\n"
        f"[oc-site] 排障建议: 1) 运行 `oc-site logs {slug}` 查看服务端 stdout/stderr; "
        f"2) 检查 server/api.* 是否正确导出 default async function(ctx) 且依赖已被 esbuild 打包; "
        f"3) 用 `oc-site dev` 本地调试修复后直接重新 publish（切勿盲目 delete）。",
        file=sys.stderr,
    )
    return {"ok": False, "apiStatus": last_status, "message": last_detail}


def run_post_publish_probe(
    call_fn,
    slug: str,
    error_cls: type[Exception],
    *,
    gateway_url: str = "",
    site_url: str = "",
) -> dict | None:
    slug_q = parse.quote(slug, safe="")
    try:
        probe = call_fn("POST", f"/{slug_q}/probe-api", json_body={}, timeout=15)
    except error_cls as exc:
        code = exc.payload.get("code", "")
        if code in ("NOT_FOUND", "HTTP_404"):
            should_direct_probe = bool(site_url) and site_url.startswith(("http://", "https://")) and (
                _is_loopback_url(site_url)
                or os.environ.get("OC_SITE_PROBE_PUBLIC") == "1"
                or (bool(gateway_url) and not _is_loopback_url(gateway_url))
            )
            if should_direct_probe:
                return _probe_public_health(site_url, slug)
            return {"skipped": True, "reason": "probe-api endpoint unavailable"}
        msg = exc.payload.get("message", str(exc))
        print(
            f"[oc-site] WARNING: post-publish probe failed ({code}: {msg}). "
            f"请运行 `oc-site logs {slug}` 查看服务端日志或用 `oc-site dev` 本地调试，勿盲目删除站点。",
            file=sys.stderr,
        )
        return {"ok": False, "code": code, "message": msg}
    ok = bool(probe.get("ok"))
    sandbox_ok = bool(probe.get("sandboxOk"))
    api_status = probe.get("apiStatus")
    if ok and sandbox_ok and (api_status is None or int(api_status) < 500):
        print(
            f"[oc-site] sandbox probe OK: slug={slug} sandboxOk={sandbox_ok} apiStatus={api_status}",
            file=sys.stderr,
        )
    else:
        print(
            f"[oc-site] WARNING: sandbox/API probe abnormal: slug={slug} ok={ok} "
            f"sandboxOk={sandbox_ok} apiStatus={api_status} detail={probe.get('message') or probe.get('error') or ''}\n"
            f"[oc-site] 排障建议: 1) 运行 `oc-site logs {slug}` 查 stdout/stderr; "
            f"2) 检查 server/api.* 是否导出 default async function(ctx) 且依赖已打包; "
            f"3) 用 `oc-site dev` 本地复现后直接重新 publish（勿盲目 delete）。",
            file=sys.stderr,
        )
    return probe


def find_dev_runner(self_root: Path) -> list[str]:
    dev_entry = self_root / "entrypoint" / "ocSiteDev.ts"
    if not dev_entry.is_file():
        raise FileNotFoundError(f"ocSiteDev.ts not found at {dev_entry}")
    for cand in TSX_CANDIDATES:
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return [cand, str(dev_entry)]
    local_tsx = self_root.parent.parent.parent.parent / "node_modules" / ".bin" / "tsx"
    if local_tsx.is_file() and os.access(local_tsx, os.X_OK):
        return [str(local_tsx), str(dev_entry)]
    which_tsx = shutil.which("tsx")
    if which_tsx:
        return [which_tsx, str(dev_entry)]
    node_bin = shutil.which("node") or "node"
    return [node_bin, "--experimental-strip-types", str(dev_entry)]


def run_dev_command(self_root: Path, ns) -> int:
    cmd = find_dev_runner(self_root)
    cmd.extend([ns.path, "--port", str(ns.port), "--host", ns.host])
    if ns.api:
        cmd.extend(["--api", ns.api])
    if ns.no_spa:
        cmd.append("--no-spa")
    if ns.no_indexing:
        cmd.append("--no-indexing")
    try:
        proc = subprocess.run(cmd, check=False)
        return proc.returncode
    except KeyboardInterrupt:
        return 0


def run_logs_command(call_fn, ns) -> dict:
    slug_q = parse.quote(ns.slug, safe="")
    q = parse.urlencode({"limit": str(ns.limit), "level": ns.level})
    return call_fn("GET", f"/{slug_q}/logs?{q}")


def _parse_content_length(headers, max_bytes: int, error_cls: type[Exception]) -> int | None:
    if headers is None:
        return None
    raw_vals: list[str] = []
    if hasattr(headers, "items"):
        for k, v in headers.items():
            if str(k).lower() == "content-length":
                text = str(v).strip()
                if text:
                    raw_vals.append(text)
    elif hasattr(headers, "get"):
        v = headers.get("Content-Length") or headers.get("content-length")
        if v is not None and str(v).strip():
            raw_vals.append(str(v).strip())
    if not raw_vals:
        return None
    parsed: set[int] = set()
    for val in raw_vals:
        if not re.fullmatch(r"[0-9]+", val):
            raise error_cls("INVALID_RESPONSE", "invalid Content-Length header")
        parsed.add(int(val))
    if len(parsed) != 1:
        raise error_cls("INVALID_RESPONSE", "invalid Content-Length header")
    expected_len = next(iter(parsed))
    if expected_len > max_bytes:
        raise error_cls("INVALID_INPUT", f"downloaded payload exceeds {max_bytes} bytes limit")
    return expected_len


def stream_response_to_sink(resp, sink, max_bytes: int, error_cls: type[Exception]) -> bytes:
    expected_len = _parse_content_length(getattr(resp, "headers", None), max_bytes, error_cls)
    total = 0
    try:
        while True:
            chunk = resp.read(256 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise error_cls("INVALID_INPUT", f"downloaded payload exceeds {max_bytes} bytes limit")
            sink.write(chunk)
    except http_client.IncompleteRead as exc:
        got = total + len(exc.partial or b"")
        raise error_cls(
            "TRUNCATED_DOWNLOAD",
            f"backup download truncated: received {got} of {expected_len if expected_len is not None else 'unknown'} bytes",
            True,
        ) from None
    except ConnectionError:
        if expected_len is not None and total < expected_len:
            raise error_cls(
                "TRUNCATED_DOWNLOAD",
                f"backup download truncated: received {total} of {expected_len} bytes",
                True,
            ) from None
        raise
    if expected_len is not None and total != expected_len:
        raise error_cls(
            "TRUNCATED_DOWNLOAD",
            f"backup download truncated: received {total} of {expected_len} bytes",
            True,
        )
    return b""


def run_db_backup_command(call_raw_fn, ns, error_cls: type[Exception]) -> dict:
    slug_q = parse.quote(ns.slug, safe="")
    out_path = Path(ns.out or f"./{ns.slug}-backup.sqlite").expanduser()
    if out_path.is_symlink():
        raise error_cls("INVALID_INPUT", f"refusing to write backup to symlink: {out_path}")
    if out_path.exists() and out_path.is_dir():
        raise error_cls("INVALID_INPUT", f"backup output path is a directory: {out_path}")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_real = out_path.resolve()
    tmp_path: Path | None = None
    replaced = False
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", dir=str(out_real.parent), prefix=".oc-site-backup.", suffix=".tmp", delete=False
        ) as fh:
            tmp_path = Path(fh.name)
            call_raw_fn(
                "GET",
                f"/{slug_q}/db/backup",
                accept="application/x-sqlite3, application/json",
                max_bytes=DB_BACKUP_MAX_BYTES,
                sink=fh,
            )
            fh.flush()
        size_bytes = tmp_path.stat().st_size
        os.replace(tmp_path, out_real)
        replaced = True
    except error_cls:
        raise
    except OSError as exc:
        raise error_cls("IO_ERROR", f"failed to write backup file: {exc}") from None
    finally:
        if not replaced and tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
    return {"slug": ns.slug, "out": str(out_real), "sizeBytes": size_bytes}


def run_cron_command(call_fn, ns, error_cls: type[Exception]) -> dict:
    slug_q = parse.quote(ns.slug, safe="")
    if ns.cron_action == "list":
        return call_fn("GET", f"/{slug_q}/cron")
    if ns.cron_action == "upsert":
        if not ns.name or not ns.expr or not ns.path:
            raise error_cls("INVALID_INPUT", "cron upsert requires --name, --expr, and --path")
        body: dict = {
            "name": ns.name,
            "cronExpr": ns.expr,
            "path": ns.path,
            "enabled": not bool(ns.disabled),
        }
        if ns.id:
            body["id"] = ns.id
        return call_fn("POST", f"/{slug_q}/cron", json_body=body)
    if ns.cron_action == "delete":
        if not ns.job_id:
            raise error_cls("INVALID_INPUT", "cron delete requires <job_id>")
        job_q = parse.quote(ns.job_id, safe="")
        return call_fn("DELETE", f"/{slug_q}/cron/{job_q}")
    if ns.cron_action == "run":
        if not ns.job_id:
            raise error_cls("INVALID_INPUT", "cron run requires <job_id>")
        job_q = parse.quote(ns.job_id, safe="")
        return call_fn("POST", f"/{slug_q}/cron/{job_q}/run", json_body={})
    raise error_cls("INVALID_INPUT", f"unsupported cron action: {ns.cron_action}")


def run_pg_command(call_fn, ns, error_cls: type[Exception]) -> dict:
    slug_q = parse.quote(ns.slug, safe="")
    if ns.pg_action == "status":
        return call_fn("GET", f"/{slug_q}/pg")
    if ns.pg_action == "provision":
        payload: dict = {}
        if getattr(ns, "region", None):
            payload["preferredRegion"] = ns.region
        return call_fn("POST", f"/{slug_q}/pg/provision", json_body=payload, timeout=60)
    if ns.pg_action == "sql":
        sql_params: list = []
        if getattr(ns, "params_json", None) is not None:
            try:
                loaded = json.loads(ns.params_json)
            except ValueError as exc:
                raise error_cls("INVALID_INPUT", f"--params-json is not valid JSON: {exc}") from None
            if not isinstance(loaded, list):
                raise error_cls("INVALID_INPUT", "--params-json must be a JSON array")
            sql_params = loaded
        elif getattr(ns, "param", None):
            sql_params = list(ns.param)
        payload = {"sql": ns.sql, "params": sql_params}
        if getattr(ns, "timeout_ms", None) is not None:
            payload["timeoutMs"] = int(ns.timeout_ms)
        if getattr(ns, "max_rows", None) is not None:
            payload["maxRows"] = int(ns.max_rows)
        return call_fn("POST", f"/{slug_q}/pg/sql", json_body=payload, timeout=60)
    if ns.pg_action == "delete":
        if not getattr(ns, "yes", False):
            raise error_cls("CONFIRMATION_REQUIRED", "Destroying cloud PostgreSQL is irreversible; pass --yes to confirm")
        return call_fn("DELETE", f"/{slug_q}/pg", timeout=60)
    raise error_cls("INVALID_INPUT", f"unsupported pg action: {ns.pg_action}")


def build_publish_headers(target_path: Path, ns, meta: dict) -> dict[str, str]:
    import base64
    import json

    origin = (os.environ.get("OPENCLAUDE_SESSION_KEY") or os.environ.get("OC_SESSION_KEY") or "").strip()
    if origin:
        meta["originSessionId"] = origin[:200]
    src_dir = detect_source_dir(target_path, getattr(ns, "source_dir", None))
    headers = {"Content-Type": "application/x-oc-site-bundle"}
    if src_dir:
        meta["sourceDir"] = src_dir[:500]
        if src_dir.isascii():
            headers["x-oc-site-source-dir"] = src_dir[:500]
    if getattr(ns, "bind_origin", False):
        meta["bindOriginSession"] = True
        headers["x-oc-site-bind-origin"] = "1"
    if getattr(ns, "allow_indexing", None) is not None:
        meta["allowIndexing"] = bool(ns.allow_indexing)
        headers["x-oc-site-allow-indexing"] = "1" if ns.allow_indexing else "0"
    headers["x-oc-site-meta"] = base64.urlsafe_b64encode(
        json.dumps(meta, ensure_ascii=False).encode("utf-8")
    ).decode("ascii").rstrip("=")
    return headers
