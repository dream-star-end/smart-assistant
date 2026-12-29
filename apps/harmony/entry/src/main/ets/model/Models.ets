import { formatChineseRelativeTime, isIdleRecoveryCode } from '../utils/HumanCopy';

export class UserProfile {
  id: string = '';
  email: string = '';
  role: string = '';
  displayName: string = '';
  avatarUrl: string = '';
  credits: string = '';
  walletCredits: string = '';
  periodCredits: string = '';
  emailVerified: boolean = false;
  studioAvailable: boolean = false;
}

export class AuthTokens {
  accessToken: string = '';
  refreshToken: string = '';
  accessExp: number = 0;
  refreshExp: number = 0;
}

export class ServerPreset {
  name: string = '';
  baseUrl: string = '';

  constructor(name: string = '', baseUrl: string = '') {
    this.name = name;
    this.baseUrl = baseUrl;
  }
}

export function defaultServerPresets(): ServerPreset[] {
  const presets: ServerPreset[] = [];
  presets.push(new ServerPreset('从简默认服务', 'https://38.55.252.217'));
  presets.push(new ServerPreset('从简商业版', 'https://congjianai.com'));
  return presets;
}

export class PublicConfig {
  turnstileBypass: boolean = false;
  allowRegistration: boolean = false;
  featureAssistantMode: boolean = false;
  featureSessionGoals: boolean = false;
}

export class HealthResult {
  ok: boolean = false;
  latencyMs: number = 0;
  detail: string = '';
}

export class ChatProject {
  id: string = '';
  name: string = '';
  instructions: string = '';
  color: string = '';
  sessionCount: number = 0;
  updatedAt: number = 0;
  archived: boolean = false;
  pinned: boolean = false;
}

export function isServiceRestartCode(code: string): boolean {
  const upper: string = code.trim().toUpperCase();
  return upper === 'SERVICE_RESTART' || upper === 'ENGINE_RESTART' || upper === 'SERVER_RESTART';
}

export class SessionMeta {
  id: string = '';
  agentId: string = 'main';
  title: string = '';
  modelId: string = '';
  projectId: string = '';
  runState: string = 'idle';
  lastOutcome: string = '';
  lastErrorCode: string = '';
  lastMessagePreview: string = '';
  pinned: boolean = false;
  archived: boolean = false;
  unread: boolean = false;
  createdAt: number = 0;
  lastAt: number = 0;
  updatedAt: number = 0;
  messageCount: number = 0;

  static getStatusDotKind(s: SessionMeta): string {
    if (s.runState === 'running') {
      return 'running';
    }
    if (isServiceRestartCode(s.lastErrorCode) || (s.lastOutcome === 'not_accepted' && isCompactInProgressCode(s.lastErrorCode))) {
      return s.unread ? 'unread' : 'idle';
    }
    if (
      s.lastOutcome === 'crashed' ||
      s.lastOutcome === 'executed_error' ||
      s.lastOutcome === 'not_accepted'
    ) {
      return 'error';
    }
    if (s.unread) {
      return 'unread';
    }
    return 'idle';
  }

  static formatCompactAge(ts: number): string {
    return formatChineseRelativeTime(ts);
  }

  statusDotKind(): string {
    return SessionMeta.getStatusDotKind(this);
  }

  formatCompactAge(): string {
    const t: number = this.lastAt > 0 ? this.lastAt : (this.updatedAt > 0 ? this.updatedAt : this.createdAt);
    return SessionMeta.formatCompactAge(t);
  }
}

export class MediaAttachment {
  kind: string = '';
  url: string = '';
  mimeType: string = '';
  filename: string = '';
  size: number = 0;

  clone(): MediaAttachment {
    const copy: MediaAttachment = new MediaAttachment();
    copy.kind = this.kind;
    copy.url = this.url;
    copy.mimeType = this.mimeType;
    copy.filename = this.filename;
    copy.size = this.size;
    return copy;
  }
}

export class ToolItem {
  blockId: string = '';
  toolName: string = '';
  summary: string = '';
  inputPreview: string = '';
  output: string = '';
  preview: string = '';
  isError: boolean = false;
  running: boolean = false;
  durationMs: number = 0;

  clone(): ToolItem {
    const copy: ToolItem = new ToolItem();
    copy.blockId = this.blockId;
    copy.toolName = this.toolName;
    copy.summary = this.summary;
    copy.inputPreview = this.inputPreview;
    copy.output = this.output;
    copy.preview = this.preview;
    copy.isError = this.isError;
    copy.running = this.running;
    copy.durationMs = this.durationMs;
    return copy;
  }
}

export class OptionItem {
  label: string = '';
  desc: string = '';

