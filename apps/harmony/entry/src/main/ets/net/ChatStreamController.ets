import { webSocket } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { ClarvyApiClient } from './ClarvyApiClient';
import {
  ChatMessage,
  MediaAttachment,
  OptionGroup,
  OptionItem,
  PermissionRequestItem,
  ToolItem
} from '../model/Models';
import { ParsedAssistant, parseAssistantMarkdown } from '../model/MarkdownParser';
import { humanizeError, humanizeStageStatus, humanizeToolName } from '../utils/HumanCopy';

const DOMAIN: number = 0x0000;
const TAG: string = 'ChatStreamController';

const HEARTBEAT_INTERVAL_MS: number = 30000;
const SILENT_TIMEOUT_MS: number = 60000;
const EMIT_THROTTLE_MS: number = 50;

export interface StreamListener {
  onConnectionStateChanged: (state: string, detail: string) => void;
  onTurnStatusChanged: (sessionId: string, status: string, detail: string) => void;
  onMessagesUpdated: (sessionId: string, messages: ChatMessage[], streaming: boolean) => void;
  onPermissionRequest: (sessionId: string, request: PermissionRequestItem) => void;
  onPermissionSettled: (sessionId: string, requestId: string, behavior: string) => void;
  onErrorNotice: (sessionId: string, title: string, message: string) => void;
  onCostCharged: (balanceAfter: string) => void;
  onNeedFullHistoryReload: (sessionId: string) => void;
}

interface WsPeerRef {
  id: string;
  kind: string;
}

interface HelloPeerPayload {
  peerId: string;
  agentId: string;
  inFlight: boolean;
  lastFrameSeq: number;
  inFlightClientMessageId?: string;
}

interface InboundHelloPayload {
  type: string;
  channel: string;
  automaticRecoveryOwner: string;
  clientDeviceClass: string;
  peers: HelloPeerPayload[];
}

interface PingPayload {
  type: string;
  id: number;
}

interface MediaPayload {
  kind: string;
  url: string;
  mimeType: string;
  filename: string;
}

interface MessageContentPayload {
  text: string;
  media?: MediaPayload[];
}

interface InboundMessagePayload {
  type: string;
  idempotencyKey: string;
  clientMessageId: string;
  channel: string;
  peer: WsPeerRef;
  agentId: string;
  model?: string;
  effortLevel: string | null;
  clientDeviceClass: string;
  content: MessageContentPayload;
  ts: number;
}

interface StopPayload {
  type: string;
  controlId: string;
  channel: string;
  peer: WsPeerRef;
  agentId: string;
  clientMessageId?: string;
}

interface UpdatedInputPayload {
  answers: Record<string, string>;
}

interface PermissionResponsePayload {
  type: string;
  controlId: string;
  channel: string;
  peer: WsPeerRef;
  agentId: string;
  requestId: string;
  behavior: string;
  message?: string;
  updatedInput?: UpdatedInputPayload;
}

interface CompactPayload {
  type: string;
  sessionId: string;
  requestId: string;
}

interface PlanStepJson {
  step?: string;
  status?: string;
}

interface OutboundBlockJson {
  kind?: string;
  text?: string;
  messageId?: string;
  blockId?: string;
  toolUseBlockId?: string;
  toolName?: string;
  summary?: string;
  inputPreview?: string;
  partial?: boolean;
  partialJsonDelta?: string;
  isError?: boolean;
  output?: string;
  preview?: string;
  tail?: string;
  explanation?: string;
  steps?: PlanStepJson[];
  runId?: string;
  agentId?: string;
  phase?: string;
  goal?: string;
}

interface OutboundMetaJson {
  stopReason?: string;
  reconcile?: string;
}

interface RetryInfoJson {
  attempt?: number;
  max?: number;
  delayMs?: number;
}

interface UserErrorJson {
  code?: string;
  title?: string;
  message?: string;
}

interface AskOptionJson {
  label?: string;
  description?: string;
  desc?: string;
}

interface AskQuestionJson {
  question?: string;
  header?: string;
  multiSelect?: boolean;
  multi?: boolean;
  options?: AskOptionJson[];
}

interface PermInputJson {
  questions?: AskQuestionJson[];
}

interface ServerFrameJson {
  type?: string;
  id?: number;
  sessionKey?: string;
  sessionId?: string;
  peer?: WsPeerRef;
  clientMessageId?: string;
  frameSeq?: number;
  blocks?: OutboundBlockJson[];
  isFinal?: boolean;
  meta?: OutboundMetaJson;
  status?: string | null;
  detail?: string;
  retry?: RetryInfoJson;
  requestId?: string;
  toolName?: string;
  inputPreview?: string;
  inputJson?: PermInputJson;
  behavior?: string;
  reason?: string;
  code?: string;
  message?: string;
  userError?: UserErrorJson;
  balanceAfter?: string | number;
}

function safeStr(v: string | number | null | undefined): string {
  if (v === undefined || v === null) {
    return '';
  }
  return typeof v === 'string' ? v : v.toString();
}

function deriveWsUrl(baseUrl: string): string {
  let clean: string = baseUrl.trim();
  while (clean.endsWith('/')) {
    clean = clean.substring(0, clean.length - 1);
  }
  if (clean.startsWith('https://')) {
    return 'wss://' + clean.substring(8) + '/ws/user-chat-bridge';
  }
  if (clean.startsWith('http://')) {
    return 'ws://' + clean.substring(7) + '/ws/user-chat-bridge';
  }
  return 'wss://' + clean + '/ws/user-chat-bridge';
}

function extractRetrySeconds(reason: string): number {
  let numStr: string = '';
  for (let i: number = 0; i < reason.length; i++) {
    const ch: string = reason.charAt(i);
    if (ch >= '0' && ch <= '9') {
      numStr = numStr + ch;
    } else if (numStr.length > 0) {
      break;
    }
  }
  if (numStr.length === 0) {
    return 0;
  }
  const parsed: number = parseInt(numStr, 10);
  if (isNaN(parsed) || parsed <= 0 || parsed > 60) {
    return 0;
  }
  return parsed;
}

