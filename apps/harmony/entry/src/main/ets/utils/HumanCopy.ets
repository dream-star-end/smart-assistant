function containsCjk(text: string): boolean {
  for (let i: number = 0; i < text.length; i++) {
    const code: number = text.charCodeAt(i);
    if (code >= 0x4E00 && code <= 0x9FFF) {
      return true;
    }
  }
  return false;
}

function containsIpPattern(text: string): boolean {
  let dotCount: number = 0;
  let digitRun: number = 0;
  for (let i: number = 0; i < text.length; i++) {
    const ch: string = text.charAt(i);
    if (ch >= '0' && ch <= '9') {
      digitRun++;
    } else if (ch === '.' && digitRun > 0) {
      dotCount++;
      digitRun = 0;
      if (dotCount >= 3) {
        return true;
      }
    } else {
      dotCount = 0;
      digitRun = 0;
    }
  }
  return false;
}

const FORBIDDEN_USER_CHINESE: string[] = [
  'http://',
  'https://',
  'http ',
  'http_',
  'error',
  'exception',
  'stack',
  'token',
  'bearer',
  'websocket',
  'json',
  'undefined',
  'null',
  'ping',
  'openui',
  'sandbox',
  'stdout',
  'stderr',
  'shell',
  'bash',
  '__',
  '/home/',
  '.ts:',
  '.js:'
];

function isCleanUserChinese(text: string): boolean {
  const trimmed: string = text.trim();
  if (trimmed.length === 0 || trimmed.length > 120) {
    return false;
  }
  if (!containsCjk(trimmed)) {
    return false;
  }
  if (containsIpPattern(trimmed) ||
      /\b(?:[a-z][a-z0-9]*_[a-z0-9_]+|ECONN\w+|ETIMEDOUT|ENOENT|ENOSPC|EACCES|EPIPE|ENOTFOUND|CUDA|SQLSTATE|requestId|traceId|failed to fetch|bad gateway|too many requests)\b/i.test(trimmed) ||
      /[跟追]踪号|(?:返回|状态码|HTTP)\s*[:：]?\s*[45]\d\d\b|\/(?:api|opt|var|etc|tmp|root|usr|run|workspace)\/|[a-z]:\\|[a-z]+:\/\/\S|\{\s*"|<html|<!doctype|(?:password|secret|cookie|api[ -]?key)\s*[:=]|sk-[a-z0-9_-]{8,}/i.test(trimmed)) {
    return false;
  }
  const lower: string = trimmed.toLowerCase();
  for (let i: number = 0; i < FORBIDDEN_USER_CHINESE.length; i++) {
    if (lower.indexOf(FORBIDDEN_USER_CHINESE[i]) >= 0) {
      return false;
    }
  }
  return true;
}

function parseIntStrict(raw: string): number {
  const trimmed: string = raw.trim();
  if (trimmed.length === 0) {
    return -1;
  }
  for (let i: number = 0; i < trimmed.length; i++) {
    const ch: string = trimmed.charAt(i);
    if (ch < '0' || ch > '9') {
      return -1;
    }
  }
  const val: number = parseInt(trimmed, 10);
  return isNaN(val) ? -1 : val;
}

function padTwo(n: number): string {
  return n < 10 ? ('0' + n.toString()) : n.toString();
}

function splitWhitespace(raw: string): string[] {
  const trimmed: string = raw.trim();
  const len: number = trimmed.length;
  if (len === 0) {
    return [];
  }
  const parts: string[] = [];
  let start: number = -1;
  for (let i: number = 0; i < len; i++) {
    const code: number = trimmed.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      if (start >= 0) {
        parts.push(trimmed.substring(start, i));
        start = -1;
      }
    } else if (start < 0) {
      start = i;
    }
  }
  if (start >= 0) {
    parts.push(trimmed.substring(start, len));
  }
  return parts;
}

function weekdayName(dayNum: number): string {
  if (dayNum === 0 || dayNum === 7) {
    return '日';
  }
  if (dayNum === 1) {
    return '一';
  }
  if (dayNum === 2) {
    return '二';
  }
  if (dayNum === 3) {
    return '三';
  }
  if (dayNum === 4) {
    return '四';
  }
  if (dayNum === 5) {
    return '五';
  }
  if (dayNum === 6) {
    return '六';
  }
  return '';
}