  clone(): OptionItem {
    const copy: OptionItem = new OptionItem();
    copy.label = this.label;
    copy.desc = this.desc;
    return copy;
  }
}

export class OptionGroup {
  question: string = '';
  multi: boolean = false;
  options: OptionItem[] = [];

  clone(): OptionGroup {
    const copy: OptionGroup = new OptionGroup();
    copy.question = this.question;
    copy.multi = this.multi;
    copy.options = [];
    for (let i: number = 0; i < this.options.length; i++) {
      copy.options.push(this.options[i].clone());
    }
    return copy;
  }
}

export class PermissionRequestItem {
  requestId: string = '';
  peerId: string = '';
  toolName: string = '';
  inputPreview: string = '';
  computerReason: string = '';
  expiresAt: number = 0;
  approvalInvalid: boolean = false;
  behavior: string = '';
  settledReason: string = '';
  isAskUserQuestion: boolean = false;
  settled: boolean = false;
  serverSettled: boolean = false;
  questions: OptionGroup[] = [];
  selectedAnswers: Map<string, string> = new Map<string, string>();

  clone(): PermissionRequestItem {
    const copy: PermissionRequestItem = new PermissionRequestItem();
    copy.requestId = this.requestId;
    copy.peerId = this.peerId;
    copy.toolName = this.toolName;
    copy.inputPreview = this.inputPreview;
    copy.computerReason = this.computerReason;
    copy.expiresAt = this.expiresAt;
    copy.approvalInvalid = this.approvalInvalid;
    copy.behavior = this.behavior;
    copy.settledReason = this.settledReason;
    copy.isAskUserQuestion = this.isAskUserQuestion;
    copy.settled = this.settled;
    copy.serverSettled = this.serverSettled;
    copy.questions = [];
    for (let i: number = 0; i < this.questions.length; i++) {
      copy.questions.push(this.questions[i].clone());
    }
    copy.selectedAnswers = new Map<string, string>();
    this.selectedAnswers.forEach((v: string, k: string) => {
      copy.selectedAnswers.set(k, v);
    });
    return copy;
  }
}

export class ParsedAssistant {
  cleanedMarkdown: string = '';
  copyableMarkdown: string = '';
  blocks: MarkdownBlock[] = [];
  optionGroups: OptionGroup[] = [];
  nextSuggestion: string = '';
}

export class ChatMessage {
  id: string = '';
  clientMessageId: string = '';
  localKey: string = '';
  revision: number = 0;
  role: string = '';
  text: string = '';
  thinkingText: string = '';
  status: string = '';
  errorCode: string = '';
  errorTitle: string = '';
  errorMessage: string = '';
  nextSuggestion: string = '';
  ts: number = 0;
  thinkingDurationMs: number = 0;
  thinkingExpanded: boolean = false;
  streaming: boolean = false;
  media: MediaAttachment[] = [];
  tools: ToolItem[] = [];
  optionGroups: OptionGroup[] = [];
  permission: PermissionRequestItem | null = null;
  parsedCache: ParsedAssistant | null = null;
  parsedCacheRev: number = -1;
  parsedCacheText: string = '';
  parsedCacheStreaming: boolean = false;

  clone(): ChatMessage {
    const copy: ChatMessage = new ChatMessage();
    copy.id = this.id;
    copy.clientMessageId = this.clientMessageId;
    copy.localKey = this.localKey;
    copy.revision = this.revision;
    copy.role = this.role;
    copy.text = this.text;
    copy.thinkingText = this.thinkingText;
    copy.status = this.status;
    copy.errorCode = this.errorCode;
    copy.errorTitle = this.errorTitle;
    copy.errorMessage = this.errorMessage;
    copy.nextSuggestion = this.nextSuggestion;
    copy.ts = this.ts;
    copy.thinkingDurationMs = this.thinkingDurationMs;
    copy.thinkingExpanded = this.thinkingExpanded;
    copy.streaming = this.streaming;
    copy.media = [];
    for (let i: number = 0; i < this.media.length; i++) {
      copy.media.push(this.media[i].clone());
    }
    copy.tools = [];
    for (let i: number = 0; i < this.tools.length; i++) {
      copy.tools.push(this.tools[i].clone());
    }
    copy.optionGroups = [];
    for (let i: number = 0; i < this.optionGroups.length; i++) {
      copy.optionGroups.push(this.optionGroups[i].clone());
    }
    copy.permission = this.permission !== null ? this.permission.clone() : null;
    copy.parsedCache = this.parsedCache;
    copy.parsedCacheRev = this.parsedCacheRev;
    copy.parsedCacheText = this.parsedCacheText;
    copy.parsedCacheStreaming = this.parsedCacheStreaming;
    return copy;
  }
}

