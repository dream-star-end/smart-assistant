// Node 22. Replay production handlers without loading ArkUI or a live socket.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const source = name => readFileSync(new URL('../entry/src/main/ets/' + name + '.ets', import.meta.url), 'utf8');
function block(src, signature, indent = '') {
  const start = src.indexOf(indent + signature);
  const end = src.indexOf('\n' + indent + '}', start);
  assert.ok(start >= 0 && end > start, signature);
  return src.slice(start, end + indent.length + 2);
}
const models = source('model/Models');
const api = source('net/ClarvyApiClient');
const stream = source('net/ChatStreamController');
const code = [
  source('utils/HumanCopy'),
  ...['class MediaAttachment ', 'class ToolItem ', 'class OptionItem ', 'class OptionGroup ',
    'class PermissionRequestItem ', 'class ChatMessage ', 'function isServiceRestartCode(',
    'function isCompactInProgressCode(', 'function isCallbackId(', 'function isCallbackRow(',
    'function isUnstartedCallback('].map(key => block(models, 'export ' + key)),
  block(api, 'export class ApiResult<T> '),
  ...['strVal', 'numVal', 'parseMediaRefs', 'historyErrorCode', 'parseErrorBody', 'parseHistoryMessages']
    .map(name => block(api, 'function ' + name + '(')),
  'export { parseErrorBody, parseHistoryMessages };',
  'const parseAssistantMarkdown = text => ({cleanedMarkdown: text, optionGroups: [], nextSuggestion: ""});',
  block(stream, 'function safeStr('),
  'export class Stream {',
  block(stream, 'respondPermission(', '  '),
  ...['findOrCreateAssistantMessage', 'handleOutboundMessage', 'parseExpiresAtMs',
    'handlePermissionRequest', 'handlePermissionSettled', 'handleErrorFrame', 'isCompletedReply']
    .map(name => block(stream, 'private ' + name + '(', '  ')),
  '}',
  'export class ApiFail {',
  block(api, 'private failResult<T>(', '  '),
  '}',
].join('\n');
const {
  ApiFail,
  ChatMessage,
  Stream,
  humanizeError,
  humanizePermissionSummary,
  humanizeToolName,
  toolLabel,
  parseErrorBody,
  parseHistoryMessages,
} = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(code)).toString('base64'));

function fixture() {
  const rows = [Object.assign(new ChatMessage(), {role: 'user', clientMessageId: 'b', status: 'sent'})];
  return Object.assign(new Stream(), {
    rows, getSessionList: () => rows, msgCounter: 0,
    inFlightClientMsgIds: new Map([['s', 'b']]), streamingSessions: new Map([['s', true]]),
    sessionFrameClientMsgId: new Map(), sessionLastFrameSeq: new Map(),
    thinkingStartMap: new Map(), rawAssistantTextMap: new Map(), pendingParseMsgIds: new Map(),
    lastStreamCheckpointAt: new Map(), apiClient: { getStore: () => ({ scheduleSaveMessages() {} }) },
    clearAckTimer() {}, emitImmediately() {}, applyPendingParseAndReplace() {},
    listener: { onTurnStatusChanged() {}, onErrorNotice() {},
      onReplyCompleted(id) { this.event = id; } },
  });
}

const compact = {clientMessageId: 'b', code: 'session_compact_in_progress',
  admissionCode: 'IDLE_RECOVERY_PENDING', idleRecoveryMinutes: 7, userError: {retryable: false}};

test('wait applies to the correct user turn; no immediate retry or fabricated deadline', () => {
  const c = fixture();
  for (const id of ['lsc-job', 'dlgcb-job', 'cron-origin-job', 'older']) {
    c.handleErrorFrame('s', {...compact, clientMessageId: id});
    assert.equal(c.rows[0].status, 'sent');
    assert.equal(c.inFlightClientMsgIds.get('s'), 'b');
  }
  c.handleErrorFrame('s', compact);
  assert.equal(c.rows[0].status, 'waiting');
  assert.match(c.rows[0].errorMessage, /7 分钟/);
  assert.equal(c.streamingSessions.get('s'), false);
  for (const minutes of [0, 16, 2.5, '7']) {
    const other = fixture();
    other.handleErrorFrame('s', {...compact, idleRecoveryMinutes: minutes});
    assert.doesNotMatch(other.rows[0].errorMessage, /分钟|几秒|重发/);
  }
  const retry = fixture();
  retry.handleErrorFrame('s', {clientMessageId:'b', code: compact.code, userError: {retryable:true}});
  assert.equal(retry.rows[0].status, 'error');
});

