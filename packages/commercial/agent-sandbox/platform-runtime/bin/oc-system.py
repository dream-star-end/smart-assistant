#!/usr/bin/env python3
"""Load trusted help or request scoped reads/proposals. No approval/execution command."""
import argparse
from datetime import datetime, timezone
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
import uuid

SELF_ROOT = Path(__file__).resolve().parent.parent
GUIDES = SELF_ROOT / "prompts" / "system-assistant"
TOPICS = ('index', 'account-privacy', 'preferences', 'models', 'sessions-goals', 'projects-files', 'memory-profile', 'skills-market', 'plugins', 'schedules', 'usage-billing', 'sharing-notices', 'collaboration-media', 'organization-admin', 'admin-ops', 'tasks', 'ui-system-actions', 'ui', 'openui', 'openui-visual', 'openui-science', 'ui-preview', 'input-prediction', 'dev-api', 'sites', 'modes-experts')
UI_SUBTOPICS = {
    'openui': 'openui',
    'visual': 'openui-visual',
    'openui-visual': 'openui-visual',
    'science': 'openui-science',
    'openui-science': 'openui-science',
}
TOPIC_TO_PLATFORM_SLUG = {
    'index': 'platform-guide',
    'ui': 'intelligent-ui',
    'openui': 'openui',
    'openui-visual': 'openui',
    'openui-science': 'openui',
}
SLUG_RE = re.compile(r'^[a-z0-9][a-z0-9-]{1,63}$')
TRACE_ID_RE = re.compile(r'^[0-9a-f]{32}$')
SKILL_USAGE_MAX_QUEUE = 500


def _platform_slug_for_topic(resolved_topic):
    slug = TOPIC_TO_PLATFORM_SLUG.get(resolved_topic)
    if slug:
        return slug
    candidate = 'oc-system-' + resolved_topic
    return candidate if SLUG_RE.fullmatch(candidate) else None


def record_platform_skill_usage(resolved_topic):
    """Best-effort, non-blocking platform skill usage enqueue for gateway drain."""
    try:
        if os.environ.get('OC_MARKET_SKILL_USAGE') == '0':
            return
        slug = _platform_slug_for_topic(resolved_topic)
        if not slug:
            return
        explicit_queue = os.environ.get('OPENCLAUDE_SKILL_USAGE_QUEUE_DIR', '').strip()
        if explicit_queue:
            queue_dir = Path(explicit_queue)
        else:
            oc_home_env = os.environ.get('OPENCLAUDE_HOME', '').strip()
            oc_home = Path(oc_home_env) if oc_home_env else (Path.home() / '.openclaude')
            if not oc_home.is_dir():
                return
            queue_dir = oc_home / 'skill-usage-report.d'
        queue_dir.mkdir(parents=True, exist_ok=True)
        existing = [name for name in os.listdir(queue_dir) if name.endswith('.json')]
        if len(existing) >= SKILL_USAGE_MAX_QUEUE:
            return
        now_ms = int(time.time() * 1000)
        raw_trace = os.environ.get('OPENCLAUDE_TRACE_ID', '').strip()
        trace_id = raw_trace if TRACE_ID_RE.fullmatch(raw_trace) else None
        raw_agent = os.environ.get('OPENCLAUDE_AGENT_ID', '').strip() or None
        raw_session = os.environ.get('OPENCLAUDE_SESSION_KEY', '').strip() or None
        entry = {
            'schemaVersion': 1,
            'payload': {
                'eventId': str(uuid.uuid4()),
                'slug': slug,
                'agentId': raw_agent[:128] if raw_agent else None,
                'sessionKey': raw_session[:512] if raw_session else None,
                'traceId': trace_id,
                'layer': 'platform',
                'at': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
            },
            'firstSeenAt': now_ms,
            'attempts': 0,
        }
        rand_hex = uuid.uuid4().hex[:16]
        final_path = queue_dir / f'{now_ms}-{rand_hex}.json'
        tmp_path = queue_dir / f'.tmp-{os.getpid()}-{rand_hex}.tmp'
        tmp_path.write_text(json.dumps(entry, ensure_ascii=False), encoding='utf-8')
        os.replace(tmp_path, final_path)
    except Exception:
        pass