function stripMcpToolPrefix(lower: string): string {
  if (lower.indexOf('__') < 0 && !lower.startsWith('default_api:') && !lower.startsWith('mcp_')) {
    return lower;
  }
  let name: string = lower;
  if (name.startsWith('default_api:')) {
    name = name.substring(12);
  }
  // Handle nested prefixes like mcp__ocbridge__mcp__openclaude-memory__oc_bash
  let guard: number = 0;
  while (guard < 4) {
    guard++;
    if (name.startsWith('mcp__')) {
      const nextSep: number = name.indexOf('__', 5);
      if (nextSep > 5 && nextSep + 2 < name.length) {
        name = name.substring(nextSep + 2);
        continue;
      }
    }
    if (name.startsWith('mcp_')) {
      const nextSep2: number = name.indexOf('__', 4);
      if (nextSep2 > 4 && nextSep2 + 2 < name.length) {
        name = name.substring(nextSep2 + 2);
        continue;
      }
      if (name.startsWith('mcp_ocbridge_')) {
        name = name.substring(13);
        continue;
      }
    }
    if (name.startsWith('ocbridge__')) {
      name = name.substring(10);
      continue;
    }
    break;
  }
  return name;
}

export function extractSafeToolBasename(rawInput: string): string {
  const trimmed: string = rawInput.trim();
  if (trimmed.length === 0) {
    return '';
  }
  // Extract candidate path or target from JSON-like or CLI preview without leaking full home paths or secrets
  let candidate: string = '';
  const pathKeys: string[] = [
    '"file_path"',
    '"path"',
    '"Path"',
    '"notebook_path"',
    '"filename"',
    '"url"',
    '"query"',
    '"pattern"',
    '"skill"'
  ];
  for (let k: number = 0; k < pathKeys.length; k++) {
    const keyIdx: number = trimmed.indexOf(pathKeys[k]);
    if (keyIdx >= 0) {
      const colonIdx: number = trimmed.indexOf(':', keyIdx + pathKeys[k].length);
      if (colonIdx > 0) {
        const firstQ: number = trimmed.indexOf('"', colonIdx + 1);
        if (firstQ > colonIdx) {
          const secondQ: number = trimmed.indexOf('"', firstQ + 1);
          if (secondQ > firstQ + 1) {
            candidate = trimmed.substring(firstQ + 1, secondQ).trim();
            break;
          }
        }
      }
    }
  }
  if (candidate.length === 0 && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    // Plain path or simple token
    const tokens: string[] = splitWhitespace(trimmed);
    for (let i: number = 0; i < tokens.length; i++) {
      const tok: string = tokens[i];
      if (tok.indexOf('/') >= 0 && !tok.startsWith('-')) {
        candidate = tok;
        break;
      }
    }
  }
  if (candidate.length === 0) {
    return '';
  }
  // Strip query string / quotes
  let clean: string = candidate;
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith('\'') && clean.endsWith('\''))) {
    clean = clean.substring(1, clean.length - 1);
  }
  const qIdx: number = clean.indexOf('?');
  if (qIdx >= 0) {
    clean = clean.substring(0, qIdx);
  }
  // If URL, return host only (desensitized)
  if (clean.startsWith('http://') || clean.startsWith('https://')) {
    const afterProto: number = clean.indexOf('://') + 3;
    const slashAfter: number = clean.indexOf('/', afterProto);
    const host: string = slashAfter > afterProto ? clean.substring(afterProto, slashAfter) : clean.substring(afterProto);
    if (host.length > 0 && host.length <= 42 && !containsIpPattern(host)) {
      return host;
    }
    return '';
  }
  // Never expose secrets or tokens
  const lowerClean: string = clean.toLowerCase();
  if (
    lowerClean.indexOf('token') >= 0 ||
    lowerClean.indexOf('secret') >= 0 ||
    lowerClean.indexOf('password') >= 0 ||
    lowerClean.indexOf('bearer') >= 0 ||
    lowerClean.indexOf('.env') >= 0
  ) {
    return '';
  }
  // Extract basename after last '/' or '\'
  let lastSlash: number = clean.lastIndexOf('/');
  const lastBack: number = clean.lastIndexOf('\\');
  if (lastBack > lastSlash) {
    lastSlash = lastBack;
  }
  let base: string = lastSlash >= 0 ? clean.substring(lastSlash + 1) : clean;
  base = base.trim();
  if (base.length === 0 || base === '.' || base === '..') {
    return '';
  }
  if (base.length > 34) {
    base = base.substring(0, 31) + '…';
  }
  return base;
}

export function toolLabel(raw: string): string {
  return humanizeToolName(raw);
}