export class ModelInfo {
  id: string = '';
  displayName: string = '';
  engine: string = '';
  supportedEfforts: string[] = [];
  contextWindow: number = 0;
  supportsVision: boolean = false;
  degraded: boolean = false;
  locked: boolean = false;
  costX: number = 1.0;
  promoLabel: string = '';
  minPlanName: string = '';
}

export class AgentInfo {
  id: string = '';
  name: string = '';
  model: string = '';
  description: string = '';
}

export class BoardProject {
  id: string = '';
  key: string = '';
  name: string = '';
  description: string = '';
}

export class BoardTicket {
  id: string = '';
  identifier: string = '';
  projectId: string = '';
  type: string = '';
  title: string = '';
  body: string = '';
  priority: string = '';
  status: string = '';
  stageId: string = '';
  assignee: string = '';
  version: number = 0;
  updatedAt: number = 0;
}

export class PendingDecision {
  id: string = '';
  source: string = '';
  sourceId: string = '';
  title: string = '';
  summary: string = '';
  detail: string = '';
  status: string = '';
  riskLevel: string = '';
  targetId: string = '';
  createdAt: number = 0;
  expiresAt: number = 0;
}

export class CronJob {
  id: string = '';
  label: string = '';
  schedule: string = '';
  prompt: string = '';
  agent: string = '';
  deliver: string = '';
  model: string = '';
  effort: string = '';
  enabled: boolean = true;
  oneshot: boolean = false;
  nextRunAt: number = 0;
  lastRunAt: number = 0;
  lastStatus: string = '';
}

export class WebSessionCookies {
  ok: boolean = false;
  setCookies: string[] = [];
}

export class MarkdownBlock {
  type: string = 'paragraph';
  level: number = 0;
  language: string = '';
  text: string = '';
  items: string[] = [];
  itemLevels: number[] = [];
  // Only mixed ordered lists need a mapping from row to top-level position.
  itemTopIndexes: number[] | null = null;
  ordered: boolean = false;
  startNumber: number = 1;
  lineCount: number = 0;
  tableHeaders: string[] = [];
  tableRows: string[][] = [];
  uiType: string = '';
  uiPayloadJson: string = '';
  mediaUrl: string = '';
  mediaAlt: string = '';
  mediaKind: string = '';
  filename: string = '';
}

export class InlineSpan {
  text: string = '';
  bold: boolean = false;
  italic: boolean = false;
  strike: boolean = false;
  code: boolean = false;
  math: boolean = false;
  linkUrl: string = '';
}

export function isCompactInProgressCode(code: string): boolean {
  return code.trim().toUpperCase() === 'SESSION_COMPACT_IN_PROGRESS' || isIdleRecoveryCode(code);
}

export function isCallbackId(id: string): boolean {
  return id.startsWith('lsc-') || id.startsWith('dlgcb-') || id.startsWith('cron-origin-');
}

export function isCallbackRow(row: ChatMessage): boolean {
  return isCallbackId(row.clientMessageId) || (row.role === 'user' && isCallbackId(row.id));
}

// Only a verified pre-start refusal is passive. An actual execution failure wins.
export function isUnstartedCallback(id: string, code: string, outcome: string): boolean {
  if (outcome.length > 0 && outcome !== 'not_accepted') return false;
  if (!isCallbackId(id)) return false;
  const upper: string = code.toUpperCase();
  return isCompactInProgressCode(code) || upper === 'DISPATCH_NOT_ACCEPTED' ||
    upper === 'DISPATCH_LOST' || upper === 'ADMISSION_RESTART_UNEXECUTED';
}

export function isBrowserHandoffType(rawType: string): boolean {
  const lower: string = rawType.trim().toLowerCase();
  return (
    lower === 'browser_handoff' ||
    lower === 'browser_takeover' ||
    lower === 'browser_login' ||
    lower === 'live_browser' ||
    lower === 'takeover'
  );
}

export function modelSupportsDeepThinking(model: ModelInfo | null): boolean {
  if (model === null) {
    return false;
  }
  return model.supportedEfforts.length > 0;
}

export function computeReadingColumnMaxWidth(viewportWidthVp: number): number {
  return viewportWidthVp >= 600 ? 768 : viewportWidthVp;
}

export class SessionPage {
  sessions: SessionMeta[] = [];
  nextCursor: number = 0;
  hasMore: boolean = false;
}

export class LiveUnitsResult {
  messages: ChatMessage[] = [];
  openDispatch: boolean = false;
  resumeFrameSeq: number = 0;
}