MAX_BYTES = 4 * 1024 * 1024
MAX_ERROR_BYTES = 16 * 1024
UUID = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
IDEMPOTENCY_KEY = re.compile(r'^[A-Za-z0-9._:-]{1,128}$')
OPERATION_ID = re.compile(r'^[a-z][a-z0-9.-]{1,99}$')
SAFE_ERROR_CODES = frozenset({
    'INVALID_INPUT',
    'FORBIDDEN',
    'NOT_FOUND',
    'CONFLICT',
    'CONFIRMATION_REQUIRED',
    'UNAVAILABLE',
    'RECONCILIATION_REQUIRED',
    'CLIENT_UPGRADE_REQUIRED',
    'INVALID_CONTEXT',
    'CONTEXT_EXPIRED',
    'EXPIRED',
    'INVALID_PROOF',
    'AUTHORIZATION_REVOKED',
    'SCOPE_INVALIDATED',
    'EPOCH_MISMATCH',
    'UPSTREAM_V2_UNSUPPORTED',
    'UPSTREAM_REJECTED',
    'UNAUTHORIZED',
    'METHOD_NOT_ALLOWED',
    'EXECUTOR_LOST',
    'EXECUTOR_CRASHED_UNCOMMITTED',
    'REAUTH_PROOF_REQUIRED',
})
UNCERTAIN_RESULT_CODES = frozenset({'RECONCILIATION_REQUIRED', 'EXECUTOR_LOST'})


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class LocalContextError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


class LocalInputError(Exception):
    def __init__(self, code='INVALID_INPUT'):
        super().__init__(code)
        self.code = code


def current_context():
    path = os.environ.get('OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE', '')
    if not path or not Path(path).is_absolute():
        raise LocalContextError('CONTEXT_OR_OPERATION_UNAVAILABLE')
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as error:
        raise LocalContextError('CONTEXT_OR_OPERATION_UNAVAILABLE') from error
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 16384:
            raise LocalContextError('CONTEXT_OR_OPERATION_UNAVAILABLE')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            raw = stream.read(16385)
        value = json.loads(raw)
        if not isinstance(value, dict) or set(value) != {'version', 'context', 'nonce'} or type(value['version']) is not int or value['version'] != 1 or not isinstance(value['context'], str) or not 0 < len(value['context']) <= 4096 or not isinstance(value['nonce'], str) or not UUID.fullmatch(value['nonce']):
            raise LocalContextError('CONTEXT_OR_OPERATION_UNAVAILABLE')
        return value
    except (OSError, ValueError, TypeError) as error:
        if isinstance(error, LocalContextError):
            raise
        raise LocalContextError('CONTEXT_OR_OPERATION_UNAVAILABLE') from error
    finally:
        os.close(fd)


def gateway_port():
    raw_port = os.environ.get('OPENCLAUDE_GATEWAY_PORT', '')
    if not re.fullmatch(r'[1-9][0-9]{0,4}', raw_port) or not 1 <= int(raw_port) <= 65535:
        raise LocalContextError('CONTEXT_OR_OPERATION_UNAVAILABLE')
    return raw_port


def send_help_request(context, raw_port, command, timeout=25):
    body = json.dumps({'nonce': context['nonce'], 'context': context['context'], 'command': command}, ensure_ascii=False).encode('utf-8')
    if len(body) > MAX_BYTES:
        raise LocalInputError('INVALID_INPUT')
    req = Request('http://127.0.0.1:' + raw_port + '/api/internal/system-help', data=body, headers={'Content-Type': 'application/json'}, method='POST')
    # Proxy environment is intentionally ignored for the fixed loopback endpoint.
    with build_opener(ProxyHandler({}), NoRedirect()).open(req, timeout=timeout) as response:
        raw = response.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError('UNAVAILABLE')
        return json.loads(raw)


def request_help(command):
    return send_help_request(current_context(), gateway_port(), command)


def probe_v2_support(context, raw_port):
    try:
        caps = send_help_request(context, raw_port, {'kind': 'capabilities'}, timeout=10)
    except HTTPError as error:
        if error.code in (400, 404, 405, 501):
            error.close()
            return False
        raise
    if not isinstance(caps, dict) or caps.get('protocolVersion') != 2:
        return False
    cap_list = caps.get('capabilities')
    return isinstance(cap_list, list) and 'system-help-relay-v2' in cap_list