export class ChatStreamController {
  private apiClient: ClarvyApiClient;
  private listener: StreamListener | null = null;
  private ws: webSocket.WebSocket | null = null;
  private state: string = 'DISCONNECTED';
  private statusDetail: string = '未连接';
  private lastPingRttMs: number = 0;

  private manualDisconnect: boolean = false;
  private reconnectAttempt: number = 0;
  private reconnectTimer: number = -1;
  private heartbeatTimer: number = -1;
  private pingCounter: number = 0;
  private lastPingId: number = 0;
  private lastPingSentAt: number = 0;
  private lastPongAt: number = 0;
  private msgCounter: number = 0;

  private activeSessionId: string = '';
  private sessionMessages: Map<string, ChatMessage[]> = new Map<string, ChatMessage[]>();
  private streamingSessions: Map<string, boolean> = new Map<string, boolean>();
  private inFlightClientMsgIds: Map<string, string> = new Map<string, string>();
  private sessionLastFrameSeq: Map<string, number> = new Map<string, number>();
  private rawAssistantTextMap: Map<string, string> = new Map<string, string>();
  private thinkingStartMap: Map<string, number> = new Map<string, number>();
  private toolStartMap: Map<string, number> = new Map<string, number>();
  private pendingQueue: string[] = [];
  private emitTimerId: number = -1;
  private dirtySessions: Map<string, boolean> = new Map<string, boolean>();
  private dirtyMessageIds: Map<string, string> = new Map<string, string>();
  private pendingParseMsgIds: Map<string, boolean> = new Map<string, boolean>();

  constructor(apiClient: ClarvyApiClient) {
    this.apiClient = apiClient;
  }

  setListener(listener: StreamListener | null): void {
    this.listener = listener;
  }

  getState(): string {
    return this.state;
  }

  getStatusDetail(): string {
    return this.statusDetail;
  }

  getLastPingRttMs(): number {
    return this.lastPingRttMs;
  }

  private setState(nextState: string, detail: string): void {
    this.state = nextState;
    this.statusDetail = detail;
    if (this.listener !== null) {
      this.listener.onConnectionStateChanged(nextState, detail);
    }
  }

  connect(): void {
    this.manualDisconnect = false;
    this.clearReconnectTimer();

    const token: string = this.apiClient.getStore().getAccessToken();
    if (token.length === 0) {
      this.setState('DISCONNECTED', '未登录');
      return;
    }
    if (this.ws !== null && (this.state === 'CONNECTING' || this.state === 'COLD_START' || this.state === 'READY')) {
      return;
    }

    this.destroySocketQuietly();
    this.setState('CONNECTING', '正在连接...');

    const wsUrl: string = deriveWsUrl(this.apiClient.getBaseUrl());
    const socket: webSocket.WebSocket = webSocket.createWebSocket();
    this.ws = socket;

    socket.on('open', (err: BusinessError, _value: Object): void => {
      if (this.ws !== socket) {
        return;
      }
      if (err && err.code !== 0) {
        hilog.warn(DOMAIN, TAG, 'WS open callback error: %{public}s', err.message);
        return;
      }
      this.reconnectAttempt = 0;
      this.lastPongAt = Date.now();
      this.startHeartbeat();
      this.sendHello();
    });

    socket.on('message', (err: BusinessError, value: string | ArrayBuffer): void => {
      if (this.ws !== socket) {
        return;
      }
      if (err && err.code !== 0) {
        hilog.warn(DOMAIN, TAG, 'WS message error: %{public}s', err.message);
        return;
      }
      this.lastPongAt = Date.now();
      if (typeof value === 'string') {
        this.handleRawFrame(value);
      }
    });

    socket.on('close', (err: BusinessError, value: webSocket.CloseResult): void => {
      if (this.ws !== socket) {
        return;
      }
      this.stopHeartbeat();
      this.ws = null;
      const code: number = value !== undefined && value !== null ? value.code : 1006;
      const reason: string = value !== undefined && value !== null ? safeStr(value.reason) : '';
      if (err && err.code !== 0) {
        hilog.warn(DOMAIN, TAG, 'WS close err: %{public}s', err.message);
      }
      this.handleClose(code, reason);
    });

    socket.on('error', (err: BusinessError): void => {
      if (this.ws !== socket) {
        return;
      }
      const msg: string = err !== undefined && err !== null ? safeStr(err.message) : '连接波动';
      hilog.warn(DOMAIN, TAG, 'WS error: %{public}s', msg);
      if (!this.manualDisconnect && this.state === 'CONNECTING') {
        this.stopHeartbeat();
        this.destroySocketQuietly();
        this.setState('RECONNECTING', '网络短暂波动，正在重连...');
        this.scheduleBackoffReconnect(1500, 30000);
      }
    });

    const headers: Record<string, string> = {
      'Authorization': 'Bearer ' + token
    };
    const options: webSocket.WebSocketRequestOptions = {
      header: headers
    };

    try {
      socket.connect(wsUrl, options, (err: BusinessError, _value: boolean): void => {
        if (this.ws !== socket) {
          return;
        }
        if (err && err.code !== 0) {
          hilog.warn(DOMAIN, TAG, 'WS connect failed: %{public}s', err.message);
          this.stopHeartbeat();
          this.destroySocketQuietly();
          if (!this.manualDisconnect) {
            this.setState('RECONNECTING', '网络短暂波动，正在重连...');
            this.scheduleBackoffReconnect(2000, 30000);
          }
        }
      });
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.error(DOMAIN, TAG, 'WS connect threw: %{public}s', e.message);
      this.destroySocketQuietly();
      if (!this.manualDisconnect) {
        this.setState('RECONNECTING', '网络短暂波动，正在重连...');
        this.scheduleBackoffReconnect(2000, 30000);
      }
    }
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.clearEmitTimer();
    this.dirtySessions.clear();
    this.dirtyMessageIds.clear();
    this.stopHeartbeat();
    this.pendingQueue = [];
    this.destroySocketQuietly();
    this.setState('DISCONNECTED', '已断开');
  }