export function humanizeToolName(raw: string): string {
  const trimmed: string = raw.trim();
  if (trimmed.length === 0) {
    return '辅助处理';
  }
  const lowerRaw: string = trimmed.toLowerCase();
  const lower: string = stripMcpToolPrefix(lowerRaw);

  // V5 platform CLI & MCP tools first (before generic bash/search fallbacks)
  if (
    lower.indexOf('oc-browser') >= 0 ||
    lower.indexOf('oc_browser') >= 0 ||
    lower === 'browser' ||
    lower === 'live_browser' ||
    lower === 'browser_handoff' ||
    lower.indexOf('browser') >= 0
  ) {
    return '操作浏览器';
  }
  if (
    lower.indexOf('oc-studio') >= 0 ||
    lower.indexOf('oc_studio') >= 0 ||
    lower.indexOf('oc-muse') >= 0 ||
    lower.indexOf('oc_muse') >= 0 ||
    lower.indexOf('oc-h3') >= 0 ||
    lower.indexOf('media-studio') >= 0 ||
    lower.indexOf('video') >= 0 ||
    lower.indexOf('audio') >= 0
  ) {
    return '创作多媒体';
  }
  if (
    lower.indexOf('oc-site') >= 0 ||
    lower.indexOf('oc_site') >= 0 ||
    lower.indexOf('site_publish') >= 0 ||
    lower === 'site'
  ) {
    return '发布站点';
  }
  if (
    lower.indexOf('oc-lit') >= 0 ||
    lower.indexOf('oc_lit') >= 0 ||
    lower.indexOf('oc-cite') >= 0 ||
    lower.indexOf('oc_cite') >= 0 ||
    lower.indexOf('oc-ingest') >= 0 ||
    lower.indexOf('oc_ingest') >= 0
  ) {
    return '检索文献';
  }
  if (
    lower.indexOf('oc-web') >= 0 ||
    lower.indexOf('oc_web') >= 0 ||
    lower === 'webfetch' ||
    lower === 'web_fetch' ||
    lower === 'fetch' ||
    lower === 'open_url'
  ) {
    return '读取网页';
  }
  if (
    lower === 'websearch' ||
    lower === 'web_search' ||
    lower === 'search_web' ||
    lower === 'search'
  ) {
    return '联网搜索';
  }
  if (
    lower === 'swarm' ||
    lower === 'swarm_wait' ||
    lower === 'post_message' ||
    lower === 'read_board' ||
    lower.indexOf('swarm') >= 0
  ) {
    return '蜂群协作';
  }
  if (
    lower === 'oc-system' ||
    lower === 'oc_system' ||
    lower === 'system_proposal' ||
    lower.indexOf('system_proposal') >= 0
  ) {
    return '调整系统设置';
  }
  if (
    lower === 'oc-task' ||
    lower === 'oc_task' ||
    lower === 'task_create' ||
    lower === 'present_task_approval' ||
    lower.indexOf('task_approval') >= 0
  ) {
    return '管理任务';
  }
  if (
    lower === 'skill' ||
    lower === 'skill_view' ||
    lower === 'skill_search' ||
    lower === 'skill_save' ||
    lower.indexOf('skill_') >= 0
  ) {
    return '加载技能';
  }
  if (
    lower === 'searchextratools' ||
    lower === 'executeextratool' ||
    lower === 'search_extra_tools' ||
    lower === 'execute_extra_tool'
  ) {
    return '调用扩展工具';
  }
  if (
    lower === 'read' ||
    lower === 'read_file' ||
    lower === 'readfile' ||
    lower === 'view_file' ||
    lower === 'read_resource' ||
    lower === 'cat'
  ) {
    return '阅读文件';
  }
  if (
    lower === 'write' ||
    lower === 'write_file'
  ) {
    return '写入文件';
  }
  if (
    lower === 'edit' ||
    lower === 'edit_file' ||
    lower === 'multiedit' ||
    lower === 'notebookedit' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content' ||
    lower === 'patch'
  ) {
    return '修改文件';
  }
  if (
    lower === 'grep' ||
    lower === 'grep_search' ||
    lower === 'rg'
  ) {
    return '检索代码';
  }
  if (
    lower === 'glob' ||
    lower === 'find' ||
    lower === 'find_by_name' ||
    lower === 'list_dir' ||
    lower === 'list_resources' ||
    lower === 'ls' ||
    lower === 'search_files'
  ) {
    return '查找文件';
  }
  if (
    lower === 'bash' ||
    lower === 'oc_bash' ||
    lower === 'shell' ||
    lower === 'bashtool' ||
    lower === 'run_command' ||
    lower === 'terminal' ||
    lower === 'exec' ||
    lower === 'command' ||
    lower.indexOf('bash') >= 0 ||
    lower.indexOf('shell') >= 0
  ) {
    return '执行命令';
  }
  if (
    lower === 'askuserquestion' ||
    lower === 'ask_user_question' ||
    lower === 'ask_question' ||
    lower === 'ask'
  ) {
    return '向你确认';
  }
  if (
    lower === 'plan' ||
    lower === 'todowrite' ||
    lower === 'todo_write' ||
    lower === 'todo' ||
    lower === 'update_plan' ||
    lower === 'update_steps' ||
    trimmed === '执行计划' ||
    trimmed === '规划步骤'
  ) {
    return '规划步骤';
  }
  if (
    lower === 'delegate' ||
    lower === 'delegate_task' ||
    lower === 'delegate_tasks' ||
    lower === 'send_to_agent' ||
    lower === 'subagent' ||
    lower === 'task' ||
    lower === 'invoke_subagent' ||
    lower === 'agent' ||
    trimmed === '协作专家' ||
    trimmed === '协同处理' ||
    lower.indexOf('delegate') >= 0 ||
    lower.indexOf('subagent') >= 0
  ) {
    return '协同处理';
  }
  if (
    lower.indexOf('image') >= 0 ||
    lower.indexOf('draw') >= 0 ||
    lower.indexOf('paint') >= 0 ||
    lower.indexOf('photo') >= 0
  ) {
    return '处理图片';
  }
  if (
    lower.indexOf('schedule') >= 0 ||
    lower.indexOf('remind') >= 0 ||
    lower.indexOf('cron') >= 0 ||
    lower.indexOf('calendar') >= 0
  ) {
    return '管理提醒';
  }
  if (
    lower.indexOf('memory') >= 0 ||
    lower.indexOf('core_search') >= 0 ||
    lower.indexOf('core-search') >= 0 ||
    lower.indexOf('session_search') >= 0 ||
    lower.indexOf('archival') >= 0 ||
    lower.indexOf('fact_query') >= 0 ||
    lower.indexOf('note') >= 0
  ) {
    return '查阅记忆';
  }
  if (lower.indexOf('calc') >= 0 || lower.indexOf('python') >= 0 || lower.indexOf('math') >= 0) {
    return '数据分析';
  }
  if (isCleanUserChinese(trimmed)) {
    return trimmed;
  }
  return '辅助处理';
}