def arguments(options):
    if options.command in ('read', 'prepare', 'apply'):
        if not OPERATION_ID.fullmatch(options.operation):
            raise LocalInputError('INVALID_INPUT')
        try:
            if options.args_file:
                with open(options.args_file, 'rb') as stream:
                    raw = stream.read(MAX_BYTES + 1)
            else:
                raw = options.args.encode('utf-8')
            if len(raw) > MAX_BYTES:
                raise LocalInputError('INVALID_INPUT')
            parsed_args = json.loads(raw)
        except (OSError, ValueError, TypeError) as error:
            if isinstance(error, LocalInputError):
                raise
            raise LocalInputError('INVALID_INPUT') from error
        value = {'kind': options.command, 'operationId': options.operation, 'args': parsed_args}
        if options.command in ('prepare', 'apply'):
            if not IDEMPOTENCY_KEY.fullmatch(options.request_id):
                raise LocalInputError('INVALID_INPUT')
            value['idempotencyKey'] = options.request_id
        return value
    if options.command == 'result':
        if options.request_id is not None:
            if not IDEMPOTENCY_KEY.fullmatch(options.request_id):
                raise LocalInputError('INVALID_INPUT')
            return {'kind': 'lookup-by-key', 'idempotencyKey': options.request_id}
        if not options.proposal or not UUID.fullmatch(options.proposal):
            raise LocalInputError('INVALID_INPUT')
        return {'kind': 'result', 'proposalId': options.proposal}
    value = {'kind': 'catalog', 'limit': options.limit}
    if options.after is not None:
        value['after'] = options.after
    if options.cursor is not None:
        if not 1 <= len(options.cursor) <= 1024:
            raise LocalInputError('INVALID_INPUT')
        value['cursor'] = options.cursor
    if options.topic is not None:
        topic = options.topic.strip()
        if not 1 <= len(topic) <= 100:
            raise LocalInputError('INVALID_INPUT')
        value['topic'] = topic
    if options.effect is not None:
        value['effect'] = options.effect
    if options.query is not None:
        query = options.query.strip()
        if not 1 <= len(query) <= 200:
            raise LocalInputError('INVALID_INPUT')
        value['query'] = query
    return value


SAFE_FIELD_PATH_RE = re.compile(r'^[A-Za-z0-9_.$*\[\]()-]+$')
MAX_INVALID_FIELDS = 8
MAX_INVALID_FIELD_PATH_LEN = 80
MAX_INVALID_FIELD_HINT_LEN = 120
UNSAFE_FIELD_HINT_PATTERNS = (
    re.compile(r'[\x00-\x1f\x7f]'),
    re.compile(r'\b(?:https?|postgres(?:ql)?|mysql|redis|mongodb|file|ftp|ws|wss)://', re.IGNORECASE),
    re.compile(r'\b(?:SELECT|INSERT|UPDATE|DELETE|DROP|UNION|ALTER)\b.*\b(?:FROM|INTO|TABLE|WHERE|SET)\b', re.IGNORECASE),
    re.compile(r'(?:^|\s)at\s+\S+:\d+'),
    re.compile(r'(?:^|\s)(?:/(?:app|home|var|etc|usr|tmp|opt|root|proc|sys)/|[A-Za-z]:\\)'),
    re.compile(r'\bBearer\s+\S+', re.IGNORECASE),
    re.compile(r'\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|xox[baprs])-[A-Za-z0-9_-]{8,}', re.IGNORECASE),
    re.compile(r'-----BEGIN\s+[A-Z ]+-----'),
    re.compile(r'\b(?:password_hash|private_key|api_key=|access_token=|secret=)', re.IGNORECASE),
    re.compile(r'\b[0-9a-f]{32,}\b', re.IGNORECASE),
    re.compile(r'[A-Za-z0-9+/_-]{48,}'),
)