test('history does not turn an unstarted callback into a user retry, real failures stay visible', () => {
  const injected = {role: 'user', _clientMessageId: 'lsc-a', text: 'internal', status: 'error'};
  const err = {role: 'assistant', _clientMessageId: 'lsc-a', _errorCode: compact.code,
    _userError: {title:'SOME_RAW_TITLE', code: 'AUTH_ERROR', message: '动作失败：MODEL_POOL_BUSY'}};
  const rows = parseHistoryMessages([injected, err]);
  assert.deepEqual(rows.map(r => r.role), ['system']);
  assert.deepEqual(parseHistoryMessages([{...injected, id:'lsc-a', _clientMessageId:''}, err]).map(r => r.role), ['system']);
  const actual = parseHistoryMessages([injected, {...err, _dispatchOutcome: 'executed_error', _errorCode: 'AUTH_ERROR'}]);
  assert.equal(actual[1].errorTitle, '本次回复未能完成');
  const recovered = parseHistoryMessages([{...err, _errorCode:'IDLE_RECOVERY_PENDING:4', _clientMessageId:'b',
    text:'[error] internal: worker unavailable'}]);
  assert.equal(recovered[0].text, '');
  assert.match(recovered[0].errorMessage, /4 分钟/);
  assert.match(actual[1].errorMessage, /认证/);
  assert.doesNotMatch(humanizeError(0, 'unknown', '同步失败：MODEL_POOL_BUSY'), /MODEL_POOL_BUSY/);
  assert.equal(humanizeError(400, 'unknown', '验证码已过期'), '验证码已过期');
});

test('only clean finals with a current answer emit completion, never a compat error terminator', () => {
  const frame = {clientMessageId: 'b', isFinal: true, blocks: [{kind:'text', text:'结果'}]};
  for (const meta of [{interrupted:'service_restart'}, {stopReason:'error'}, {errorCode:'failed'}, {stopReason:'max_tokens'}]) {
    const c = fixture();
    c.handleOutboundMessage('s', {...frame, meta});
    assert.equal(c.listener.event, undefined);
  }
  const c = fixture();
  c.handleOutboundMessage('s', frame);
  assert.equal(c.listener.event, 's');
  const failed = fixture();
  failed.handleErrorFrame('s', {clientMessageId:'b', userError:{code:'AUTH_ERROR', title:'RAW_TITLE'}});
  failed.handleOutboundMessage('s', {...frame, blocks:[{kind:'text', text:'[error] SOME_RAW_DETAIL'}]});
  assert.equal(failed.listener.event, undefined);
  assert.equal(failed.rows[1].text, '');
  assert.equal(failed.rows[1].errorTitle, '本次回复未能完成');
});