export function humanizeToolActionLabel(toolName: string, rawSummary: string, inputPreview: string = ''): string {
  const s: string = rawSummary.trim();
  if (s.length > 0 && s.length <= 28 && isCleanUserChinese(s) && s.indexOf('{') < 0 && s.indexOf('/') < 0) {
    return s;
  }
  const baseLabel: string = humanizeToolName(toolName);
  // If generic shell command invokes a known V5 CLI tool, surface its natural semantic verb
  if (baseLabel === '执行命令' && inputPreview.length > 0) {
    const lowIn: string = inputPreview.toLowerCase();
    if (lowIn.indexOf('oc-browser') >= 0) {
      return '操作浏览器';
    }
    if (lowIn.indexOf('oc-studio') >= 0 || lowIn.indexOf('oc-muse') >= 0 || lowIn.indexOf('oc-h3') >= 0) {
      return '创作多媒体';
    }
    if (lowIn.indexOf('oc-site') >= 0) {
      return '发布站点';
    }
    if (lowIn.indexOf('oc-web') >= 0) {
      return '读取网页';
    }
    if (lowIn.indexOf('oc-lit') >= 0 || lowIn.indexOf('oc-cite') >= 0 || lowIn.indexOf('oc-ingest') >= 0) {
      return '检索文献';
    }
    if (lowIn.indexOf('oc-memory') >= 0) {
      return '查阅记忆';
    }
    if (lowIn.indexOf('oc-task') >= 0) {
      return '管理任务';
    }
    if (lowIn.indexOf('oc-system') >= 0) {
      return '调整系统设置';
    }
  }
  return baseLabel;
}

export function humanizeToolStepDetail(toolName: string, rawSummary: string, inputPreview: string): string {
  const verb: string = humanizeToolActionLabel(toolName, rawSummary, inputPreview);
  const target: string = extractSafeToolBasename(inputPreview);
  if (target.length > 0 && verb.indexOf(target) < 0) {
    return verb + ' · ' + target;
  }
  return verb;
}

export function humanizePermissionSummary(toolName: string, rawInput: string): string {
  const action: string = humanizeToolName(toolName);
  const trimmed: string = rawInput.trim();
  if (
    trimmed.length > 0 &&
    trimmed.length <= 80 &&
    isCleanUserChinese(trimmed) &&
    trimmed.indexOf('{') < 0 &&
    trimmed.indexOf('}') < 0 &&
    trimmed.indexOf('[') < 0 &&
    trimmed.indexOf('```') < 0
  ) {
    return trimmed;
  }
  if (action === '执行命令' || action === '执行操作') {
    return '从简需要你的同意，以继续完成当前操作。';
  }
  if (action === '修改文件' || action === '写入文件' || action === '编辑文件') {
    return '从简准备修改或保存相关内容，是否同意继续？';
  }
  if (action === '阅读文件' || action === '查看文件') {
    return '从简需要查看相关资料以继续回答，是否同意？';
  }
  if (action === '联网搜索' || action === '读取网页' || action === '操作浏览器') {
    return '从简需要联网获取最新信息，是否同意继续？';
  }
  return '从简需要执行「' + action + '」以继续完成你的请求，是否同意？';
}

export function humanizeToolStatus(running: boolean, isError: boolean): string {
  if (running) {
    return '进行中...';
  }
  if (isError) {
    return '未获取到结果';
  }
  return '已完成';
}