def sanitize_invalid_fields(raw):
    if not isinstance(raw, list):
        return []
    out = []
    seen = set()
    for item in raw:
        if len(out) >= MAX_INVALID_FIELDS:
            break
        if not isinstance(item, dict):
            continue
        raw_path = item.get('path')
        raw_hint = item.get('hint')
        if not isinstance(raw_path, str) or not isinstance(raw_hint, str):
            continue
        trimmed_path = raw_path.strip()
        path = '(root)' if not trimmed_path else trimmed_path
        if len(path) > MAX_INVALID_FIELD_PATH_LEN or not SAFE_FIELD_PATH_RE.fullmatch(path):
            continue
        normalized_hint = re.sub(r'\s{2,}', ' ', re.sub(r'[\r\n\t]+', ' ', raw_hint)).strip()
        if not normalized_hint:
            continue
        if any(p.search(normalized_hint) for p in UNSAFE_FIELD_HINT_PATTERNS):
            continue
        hint = (
            normalized_hint[:MAX_INVALID_FIELD_HINT_LEN - 1] + '…'
            if len(normalized_hint) > MAX_INVALID_FIELD_HINT_LEN
            else normalized_hint
        )
        key = (path, hint)
        if key in seen:
            continue
        seen.add(key)
        out.append({'path': path, 'hint': hint})
    return out


def extract_safe_http_error(error):
    try:
        raw = error.read(MAX_ERROR_BYTES + 1)
    except (OSError, HTTPException, ValueError):
        return None, []
    if not raw or len(raw) > MAX_ERROR_BYTES:
        return None, []
    try:
        payload = json.loads(raw)
    except (ValueError, TypeError):
        return None, []
    if not isinstance(payload, dict):
        return None, []
    err = payload.get('error')
    if not isinstance(err, dict):
        return None, []
    code = err.get('code')
    safe_code = code if isinstance(code, str) and code in SAFE_ERROR_CODES else None
    fields = sanitize_invalid_fields(err.get('fields')) if safe_code == 'INVALID_INPUT' else []
    return safe_code, fields


def extract_safe_http_error_code(error):
    code, _ = extract_safe_http_error(error)
    return code


def safe_code_or(raw_code, fallback):
    return raw_code if isinstance(raw_code, str) and raw_code in SAFE_ERROR_CODES else fallback


def annotate_state_outcome(command, payload, request_id=None):
    if not isinstance(payload, dict):
        return payload
    state = payload.get('state')
    nested_result = payload.get('result')
    res_code = nested_result.get('code') if isinstance(nested_result, dict) else payload.get('safeCode')
    if command == 'prepare' and isinstance(payload.get('id'), str) and UUID.fullmatch(payload['id']):
        out = {'proposal': payload, 'reference': {'type': 'system_action', 'proposalId': payload['id']}}
    elif command == 'apply' and isinstance(payload.get('id'), str) and UUID.fullmatch(payload['id']):
        out = {'action': payload, 'reference': {'type': 'system_action', 'proposalId': payload['id']}}
    else:
        out = dict(payload)

    is_uncertain = state == 'unknown' or (isinstance(res_code, str) and res_code in UNCERTAIN_RESULT_CODES)
    if command in ('prepare', 'apply', 'result'):
        if is_uncertain:
            out['outcome'] = 'submission_uncertain'
            out['reconciliationRequired'] = True
            if request_id:
                out['message'] = (
                    f'提交或执行状态不明（待核对），严禁盲目重试或宣称未执行，'
                    f'请用 oc-system result --request-id {request_id} 或在界面核对。'
                )
            else:
                out['message'] = '提交或执行状态不明（待核对），严禁盲目重试或宣称未执行，请在界面核对或等待对账。'
            return out
        if state == 'failed' and command in ('apply', 'result'):
            out['outcome'] = 'known_failed'
            out['safeCode'] = safe_code_or(res_code, 'FAILED')
            out['message'] = '操作执行失败（未产生成功效果），请核对 safeCode 后处理。'
            return out
    return out


def uncertain_submission_message(request_id):
    hint = f'oc-system result --request-id {request_id}' if request_id else 'oc-system result --request-id <key>'
    return f'提交状态不明（查不到或断流不等于未执行），严禁盲目重试，请用 {hint} 或在界面核对。'