  private destroySocketQuietly(): void {
    if (this.ws === null) {
      return;
    }
    const old: webSocket.WebSocket = this.ws;
    this.ws = null;
    try {
      const closeOpts: webSocket.WebSocketCloseOptions = {
        code: 1000,
        reason: 'client_disconnect'
      };
      old.close(closeOpts, (_err: BusinessError, _val: boolean): void => {});
    } catch (err) {
      // Ignore close error
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== -1) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = -1;
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== -1) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = -1;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval((): void => {
      if (this.ws === null) {
        this.stopHeartbeat();
        return;
      }
      const now: number = Date.now();
      if (this.lastPongAt > 0 && now - this.lastPongAt > SILENT_TIMEOUT_MS) {
        hilog.warn(DOMAIN, TAG, 'WS heartbeat silent timeout, reconnecting');
        this.stopHeartbeat();
        this.destroySocketQuietly();
        if (!this.manualDisconnect) {
          this.setState('RECONNECTING', '网络短暂波动，正在重连...');
          this.scheduleBackoffReconnect(1000, 30000);
        }
        return;
      }
      this.pingCounter++;
      this.lastPingId = this.pingCounter;
      this.lastPingSentAt = now;
      const pingFrame: PingPayload = { type: 'ping', id: this.lastPingId };
      this.sendRaw(JSON.stringify(pingFrame));
    }, HEARTBEAT_INTERVAL_MS);
  }

  private scheduleReconnect(delayMs: number): void {
    this.clearReconnectTimer();
    if (this.manualDisconnect) {
      return;
    }
    this.reconnectTimer = setTimeout((): void => {
      this.reconnectTimer = -1;
      if (!this.manualDisconnect) {
        this.connect();
      }
    }, delayMs);
  }

  private scheduleBackoffReconnect(baseMs: number, maxMs: number): void {
    const exp: number = this.reconnectAttempt < 6 ? this.reconnectAttempt : 6;
    let delay: number = baseMs * Math.pow(2, exp);
    if (delay > maxMs) {
      delay = maxMs;
    }
    this.reconnectAttempt++;
    this.scheduleReconnect(delay);
  }

  private handleClose(code: number, reason: string): void {
    if (this.manualDisconnect || code === 1000) {
      this.setState('DISCONNECTED', '已断开');
      return;
    }

    if (code === 1008) {
      this.setState('RECONNECTING', '正在刷新登录状态...');
      this.apiClient.refreshTokenSingleFlight().then((refreshed: boolean): void => {
        if (refreshed && !this.manualDisconnect) {
          this.reconnectAttempt = 0;
          this.scheduleReconnect(500);
        } else {
          this.setState('DISCONNECTED', '登录状态已过期，请重新登录');
        }
      }).catch((_err: BusinessError): void => {
        this.setState('DISCONNECTED', '登录状态已过期，请重新登录');
      });
      return;
    }

    if (code === 4503) {
      this.setState('COLD_START', '正在为你准备环境...');
      const hintSec: number = extractRetrySeconds(reason);
      if (hintSec > 0) {
        this.scheduleReconnect(hintSec * 1000);
      } else {
        this.scheduleBackoffReconnect(2000, 15000);
      }
      return;
    }

    if (code === 4504) {
      this.setState('RECONNECTING', '服务正在维护，稍候自动恢复...');
      this.scheduleBackoffReconnect(15000, 60000);
      return;
    }

    if (code === 4505) {
      this.setState('DISCONNECTED', '当前账号在线设备过多，请稍后重试');
      if (this.listener !== null) {
        this.listener.onErrorNotice(this.activeSessionId, '连接受限', '当前账号在过多设备同时在线，请稍后点击重连。');
      }
      return;
    }

    if (code === 4506) {
      this.setState('DISCONNECTED', '当前积分余额不足，请补充后继续');
      if (this.listener !== null) {
        this.listener.onErrorNotice(this.activeSessionId, '积分不足', '当前账户积分余额不足，请补充后再试。');
      }
      return;
    }

    if (code === 4507) {
      this.setState('DISCONNECTED', '当前模型暂不可用');
      if (this.listener !== null) {
        const friendlyReason: string = humanizeError(0, 'MODEL_UNAVAILABLE', reason);
        this.listener.onErrorNotice(this.activeSessionId, '模型提示', friendlyReason);
      }
      return;
    }

    if (code === 4508 || code === 4509) {
      this.setState('RECONNECTING', '服务正在更新，稍候自动恢复...');
      this.scheduleBackoffReconnect(1500, 15000);
      return;
    }

    this.setState('RECONNECTING', '网络短暂波动，正在重连...');
    this.scheduleBackoffReconnect(1000, 30000);
  }

  private sendRaw(payload: string): boolean {
    if (this.ws === null) {
      return false;
    }
    try {
      this.ws.send(payload, (err: BusinessError, _val: boolean): void => {
        if (err && err.code !== 0) {
          hilog.warn(DOMAIN, TAG, 'WS send error: %{public}s', err.message);
        }
      });
      return true;
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'WS send threw: %{public}s', e.message);
      return false;
    }
  }

  private sendOrQueue(payload: string): void {
    if (this.state === 'READY' && this.ws !== null) {
      this.sendRaw(payload);
    } else {
      this.pendingQueue.push(payload);
      if (this.state === 'DISCONNECTED' && !this.manualDisconnect) {
        this.connect();
      }
    }
  }

  private flushPendingQueue(): void {
    if (this.state !== 'READY' || this.ws === null || this.pendingQueue.length === 0) {
      return;
    }
    const batch: string[] = this.pendingQueue.slice();
    this.pendingQueue = [];
    for (let i: number = 0; i < batch.length; i++) {
      this.sendRaw(batch[i]);
    }
  }

  private sendHello(): void {
    const peers: HelloPeerPayload[] = [];
    const seen: Map<string, boolean> = new Map<string, boolean>();

    const addPeer = (sid: string): void => {
      if (sid.length === 0 || seen.get(sid) === true) {
        return;
      }
      seen.set(sid, true);
      const inFlight: boolean = this.streamingSessions.get(sid) === true;
      const lastSeqVal: number | undefined = this.sessionLastFrameSeq.get(sid);
      const p: HelloPeerPayload = {
        peerId: sid,
        agentId: 'main',
        inFlight: inFlight,
        lastFrameSeq: lastSeqVal !== undefined ? lastSeqVal : 0
      };
      if (inFlight) {
        const cmId: string | undefined = this.inFlightClientMsgIds.get(sid);
        if (cmId !== undefined && cmId.length > 0) {
          p.inFlightClientMessageId = cmId;
        }
      }
      peers.push(p);
    };

    if (this.activeSessionId.length > 0) {
      addPeer(this.activeSessionId);
    }
    this.streamingSessions.forEach((active: boolean, sid: string) => {
      if (active) {
        addPeer(sid);
      }
    });

    const hello: InboundHelloPayload = {
      type: 'inbound.hello',
      channel: 'webchat',
      automaticRecoveryOwner: 'master-v1',
      clientDeviceClass: 'mobile',
      peers: peers
    };
    this.sendRaw(JSON.stringify(hello));
  }

  setActiveSession(sessionId: string, initialMessages: ChatMessage[]): void {
    this.activeSessionId = sessionId;
    if (sessionId.length === 0) {
      return;
    }
    const existing: ChatMessage[] | undefined = this.sessionMessages.get(sessionId);
    const isActiveStreaming: boolean = this.streamingSessions.get(sessionId) === true;
    if (!isActiveStreaming || existing === undefined || existing.length === 0) {
      const cloned: ChatMessage[] = [];
      for (let i: number = 0; i < initialMessages.length; i++) {
        cloned.push(initialMessages[i].clone());
      }
      this.sessionMessages.set(sessionId, cloned);
    }
  }

  isStreaming(sessionId: string): boolean {
    return this.streamingSessions.get(sessionId) === true;
  }

  private getSessionList(sessionId: string): ChatMessage[] {
    let list: ChatMessage[] | undefined = this.sessionMessages.get(sessionId);
    if (list === undefined) {
      list = [];
      this.sessionMessages.set(sessionId, list);
    }
    return list;
  }

  private clearEmitTimer(): void {
    if (this.emitTimerId !== -1) {
      clearTimeout(this.emitTimerId);
      this.emitTimerId = -1;
    }
  }

  private applyPendingParseAndReplace(sessionId: string, changedMsgId: string): void {
    if (changedMsgId.length === 0) {
      return;
    }
    const list: ChatMessage[] = this.getSessionList(sessionId);
    for (let i: number = list.length - 1; i >= 0; i--) {
      if (list[i].id === changedMsgId) {
        const target: ChatMessage = list[i];
        if (this.pendingParseMsgIds.get(changedMsgId) === true) {
          this.pendingParseMsgIds.delete(changedMsgId);
          const raw: string | undefined = this.rawAssistantTextMap.get(changedMsgId);
          if (raw !== undefined) {
            const parsed: ParsedAssistant = parseAssistantMarkdown(raw);
            target.text = parsed.cleanedMarkdown.length > 0 ? parsed.cleanedMarkdown : raw;
            target.optionGroups = parsed.optionGroups;
            target.nextSuggestion = parsed.nextSuggestion;
          }
        }
        list[i] = target.clone();
        break;
      }
    }
  }

  private emitSessionNow(sessionId: string, changedMsgId: string): void {
    if (changedMsgId.length > 0) {
      this.applyPendingParseAndReplace(sessionId, changedMsgId);
    }
    if (this.listener !== null) {
      const streaming: boolean = this.streamingSessions.get(sessionId) === true;
      const list: ChatMessage[] = this.getSessionList(sessionId);
      this.listener.onMessagesUpdated(sessionId, list.slice(), streaming);
    }
  }

  private scheduleThrottledEmit(sessionId: string, changedMsgId: string): void {
    this.dirtySessions.set(sessionId, true);
    if (changedMsgId.length > 0) {
      this.dirtyMessageIds.set(sessionId, changedMsgId);
    }
    if (this.emitTimerId === -1) {
      this.emitTimerId = setTimeout((): void => {
        this.emitTimerId = -1;
        this.flushDirtySessions();
      }, EMIT_THROTTLE_MS);
    }
  }

  private flushDirtySessions(): void {
    const sessionIds: string[] = [];
    this.dirtySessions.forEach((dirty: boolean, sid: string) => {
      if (dirty) {
        sessionIds.push(sid);
      }
    });
    this.dirtySessions.clear();
    for (let i: number = 0; i < sessionIds.length; i++) {
      const sid: string = sessionIds[i];
      const changedId: string | undefined = this.dirtyMessageIds.get(sid);
      this.dirtyMessageIds.delete(sid);
      this.emitSessionNow(sid, changedId !== undefined ? changedId : '');
    }
  }

  private emitImmediately(sessionId: string, changedMsgId: string): void {
    this.clearEmitTimer();
    this.dirtySessions.delete(sessionId);
    const prevDirtyId: string | undefined = this.dirtyMessageIds.get(sessionId);
    this.dirtyMessageIds.delete(sessionId);
    if (this.dirtySessions.size > 0) {
      this.flushDirtySessions();
    }
    if (prevDirtyId !== undefined && prevDirtyId.length > 0 && prevDirtyId !== changedMsgId) {
      this.applyPendingParseAndReplace(sessionId, prevDirtyId);
    }
    this.emitSessionNow(sessionId, changedMsgId);
  }

  sendMessage(
    sessionId: string,
    text: string,
    modelId: string,
    effortLevel: string,
    media: MediaAttachment[]
  ): string {
    this.activeSessionId = sessionId;
    this.msgCounter++;
    const now: number = Date.now();
    const clientMessageId: string = 'cm_' + now.toString(36) + '_' + this.msgCounter.toString();
    const idempotencyKey: string = 'idem_' + clientMessageId;

    const userMsg: ChatMessage = new ChatMessage();
    userMsg.id = clientMessageId;
    userMsg.clientMessageId = clientMessageId;
    userMsg.role = 'user';
    userMsg.text = text;
    userMsg.status = 'sending';
    userMsg.ts = now;
    for (let i: number = 0; i < media.length; i++) {
      userMsg.media.push(media[i].clone());
    }

    const list: ChatMessage[] = this.getSessionList(sessionId);
    list.push(userMsg);
    this.streamingSessions.set(sessionId, true);
    this.inFlightClientMsgIds.set(sessionId, clientMessageId);
    this.apiClient.getStore().scheduleSaveMessages(sessionId, list);
    this.emitImmediately(sessionId, '');

    const peer: WsPeerRef = { id: sessionId, kind: 'dm' };
    const content: MessageContentPayload = { text: text };
    if (media.length > 0) {
      const mediaPayloads: MediaPayload[] = [];
      for (let i: number = 0; i < media.length; i++) {
        const m: MediaAttachment = media[i];
        const mp: MediaPayload = {
          kind: m.kind.length > 0 ? m.kind : 'file',
          url: m.url,
          mimeType: m.mimeType,
          filename: m.filename
        };
        mediaPayloads.push(mp);
      }
      content.media = mediaPayloads;
    }

    const payload: InboundMessagePayload = {
      type: 'inbound.message',
      idempotencyKey: idempotencyKey,
      clientMessageId: clientMessageId,
      channel: 'webchat',
      peer: peer,
      agentId: 'main',
      effortLevel: effortLevel.length > 0 ? effortLevel : null,
      clientDeviceClass: 'mobile',
      content: content,
      ts: now
    };
    if (modelId.length > 0) {
      payload.model = modelId;
    }

    this.sendOrQueue(JSON.stringify(payload));
    return clientMessageId;
  }

  stopGeneration(sessionId: string): void {
    const peer: WsPeerRef = { id: sessionId, kind: 'dm' };
    const cmId: string | undefined = this.inFlightClientMsgIds.get(sessionId);
    const payload: StopPayload = {
      type: 'inbound.control.stop',
      controlId: 'ctrl_stop_' + Date.now().toString(),
      channel: 'webchat',
      peer: peer,
      agentId: 'main'
    };
    if (cmId !== undefined && cmId.length > 0) {
      payload.clientMessageId = cmId;
    }
    this.sendOrQueue(JSON.stringify(payload));
  }

  respondPermission(
    sessionId: string,
    requestId: string,
    allow: boolean,
    message: string,
    answers: Map<string, string>
  ): void {
    const peer: WsPeerRef = { id: sessionId, kind: 'dm' };
    const behavior: string = allow ? 'allow' : 'deny';
    const payload: PermissionResponsePayload = {
      type: 'inbound.permission_response',
      controlId: 'ctrl_perm_' + Date.now().toString(),
      channel: 'webchat',
      peer: peer,
      agentId: 'main',
      requestId: requestId,
      behavior: behavior
    };
    if (answers.size > 0) {
      const rec: Record<string, string> = {};
      answers.forEach((v: string, k: string) => {
        rec[k] = v;
      });
      const updatedInput: UpdatedInputPayload = { answers: rec };
      payload.updatedInput = updatedInput;
    } else if (message.length > 0) {
      payload.message = message;
    }

    const list: ChatMessage[] = this.getSessionList(sessionId);
    let changedPermMsgId: string = '';
    for (let i: number = list.length - 1; i >= 0; i--) {
      const perm: PermissionRequestItem | null = list[i].permission;
      if (perm !== null && perm.requestId === requestId) {
        perm.settled = true;
        perm.behavior = behavior;
        answers.forEach((v: string, k: string) => {
          perm.selectedAnswers.set(k, v);
        });
        changedPermMsgId = list[i].id;
        break;
      }
    }
    this.emitImmediately(sessionId, changedPermMsgId);
    this.sendOrQueue(JSON.stringify(payload));
  }

  compactSession(sessionId: string): void {
    const payload: CompactPayload = {
      type: 'control.session.compact',
      sessionId: sessionId,
      requestId: 'compact_' + Date.now().toString()
    };
    this.sendOrQueue(JSON.stringify(payload));
  }

  private resolveSessionId(frame: ServerFrameJson): string {
    if (frame.peer !== undefined && safeStr(frame.peer.id).length > 0) {
      return safeStr(frame.peer.id);
    }
    if (safeStr(frame.sessionId).length > 0) {
      return safeStr(frame.sessionId);
    }
    return this.activeSessionId;
  }

  private handleRawFrame(rawText: string): void {
    let frame: ServerFrameJson;
    try {
      frame = JSON.parse(rawText) as ServerFrameJson;
    } catch (err) {
      return;
    }
    const type: string = safeStr(frame.type);
    if (type.length === 0) {
      return;
    }

    if (type === 'pong') {
      this.lastPongAt = Date.now();
      if (frame.id !== undefined && frame.id === this.lastPingId && this.lastPingSentAt > 0) {
        const rtt: number = this.lastPongAt - this.lastPingSentAt;
        this.lastPingRttMs = rtt >= 0 ? rtt : 0;
      }
      return;
    }

    if (type === 'sys.cold_start') {
      this.setState('COLD_START', '正在为你准备环境...');
      return;
    }

    if (type === 'sys.relay_ready') {
      this.setState('READY', '已连接');
      this.flushPendingQueue();
      return;
    }

    if (type === 'outbound.cost_charged') {
      if (this.listener !== null) {
        this.listener.onCostCharged(safeStr(frame.balanceAfter));
      }
      return;
    }

    const sessionId: string = this.resolveSessionId(frame);

    if (type === 'outbound.ack') {
      this.handleAck(sessionId, safeStr(frame.clientMessageId));
      return;
    }

    if (type === 'outbound.turn_status') {
      this.handleTurnStatus(sessionId, frame);
      return;
    }

    if (type === 'outbound.message') {
      this.handleOutboundMessage(sessionId, frame);
      return;
    }

    if (type === 'outbound.permission_request') {
      this.handlePermissionRequest(sessionId, frame);
      return;
    }

    if (type === 'outbound.permission_settled') {
      this.handlePermissionSettled(sessionId, frame);
      return;
    }

    if (type === 'outbound.error' || type === 'error') {
      this.handleErrorFrame(sessionId, frame);
      return;
    }

    if (type === 'outbound.resume_failed') {
      if (sessionId.length > 0) {
        this.sessionLastFrameSeq.delete(sessionId);
        if (this.listener !== null) {
          this.listener.onNeedFullHistoryReload(sessionId);
        }
      }
      return;
    }
  }

  private handleAck(sessionId: string, clientMessageId: string): void {
    if (sessionId.length === 0 || clientMessageId.length === 0) {
      return;
    }
    const list: ChatMessage[] = this.getSessionList(sessionId);
    for (let i: number = list.length - 1; i >= 0; i--) {
      if (list[i].role === 'user' && list[i].clientMessageId === clientMessageId) {
        list[i].status = 'sent';
        this.emitImmediately(sessionId, list[i].id);
        break;
      }
    }
  }

  private handleTurnStatus(sessionId: string, frame: ServerFrameJson): void {
    if (this.listener === null) {
      return;
    }
    const status: string = frame.status !== undefined && frame.status !== null ? frame.status : '';
    let detail: string = safeStr(frame.detail);
    if (status === 'retrying' && frame.retry !== undefined) {
      const attempt: number = frame.retry.attempt !== undefined ? frame.retry.attempt : 1;
      const max: number = frame.retry.max !== undefined ? frame.retry.max : 3;
      detail = '网络短暂波动，正在第 ' + attempt.toString() + '/' + max.toString() + ' 次重试...';
    }
    const friendlyDetail: string = humanizeStageStatus(status, detail);
    this.listener.onTurnStatusChanged(sessionId, status, friendlyDetail);
  }

  private findOrCreateAssistantMessage(sessionId: string, clientMessageId: string): ChatMessage {
    const list: ChatMessage[] = this.getSessionList(sessionId);
    if (clientMessageId.length > 0) {
      for (let i: number = list.length - 1; i >= 0; i--) {
        const m: ChatMessage = list[i];
        if (m.role === 'assistant' && m.clientMessageId === clientMessageId) {
          return m;
        }
      }
    }
    if (list.length > 0) {
      const last: ChatMessage = list[list.length - 1];
      if (last.role === 'assistant' && last.streaming) {
        return last;
      }
    }
    const msg: ChatMessage = new ChatMessage();
    msg.id = 'ast_' + Date.now().toString(36) + '_' + (++this.msgCounter).toString();
    msg.clientMessageId = clientMessageId;
    msg.role = 'assistant';
    msg.streaming = true;
    msg.ts = Date.now();
    list.push(msg);
    return msg;
  }

  private findOrCreateTool(msg: ChatMessage, blockId: string, toolName: string): ToolItem {
    for (let i: number = 0; i < msg.tools.length; i++) {
      if (msg.tools[i].blockId === blockId) {
        return msg.tools[i];
      }
    }
    const tool: ToolItem = new ToolItem();
    tool.blockId = blockId;
    tool.toolName = toolName;
    tool.summary = humanizeToolName(toolName);
    tool.running = true;
    msg.tools.push(tool);
    return tool;
  }

  private handleOutboundMessage(sessionId: string, frame: ServerFrameJson): void {
    if (sessionId.length === 0) {
      return;
    }
    const isFinal: boolean = frame.isFinal === true;
    const blocks: OutboundBlockJson[] = (frame.blocks !== undefined && Array.isArray(frame.blocks)) ? frame.blocks : [];

    // Reconcile check: completed server-side with empty blocks
    if (isFinal && frame.meta !== undefined && frame.meta.reconcile === 'turn_completed' && blocks.length === 0) {
      this.dirtySessions.delete(sessionId);
      this.dirtyMessageIds.delete(sessionId);
      this.streamingSessions.set(sessionId, false);
      this.inFlightClientMsgIds.delete(sessionId);
      if (this.listener !== null) {
        this.listener.onTurnStatusChanged(sessionId, '', '');
        this.listener.onNeedFullHistoryReload(sessionId);
      }
      return;
    }

    // frameSeq deduplication
    let duplicateFrame: boolean = false;
    if (frame.frameSeq !== undefined && frame.frameSeq > 0) {
      const prevSeq: number | undefined = this.sessionLastFrameSeq.get(sessionId);
      if (prevSeq !== undefined && frame.frameSeq <= prevSeq) {
        duplicateFrame = true;
      } else {
        this.sessionLastFrameSeq.set(sessionId, frame.frameSeq);
      }
    }

    const cmId: string = safeStr(frame.clientMessageId).length > 0
      ? safeStr(frame.clientMessageId)
      : (this.inFlightClientMsgIds.get(sessionId) !== undefined ? (this.inFlightClientMsgIds.get(sessionId) as string) : '');

    let assistantMsg: ChatMessage | null = null;
    let hasStructuralChange: boolean = false;
    if (!duplicateFrame && blocks.length > 0) {
      this.streamingSessions.set(sessionId, !isFinal);
      const prevListLen: number = this.getSessionList(sessionId).length;
      assistantMsg = this.findOrCreateAssistantMessage(sessionId, cmId);
      if (this.getSessionList(sessionId).length > prevListLen) {
        hasStructuralChange = true;
      }
      assistantMsg.streaming = !isFinal;

      for (let i: number = 0; i < blocks.length; i++) {
        const blk: OutboundBlockJson = blocks[i];
        const kind: string = safeStr(blk.kind);

        if (kind === 'thinking') {
          const delta: string = safeStr(blk.text);
          if (delta.length > 0) {
            if (!this.thinkingStartMap.has(assistantMsg.id)) {
              this.thinkingStartMap.set(assistantMsg.id, Date.now());
            }
            assistantMsg.thinkingText = assistantMsg.thinkingText + delta;
            const bufferedRaw: string | undefined = this.rawAssistantTextMap.get(assistantMsg.id);
            const hasVisibleText: boolean = assistantMsg.text.length > 0 || (bufferedRaw !== undefined && bufferedRaw.length > 0);
            if (!hasVisibleText) {
              assistantMsg.thinkingExpanded = true;
            }
          }
        } else if (kind === 'text') {
          const delta: string = safeStr(blk.text);
          if (delta.length > 0) {
            const startTs: number | undefined = this.thinkingStartMap.get(assistantMsg.id);
            if (startTs !== undefined && assistantMsg.thinkingDurationMs === 0) {
              assistantMsg.thinkingDurationMs = Date.now() - startTs;
              assistantMsg.thinkingExpanded = false;
            }
            const prevRaw: string | undefined = this.rawAssistantTextMap.get(assistantMsg.id);
            const nextRaw: string = (prevRaw !== undefined ? prevRaw : assistantMsg.text) + delta;
            this.rawAssistantTextMap.set(assistantMsg.id, nextRaw);
            this.pendingParseMsgIds.set(assistantMsg.id, true);
          }
        } else if (kind === 'tool_use') {
          const bId: string = safeStr(blk.blockId).length > 0 ? safeStr(blk.blockId) : ('tu_' + i.toString());
          const tName: string = safeStr(blk.toolName);
          const prevToolCount: number = assistantMsg.tools.length;
          const tool: ToolItem = this.findOrCreateTool(assistantMsg, bId, tName);
          if (assistantMsg.tools.length > prevToolCount || blk.partial !== true) {
            hasStructuralChange = true;
          }
          if (!this.toolStartMap.has(bId)) {
            this.toolStartMap.set(bId, Date.now());
          }
          if (safeStr(blk.summary).length > 0) {
            tool.summary = safeStr(blk.summary);
          }
          if (safeStr(blk.inputPreview).length > 0) {
            tool.inputPreview = safeStr(blk.inputPreview);
          } else if (blk.partial === true && safeStr(blk.partialJsonDelta).length > 0) {
            const combined: string = tool.inputPreview + safeStr(blk.partialJsonDelta);
            tool.inputPreview = combined.length > 400 ? combined.substring(0, 400) : combined;
          }
          tool.running = true;
        } else if (kind === 'tool_result') {
          const refId: string = safeStr(blk.toolUseBlockId).length > 0 ? safeStr(blk.toolUseBlockId) : safeStr(blk.blockId);
          const tName: string = safeStr(blk.toolName);
          const tool: ToolItem = this.findOrCreateTool(assistantMsg, refId, tName);
          hasStructuralChange = true;
          tool.running = false;
          tool.isError = blk.isError === true;
          if (safeStr(blk.output).length > 0) {
            tool.output = safeStr(blk.output);
          }
          if (safeStr(blk.preview).length > 0) {
            tool.preview = safeStr(blk.preview);
          }
          const tStart: number | undefined = this.toolStartMap.get(refId);
          if (tStart !== undefined) {
            tool.durationMs = Date.now() - tStart;
            this.toolStartMap.delete(refId);
          }
        } else if (kind === 'tool_output_tail') {
          const refId: string = safeStr(blk.toolUseBlockId);
          if (refId.length > 0) {
            const tool: ToolItem = this.findOrCreateTool(assistantMsg, refId, 'Shell');
            tool.output = safeStr(blk.tail);
          }
        } else if (kind === 'plan') {
          const planId: string = 'plan_' + (cmId.length > 0 ? cmId : assistantMsg.id);
          const tool: ToolItem = this.findOrCreateTool(assistantMsg, planId, '规划步骤');
          hasStructuralChange = true;
          tool.summary = safeStr(blk.explanation).length > 0 ? safeStr(blk.explanation) : '规划步骤';
          if (blk.steps !== undefined && Array.isArray(blk.steps)) {
            const stepLines: string[] = [];
            for (let s: number = 0; s < blk.steps.length; s++) {
              const st: PlanStepJson = blk.steps[s];
              const mark: string = st.status === 'completed' ? '[✓]' : (st.status === 'inProgress' ? '[…]' : '[ ]');
              stepLines.push(mark + ' ' + safeStr(st.step));
            }
            tool.output = stepLines.join('\n');
          }
          tool.running = false;
        } else if (kind === 'delegate_progress') {
          const dId: string = 'delegate_' + (safeStr(blk.runId).length > 0 ? safeStr(blk.runId) : safeStr(blk.agentId));
          const tool: ToolItem = this.findOrCreateTool(assistantMsg, dId, '协同处理');
          hasStructuralChange = true;
          const phase: string = safeStr(blk.phase);
          if (safeStr(blk.goal).length > 0) {
            tool.summary = safeStr(blk.goal);
          } else if (safeStr(blk.toolName).length > 0) {
            tool.summary = humanizeToolName(safeStr(blk.toolName));
          } else {
            const stageLabel: string = humanizeStageStatus(phase, '');
            tool.summary = stageLabel.length > 0 ? stageLabel : '正在协同处理';
          }
          if (safeStr(blk.text).length > 0) {
            tool.output = safeStr(blk.text);
          }
          tool.running = phase !== 'completed' && phase !== 'failed' && phase !== 'done';
        }
      }
    }

    if (isFinal) {
      this.streamingSessions.set(sessionId, false);
      this.inFlightClientMsgIds.delete(sessionId);
      const list: ChatMessage[] = this.getSessionList(sessionId);
      for (let i: number = list.length - 1; i >= 0; i--) {
        const m: ChatMessage = list[i];
        if (m.role === 'assistant' && (m.streaming || (cmId.length > 0 && m.clientMessageId === cmId))) {
          m.streaming = false;
          m.thinkingExpanded = false;
          const startTs: number | undefined = this.thinkingStartMap.get(m.id);
          if (startTs !== undefined && m.thinkingDurationMs === 0) {
            m.thinkingDurationMs = Date.now() - startTs;
          }
          const finalRaw: string | undefined = this.rawAssistantTextMap.get(m.id);
          if (finalRaw !== undefined && this.pendingParseMsgIds.get(m.id) === true) {
            const parsed: ParsedAssistant = parseAssistantMarkdown(finalRaw);
            m.text = parsed.cleanedMarkdown.length > 0 ? parsed.cleanedMarkdown : finalRaw;
            m.optionGroups = parsed.optionGroups;
            m.nextSuggestion = parsed.nextSuggestion;
          }
          this.pendingParseMsgIds.delete(m.id);
          this.thinkingStartMap.delete(m.id);
          this.rawAssistantTextMap.delete(m.id);
          for (let t: number = 0; t < m.tools.length; t++) {
            m.tools[t].running = false;
          }
          list[i] = m.clone();
        }
      }
      if (this.listener !== null) {
        this.listener.onTurnStatusChanged(sessionId, '', '');
      }
      this.apiClient.getStore().scheduleSaveMessages(sessionId, list);
      this.emitImmediately(sessionId, '');
      return;
    }

    if (!duplicateFrame && assistantMsg !== null) {
      if (hasStructuralChange) {
        this.emitImmediately(sessionId, assistantMsg.id);
      } else {
        this.scheduleThrottledEmit(sessionId, assistantMsg.id);
      }
    }
  }

  private handlePermissionRequest(sessionId: string, frame: ServerFrameJson): void {
    const reqId: string = safeStr(frame.requestId);
    if (sessionId.length === 0 || reqId.length === 0) {
      return;
    }
    const perm: PermissionRequestItem = new PermissionRequestItem();
    perm.requestId = reqId;
    perm.peerId = sessionId;
    perm.toolName = safeStr(frame.toolName);
    perm.inputPreview = safeStr(frame.inputPreview);
    perm.isAskUserQuestion = perm.toolName === 'AskUserQuestion';
    perm.settled = false;

    if (frame.inputJson !== undefined && frame.inputJson.questions !== undefined && Array.isArray(frame.inputJson.questions)) {
      for (let q: number = 0; q < frame.inputJson.questions.length; q++) {
        const rq: AskQuestionJson = frame.inputJson.questions[q];
        const grp: OptionGroup = new OptionGroup();
        grp.question = safeStr(rq.question);
        grp.multi = rq.multiSelect === true || rq.multi === true;
        if (rq.options !== undefined && Array.isArray(rq.options)) {
          for (let o: number = 0; o < rq.options.length; o++) {
            const ro: AskOptionJson = rq.options[o];
            const item: OptionItem = new OptionItem();
            item.label = safeStr(ro.label);
            item.desc = safeStr(ro.description).length > 0 ? safeStr(ro.description) : safeStr(ro.desc);
            if (item.label.length > 0) {
              grp.options.push(item);
            }
          }
        }
        perm.questions.push(grp);
      }
    }

    const list: ChatMessage[] = this.getSessionList(sessionId);
    let exists: boolean = false;
    let updatedMsgId: string = '';
    for (let i: number = list.length - 1; i >= 0; i--) {
      const existingPerm: PermissionRequestItem | null = list[i].permission;
      if (existingPerm !== null && existingPerm.requestId === reqId) {
        list[i].permission = perm;
        updatedMsgId = list[i].id;
        exists = true;
        break;
      }
    }
    if (!exists) {
      const msg: ChatMessage = new ChatMessage();
      msg.id = 'perm_' + reqId;
      msg.role = 'permission';
      msg.text = perm.inputPreview;
      msg.ts = Date.now();
      msg.permission = perm;
      list.push(msg);
    }

    if (this.listener !== null) {
      this.listener.onPermissionRequest(sessionId, perm.clone());
    }
    this.emitImmediately(sessionId, updatedMsgId);
  }

  private handlePermissionSettled(sessionId: string, frame: ServerFrameJson): void {
    const reqId: string = safeStr(frame.requestId);
    const behavior: string = safeStr(frame.behavior);
    const reason: string = safeStr(frame.reason);
    if (sessionId.length === 0 || reqId.length === 0) {
      return;
    }
    const list: ChatMessage[] = this.getSessionList(sessionId);
    let settledMsgId: string = '';
    for (let i: number = list.length - 1; i >= 0; i--) {
      const perm: PermissionRequestItem | null = list[i].permission;
      if (perm !== null && perm.requestId === reqId) {
        perm.settled = true;
        perm.behavior = behavior;
        perm.settledReason = reason;
        settledMsgId = list[i].id;
        break;
      }
    }
    if (this.listener !== null) {
      this.listener.onPermissionSettled(sessionId, reqId, behavior);
    }
    this.emitImmediately(sessionId, settledMsgId);
  }

  private handleErrorFrame(sessionId: string, frame: ServerFrameJson): void {
    const code: string = frame.userError !== undefined && safeStr(frame.userError.code).length > 0
      ? safeStr(frame.userError.code)
      : safeStr(frame.code);
    const rawTitle: string = frame.userError !== undefined ? safeStr(frame.userError.title) : '';
    const title: string = rawTitle.length > 0 ? rawTitle : '本次回复未能完成';
    const rawMessage: string = frame.userError !== undefined && safeStr(frame.userError.message).length > 0
      ? safeStr(frame.userError.message)
      : safeStr(frame.message);
    const message: string = humanizeError(0, code, rawMessage);

    if (sessionId.length > 0) {
      const cmId: string = safeStr(frame.clientMessageId);
      const msg: ChatMessage = this.findOrCreateAssistantMessage(sessionId, cmId);
      msg.errorCode = code;
      msg.errorTitle = title;
      msg.errorMessage = message;
      // Legacy top-level 'error' frame does not have a trailing isFinal outbound.message
      if (safeStr(frame.type) === 'error') {
        msg.streaming = false;
        this.streamingSessions.set(sessionId, false);
        this.inFlightClientMsgIds.delete(sessionId);
        this.apiClient.getStore().scheduleSaveMessages(sessionId, this.getSessionList(sessionId));
      }
      this.emitImmediately(sessionId, msg.id);
    }

    if (this.listener !== null) {
      this.listener.onErrorNotice(sessionId, title, message);
    }
  }
}