export function humanizeStageStatus(status: string, detail: string): string {
  const s: string = status.trim().toLowerCase();
  const d: string = detail.trim();

  if (s.length === 0) {
    if (d.length === 0) {
      return '';
    }
    return isCleanUserChinese(d) ? d : '正在处理你的请求...';
  }

  if (
    s === 'completed' ||
    s === 'done' ||
    s === 'idle' ||
    s === 'ready' ||
    s === 'finished'
  ) {
    return '';
  }
  if (
    s === 'connecting' ||
    s === 'waking' ||
    s === 'starting' ||
    s === 'engine_starting' ||
    s === 'cold_start' ||
    s === 'initializing' ||
    s === 'booting' ||
    s === 'preparing'
  ) {
    return '正在准备回复...';
  }
  if (s === 'queued' || s === 'pending' || s === 'waiting') {
    return '正在排队处理...';
  }
  if (s === 'thinking' || s === 'reasoning' || s === 'analyzing') {
    return '正在思考...';
  }
  if (
    s === 'tool' ||
    s === 'tool_use' ||
    s === 'tools' ||
    s === 'calling_tool' ||
    s === 'executing' ||
    s === 'running_tool' ||
    s === 'running'
  ) {
    return '正在处理你的请求...';
  }
  if (
    s === 'streaming' ||
    s === 'generating' ||
    s === 'responding' ||
    s === 'writing' ||
    s === 'answering' ||
    s === 'outputting'
  ) {
    return '正在组织回复...';
  }
  if (s === 'retrying' || s === 'retry') {
    if (isCleanUserChinese(d)) {
      return d;
    }
    return '网络短暂波动，正在重试...';
  }
  if (s === 'compacting' || s === 'compact' || s === 'summarizing') {
    return '正在整理对话...';
  }
  if (
    s === 'waiting_permission' ||
    s === 'permission' ||
    s === 'awaiting_approval' ||
    s === 'awaiting_user'
  ) {
    return '等待你的确认...';
  }
  if (s === 'stopping' || s === 'cancelling' || s === 'aborting') {
    return '正在停止回复...';
  }
  if (s === 'delegating' || s === 'subagent') {
    return '正在协同处理...';
  }
  if (s === 'failed' || s === 'error') {
    return '本次回复未能完成';
  }
  if (isCleanUserChinese(d)) {
    return d;
  }
  return '正在处理你的请求...';
}

// Match the gateway's validated delay, not a number embedded in a diagnostic.
export function isIdleRecoveryCode(code: string): boolean {
  return /^IDLE_RECOVERY_PENDING:([1-9]|1[0-5])$/i.test(code);
}