test('humanizeError preserves valid Chinese copy (numbers, short terms, 403/404 reasons, >120 chars) and blocks real stacktraces', () => {
  for (const cleanMsg of [
    '正文限500字',
    '输入内容不能超过 500 字，当前已输入 518 字',
    '当前工作区禁用了 gen_image 节点',
    '子 Agent 正在运行，请稍候再试',
    '剩余 Token 额度不足，请补充后再试',
    '请上传合法的 JSON 配置文件',
    '当前模型暂不支持 OpenUI 动态视图渲染',
    '网络延迟（Ping）偏高，建议切换网络',
    '技术栈 Stack 模板已更新，请重新选择',
    '沙箱 Sandbox 环境正在准备中，暂不可执行 Bash 脚本',
    '请先修正表格中的 Error 提示列',
    '仅支持上传 PDF/Word/Excel 文档',
    '单次最多返回 500 条记录，请缩小查询范围',
    '摘要最多返回500字，请分段提交',
    '单页最多返回 400 个结果',
    '日志最多返回 500 行内容',
    '导出数据单次最多返回 500 MB',
  ]) {
    assert.equal(humanizeError(400, 'VALIDATION', cleanMsg), cleanMsg);
  }

  // Empty-body HTTP 429/403/404 must not be masked by local client defaultMsg (e.g. login fallback).
  const apiFail = new ApiFail();
  const empty429 = apiFail.failResult({ statusCode: 429, body: '', networkError: '' }, '登录失败，请检查账号和密码');
  assert.equal(empty429.errorMessage, '操作太频繁了，请稍后再试');
  const html403 = apiFail.failResult({ statusCode: 403, body: '<html>403</html>', networkError: '' }, '登录失败，请检查账号和密码');
  assert.equal(html403.errorMessage, '当前账号暂无权限执行此操作');
  const empty404 = apiFail.failResult({ statusCode: 404, body: '', networkError: '' }, '获取会话列表失败');
  assert.equal(empty404.errorMessage, '未找到对应内容，请刷新后再试');
  const server429 = apiFail.failResult(
    { statusCode: 429, body: JSON.stringify({ error: { message: '登录尝试过于频繁，请 60 秒后再试' } }), networkError: '' },
    '登录失败，请检查账号和密码',
  );
  assert.equal(server429.errorMessage, '登录尝试过于频繁，请 60 秒后再试');
  const empty400 = apiFail.failResult({ statusCode: 400, body: '', networkError: '' }, '登录失败，请检查账号和密码');
  assert.equal(empty400.errorMessage, '登录失败，请检查账号和密码');
  const parse200 = apiFail.failResult({ statusCode: 200, body: 'not-json', networkError: '' }, '解析登录响应失败');
  assert.equal(parse200.errorMessage, '解析登录响应失败');
  assert.equal(parseErrorBody(429, '', '登录失败，请检查账号和密码').message, '');

  // HTTP 403 / 404 / 408 / 409 / 413 / 429 explicit Chinese reasons preserved; technical/empty falls back.
  assert.equal(humanizeError(403, 'HTTP_403', '当前组织已关闭外部站点发布权限'), '当前组织已关闭外部站点发布权限');
  assert.equal(humanizeError(403, 'FORBIDDEN', '仅工作区管理员可修改该设置'), '仅工作区管理员可修改该设置');
  assert.equal(humanizeError(403, 'FORBIDDEN', 'Forbidden'), '当前账号暂无权限执行此操作');
  assert.equal(humanizeError(404, 'HTTP_404', '该归档文件已过期，无法召回'), '该归档文件已过期，无法召回');
  assert.equal(humanizeError(404, 'NOT_FOUND', 'Not Found'), '未找到对应内容，请刷新后再试');
  assert.equal(humanizeError(429, 'RATE_LIMITED', '今日免费生图次数（500次）已达上限'), '今日免费生图次数（500次）已达上限');

  // >120-char valid Chinese prompts preserved verbatim up to 300 chars, lightly truncated above 300 chars.
  const longChinese = '由于当前工作区开启了严格的文献合规策略，单次批量上传的参考资料总大小不能超过 500 MB，'
    + '且暂不支持包含宏脚本的旧版模板文件。请先将需要精读的章节导出为标准 PDF/Word 文档后再重新发起分析，'
    + '当前会话中已整理的大纲与长期记忆索引均已安全保留，无需重新创建新对话。';
  assert.ok(longChinese.length > 120 && longChinese.length <= 300);
  assert.equal(humanizeError(400, 'VALIDATION', longChinese), longChinese);

  const over300 = '单次导入的文档章节正文限500字以内，请拆分后继续处理。'.repeat(12);
  const clipped = humanizeError(400, 'VALIDATION', over300);
  assert.ok(clipped.startsWith('单次导入的文档章节正文限500字以内') && clipped.endsWith('…'));
  assert.equal(clipped.length, 301);

  // Real stacktraces, machine codes, HTTP diagnostics, internal paths, raw HTML/JSON, and secrets blocked.
  for (const dirty of [
    '请求失败：MODEL_POOL_BUSY',
    '读取失败：/home/agent/secret.txt',
    '保存失败：HTTP 503',
    '上游服务返回 502，请稍后再试',
    '接口返回: 500',
    '验证失败：Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    '密钥异常 sk-abcdefgh1234567890',
    '发生异常（追踪号 req-demo-1）',
    '渲染失败：TypeError: Cannot read properties of undefined\n    at ChatView.render (ChatView.ets:88:12)',
    '调用失败：java.lang.NullPointerException: bad arg\n\tat com.clarvy.Main.run(Main.java:42)',
    '执行异常：Traceback (most recent call last):\n  File "/opt/app/worker.py", line 19, in run',
    '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>',
    '{"error":{"code":"INTERNAL_ERROR"}}',
    '连接节点 10.24.0.15 超时',
  ]) {
    const safe = humanizeError(0, 'UNKNOWN', dirty);
    assert.notEqual(safe, dirty, dirty);
    assert.doesNotMatch(safe, /NullPointerException|TypeError|ChatView\.ets|MODEL_POOL_BUSY|sk-abcdefgh|Bearer/);
  }
});