def controlled_refusal_message(command, code):
    if code == 'CONFIRMATION_REQUIRED':
        return '低风险直通未执行；若该操作属于中/高风险需要用户确认，请改用 oc-system prepare 生成确认卡，不能改用旧工具绕过。'
    if code == 'CLIENT_UPGRADE_REQUIRED':
        return '当前客户端版本过低，暂不支持该操作，请升级后重试；写操作严禁绕过。'
    if code == 'RECONCILIATION_REQUIRED':
        return '当前资源存在待核对的执行记录，请先用 oc-system result 或在界面核对后再操作，严禁重复提交。'
    if code == 'FORBIDDEN':
        return '当前身份无权执行该系统操作，操作未执行，不能改用旧工具绕过。'
    if code == 'CONFLICT':
        return '请求参数或资源状态发生冲突，操作未生效，请刷新状态后重新发起。'
    if code == 'NOT_FOUND':
        return '未找到对应的系统操作或提议记录。'
    if code == 'UPSTREAM_V2_UNSUPPORTED':
        return '上游暂不支持 V2 协议能力，无法执行该查询或游标请求。'
    if code in ('INVALID_CONTEXT', 'CONTEXT_EXPIRED', 'AUTHORIZATION_REVOKED', 'SCOPE_INVALIDATED', 'EPOCH_MISMATCH', 'UNAUTHORIZED'):
        return '当前回合的系统帮助凭证或授权已失效，操作未执行。'
    if command == 'apply':
        return '低风险直通未执行；若该操作属于中/高风险需要用户确认，请改用 oc-system prepare 生成确认卡，不能改用旧工具绕过。'
    return '系统帮助请求未执行；请核对参数或状态。写操作必须经用户确认，不能改用旧工具绕过。'