export function humanizeError(statusCode: number, code: string, rawMessage: string): string {
  const upperCode: string = code.trim().toUpperCase();
  const raw: string = rawMessage.trim();
  const lowerRaw: string = raw.toLowerCase();

  if (upperCode === 'SERVICE_RESTART' || upperCode === 'ENGINE_RESTART' || upperCode === 'SERVER_RESTART') {
    return '服务刚刚完成更新，回复已暂停在断点，点击下方按钮可从断点继续。';
  }
  if (upperCode === 'SESSION_COMPACT_IN_PROGRESS') {
    return '正在整理长对话，本条消息尚未处理，请稍后继续。';
  }
  if (isIdleRecoveryCode(upperCode)) {
    const minutes: string = upperCode.slice('IDLE_RECOVERY_PENDING:'.length);
    return '正在整理长对话，约 ' + minutes + ' 分钟后可继续。本条消息尚未处理，未计费。';
  }
  if (upperCode === 'AUTH_ERROR') {
    return '模型服务认证未通过，请检查配置或联系管理员。';
  }
  if (upperCode === 'MODEL_POOL_BUSY' || upperCode === 'MODEL_CAPACITY') {
    return '当前模型访问量较大，请稍后再试或切换模型。';
  }
  if (
    upperCode === 'TURNSTILE_FAILED' ||
    upperCode === 'TURNSTILE_REQUIRED' ||
    upperCode === 'CAPTCHA_REQUIRED' ||
    upperCode === 'VERIFICATION_REQUIRED'
  ) {
    return '请在网页端完成安全验证后重试';
  }
  if (
    upperCode === 'INVALID_CREDENTIALS' ||
    upperCode === 'WRONG_PASSWORD' ||
    upperCode === 'LOGIN_FAILED'
  ) {
    return '账号或密码有误，请核对后再试';
  }
  if (upperCode === 'EMAIL_NOT_VERIFIED') {
    return '账号邮箱尚未验证，请先完成邮件验证';
  }
  if (
    upperCode === 'UNAUTHORIZED' ||
    upperCode === 'AUTH_EXPIRED' ||
    upperCode === 'TOKEN_EXPIRED' ||
    upperCode === 'INVALID_TOKEN' ||
    upperCode === 'SESSION_EXPIRED'
  ) {
    return '登录状态已失效，请重新登录';
  }
  if (
    upperCode === 'INSUFFICIENT_CREDITS' ||
    upperCode === 'QUOTA_EXCEEDED' ||
    upperCode === 'BALANCE_INSUFFICIENT' ||
    upperCode === 'PAYMENT_REQUIRED'
  ) {
    return '当前可用额度不足，请补充后再试';
  }
  if (
    upperCode === 'MODEL_UNAVAILABLE' ||
    upperCode === 'MODEL_LOCKED' ||
    upperCode === 'POLICY_BLOCKED'
  ) {
    return '当前模型暂不可用，请切换其他模型后再试';
  }
  if (upperCode === 'RATE_LIMITED' || upperCode === 'TOO_MANY_REQUESTS') {
    return '操作太频繁了，请稍后再试';
  }
  if (upperCode === 'FORBIDDEN' || upperCode === 'PERMISSION_DENIED' || upperCode === 'ACCESS_DENIED') {
    return '当前账号暂无权限执行此操作';
  }
  if (upperCode === 'NOT_FOUND') {
    return '未找到对应内容，请刷新后再试';
  }
  if (upperCode === 'CONFLICT' || upperCode === 'VERSION_CONFLICT') {
    return '内容刚刚有更新，请刷新后再试';
  }
  if (
    upperCode === 'NETWORK_ERROR' ||
    upperCode === 'ECONNREFUSED' ||
    upperCode === 'ENOTFOUND' ||
    upperCode === 'ERR_NETWORK'
  ) {
    return '无法连接到服务，请检查网络后重试';
  }
  if (upperCode === 'TIMEOUT' || upperCode === 'ETIMEDOUT') {
    return '请求超时了，请稍后再试';
  }
  if (
    upperCode === 'SERVICE_UNAVAILABLE' ||
    upperCode === 'OVERLOADED' ||
    upperCode === 'UPSTREAM_ERROR' ||
    upperCode === 'INTERNAL_ERROR'
  ) {
    return '服务暂时繁忙，请稍后再试';
  }

  if (lowerRaw.indexOf('turnstile') >= 0 || lowerRaw.indexOf('captcha') >= 0) {
    return '请在网页端完成安全验证后重试';
  }
  if (lowerRaw.indexOf('timed out') >= 0 || lowerRaw.indexOf('timeout') >= 0) {
    return '请求超时了，请稍后再试';
  }
  if (
    lowerRaw.indexOf('couldn\'t resolve') >= 0 ||
    lowerRaw.indexOf('couldn\'t connect') >= 0 ||
    lowerRaw.indexOf('failed to connect') >= 0 ||
    lowerRaw.indexOf('network') >= 0 ||
    lowerRaw.indexOf('dns') >= 0 ||
    lowerRaw.indexOf('socket') >= 0 ||
    lowerRaw.indexOf('offline') >= 0 ||
    lowerRaw.indexOf('unreachable') >= 0 ||
    lowerRaw.indexOf('connection reset') >= 0 ||
    lowerRaw.indexOf('connection refused') >= 0 ||
    lowerRaw.indexOf('ssl') >= 0 ||
    lowerRaw.indexOf('tls') >= 0
  ) {
    return '无法连接到服务，请检查网络后重试';
  }
  if (
    lowerRaw.indexOf('invalid credentials') >= 0 ||
    lowerRaw.indexOf('wrong password') >= 0 ||
    lowerRaw.indexOf('invalid password') >= 0
  ) {
    return '账号或密码有误，请核对后再试';
  }
  if (lowerRaw.indexOf('credit') >= 0 || lowerRaw.indexOf('balance') >= 0 || lowerRaw.indexOf('quota') >= 0) {
    return '当前可用额度不足，请补充后再试';
  }
  if (lowerRaw.indexOf('rate limit') >= 0 || lowerRaw.indexOf('too many') >= 0) {
    return '操作太频繁了，请稍后再试';
  }
  if (lowerRaw.indexOf('maintenance') >= 0) {
    return '服务正在维护中，请稍后再试';
  }

  if (statusCode >= 500) {
    return '服务暂时繁忙，请稍后再试';
  }
  if (statusCode === 429) {
    return '操作太频繁了，请稍后再试';
  }
  if (statusCode === 401) {
    return '登录状态已失效，请重新登录';
  }
  if (statusCode === 402) {
    return '当前可用额度不足，请补充后再试';
  }
  if (statusCode === 403) {
    return '当前账号暂无权限执行此操作';
  }
  if (statusCode === 404) {
    return '未找到对应内容，请刷新后再试';
  }
  if (statusCode === 408) {
    return '请求超时了，请稍后再试';
  }
  if (statusCode === 409) {
    return '内容刚刚有更新，请刷新后再试';
  }
  if (statusCode === 400 || statusCode === 422) {
    if (isCleanUserChinese(raw)) {
      return raw;
    }
    return '账号或提交信息有误，请检查后重试';
  }
  if (statusCode >= 400 && statusCode < 500) {
    if (isCleanUserChinese(raw)) {
      return raw;
    }
    return '请求未能完成，请检查后重试';
  }
  if (statusCode === 0) {
    if (isCleanUserChinese(raw)) {
      return raw;
    }
    return upperCode.length > 0 ? '操作未完成，请稍后再试。' : '无法连接到服务，请检查网络后重试';
  }
  if (isCleanUserChinese(raw)) {
    return raw;
  }
  return '暂时遇到一点问题，请稍后重试';
}