test('Computer tool label and cross-device remote approval summary validation', () => {
  for (const name of [
    'Computer', 'computer', 'mcp__ocbridge__Computer', 'MCP__OCBRIDGE__COMPUTER',
    'mcp_ocbridge_Computer', 'default_api:mcp_ocbridge_Computer', '操作电脑',
  ]) {
    assert.equal(toolLabel(name), '操作电脑', name);
    assert.equal(humanizeToolName(name), '操作电脑', name);
  }

  const c = Object.assign(fixture(), {
    listener: {
      onTurnStatusChanged() {}, onErrorNotice() {}, onReplyCompleted() {},
      onPermissionRequest(_sid, perm) { this.lastPerm = perm; },
      onPermissionSettled() {},
    },
  });
  const summary = '允许本次对话在「记事本」中查看界面和执行操作';
  for (const [toolName, computerReason, expectedHint] of [
    ['Computer', 'computer-access', '授权仅限本次对话'],
    ['mcp__ocbridge__Computer', 'computer-capture', '窗口的画面会发送给本次对话的模型'],
    ['computer', 'computer-risk', '鼠标或键盘'],
    ['MCP__OCBRIDGE__COMPUTER', 'computer-critical', '不可撤销'],
  ]) {
    c.handlePermissionRequest('s', {
      requestId: `req-${computerReason}`,
      toolName,
      expiresAt: 1893456000000,
      inputPreview: '不要复述的内容',
      inputJson: { computerReason, summary },
    });
    const perm = c.listener.lastPerm;
    assert.equal(perm.approvalInvalid, false);
    assert.equal(perm.expiresAt, 1893456000000);
    assert.equal(perm.inputPreview, summary);
    const copy = humanizePermissionSummary(perm.toolName, perm.inputPreview, perm.computerReason, perm.approvalInvalid);
    assert.match(copy, new RegExp(summary));
    assert.match(copy, new RegExp(expectedHint));
    assert.doesNotMatch(copy, /不要复述的内容/);
  }

  // Malformed Computer approval (extra field `text`) must mark approvalInvalid and never echo untrusted text.
  c.handlePermissionRequest('s', {
    requestId: 'req-invalid',
    toolName: 'Computer',
    inputPreview: '不要复述的内容',
    inputJson: { computerReason: 'computer-risk', summary: '输入文字', text: '不要复述的内容' },
  });
  const bad = c.listener.lastPerm;
  assert.equal(bad.approvalInvalid, true);
  assert.equal(bad.inputPreview, '');
  const badCopy = humanizePermissionSummary(bad.toolName, bad.inputPreview, bad.computerReason, bad.approvalInvalid);
  assert.equal(badCopy, '操作详情不完整，请拒绝后重新发起。');
  assert.doesNotMatch(badCopy, /不要复述的内容/);

  // History replay preserves valid Computer approval summary and strips untrusted inputPreview.
  const histRows = parseHistoryMessages([{
    id: 'p1', role: 'permission', requestId: 'p1', toolName: 'Computer',
    inputPreview: '不要复述的内容',
    inputJson: { computerReason: 'computer-access', summary },
  }]);
  assert.equal(histRows[0].permission.approvalInvalid, false);
  assert.equal(histRows[0].permission.inputPreview, summary);

  // Reconnect replay: unconfirmed local optimistic respondPermission (serverSettled=false) reopens when server replays,
  // while server-confirmed handlePermissionSettled (serverSettled=true) stays settled across duplicate request frames.
  c.getSessionAgentId = () => 'main';
  c.sendOrQueue = () => {};
  c.handlePermissionRequest('s', {
    requestId: 'req-replay',
    toolName: 'Computer',
    inputJson: { computerReason: 'computer-access', summary },
  });
  c.respondPermission('s', 'req-replay', true, '', new Map([['q1', '选项A']]));
  const optimisticRow = c.rows.find(r => r.permission && r.permission.requestId === 'req-replay');
  assert.equal(optimisticRow.permission.settled, true);
  assert.equal(optimisticRow.permission.serverSettled, false);

  // Server did not receive the response before disconnect and replays pending outbound.permission_request:
  c.handlePermissionRequest('s', {
    requestId: 'req-replay',
    toolName: 'Computer',
    inputJson: { computerReason: 'computer-access', summary },
  });
  assert.equal(optimisticRow.permission.settled, false);
  assert.equal(optimisticRow.permission.serverSettled, false);
  assert.equal(optimisticRow.permission.selectedAnswers.get('q1'), '选项A');

  // Once server confirms outbound.permission_settled, duplicate request frame cannot reopen it:
  c.handlePermissionSettled('s', { requestId: 'req-replay', behavior: 'allow', reason: '' });
  assert.equal(optimisticRow.permission.settled, true);
  assert.equal(optimisticRow.permission.serverSettled, true);
  c.handlePermissionRequest('s', {
    requestId: 'req-replay',
    toolName: 'Computer',
    inputJson: { computerReason: 'computer-access', summary },
  });
  assert.equal(optimisticRow.permission.settled, true);
  assert.equal(optimisticRow.permission.serverSettled, true);
  assert.equal(optimisticRow.permission.behavior, 'allow');
});
