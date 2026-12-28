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
  ...['class ChatMessage ', 'function isServiceRestartCode(', 'function isCompactInProgressCode(',
    'function isCallbackId(', 'function isCallbackRow(', 'function isUnstartedCallback('].map(key => block(models, 'export ' + key)),
  ...['strVal', 'numVal', 'parseMediaRefs', 'historyErrorCode', 'parseHistoryMessages']
    .map(name => block(api, 'function ' + name + '(')),
  'export { parseHistoryMessages };',
  'const parseAssistantMarkdown = text => ({cleanedMarkdown: text, optionGroups: [], nextSuggestion: ""});',
  block(stream, 'function safeStr('),
  'export class Stream {',
  ...['findOrCreateAssistantMessage', 'handleOutboundMessage', 'handleErrorFrame', 'isCompletedReply']
    .map(name => block(stream, 'private ' + name + '(', '  ')),
  '}',
].join('\n');
const { ChatMessage, Stream, humanizeError, parseHistoryMessages } =
  await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(code)).toString('base64'));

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