export function serverDisplayName(baseUrl: string): string {
  const lower: string = baseUrl.trim().toLowerCase();
  if (lower.length === 0 || lower.indexOf('38.55.252.217') >= 0) {
    return '从简默认服务';
  }
  if (lower.indexOf('congjianai.com') >= 0) {
    return '从简商业版';
  }
  return '自定义服务';
}

export function humanizeTaskStatus(status: string): string {
  const s: string = status.trim().toLowerCase();
  if (
    s === 'todo' ||
    s === 'open' ||
    s === 'backlog' ||
    s === 'new' ||
    s === 'pending' ||
    s === 'not_started' ||
    s === 'queued'
  ) {
    return '待开始';
  }
  if (
    s === 'in_progress' ||
    s === 'inprogress' ||
    s === 'running' ||
    s === 'active' ||
    s === 'working' ||
    s === 'doing'
  ) {
    return '进行中';
  }
  if (s === 'ready') {
    return '就绪';
  }
  if (
    s === 'awaiting_approval' ||
    s === 'waiting_approval' ||
    s === 'pending_approval' ||
    s === 'needs_approval' ||
    s === 'review' ||
    s === 'in_review' ||
    s === 'waiting_user' ||
    s === 'waiting_human' ||
    s === 'pending_decision'
  ) {
    return '待你确认';
  }
  if (s === 'blocked' || s === 'stuck' || s === 'on_hold') {
    return '已受阻';
  }
  if (
    s === 'done' ||
    s === 'completed' ||
    s === 'closed' ||
    s === 'resolved' ||
    s === 'approved' ||
    s === 'finished' ||
    s === 'success'
  ) {
    return '已完成';
  }
  if (
    s === 'cancelled' ||
    s === 'canceled' ||
    s === 'archived' ||
    s === 'dropped' ||
    s === 'rejected' ||
    s === 'denied'
  ) {
    return '已取消';
  }
  if (s === 'failed' || s === 'error' || s === 'incomplete' || s === 'timeout') {
    return '未完成';
  }
  return '处理中';
}

export function humanizeTaskType(type: string): string {
  const t: string = type.trim().toLowerCase();
  if (t === 'task') {
    return '任务';
  }
  if (t === 'feature') {
    return '需求';
  }
  if (t === 'bug') {
    return '问题修复';
  }
  return '事项';
}

export function humanizeCronStatus(lastStatus: string): string {
  const s: string = lastStatus.trim().toLowerCase();
  if (s === 'ok' || s === 'success' || s === 'succeeded' || s === 'completed' || s === 'done') {
    return '上次执行成功';
  }
  if (s === 'running' || s === 'in_progress' || s === 'active' || s === 'starting') {
    return '执行中';
  }
  if (s === 'error' || s === 'failed' || s === 'fail' || s === 'crashed') {
    return '上次未完成';
  }
  if (s === 'timeout' || s === 'timed_out') {
    return '上次超时';
  }
  if (s === 'skipped' || s === 'skip' || s === 'paused' || s === 'disabled') {
    return '已跳过';
  }
  return '已记录';
}

export function humanizeDecisionSource(source: string): string {
  const s: string = source.trim().toLowerCase();
  if (s === 'turn_permission') {
    return '操作确认';
  }
  if (s === 'connector_write') {
    return '内容保存';
  }
  if (s === 'taskboard') {
    return '任务确认';
  }
  if (s === 'browser_handoff') {
    return '网页操作';
  }
  return '待确认';
}