def classify_http_error(options, error):
    safe_code, fields = extract_safe_http_error(error)
    http_status = error.code
    is_lookup_by_key = options.command == 'result' and options.request_id is not None
    is_write = options.command in ('prepare', 'apply')

    if is_lookup_by_key and http_status in (400, 501):
        code = safe_code or ('UPSTREAM_V2_UNSUPPORTED' if http_status == 501 else 'CONTEXT_OR_OPERATION_REJECTED')
        return code, 'submission_uncertain', uncertain_submission_message(options.request_id), []

    if is_write and (http_status >= 500 or http_status == 408 or http_status < 400):
        code = safe_code or 'UNAVAILABLE'
        return code, 'submission_uncertain', uncertain_submission_message(options.request_id), []

    if not is_write and (http_status == 408 or (http_status >= 500 and http_status != 501)):
        code = safe_code or 'UNAVAILABLE'
        return code, 'read_timeout', '纯读请求暂不可用或超时（无写副作用），可安全重试读取。', []

    code = safe_code or ('UPSTREAM_V2_UNSUPPORTED' if http_status == 501 else 'CONTEXT_OR_OPERATION_REJECTED')
    safe_fields = fields if code == 'INVALID_INPUT' else []
    return code, 'known_refusal', controlled_refusal_message(options.command, code), safe_fields


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    parser = argparse.ArgumentParser(prog='oc-system', description='按需系统指南、只读状态与待用户确认的操作提议。')
    subparsers = parser.add_subparsers(dest='command')
    skill = subparsers.add_parser("skill", help='读取静态指南；不带topic读取总索引')
    skill.add_argument('topic', nargs='?', default='index', choices=TOPICS)
    skill.add_argument('subtopic', nargs='?', default=None, help='可选子主题（如 skill ui openui / openui-visual / openui-science）')
    catalog = subparsers.add_parser("catalog", help='只列出本人当前可用的固定操作')
    catalog_cursor = catalog.add_mutually_exclusive_group()
    catalog_cursor.add_argument('--after')
    catalog_cursor.add_argument('--cursor', help='V2 HMAC 分页游标')
    catalog.add_argument('--limit', type=int, choices=range(1, 51), default=20, metavar='1..50')
    catalog.add_argument('--topic', default=None, help='按主题过滤（如 preferences / projects / devapi）')
    catalog.add_argument('--effect', choices=('read', 'write'), default=None, help='按读写类型过滤（read 或 write）')
    catalog.add_argument('--query', default=None, help='按关键词搜索操作')
    read = subparsers.add_parser("read", help='只读状态')
    prepare = subparsers.add_parser("prepare", help='冻结提议；不执行写操作')
    apply_cmd = subparsers.add_parser("apply", help='直接执行低风险写操作；中/高风险将拒绝并提示改用 prepare')
    for name, operation in (('read', read), ('prepare', prepare), ('apply', apply_cmd)):
        operation.add_argument('operation')
        inputs = operation.add_mutually_exclusive_group()
        inputs.add_argument('--args', default='{}', help='操作参数JSON')
        inputs.add_argument('--args-file', help='从数据文件读取JSON；不执行文件')
        if name in ('prepare', 'apply'):
            operation.add_argument('--request-id', required=True, help='本次请求的唯一标识；断流重试复用同一值')
    result = subparsers.add_parser("result", help='只读取本人提议的状态/脱敏回执')
    result.add_argument('proposal', nargs='?', default=None, help='提议 UUID')
    result.add_argument('--request-id', dest='request_id', default=None, help='按发起请求时的 --request-id 查证状态（与 proposal 互斥）')
    if not args or args == ['help']:
        parser.print_help()
        return 0
    options = parser.parse_args(args)
    if options.command == 'result':
        if (options.proposal is None) == (options.request_id is None):
            result.error('必须且仅能指定 proposal UUID 或 --request-id <key> 之一')
    if options.command == 'skill':
        resolved_topic = options.topic
        if options.subtopic is not None:
            if options.topic != 'ui':
                parser.error('主题 ' + options.topic + ' 不支持子主题 ' + options.subtopic)
            mapped = UI_SUBTOPICS.get(options.subtopic)
            if mapped is None:
                parser.error('无效的 ui 子主题: ' + options.subtopic + '（可选: ' + ', '.join(UI_SUBTOPICS) + '）')
            resolved_topic = mapped
        path = GUIDES / ('SKILL.md' if resolved_topic == 'index' else 'references/' + resolved_topic + '.md')
        if path.is_symlink() or not path.resolve().is_relative_to(GUIDES.resolve()):
            parser.error('指南路径不受信')
        try:
            text = path.read_text(encoding='utf-8')
        except OSError:
            parser.exit(1, '系统指南暂不可用，请使用现有界面或稍后重试。\n')
        record_platform_skill_usage(resolved_topic)
        sys.stdout.write(text)
        return 0
    try:
        context = current_context()
        raw_port = gateway_port()
        command_payload = arguments(options)
    except LocalContextError as error:
        print(json.dumps({
            'error': {
                'code': error.code,
                'category': 'known_refusal',
                'message': '当前回合 CLI 系统帮助上下文或本地网关不可用，请求未发起；可改用 MCP system_proposal 工具完成查询或提议。',
            }
        }, ensure_ascii=False), file=sys.stderr)
        return 1
    except LocalInputError as error:
        print(json.dumps({'error': {'code': error.code, 'category': 'known_refusal', 'message': '命令参数或输入格式无效，请求未发起。'}}, ensure_ascii=False), file=sys.stderr)
        return 1

    fields = []
    try:
        needs_v2_catalog = options.command == 'catalog' and (
            options.cursor is not None
            or options.topic is not None
            or options.effect is not None
            or options.query is not None
        )
        if (options.command in ('prepare', 'apply') or needs_v2_catalog) and probe_v2_support(context, raw_port):
            command_payload['clientProtocolVersion'] = 2
        value = send_help_request(context, raw_port, command_payload)
        req_id = getattr(options, 'request_id', None)
        out = annotate_state_outcome(options.command, value, req_id)
        print(json.dumps(out, ensure_ascii=False))
        return 0
    except HTTPError as error:
        try:
            code, category, msg, fields = classify_http_error(options, error)
        finally:
            error.close()
    except (OSError, URLError, TimeoutError, HTTPException, ValueError, TypeError, KeyError):
        req_id = getattr(options, 'request_id', None)
        if options.command in ('prepare', 'apply'):
            code = 'UNAVAILABLE'
            category = 'submission_uncertain'
            msg = uncertain_submission_message(req_id)
        else:
            code = 'READ_TIMEOUT'
            category = 'read_timeout'
            msg = '纯读请求网络波动或超时（无写副作用），可安全重试读取。'
    err_body = {'code': code, 'category': category, 'message': msg}
    if code == 'INVALID_INPUT' and fields:
        err_body['fields'] = fields
    print(json.dumps({'error': err_body}, ensure_ascii=False), file=sys.stderr)
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