export function formatScheduleHuman(cron: string): string {
  const trimmed: string = cron.trim();
  if (trimmed.length === 0) {
    return '自定义计划';
  }
  const lower: string = trimmed.toLowerCase();
  if (lower === '@hourly') {
    return '每小时整点';
  }
  if (lower === '@daily' || lower === '@midnight') {
    return '每天 00:00';
  }
  if (lower === '@weekly') {
    return '每周日 00:00';
  }
  if (lower === '@monthly') {
    return '每月 1 日 00:00';
  }

  const fields: string[] = splitWhitespace(trimmed);
  if (fields.length !== 5) {
    return '自定义计划';
  }

  const minField: string = fields[0];
  const hourField: string = fields[1];
  const domField: string = fields[2];
  const monField: string = fields[3];
  const dowField: string = fields[4];

  // Every N minutes: */N * * * *
  if (
    minField.startsWith('*/') &&
    hourField === '*' &&
    domField === '*' &&
    monField === '*' &&
    dowField === '*'
  ) {
    const stepMin: number = parseIntStrict(minField.substring(2));
    if (stepMin > 0 && stepMin < 60) {
      return '每 ' + stepMin.toString() + ' 分钟';
    }
    return '自定义计划';
  }

  const minute: number = parseIntStrict(minField);
  if (minute < 0 || minute > 59) {
    return '自定义计划';
  }

  // Hourly patterns: M * * * *
  if (hourField === '*' && domField === '*' && monField === '*' && dowField === '*') {
    if (minute === 0) {
      return '每小时整点';
    }
    return '每小时第 ' + minute.toString() + ' 分';
  }

  // Every N hours: M */N * * *
  if (hourField.startsWith('*/') && domField === '*' && monField === '*' && dowField === '*') {
    const stepHour: number = parseIntStrict(hourField.substring(2));
    if (stepHour > 0 && stepHour <= 24) {
      if (minute === 0) {
        return '每 ' + stepHour.toString() + ' 小时';
      }
      return '每 ' + stepHour.toString() + ' 小时（第 ' + minute.toString() + ' 分）';
    }
    return '自定义计划';
  }

  const hour: number = parseIntStrict(hourField);
  if (hour < 0 || hour > 23) {
    return '自定义计划';
  }
  const timeStr: string = padTwo(hour) + ':' + padTwo(minute);

  // Daily: M H * * *
  if (domField === '*' && monField === '*' && dowField === '*') {
    return '每天 ' + timeStr;
  }

  // Weekly / Weekday patterns: M H * * DOW
  if (domField === '*' && monField === '*' && dowField !== '*') {
    if (dowField === '1-5' || dowField === '1,2,3,4,5') {
      return '工作日 ' + timeStr;
    }
    if (dowField === '0,6' || dowField === '6,0' || dowField === '6-7' || dowField === '6,7') {
      return '每周末 ' + timeStr;
    }
    const singleDow: number = parseIntStrict(dowField);
    if (singleDow >= 0 && singleDow <= 7) {
      const name: string = weekdayName(singleDow);
      if (name.length > 0) {
        return '每周' + name + ' ' + timeStr;
      }
    }
    if (dowField.indexOf(',') >= 0) {
      const dowParts: string[] = dowField.split(',');
      const names: string[] = [];
      let valid: boolean = dowParts.length > 0;
      for (let i: number = 0; i < dowParts.length; i++) {
        const dNum: number = parseIntStrict(dowParts[i]);
        const dName: string = weekdayName(dNum);
        if (dName.length === 0) {
          valid = false;
          break;
        }
        names.push(dName);
      }
      if (valid && names.length > 0) {
        return '每周' + names.join('、') + ' ' + timeStr;
      }
    }
    return '自定义计划';
  }

  // Monthly: M H DOM * *
  if (domField !== '*' && monField === '*' && dowField === '*') {
    const dom: number = parseIntStrict(domField);
    if (dom >= 1 && dom <= 31) {
      return '每月 ' + dom.toString() + ' 日 ' + timeStr;
    }
  }

  // Specific date (e.g. one-shot): M H DOM MON *
  if (domField !== '*' && monField !== '*' && dowField === '*') {
    const dom: number = parseIntStrict(domField);
    const mon: number = parseIntStrict(monField);
    if (dom >= 1 && dom <= 31 && mon >= 1 && mon <= 12) {
      return mon.toString() + '月' + dom.toString() + '日 ' + timeStr;
    }
  }

  return '自定义计划';
}

export function formatChineseRelativeTime(ts: number): string {
  if (ts <= 0) {
    return '';
  }
  const ms: number = ts < 10000000000 ? ts * 1000 : ts;
  const diffMs: number = Date.now() - ms;
  const diffSec: number = diffMs > 0 ? Math.floor(diffMs / 1000) : 0;
  if (diffSec < 60) {
    return '刚刚';
  }
  const diffMin: number = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return diffMin.toString() + ' 分钟前';
  }
  const diffHour: number = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return diffHour.toString() + ' 小时前';
  }
  const diffDay: number = Math.floor(diffHour / 24);
  if (diffDay === 1) {
    return '昨天';
  }
  if (diffDay < 30) {
    return diffDay.toString() + ' 天前';
  }
  const d: Date = new Date(ms);
  const m: number = d.getMonth() + 1;
  const day: number = d.getDate();
  return padTwo(m) + '月' + padTwo(day) + '日';
}
