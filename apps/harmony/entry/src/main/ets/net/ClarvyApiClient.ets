import { http } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { ClarvyStore, getSharedStore } from '../storage/ClarvyStore';
import {
  AgentInfo,
  AuthTokens,
  BoardProject,
  BoardTicket,
  ChatMessage,
  ChatProject,
  CronJob,
  DEFAULT_SERVER_URL,
  HealthResult,
  isServiceRestartCode,
  isCompactInProgressCode,
  isUnstartedCallback,
  isCallbackId,
  LiveUnitsResult,
  MediaAttachment,
  ModelInfo,
  OptionGroup,
  OptionItem,
  PendingDecision,
  PermissionRequestItem,
  PublicConfig,
  SessionMeta,
  SessionPage,
  ToolItem,
  UserProfile,
  WebSessionCookies
} from '../model/Models';
import { ParsedAssistant, parseAssistantMarkdown } from '../model/MarkdownParser';
import {
  computerReasonHint,
  hasExactTwoKeyJsonShape,
  humanizeError,
  isComputerTool,
  isValidComputerSummary
} from '../utils/HumanCopy';

const DOMAIN: number = 0x0000;
const TAG: string = 'ClarvyApiClient';
const DEFAULT_ORIGIN: string = DEFAULT_SERVER_URL;

export class ApiResult<T> {
  ok: boolean = false;
  statusCode: number = 0;
  errorCode: string = '';
  errorMessage: string = '';
  data: T | null = null;
}

class RawHttpResult {
  statusCode: number = 0;
  body: string = '';
  setCookies: string[] = [];
  retryAfterSec: number = 0;
  networkError: string = '';
}

interface ErrorDetailJson {
  code?: string;
  message?: string;
}

interface ErrorEnvelopeJson {
  error?: ErrorDetailJson | string;
  code?: string;
  message?: string;
}

interface PublicConfigJson {
  turnstile_bypass?: boolean;
  allow_registration?: boolean;
  feature_assistant_mode?: boolean;
  feature_session_goals?: boolean;
}

interface UserJson {
  id?: string | number;
  email?: string;
  email_verified?: boolean;
  role?: string;
  display_name?: string;
  avatar_url?: string | null;
  credits?: string | number;
  wallet_credits?: string | number;
  period_credits?: string | number;
  studio_available?: boolean;
}

interface LoginResponseJson {
  user?: UserJson;
  access_token?: string;
  access_exp?: number;
  refresh_token?: string;
  refresh_exp?: number;
}

interface RefreshResponseJson {
  access_token?: string;
  access_exp?: number;
  refresh_token?: string;
  refresh_exp?: number;
}

interface MeResponseJson {
  user?: UserJson;
}

interface WebSessionResponseJson {
  ok?: boolean;
  webSessionReady?: boolean;
}

interface SessionMetaJson {
  id?: string;
  sessionId?: string;
  agentId?: string;
  title?: string;
  modelId?: string;
  projectId?: string | null;
  runState?: string;
  lastOutcome?: string | null;
  lastErrorCode?: string | null;
  lastMessagePreview?: string | null;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  createdAt?: number;
  lastAt?: number;
  updatedAt?: number;
  messageCount?: number;
}

interface SessionListResponseJson {
  sessions?: SessionMetaJson[];
  results?: SessionMetaJson[];
  hits?: SessionMetaJson[];
  nextCursor?: number | null;
  hasMore?: boolean;
}

interface MediaRefJson {
  kind?: string;
  url?: string;
  mimeType?: string;
  filename?: string;
  size?: number;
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

interface PermissionInputJson {
  questions?: AskQuestionJson[];
  computerReason?: string;
  command?: string;
  path?: string;
  file_path?: string;
  description?: string;
  summary?: string;
  prompt?: string;
  title?: string;
  message?: string;
  query?: string;
  url?: string;
}

interface RawHistoryMsgJson {
  id?: string;
  _clientMessageId?: string;
  clientMessageId?: string;
  role?: string;
  text?: string;
  ts?: number;
  status?: string;
  _media?: MediaRefJson[];
  media?: MediaRefJson[];
  _dispatchOutcome?: string;
  _errorCode?: string;
  _errorDetail?: string;
  _userError?: UserErrorJson;
  toolName?: string;
  blockId?: string;
  inputPreview?: string;
  output?: string;
  preview?: string;
  isError?: boolean;
  durationMs?: number;
  requestId?: string;
  behavior?: string;
  inputJson?: PermissionInputJson;
  answers?: Record<string, string>;
}

interface PermissionPromptJson {
  requestId?: string;
  clientMessageId?: string | null;
  toolUseId?: string | null;
  toolName?: string;
  inputPreview?: string | null;
  description?: string | null;
  inputJson?: PermissionInputJson | null;
  toolInput?: PermissionInputJson | null;
  questions?: AskQuestionJson[];
  status?: string | null;
  settled?: boolean;
  behavior?: string | null;
  reason?: string | null;
  answers?: Record<string, string> | null;
  expiresAt?: number | string | null;
  ts?: number | string | null;
  createdAt?: number | string | null;
  updatedAt?: number | string | null;
}

interface PermissionPromptSnapshotPayloadJson {
  items?: PermissionPromptJson[];
  completeness?: string;
  source?: string;
  lookups?: PermissionPromptJson[];
}

interface SessionDetailResponseJson {
  id?: string;
  messages?: RawHistoryMsgJson[];
  permissionPrompts?: PermissionPromptSnapshotPayloadJson | PermissionPromptJson[] | null;
}

interface LiveUnitJson {
  id?: string;
  kind?: string;
  text?: string;
  toolName?: string;
  summary?: string;
  inputPreview?: string;
  output?: string;
  preview?: string;
  isError?: boolean;
  open?: boolean;
  seqLast?: number;
}

interface LiveResumeJson {
  sessionKey?: string;
  frameSeq?: number;
  recordId?: string;
  streamKey?: string;
}

interface LiveUnitsResponseJson {
  units?: LiveUnitJson[];
  openDispatch?: boolean;
  resume?: LiveResumeJson;
  frameSeq?: number;
}

interface MediaSignPayload {
  paths: string[];
}

interface MediaSignResponseJson {
  urls?: Record<string, string>;
  expMs?: number;
}

class SignedUrlCacheEntry {
  url: string = '';
  expiresAt: number = 0;
}

interface ChatProjectJson {
  id?: string;
  name?: string;
  instructions?: string | null;
  color?: string | null;
  sessionCount?: number;
  updatedAt?: number;
  archivedAt?: number | string | null;
  pinnedAt?: number | string | null;
  archived?: boolean;
  pinned?: boolean;
}

interface ProjectsResponseJson {
  projects?: ChatProjectJson[];
  project?: ChatProjectJson;
}

interface ModelJson {
  id?: string;
  display_name?: string;
  displayName?: string;
  engine?: string;
  supported_efforts?: string[];
  context_window?: number;
  supports_vision?: boolean;
  degraded?: boolean;
  cost_x?: number;
  promo_label?: string | null;
  min_plan_name?: string | null;
}

interface ModelsResponseJson {
  models?: ModelJson[];
  locked_models?: ModelJson[];
}

interface AgentJson {
  id?: string;
  name?: string;
  model?: string;
  description?: string;
}

interface AgentsResponseJson {
  agents?: AgentJson[];
}

interface BoardProjectJson {
  id?: string;
  key?: string;
  name?: string;
  description?: string | null;
}

interface BoardProjectsResponseJson {
  items?: BoardProjectJson[];
}

interface BoardTicketJson {
  id?: string;
  identifier?: string;
  projectId?: string;
  type?: string;
  title?: string;
  body?: string | null;
  priority?: string;
  status?: string;
  stageId?: string | null;
  assignee?: string | null;
  version?: number;
  updatedAt?: number;
}

interface BoardTicketsResponseJson {
  items?: BoardTicketJson[];
  ticket?: BoardTicketJson;
}

interface PendingDecisionJson {
  id?: string;
  source?: string;
  sourceId?: string | null;
  source_id?: string | null;
  title?: string;
  summary?: string | null;
  detail?: string | null;
  description?: string | null;
  status?: string;
  riskLevel?: string | null;
  risk_level?: string | null;
  targetId?: string | null;
  target_id?: string | null;
  createdAt?: number | string | null;
  created_at?: number | string | null;
  expiresAt?: number | string | null;
  expires_at?: number | string | null;
}

interface PendingDecisionsResponseJson {
  items?: PendingDecisionJson[];
}

interface CronJobJson {
  id?: string;
  label?: string;
  schedule?: string;
  prompt?: string;
  agent?: string;
  deliver?: string;
  model?: string | null;
  effort?: string | null;
  enabled?: boolean;
  oneshot?: boolean;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
  lastStatus?: string | null;
}

interface CronJobsResponseJson {
  jobs?: CronJobJson[];
  job?: CronJobJson;
  id?: string;
  label?: string;
  schedule?: string;
  prompt?: string;
  agent?: string;
  deliver?: string;
  model?: string | null;
  effort?: string | null;
  enabled?: boolean;
  oneshot?: boolean;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
  lastStatus?: string | null;
}

interface UploadResponseJson {
  url?: string;
  size?: number;
  mimeType?: string;
}

interface LoginPayload {
  email: string;
  password: string;
  turnstile_token: string;
  remember: boolean;
}

interface OAuthExchangePayload {
  code: string;
  code_verifier: string;
  redirect_uri: string;
}

interface RefreshPayload {
  refresh_token: string;
  client_mode: string;
}

interface LogoutPayload {
  refresh_token: string;
}

interface CreateSessionPayload {
  agentId: string;
  title: string;
  modelId?: string;
  projectId?: string;
  createdAt: number;
  lastAt: number;
}

interface PatchSessionPayload {
  title?: string;
  modelId?: string;
  pinned?: boolean;
  archived?: boolean;
}

interface BatchSessionPayload {
  ids: string[];
  action: string;
}

interface CreateProjectPayload {
  name: string;
  instructions: string;
}

interface CreateTicketPayload {
  projectId: string;
  type: string;
  title: string;
  body: string;
  priority: string;
}

interface ApproveTicketPayload {
  expectedVersion: number;
}

interface ResolveDecisionPayload {
  decision: string;
  reason: string;
  idempotencyKey: string;
}

interface CreateCronPayload {
  label: string;
  schedule: string;
  prompt: string;
  oneshot: boolean;
  agent: string;
  deliver: string;
  model?: string;
  effort?: string;
}

interface ToggleCronPayload {
  enabled: boolean;
}

function strVal(v: string | number | null | undefined): string {
  if (v === undefined || v === null) {
    return '';
  }
  return typeof v === 'string' ? v : v.toString();
}

function numVal(v: number | null | undefined): number {
  if (v === undefined || v === null || isNaN(v)) {
    return 0;
  }
  return v;
}

function parseTimestampMs(v: number | string | null | undefined): number {
  if (v === undefined || v === null) {
    return 0;
  }
  if (typeof v === 'number') {
    if (isNaN(v) || v <= 0) {
      return 0;
    }
    return v < 10000000000 ? v * 1000 : v;
  }
  const s: string = v.trim();
  if (s.length === 0) {
    return 0;
  }
  const asNum: number = Number(s);
  if (!isNaN(asNum) && asNum > 0) {
    return asNum < 10000000000 ? asNum * 1000 : asNum;
  }
  const parsed: number = Date.parse(s);
  if (!isNaN(parsed) && parsed > 0) {
    return parsed;
  }
  return 0;
}

function extractRetryAfterSec(headerObj: Object | undefined): number {
  if (headerObj === undefined || headerObj === null) {
    return 0;
  }
  try {
    const hdr: Record<string, string | string[] | undefined> =
      headerObj as Record<string, string | string[] | undefined>;
    const raw: string | string[] | undefined = hdr['retry-after'] !== undefined
      ? hdr['retry-after']
      : hdr['Retry-After'];
    if (raw === undefined) {
      return 0;
    }
    const text: string = Array.isArray(raw) ? (raw.length > 0 ? raw[0] : '') : raw;
    const sec: number = parseInt(text.trim(), 10);
    if (!isNaN(sec) && sec > 0) {
      return sec;
    }
  } catch (_err) {
    // Ignore parse error
  }
  return 0;
}

function delayMs(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => {
    setTimeout((): void => {
      resolve();
    }, ms);
  });
}

function inferMediaKindFromMime(mimeType: string): string {
  const lower: string = mimeType.trim().toLowerCase();
  if (lower.startsWith('image/')) {
    return 'image';
  }
  if (lower.startsWith('video/')) {
    return 'video';
  }
  if (lower.startsWith('audio/')) {
    return 'audio';
  }
  return 'file';
}

function mapUserJson(raw: UserJson | undefined): UserProfile {
  const u: UserProfile = new UserProfile();
  if (raw === undefined) {
    return u;
  }
  u.id = strVal(raw.id);
  u.email = strVal(raw.email);
  u.role = strVal(raw.role);
  u.displayName = strVal(raw.display_name);
  if (u.displayName.length === 0) {
    u.displayName = u.email;
  }
  u.avatarUrl = strVal(raw.avatar_url);
  u.credits = strVal(raw.credits);
  u.walletCredits = strVal(raw.wallet_credits);
  u.periodCredits = strVal(raw.period_credits);
  u.emailVerified = raw.email_verified === true;
  u.studioAvailable = raw.studio_available === true;
  return u;
}

function mapSessionJson(raw: SessionMetaJson): SessionMeta {
  const s: SessionMeta = new SessionMeta();
  s.id = strVal(raw.id).length > 0 ? strVal(raw.id) : strVal(raw.sessionId);
  s.agentId = strVal(raw.agentId).length > 0 ? strVal(raw.agentId) : 'main';
  s.title = strVal(raw.title);
  s.modelId = strVal(raw.modelId);
  s.projectId = strVal(raw.projectId);
  s.runState = strVal(raw.runState).length > 0 ? strVal(raw.runState) : 'idle';
  s.lastOutcome = strVal(raw.lastOutcome);
  s.lastErrorCode = strVal(raw.lastErrorCode);
  s.lastMessagePreview = strVal(raw.lastMessagePreview);
  s.pinned = raw.pinned === true;
  s.archived = raw.archived === true;
  s.unread = raw.unread === true;
  s.createdAt = numVal(raw.createdAt);
  s.lastAt = numVal(raw.lastAt);
  s.updatedAt = numVal(raw.updatedAt);
  s.messageCount = numVal(raw.messageCount);
  return s;
}

function mapProjectJson(raw: ChatProjectJson): ChatProject {
  const p: ChatProject = new ChatProject();
  p.id = strVal(raw.id);
  p.name = strVal(raw.name);
  p.instructions = strVal(raw.instructions);
  p.color = strVal(raw.color);
  p.sessionCount = numVal(raw.sessionCount);
  p.updatedAt = numVal(raw.updatedAt);
  p.archived = raw.archived === true || (raw.archivedAt !== undefined && raw.archivedAt !== null);
  p.pinned = raw.pinned === true || (raw.pinnedAt !== undefined && raw.pinnedAt !== null);
  return p;
}

function mapModelJson(raw: ModelJson, locked: boolean): ModelInfo {
  const m: ModelInfo = new ModelInfo();
  m.id = strVal(raw.id);
  m.displayName = strVal(raw.display_name).length > 0 ? strVal(raw.display_name) : strVal(raw.displayName);
  if (m.displayName.length === 0) {
    m.displayName = m.id;
  }
  m.engine = strVal(raw.engine);
  if (raw.supported_efforts !== undefined && Array.isArray(raw.supported_efforts)) {
    m.supportedEfforts = raw.supported_efforts.slice();
  }
  m.contextWindow = numVal(raw.context_window);
  m.supportsVision = raw.supports_vision === true;
  m.degraded = raw.degraded === true;
  m.locked = locked;
  m.costX = raw.cost_x !== undefined ? raw.cost_x : 1.0;
  m.promoLabel = strVal(raw.promo_label);
  m.minPlanName = strVal(raw.min_plan_name);
  return m;
}

function mapTicketJson(raw: BoardTicketJson): BoardTicket {
  const t: BoardTicket = new BoardTicket();
  t.id = strVal(raw.id);
  t.identifier = strVal(raw.identifier);
  t.projectId = strVal(raw.projectId);
  t.type = strVal(raw.type);
  t.title = strVal(raw.title);
  t.body = strVal(raw.body);
  t.priority = strVal(raw.priority);
  t.status = strVal(raw.status);
  t.stageId = strVal(raw.stageId);
  t.assignee = strVal(raw.assignee);
  t.version = numVal(raw.version);
  t.updatedAt = numVal(raw.updatedAt);
  return t;
}

function mapCronJson(raw: CronJobJson): CronJob {
  const c: CronJob = new CronJob();
  c.id = strVal(raw.id);
  c.label = strVal(raw.label);
  c.schedule = strVal(raw.schedule);
  c.prompt = strVal(raw.prompt);
  c.agent = strVal(raw.agent).length > 0 ? strVal(raw.agent) : 'main';
  c.deliver = strVal(raw.deliver).length > 0 ? strVal(raw.deliver) : 'webchat';
  c.model = strVal(raw.model);
  c.effort = strVal(raw.effort);
  c.enabled = raw.enabled !== false;
  c.oneshot = raw.oneshot === true;
  c.nextRunAt = numVal(raw.nextRunAt);
  c.lastRunAt = numVal(raw.lastRunAt);
  c.lastStatus = strVal(raw.lastStatus);
  return c;
}

function isTerminalRefreshError(code: string | undefined): boolean {
  return code === 'INVALID_REFRESH' || code === 'TOKEN_REVOKED' ||
    code === 'ACCOUNT_DISABLED' || code === 'VALIDATION';
}

function parseErrorBody(statusCode: number, body: string, _fallbackMsg: string = ''): ErrorDetailJson {
  const out: ErrorDetailJson = {
    code: statusCode > 0 ? 'HTTP_' + statusCode.toString() : 'NETWORK_ERROR',
    message: ''
  };
  const trimmed: string = body.trim();
  if (trimmed.length === 0 || !trimmed.startsWith('{')) {
    return out;
  }
  try {
    const env: ErrorEnvelopeJson = JSON.parse(trimmed) as ErrorEnvelopeJson;
    if (env.error !== undefined) {
      if (typeof env.error === 'string') {
        if (env.error.length > 0) {
          out.message = env.error;
        }
      } else {
        if (env.error.code !== undefined && env.error.code.length > 0) {
          out.code = env.error.code;
        }
        if (env.error.message !== undefined && env.error.message.length > 0) {
          out.message = env.error.message;
        }
      }
    } else {
      if (env.code !== undefined && env.code.length > 0) {
        out.code = env.code;
      }
      if (env.message !== undefined && env.message.length > 0) {
        out.message = env.message;
      }
    }
  } catch (err) {
    // Keep fallback error info
  }
  return out;
}

function extractSetCookies(headerObj: Object | undefined, cookiesField: string | undefined): string[] {
  const out: string[] = [];
  if (headerObj !== undefined && headerObj !== null) {
    try {
      const hdr: Record<string, string | string[] | undefined> =
        headerObj as Record<string, string | string[] | undefined>;
      const candidates: Array<string | string[] | undefined> = [hdr['set-cookie'], hdr['Set-Cookie']];
      for (let i: number = 0; i < candidates.length; i++) {
        const val: string | string[] | undefined = candidates[i];
        if (val === undefined) {
          continue;
        }
        if (Array.isArray(val)) {
          for (let j: number = 0; j < val.length; j++) {
            const c: string = val[j].trim();
            if (c.length > 0) {
              out.push(c);
            }
          }
        } else if (typeof val === 'string') {
          const lines: string[] = val.split('\n');
          for (let j: number = 0; j < lines.length; j++) {
            const c: string = lines[j].trim();
            if (c.length > 0) {
              out.push(c);
            }
          }
        }
      }
    } catch (err) {
      // Fall through to cookiesField
    }
  }
  if (out.length === 0 && cookiesField !== undefined && cookiesField.trim().length > 0) {
    const lines: string[] = cookiesField.replace(/\r\n/g, '\n').split('\n');
    for (let i: number = 0; i < lines.length; i++) {
      const c: string = lines[i].trim();
      if (c.length > 0) {
        out.push(c);
      }
    }
  }
  return out;
}

function parseMediaRefs(mediaArr: MediaRefJson[] | undefined): MediaAttachment[] {
  const out: MediaAttachment[] = [];
  if (mediaArr === undefined || !Array.isArray(mediaArr)) {
    return out;
  }
  for (let m: number = 0; m < mediaArr.length; m++) {
    const mr: MediaRefJson = mediaArr[m];
    const url: string = strVal(mr.url);
    if (url.length === 0) {
      continue;
    }
    const ma: MediaAttachment = new MediaAttachment();
    ma.url = url;
    ma.mimeType = strVal(mr.mimeType);
    ma.filename = strVal(mr.filename);
    ma.size = numVal(mr.size);
    const rawKind: string = strVal(mr.kind);
    if (rawKind.length > 0) {
      ma.kind = rawKind;
    } else if (ma.mimeType.startsWith('image/')) {
      ma.kind = 'image';
    } else {
      ma.kind = 'file';
    }
    out.push(ma);
  }
  return out;
}

function historyErrorCode(raw: RawHistoryMsgJson): string {
  const code: string = strVal(raw._errorCode);
  const friendly: string = raw._userError !== undefined ? strVal(raw._userError.code) : '';
  if (isCompactInProgressCode(code) && strVal(raw._dispatchOutcome).length > 0 &&
      raw._dispatchOutcome !== 'not_accepted') {
    return friendly.length > 0 && !isCompactInProgressCode(friendly) ? friendly : 'unexpected_error';
  }
  return isCompactInProgressCode(code) || isServiceRestartCode(code) || friendly.length === 0 ||
    friendly === 'unexpected_error' ? code : friendly;
}

function parseHistoryMessages(rawList: RawHistoryMsgJson[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  let pendingThinking: string = '';
  let pendingTools: ToolItem[] = [];

  // A pre-start callback can have both an injected user row and a refusal row.
  // Neither is a user request to resend. A later execution outcome takes priority.
  const unstarted: Set<string> = new Set<string>();
  const executed: Set<string> = new Set<string>();
  const displayed: Set<string> = new Set<string>();
  for (let i: number = 0; i < rawList.length; i++) {
    const row: RawHistoryMsgJson = rawList[i];
    const cm: string = strVal(row._clientMessageId) || strVal(row.clientMessageId) || (row.role === 'user' ? strVal(row.id) : '');
    const outcome: string = strVal(row._dispatchOutcome);
    if ((outcome.length > 0 && outcome !== 'not_accepted') ||
        (row.role === 'assistant' && historyErrorCode(row).length === 0 && strVal(row.text).trim().length > 0)) {
      executed.add(cm);
    }
    if (isUnstartedCallback(cm, strVal(row._errorCode) || historyErrorCode(row), outcome)) unstarted.add(cm);
  }
  for (let i: number = 0; i < rawList.length; i++) {
    const raw: RawHistoryMsgJson = rawList[i];
    const role: string = strVal(raw.role);
    const id: string = strVal(raw.id).length > 0 ? strVal(raw.id) : ('hist_' + i.toString());
    const ts: number = numVal(raw.ts);

    const cm: string = strVal(raw._clientMessageId) || strVal(raw.clientMessageId) || (role === 'user' && isCallbackId(id) ? id : '');
    if (unstarted.has(cm) && !executed.has(cm) && (role === 'user' || role === 'assistant')) {
      if (!displayed.has(cm)) {
        const notice: ChatMessage = new ChatMessage();
        notice.id = id;
        notice.role = 'system';
        notice.text = '后台任务未能开始。';
        notice.ts = ts;
        result.push(notice);
        displayed.add(cm);
      }
      continue;
    }
    if (role === 'thinking') {
      const t: string = strVal(raw.text);
      if (t.length > 0) {
        if (result.length > 0 && result[result.length - 1].role === 'assistant' && result[result.length - 1].text.length === 0) {
          const prev: ChatMessage = result[result.length - 1];
          prev.thinkingText = prev.thinkingText.length > 0 ? (prev.thinkingText + '\n' + t) : t;
        } else {
          pendingThinking = pendingThinking.length > 0 ? (pendingThinking + '\n' + t) : t;
        }
      }
      continue;
    }

    if (role === 'tool') {
      const tool: ToolItem = new ToolItem();
      tool.blockId = strVal(raw.blockId).length > 0 ? strVal(raw.blockId) : id;
      tool.toolName = strVal(raw.toolName).length > 0 ? strVal(raw.toolName) : strVal(raw.text);
      tool.summary = strVal(raw.text).length > 0 ? strVal(raw.text) : tool.toolName;
      tool.inputPreview = strVal(raw.inputPreview);
      tool.output = strVal(raw.output);
      tool.preview = strVal(raw.preview);
      tool.isError = raw.isError === true;
      tool.running = false;
      tool.durationMs = numVal(raw.durationMs);

      if (result.length > 0 && result[result.length - 1].role === 'assistant') {
        result[result.length - 1].tools.push(tool);
      } else {
        pendingTools.push(tool);
      }
      continue;
    }

    if (role === 'user') {
      if (pendingThinking.length > 0 || pendingTools.length > 0) {
        const orphan: ChatMessage = new ChatMessage();
        orphan.id = 'assist_pre_' + i.toString();
        orphan.role = 'assistant';
        orphan.thinkingText = pendingThinking;
        orphan.tools = pendingTools;
        orphan.ts = ts;
        result.push(orphan);
        pendingThinking = '';
        pendingTools = [];
      }
      const msg: ChatMessage = new ChatMessage();
      msg.id = id;
      msg.clientMessageId = strVal(raw._clientMessageId).length > 0 ? strVal(raw._clientMessageId) : strVal(raw.clientMessageId);
      msg.localKey = msg.clientMessageId.length > 0 ? msg.clientMessageId : id;
      msg.role = 'user';
      msg.text = strVal(raw.text);
      msg.status = strVal(raw.status);
      const code: string = historyErrorCode(raw);
      if (isCompactInProgressCode(code) && msg.status !== 'replied' &&
          (strVal(raw._dispatchOutcome).length === 0 || raw._dispatchOutcome === 'not_accepted')) {
        msg.status = 'waiting';
        msg.errorCode = code;
        msg.errorMessage = humanizeError(0, code, '');
      }
      msg.ts = ts;
      const mediaArr: MediaRefJson[] | undefined = raw._media !== undefined ? raw._media : raw.media;
      msg.media = parseMediaRefs(mediaArr);
      result.push(msg);
      continue;
    }

    if (role === 'permission') {
      const msg: ChatMessage = new ChatMessage();
      msg.id = id;
      msg.role = 'permission';
      msg.text = strVal(raw.text);
      msg.ts = ts;
      const perm: PermissionRequestItem = new PermissionRequestItem();
      perm.requestId = strVal(raw.requestId).length > 0 ? strVal(raw.requestId) : id;
      perm.toolName = strVal(raw.toolName);
      if (isComputerTool(perm.toolName)) {
        const rawReason: string = (raw.inputJson !== undefined && typeof raw.inputJson.computerReason === 'string')
          ? raw.inputJson.computerReason
          : '';
        const rawSummary: string = (raw.inputJson !== undefined && typeof raw.inputJson.summary === 'string')
          ? raw.inputJson.summary
          : '';
        const reason: string = rawReason.trim();
        const summary: string = rawSummary.trim();
        const serialized: string = raw.inputJson !== undefined ? JSON.stringify(raw.inputJson) : '';
        const valid: boolean =
          raw.inputJson !== undefined &&
          typeof raw.inputJson.computerReason === 'string' &&
          typeof raw.inputJson.summary === 'string' &&
          hasExactTwoKeyJsonShape(serialized, rawReason, rawSummary) &&
          computerReasonHint(reason).length > 0 &&
          isValidComputerSummary(summary);
        perm.computerReason = reason;
        perm.inputPreview = valid ? summary : '';
        perm.approvalInvalid = !valid;
      } else {
        perm.inputPreview = strVal(raw.inputPreview);
      }
      perm.behavior = strVal(raw.behavior);
      perm.settled = perm.behavior.length > 0;
      perm.serverSettled = perm.settled;
      perm.isAskUserQuestion = perm.toolName === 'AskUserQuestion';
      if (raw.inputJson !== undefined && raw.inputJson.questions !== undefined && Array.isArray(raw.inputJson.questions)) {
        for (let q: number = 0; q < raw.inputJson.questions.length; q++) {
          const rq: AskQuestionJson = raw.inputJson.questions[q];
          const g: OptionGroup = new OptionGroup();
          g.question = strVal(rq.question);
          g.multi = rq.multiSelect === true || rq.multi === true;
          if (rq.options !== undefined && Array.isArray(rq.options)) {
            for (let o: number = 0; o < rq.options.length; o++) {
              const ro: AskOptionJson = rq.options[o];
              const oi: OptionItem = new OptionItem();
              oi.label = strVal(ro.label);
              oi.desc = strVal(ro.description).length > 0 ? strVal(ro.description) : strVal(ro.desc);
              if (oi.label.length > 0) {
                g.options.push(oi);
              }
            }
          }
          perm.questions.push(g);
        }
      }
      msg.permission = perm;
      result.push(msg);
      continue;
    }

    if (role === 'assistant') {
      const msg: ChatMessage = new ChatMessage();
      msg.id = id;
      msg.clientMessageId = strVal(raw._clientMessageId).length > 0 ? strVal(raw._clientMessageId) : strVal(raw.clientMessageId);
      msg.localKey = msg.clientMessageId.length > 0 ? msg.clientMessageId : id;
      msg.role = 'assistant';
      msg.ts = ts;
      msg.thinkingText = pendingThinking;
      msg.tools = pendingTools;
      pendingThinking = '';
      pendingTools = [];

      const text: string = strVal(raw.text);
      const rawText: string = historyErrorCode(raw).length > 0 && text.startsWith('[error]') ? '' : text;
      const parsed: ParsedAssistant = parseAssistantMarkdown(rawText);
      const hasStructuredExtract: boolean =
        parsed.cleanedMarkdown.length > 0 ||
        parsed.optionGroups.length > 0 ||
        parsed.nextSuggestion.length > 0;
      msg.text = hasStructuredExtract ? parsed.cleanedMarkdown : rawText;
      msg.optionGroups = parsed.optionGroups;
      msg.nextSuggestion = parsed.nextSuggestion;
      msg.parsedCache = parsed;
      msg.parsedCacheRev = msg.revision;
      msg.parsedCacheText = msg.text;
      msg.parsedCacheStreaming = false;

      const assistMediaArr: MediaRefJson[] | undefined = raw._media !== undefined ? raw._media : raw.media;
      msg.media = parseMediaRefs(assistMediaArr);

      if (raw._userError !== undefined || strVal(raw._errorCode).length > 0) {
        msg.errorCode = historyErrorCode(raw);
        msg.errorTitle = isServiceRestartCode(msg.errorCode) ? '服务刚刚完成更新' : '本次回复未能完成';
        msg.errorMessage = humanizeError(0, msg.errorCode,
          raw._userError !== undefined ? strVal(raw._userError.message) : strVal(raw._errorDetail));
      }
      result.push(msg);
      continue;
    }

    // system / plan / goal / agent-group / delegate-progress / runtime-event
    const sysMsg: ChatMessage = new ChatMessage();
    sysMsg.id = id;
    sysMsg.role = 'system';
    sysMsg.text = strVal(raw.text);
    sysMsg.ts = ts;
    if (sysMsg.text.length > 0) {
      result.push(sysMsg);
    }
  }

  if (pendingThinking.length > 0 || pendingTools.length > 0) {
    const tail: ChatMessage = new ChatMessage();
    tail.id = 'assist_tail_' + result.length.toString();
    tail.role = 'assistant';
    tail.thinkingText = pendingThinking;
    tail.tools = pendingTools;
    tail.ts = Date.now();
    result.push(tail);
  }

  return result;
}

export class ClarvyApiClient {
  private store: ClarvyStore;
  private authExpiredHandler: ((reason: string) => void) | null = null;
  private refreshPromise: Promise<boolean> | null = null;
  private signedUrlCache: Map<string, SignedUrlCacheEntry> = new Map<string, SignedUrlCacheEntry>();
  private inFlightSignMap: Map<string, Promise<ApiResult<string>>> = new Map<string, Promise<ApiResult<string>>>();
  private activeRequests: Map<number, http.HttpRequest> = new Map<number, http.HttpRequest>();
  private nextReqId: number = 1;

  constructor(store: ClarvyStore) {
    this.store = store;
  }

  abortAllRequests(): void {
    const reqs: http.HttpRequest[] = [];
    this.activeRequests.forEach((req: http.HttpRequest, _id: number) => {
      reqs.push(req);
    });
    this.activeRequests.clear();
    for (let i: number = 0; i < reqs.length; i++) {
      try {
        reqs[i].destroy();
      } catch (_err) {
        // Ignore destroy error
      }
    }
    this.inFlightSignMap.clear();
  }

  setAuthExpiredHandler(handler: (reason: string) => void): void {
    this.authExpiredHandler = handler;
  }

  getStore(): ClarvyStore {
    return this.store;
  }

  getBaseUrl(): string {
    return this.store.getBaseUrl();
  }

  normalizeOrigin(raw: string): string {
    let trimmed: string = raw.trim();
    if (trimmed.length === 0) {
      return DEFAULT_ORIGIN;
    }
    if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
      trimmed = 'https://' + trimmed;
    }
    while (trimmed.endsWith('/')) {
      trimmed = trimmed.substring(0, trimmed.length - 1);
    }
    return trimmed.length > 0 ? trimmed : DEFAULT_ORIGIN;
  }

  private async executeRaw(
    url: string,
    method: http.RequestMethod,
    headers: Record<string, string>,
    body: string | ArrayBuffer | null,
    timeoutMs: number
  ): Promise<RawHttpResult> {
    const out: RawHttpResult = new RawHttpResult();
    const req: http.HttpRequest = http.createHttp();
    const reqId: number = this.nextReqId++;
    this.activeRequests.set(reqId, req);
    try {
      const options: http.HttpRequestOptions = {
        method: method,
        header: headers,
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
        expectDataType: http.HttpDataType.STRING
      };
      if (body !== null) {
        options.extraData = body;
      }
      const resp: http.HttpResponse = await req.request(url, options);
      out.statusCode = resp.responseCode;
      out.body = typeof resp.result === 'string' ? resp.result : '';
      out.setCookies = extractSetCookies(resp.header, resp.cookies);
      out.retryAfterSec = extractRetryAfterSec(resp.header);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      out.statusCode = 0;
      out.networkError = e.message !== undefined && e.message.length > 0 ? e.message : '网络请求失败';
      hilog.warn(DOMAIN, TAG, 'HTTP %{public}s failed: %{public}s', url, out.networkError);
    } finally {
      this.activeRequests.delete(reqId);
      try {
        req.destroy();
      } catch (destroyErr) {
        // Ignore destroy errors
      }
    }
    return out;
  }

  async fetchBinary(url: string, timeoutMs: number = 30000): Promise<ApiResult<ArrayBuffer>> {
    const res: ApiResult<ArrayBuffer> = new ApiResult<ArrayBuffer>();
    const trimmed: string = url.trim();
    if (trimmed.length === 0) {
      res.errorMessage = '下载地址为空';
      return res;
    }
    const req: http.HttpRequest = http.createHttp();
    const reqId: number = this.nextReqId++;
    this.activeRequests.set(reqId, req);
    try {
      const headers: Record<string, string> = {
        'X-OpenClaude-Client-Mode': 'native',
        'Accept': '*/*'
      };
      const options: http.HttpRequestOptions = {
        method: http.RequestMethod.GET,
        header: headers,
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
        expectDataType: http.HttpDataType.ARRAY_BUFFER
      };
      const resp: http.HttpResponse = await req.request(trimmed, options);
      res.statusCode = resp.responseCode;
      if (
        resp.responseCode >= 200 &&
        resp.responseCode < 300 &&
        typeof resp.result !== 'string' &&
        resp.result instanceof ArrayBuffer
      ) {
        res.ok = true;
        res.data = resp.result as ArrayBuffer;
      } else {
        res.errorMessage = humanizeError(resp.responseCode, '', '', '下载文件失败');
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      res.statusCode = 0;
      res.errorMessage = humanizeError(0, 'NETWORK_ERROR', e.message !== undefined ? e.message : '下载文件失败');
    } finally {
      this.activeRequests.delete(reqId);
      try {
        req.destroy();
      } catch (_destroyErr) {
        // Ignore destroy errors
      }
    }
    return res;
  }

  private buildAuthHeaders(contentType: string, customToken: string): Record<string, string> {
    const headers: Record<string, string> = {
      'X-OpenClaude-Client-Mode': 'native',
      'Accept': 'application/json'
    };
    if (contentType.length > 0) {
      headers['Content-Type'] = contentType;
    }
    const token: string = customToken.length > 0 ? customToken : this.store.getAccessToken();
    if (token.length > 0) {
      headers['Authorization'] = 'Bearer ' + token;
    }
    return headers;
  }

  private async requestAuthenticated(
    path: string,
    method: http.RequestMethod,
    jsonBody: string | null,
    timeoutMs: number = 30000
  ): Promise<RawHttpResult> {
    const url: string = this.getBaseUrl() + path;
    const contentType: string = jsonBody !== null ? 'application/json' : '';
    const usedToken: string = this.store.getAccessToken();
    const firstHeaders: Record<string, string> = this.buildAuthHeaders(contentType, usedToken);
    const firstResp: RawHttpResult = await this.executeRaw(url, method, firstHeaders, jsonBody, timeoutMs);

    if (firstResp.statusCode === 401 && this.store.getRefreshToken().length > 0) {
      const refreshed: boolean = await this.refreshTokenSingleFlight(usedToken);
      if (refreshed) {
        const retryHeaders: Record<string, string> = this.buildAuthHeaders(contentType, '');
        return await this.executeRaw(url, method, retryHeaders, jsonBody, timeoutMs);
      }
    }
    return firstResp;
  }

  private failResult<T>(resp: RawHttpResult, defaultMsg: string): ApiResult<T> {
    const res: ApiResult<T> = new ApiResult<T>();
    res.ok = false;
    res.statusCode = resp.statusCode;
    if (resp.networkError.length > 0) {
      res.errorCode = 'NETWORK_ERROR';
      res.errorMessage = humanizeError(0, 'NETWORK_ERROR', resp.networkError);
    } else {
      const errInfo: ErrorDetailJson = parseErrorBody(resp.statusCode, resp.body, defaultMsg);
      const rawCode: string = errInfo.code !== undefined ? errInfo.code : 'HTTP_ERROR';
      const rawMsg: string = errInfo.message !== undefined ? errInfo.message : '';
      res.errorCode = rawCode;
      res.errorMessage = humanizeError(resp.statusCode, rawCode, rawMsg, defaultMsg);
    }
    return res;
  }

  async checkHealth(baseUrl: string): Promise<ApiResult<HealthResult>> {
    const res: ApiResult<HealthResult> = new ApiResult<HealthResult>();
    const origin: string = this.normalizeOrigin(baseUrl);
    const startMs: number = Date.now();
    const headers: Record<string, string> = {
      'X-OpenClaude-Client-Mode': 'native',
      'Accept': 'application/json'
    };
    let raw: RawHttpResult = await this.executeRaw(origin + '/healthz', http.RequestMethod.GET, headers, null, 8000);
    if (raw.statusCode === 404) {
      raw = await this.executeRaw(origin + '/api/healthz', http.RequestMethod.GET, headers, null, 8000);
    }
    const elapsed: number = Date.now() - startMs;
    const health: HealthResult = new HealthResult();
    health.latencyMs = elapsed >= 0 ? elapsed : 0;
    if (raw.statusCode >= 200 && raw.statusCode < 300) {
      health.ok = true;
      health.detail = '已连通';
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = health;
      return res;
    }
    health.ok = false;
    const healthErrCode: string = raw.networkError.length > 0 ? 'NETWORK_ERROR' : ('HTTP_' + raw.statusCode.toString());
    const friendlyHealthErr: string = humanizeError(raw.statusCode, healthErrCode, raw.networkError);
    health.detail = friendlyHealthErr;
    res.ok = false;
    res.statusCode = raw.statusCode;
    res.errorCode = healthErrCode;
    res.errorMessage = friendlyHealthErr;
    res.data = health;
    return res;
  }

  async fetchPublicConfig(baseUrl: string): Promise<ApiResult<PublicConfig>> {
    const origin: string = this.normalizeOrigin(baseUrl);
    const headers: Record<string, string> = {
      'X-OpenClaude-Client-Mode': 'native',
      'Accept': 'application/json'
    };
    const raw: RawHttpResult = await this.executeRaw(origin + '/api/public/config', http.RequestMethod.GET, headers, null, 10000);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<PublicConfig>(raw, '获取站点配置失败');
    }
    const res: ApiResult<PublicConfig> = new ApiResult<PublicConfig>();
    const cfg: PublicConfig = new PublicConfig();
    try {
      const json: PublicConfigJson = JSON.parse(raw.body) as PublicConfigJson;
      cfg.turnstileBypass = json.turnstile_bypass === true;
      cfg.allowRegistration = json.allow_registration === true;
      cfg.featureAssistantMode = json.feature_assistant_mode === true;
      cfg.featureSessionGoals = json.feature_session_goals === true;
    } catch (err) {
      // Return defaults
    }
    res.ok = true;
    res.statusCode = raw.statusCode;
    res.data = cfg;
    return res;
  }

  async loginWithPassword(baseUrl: string, email: string, password: string): Promise<ApiResult<UserProfile>> {
    const origin: string = this.normalizeOrigin(baseUrl);
    const payload: LoginPayload = {
      email: email.trim(),
      password: password,
      turnstile_token: 'bypass-native',
      remember: true
    };
    const headers: Record<string, string> = {
      'X-OpenClaude-Client-Mode': 'native',
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
    const raw: RawHttpResult = await this.executeRaw(
      origin + '/api/auth/login',
      http.RequestMethod.POST,
      headers,
      JSON.stringify(payload),
      15000
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<UserProfile>(raw, '登录失败，请检查账号和密码');
    }
    try {
      const json: LoginResponseJson = JSON.parse(raw.body) as LoginResponseJson;
      const tokens: AuthTokens = new AuthTokens();
      tokens.accessToken = strVal(json.access_token);
      tokens.refreshToken = strVal(json.refresh_token);
      tokens.accessExp = numVal(json.access_exp);
      tokens.refreshExp = numVal(json.refresh_exp);
      if (tokens.accessToken.length === 0) {
        return this.failResult<UserProfile>(raw, '登录信息未能生效，请稍后重试');
      }
      await this.store.setBaseUrl(origin);
      await this.store.saveTokens(tokens);
      const user: UserProfile = mapUserJson(json.user);
      await this.store.saveUser(user);

      const res: ApiResult<UserProfile> = new ApiResult<UserProfile>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = user;
      return res;
    } catch (err) {
      return this.failResult<UserProfile>(raw, '解析登录响应失败');
    }
  }

  async exchangeOAuthCode(
    baseUrl: string,
    code: string,
    codeVerifier: string,
    redirectUri: string
  ): Promise<ApiResult<UserProfile>> {
    const origin: string = this.normalizeOrigin(baseUrl);
    const payload: OAuthExchangePayload = {
      code: code.trim(),
      code_verifier: codeVerifier.trim(),
      redirect_uri: redirectUri.trim()
    };
    const headers: Record<string, string> = {
      'X-OpenClaude-Client-Mode': 'native',
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
    const raw: RawHttpResult = await this.executeRaw(
      origin + '/api/auth/oauth/exchange',
      http.RequestMethod.POST,
      headers,
      JSON.stringify(payload),
      15000
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<UserProfile>(raw, '网页授权验证失败，请重新登录');
    }
    try {
      const json: LoginResponseJson = JSON.parse(raw.body) as LoginResponseJson;
      const tokens: AuthTokens = new AuthTokens();
      tokens.accessToken = strVal(json.access_token);
      tokens.refreshToken = strVal(json.refresh_token);
      tokens.accessExp = numVal(json.access_exp);
      tokens.refreshExp = numVal(json.refresh_exp);
      if (tokens.accessToken.length === 0) {
        return this.failResult<UserProfile>(raw, '登录信息未能生效，请重试');
      }
      await this.store.setBaseUrl(origin);
      await this.store.saveTokens(tokens);
      const user: UserProfile = mapUserJson(json.user);
      await this.store.saveUser(user);

      const res: ApiResult<UserProfile> = new ApiResult<UserProfile>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = user;
      return res;
    } catch (err) {
      return this.failResult<UserProfile>(raw, '解析网页授权响应失败');
    }
  }

  async loginWithToken(baseUrl: string, token: string): Promise<ApiResult<UserProfile>> {
    const origin: string = this.normalizeOrigin(baseUrl);
    const cleanToken: string = token.trim();
    const headers: Record<string, string> = this.buildAuthHeaders('', cleanToken);
    const raw: RawHttpResult = await this.executeRaw(origin + '/api/me', http.RequestMethod.GET, headers, null, 15000);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<UserProfile>(raw, '访问令牌验证失败，请检查后重试');
    }
    try {
      const json: MeResponseJson = JSON.parse(raw.body) as MeResponseJson;
      const user: UserProfile = mapUserJson(json.user);
      await this.store.setBaseUrl(origin);
      await this.store.saveManualToken(cleanToken);
      await this.store.saveUser(user);

      const res: ApiResult<UserProfile> = new ApiResult<UserProfile>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = user;
      return res;
    } catch (err) {
      return this.failResult<UserProfile>(raw, '解析用户信息失败');
    }
  }

  async fetchMe(): Promise<ApiResult<UserProfile>> {
    const raw: RawHttpResult = await this.requestAuthenticated('/api/me', http.RequestMethod.GET, null, 15000);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<UserProfile>(raw, '获取当前用户失败');
    }
    try {
      const json: MeResponseJson = JSON.parse(raw.body) as MeResponseJson;
      const user: UserProfile = mapUserJson(json.user);
      await this.store.saveUser(user);
      const res: ApiResult<UserProfile> = new ApiResult<UserProfile>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = user;
      return res;
    } catch (err) {
      return this.failResult<UserProfile>(raw, '解析用户信息失败');
    }
  }

  async refreshTokenSingleFlight(failedAccessToken: string = ''): Promise<boolean> {
    const currentAccess: string = this.store.getAccessToken();
    if (
      failedAccessToken.length > 0 &&
      currentAccess.length > 0 &&
      currentAccess !== failedAccessToken
    ) {
      return true;
    }
    if (this.refreshPromise !== null) {
      return await this.refreshPromise;
    }
    const task: Promise<boolean> = this.doRefreshToken(failedAccessToken);
    this.refreshPromise = task;
    try {
      return await task;
    } finally {
      this.refreshPromise = null;
    }
  }

  private async doRefreshToken(failedAccessToken: string): Promise<boolean> {
    const currentAccessBefore: string = this.store.getAccessToken();
    if (
      failedAccessToken.length > 0 &&
      currentAccessBefore.length > 0 &&
      currentAccessBefore !== failedAccessToken
    ) {
      return true;
    }
    const currentRefresh: string = this.store.getRefreshToken();
    if (currentRefresh.length === 0) {
      return false;
    }
    const url: string = this.getBaseUrl() + '/api/auth/refresh';
    const headers: Record<string, string> = {
      'X-OpenClaude-Client-Mode': 'native',
      'X-OpenClaude-Refresh-Token': currentRefresh,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
    const payload: RefreshPayload = {
      refresh_token: currentRefresh,
      client_mode: 'native'
    };
    const raw: RawHttpResult = await this.executeRaw(
      url,
      http.RequestMethod.POST,
      headers,
      JSON.stringify(payload),
      15000
    );
    if (raw.statusCode >= 200 && raw.statusCode < 300) {
      try {
        const json: RefreshResponseJson = JSON.parse(raw.body) as RefreshResponseJson;
        const nextAccess: string = strVal(json.access_token);
        const nextRefresh: string = strVal(json.refresh_token);
        if (nextAccess.length > 0) {
          const tokens: AuthTokens = new AuthTokens();
          tokens.accessToken = nextAccess;
          tokens.refreshToken = nextRefresh.length > 0 ? nextRefresh : currentRefresh;
          tokens.accessExp = numVal(json.access_exp);
          tokens.refreshExp = numVal(json.refresh_exp);
          await this.store.saveTokens(tokens);
          return true;
        }
      } catch (err) {
        return false;
      }
    }
    if (raw.statusCode >= 400 && raw.statusCode < 500) {
      const errInfo: ErrorDetailJson = parseErrorBody(raw.statusCode, raw.body, '登录已过期');
      if (errInfo.code === 'REFRESH_RACE') {
        await delayMs(250);
        const latestAccess: string = this.store.getAccessToken();
        return latestAccess.length > 0 && (failedAccessToken.length === 0 || latestAccess !== failedAccessToken);
      }
      if (!isTerminalRefreshError(errInfo.code) || this.store.getRefreshToken() !== currentRefresh) {
        return false;
      }
      await this.store.clearAuth();
      if (this.authExpiredHandler !== null) {
        const rawCode: string = errInfo.code !== undefined ? errInfo.code : 'UNAUTHORIZED';
        const rawMsg: string = errInfo.message !== undefined ? errInfo.message : '';
        this.authExpiredHandler(humanizeError(raw.statusCode, rawCode, rawMsg, '登录状态已过期，请重新登录'));
      }
    }
    return false;
  }

  async logout(): Promise<ApiResult<boolean>> {
    this.abortAllRequests();
    const refreshToken: string = this.store.getRefreshToken();
    const headers: Record<string, string> = {
      'X-OpenClaude-Client-Mode': 'native',
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
    if (refreshToken.length > 0) {
      headers['X-OpenClaude-Refresh-Token'] = refreshToken;
    }
    const token: string = this.store.getAccessToken();
    if (token.length > 0) {
      headers['Authorization'] = 'Bearer ' + token;
    }
    const payload: LogoutPayload = { refresh_token: refreshToken };
    const raw: RawHttpResult = await this.executeRaw(
      this.getBaseUrl() + '/api/auth/logout',
      http.RequestMethod.POST,
      headers,
      JSON.stringify(payload),
      10000
    );
    await this.store.clearAuth();
    this.signedUrlCache.clear();
    const res: ApiResult<boolean> = new ApiResult<boolean>();
    res.ok = true;
    res.statusCode = raw.statusCode;
    res.data = true;
    return res;
  }

  async createWebSession(): Promise<ApiResult<WebSessionCookies>> {
    const url: string = this.getBaseUrl() + '/api/auth/native/web-session';
    const buildHeaders = (tok: string): Record<string, string> => {
      const h: Record<string, string> = this.buildAuthHeaders('application/json', tok);
      const rt: string = this.store.getRefreshToken();
      if (rt.length > 0) {
        h['X-OpenClaude-Refresh-Token'] = rt;
      }
      return h;
    };
    const usedToken: string = this.store.getAccessToken();
    let raw: RawHttpResult = await this.executeRaw(url, http.RequestMethod.POST, buildHeaders(usedToken), '{}', 15000);
    if (raw.statusCode === 401 && this.store.getRefreshToken().length > 0) {
      const refreshed: boolean = await this.refreshTokenSingleFlight(usedToken);
      if (refreshed) {
        raw = await this.executeRaw(url, http.RequestMethod.POST, buildHeaders(''), '{}', 15000);
      }
    }
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<WebSessionCookies>(raw, '工作台暂时无法打开，请稍后重试');
    }
    const wsCookies: WebSessionCookies = new WebSessionCookies();
    wsCookies.ok = true;
    wsCookies.setCookies = raw.setCookies.slice();
    try {
      const json: WebSessionResponseJson = JSON.parse(raw.body) as WebSessionResponseJson;
      if (json.ok === false) {
        wsCookies.ok = false;
      }
    } catch (err) {
      // Keep ok=true for 2xx
    }
    const res: ApiResult<WebSessionCookies> = new ApiResult<WebSessionCookies>();
    res.ok = wsCookies.ok;
    res.statusCode = raw.statusCode;
    res.data = wsCookies;
    return res;
  }

  async listSessionsPage(limit: number, beforeCursor: number): Promise<ApiResult<SessionPage>> {
    const safeLimit: number = limit > 0 ? limit : 50;
    let path: string = '/api/sessions/list?limit=' + safeLimit.toString();
    if (beforeCursor > 0) {
      path = path + '&before=' + beforeCursor.toString();
    }
    const raw: RawHttpResult = await this.requestAuthenticated(
      path,
      http.RequestMethod.GET,
      null
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<SessionPage>(raw, '获取会话列表失败');
    }
    try {
      const json: SessionListResponseJson = JSON.parse(raw.body) as SessionListResponseJson;
      const list: SessionMeta[] = [];
      if (json.sessions !== undefined && Array.isArray(json.sessions)) {
        for (let i: number = 0; i < json.sessions.length; i++) {
          list.push(mapSessionJson(json.sessions[i]));
        }
      }
      if (beforeCursor <= 0) {
        await this.store.saveCachedSessions(list);
      }
      const nextCursor: number = numVal(json.nextCursor);
      const cursorAdvanced: boolean = nextCursor > 0 && nextCursor !== beforeCursor && list.length > 0;
      const page: SessionPage = new SessionPage();
      page.sessions = list;
      page.nextCursor = cursorAdvanced ? nextCursor : 0;
      page.hasMore = (json.hasMore === true || nextCursor > 0) && cursorAdvanced;
      const res: ApiResult<SessionPage> = new ApiResult<SessionPage>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = page;
      return res;
    } catch (err) {
      return this.failResult<SessionPage>(raw, '解析会话列表失败');
    }
  }

  async listSessions(limit: number): Promise<ApiResult<SessionMeta[]>> {
    const pageRes: ApiResult<SessionPage> = await this.listSessionsPage(limit, 0);
    const res: ApiResult<SessionMeta[]> = new ApiResult<SessionMeta[]>();
    res.ok = pageRes.ok;
    res.statusCode = pageRes.statusCode;
    res.errorCode = pageRes.errorCode;
    res.errorMessage = pageRes.errorMessage;
    res.data = pageRes.data !== null ? pageRes.data.sessions : null;
    return res;
  }

  async searchSessions(query: string): Promise<ApiResult<SessionMeta[]>> {
    const q: string = encodeURIComponent(query.trim());
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/sessions/search?q=' + q + '&limit=30',
      http.RequestMethod.GET,
      null
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<SessionMeta[]>(raw, '搜索会话失败');
    }
    try {
      const json: SessionListResponseJson = JSON.parse(raw.body) as SessionListResponseJson;
      const arr: SessionMetaJson[] | undefined = json.sessions !== undefined
        ? json.sessions
        : (json.results !== undefined ? json.results : json.hits);
      const list: SessionMeta[] = [];
      if (arr !== undefined && Array.isArray(arr)) {
        for (let i: number = 0; i < arr.length; i++) {
          list.push(mapSessionJson(arr[i]));
        }
      }
      const res: ApiResult<SessionMeta[]> = new ApiResult<SessionMeta[]>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = list;
      return res;
    } catch (err) {
      return this.failResult<SessionMeta[]>(raw, '解析搜索结果失败');
    }
  }

  async fetchSessionMessages(sessionId: string): Promise<ApiResult<ChatMessage[]>> {
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/sessions/' + encodeURIComponent(sessionId),
      http.RequestMethod.GET,
      null
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<ChatMessage[]>(raw, '获取会话消息失败');
    }
    try {
      const json: SessionDetailResponseJson = JSON.parse(raw.body) as SessionDetailResponseJson;
      const list: ChatMessage[] = (json.messages !== undefined && Array.isArray(json.messages))
        ? parseHistoryMessages(json.messages)
        : [];
      let promptItems: PermissionPromptJson[] = [];
      if (json.permissionPrompts !== undefined && json.permissionPrompts !== null) {
        if (Array.isArray(json.permissionPrompts)) {
          promptItems = json.permissionPrompts;
        } else {
          const snap: PermissionPromptSnapshotPayloadJson =
            json.permissionPrompts as PermissionPromptSnapshotPayloadJson;
          if (snap.items !== undefined && Array.isArray(snap.items)) {
            promptItems = snap.items;
          }
        }
      }
      if (promptItems.length > 0) {
        const existingPermMap: Map<string, PermissionRequestItem> = new Map<string, PermissionRequestItem>();
        for (let i: number = 0; i < list.length; i++) {
          const ep: PermissionRequestItem | null = list[i].permission;
          if (ep !== null && ep.requestId.length > 0) {
            existingPermMap.set(ep.requestId, ep);
          }
        }
        const nowMs: number = Date.now();
        for (let i: number = 0; i < promptItems.length; i++) {
          const pp: PermissionPromptJson = promptItems[i];
          const reqId: string = strVal(pp.requestId);
          if (reqId.length === 0) {
            continue;
          }
          const statusLower: string = strVal(pp.status).trim().toLowerCase();
          const expiresMs: number = parseTimestampMs(pp.expiresAt);
          const isExpired: boolean = expiresMs > 0 && expiresMs <= nowMs;
          const isPending: boolean = statusLower.length > 0
            ? (statusLower === 'pending' && !isExpired && pp.settled !== true)
            : (pp.settled !== true && !isExpired);

          const existingPerm: PermissionRequestItem | undefined = existingPermMap.get(reqId);
          if (existingPerm !== undefined) {
            if (!isPending) {
              existingPerm.settled = true;
              existingPerm.serverSettled = true;
              const beh: string = strVal(pp.behavior);
              if (beh.length > 0) {
                existingPerm.behavior = beh;
              }
              const rsn: string = strVal(pp.reason);
              if (rsn.length > 0) {
                existingPerm.settledReason = rsn;
              }
            } else if (existingPerm.settled && !existingPerm.serverSettled) {
              existingPerm.settled = false;
              existingPerm.behavior = '';
              existingPerm.settledReason = '';
            }
            continue;
          }

          if (!isPending) {
            continue;
          }

          const inputObj: PermissionInputJson | null = (pp.inputJson !== undefined && pp.inputJson !== null)
            ? pp.inputJson
            : ((pp.toolInput !== undefined && pp.toolInput !== null) ? pp.toolInput : null);

          let previewText: string = strVal(pp.inputPreview).trim();
          if (previewText.length === 0) {
            previewText = strVal(pp.description).trim();
          }
          if (previewText.length === 0 && inputObj !== null) {
            const candidates: string[] = [
              strVal(inputObj.description),
              strVal(inputObj.summary),
              strVal(inputObj.command),
              strVal(inputObj.file_path),
              strVal(inputObj.path),
              strVal(inputObj.url),
              strVal(inputObj.query),
              strVal(inputObj.prompt),
              strVal(inputObj.message),
              strVal(inputObj.title)
            ];
            for (let c: number = 0; c < candidates.length; c++) {
              const cand: string = candidates[c].trim();
              if (cand.length > 0) {
                previewText = cand;
                break;
              }
            }
          }

          const perm: PermissionRequestItem = new PermissionRequestItem();
          perm.requestId = reqId;
          perm.peerId = sessionId;
          perm.toolName = strVal(pp.toolName);
          perm.expiresAt = expiresMs;
          if (isComputerTool(perm.toolName)) {
            const rawReason: string = (inputObj !== null && typeof inputObj.computerReason === 'string')
              ? inputObj.computerReason
              : '';
            const rawSummary: string = (inputObj !== null && typeof inputObj.summary === 'string')
              ? inputObj.summary
              : '';
            const reason: string = rawReason.trim();
            const summary: string = rawSummary.trim();
            const serialized: string = inputObj !== null ? JSON.stringify(inputObj) : '';
            const valid: boolean =
              inputObj !== null &&
              typeof inputObj.computerReason === 'string' &&
              typeof inputObj.summary === 'string' &&
              hasExactTwoKeyJsonShape(serialized, rawReason, rawSummary) &&
              computerReasonHint(reason).length > 0 &&
              isValidComputerSummary(summary);
            perm.computerReason = reason;
            perm.inputPreview = valid ? summary : '';
            perm.approvalInvalid = !valid;
          } else {
            perm.inputPreview = previewText;
          }
          perm.settled = false;
          perm.behavior = strVal(pp.behavior);
          perm.settledReason = strVal(pp.reason);
          perm.isAskUserQuestion = perm.toolName === 'AskUserQuestion';

          const rawQuestions: AskQuestionJson[] | undefined =
            (inputObj !== null && inputObj.questions !== undefined && Array.isArray(inputObj.questions))
              ? inputObj.questions
              : ((pp.questions !== undefined && Array.isArray(pp.questions)) ? pp.questions : undefined);
          if (rawQuestions !== undefined) {
            for (let q: number = 0; q < rawQuestions.length; q++) {
              const rq: AskQuestionJson = rawQuestions[q];
              const g: OptionGroup = new OptionGroup();
              g.question = strVal(rq.question);
              g.multi = rq.multiSelect === true || rq.multi === true;
              if (rq.options !== undefined && Array.isArray(rq.options)) {
                for (let o: number = 0; o < rq.options.length; o++) {
                  const ro: AskOptionJson = rq.options[o];
                  const oi: OptionItem = new OptionItem();
                  oi.label = strVal(ro.label);
                  oi.desc = strVal(ro.description).length > 0 ? strVal(ro.description) : strVal(ro.desc);
                  if (oi.label.length > 0) {
                    g.options.push(oi);
                  }
                }
              }
              perm.questions.push(g);
            }
          }

          const permMsg: ChatMessage = new ChatMessage();
          permMsg.id = 'perm_' + reqId;
          permMsg.clientMessageId = strVal(pp.clientMessageId);
          permMsg.localKey = permMsg.id;
          permMsg.revision = 1;
          permMsg.role = 'permission';
          permMsg.text = perm.inputPreview;
          const ppTs: number = parseTimestampMs(pp.createdAt !== undefined && pp.createdAt !== null ? pp.createdAt : pp.ts);
          permMsg.ts = ppTs > 0 ? ppTs : nowMs;
          permMsg.permission = perm;
          list.push(permMsg);
          existingPermMap.set(reqId, perm);
        }
      }
      await this.store.saveCachedMessages(sessionId, list);
      const res: ApiResult<ChatMessage[]> = new ApiResult<ChatMessage[]>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = list;
      return res;
    } catch (err) {
      return this.failResult<ChatMessage[]>(raw, '解析会话消息失败');
    }
  }

  async fetchLiveUnitsDetail(sessionId: string): Promise<ApiResult<LiveUnitsResult>> {
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/live-frames?view=units&n=20',
      http.RequestMethod.GET,
      null
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<LiveUnitsResult>(raw, '获取实时单元失败');
    }
    try {
      const json: LiveUnitsResponseJson = JSON.parse(raw.body) as LiveUnitsResponseJson;
      const detail: LiveUnitsResult = new LiveUnitsResult();
      detail.openDispatch = json.openDispatch === true;
      let resumeSeq: number = 0;
      if (json.resume !== undefined && json.resume.frameSeq !== undefined) {
        resumeSeq = numVal(json.resume.frameSeq);
      } else if (json.frameSeq !== undefined) {
        resumeSeq = numVal(json.frameSeq);
      }
      let maxUnitSeq: number = 0;
      if (json.units !== undefined && Array.isArray(json.units) && json.units.length > 0) {
        const msg: ChatMessage = new ChatMessage();
        msg.id = 'live_' + sessionId;
        msg.localKey = msg.id;
        msg.role = 'assistant';
        msg.streaming = detail.openDispatch;
        msg.ts = Date.now();
        for (let i: number = 0; i < json.units.length; i++) {
          const u: LiveUnitJson = json.units[i];
          const unitSeq: number = numVal(u.seqLast);
          if (unitSeq > maxUnitSeq) {
            maxUnitSeq = unitSeq;
          }
          const kind: string = strVal(u.kind);
          if (kind === 'thinking') {
            const t: string = strVal(u.text);
            msg.thinkingText = msg.thinkingText.length > 0 ? (msg.thinkingText + '\n' + t) : t;
          } else if (kind === 'tool') {
            const tool: ToolItem = new ToolItem();
            tool.blockId = strVal(u.id).length > 0 ? strVal(u.id) : ('lu_' + i.toString());
            tool.toolName = strVal(u.toolName);
            tool.summary = strVal(u.summary).length > 0 ? strVal(u.summary) : tool.toolName;
            tool.inputPreview = strVal(u.inputPreview);
            tool.output = strVal(u.output);
            tool.preview = strVal(u.preview);
            tool.isError = u.isError === true;
            tool.running = u.open === true;
            msg.tools.push(tool);
          } else if (kind === 'text') {
            const t: string = strVal(u.text);
            msg.text = msg.text.length > 0 ? (msg.text + '\n' + t) : t;
          }
        }
        const parsed: ParsedAssistant = parseAssistantMarkdown(msg.text);
        if (parsed.cleanedMarkdown.length > 0 || parsed.optionGroups.length > 0 || parsed.nextSuggestion.length > 0) {
          msg.text = parsed.cleanedMarkdown;
        }
        msg.optionGroups = parsed.optionGroups;
        msg.nextSuggestion = parsed.nextSuggestion;
        msg.parsedCache = parsed;
        msg.parsedCacheRev = msg.revision;
        msg.parsedCacheText = msg.text;
        msg.parsedCacheStreaming = msg.streaming;
        detail.messages.push(msg);
      }
      detail.resumeFrameSeq = resumeSeq > 0 ? resumeSeq : maxUnitSeq;
      const res: ApiResult<LiveUnitsResult> = new ApiResult<LiveUnitsResult>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = detail;
      return res;
    } catch (err) {
      return this.failResult<LiveUnitsResult>(raw, '解析实时单元失败');
    }
  }

  async fetchLiveUnits(sessionId: string): Promise<ApiResult<ChatMessage[]>> {
    const detailRes: ApiResult<LiveUnitsResult> = await this.fetchLiveUnitsDetail(sessionId);
    const res: ApiResult<ChatMessage[]> = new ApiResult<ChatMessage[]>();
    res.ok = detailRes.ok;
    res.statusCode = detailRes.statusCode;
    res.errorCode = detailRes.errorCode;
    res.errorMessage = detailRes.errorMessage;
    res.data = detailRes.data !== null ? detailRes.data.messages : null;
    return res;
  }

  private normalizeSignPath(rawPath: string): string {
    const trimmed: string = rawPath.trim();
    if (trimmed.length === 0) {
      return '';
    }
    const base: string = this.getBaseUrl();
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      if (trimmed.startsWith(base + '/')) {
        return trimmed.substring(base.length);
      }
      return '';
    }
    return trimmed;
  }

  peekCachedSignedUrl(path: string): string {
    const trimmed: string = path.trim();
    if (trimmed.length === 0) {
      return '';
    }
    const base: string = this.getBaseUrl();
    if (trimmed.startsWith('/api/media-signed')) {
      return base + trimmed;
    }
    if (trimmed.startsWith(base + '/api/media-signed')) {
      return trimmed;
    }
    if ((trimmed.startsWith('http://') || trimmed.startsWith('https://')) && !trimmed.startsWith(base + '/')) {
      return trimmed;
    }
    const signPath: string = this.normalizeSignPath(trimmed);
    if (signPath.length === 0) {
      return '';
    }
    const cacheKey: string = base + '|' + signPath;
    const cached: SignedUrlCacheEntry | undefined = this.signedUrlCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > Date.now() + 15000 && cached.url.length > 0) {
      return cached.url;
    }
    return '';
  }

  invalidateSignedUrl(path: string): void {
    const trimmed: string = path.trim();
    if (trimmed.length === 0) {
      return;
    }
    const base: string = this.getBaseUrl();
    const signPath: string = this.normalizeSignPath(trimmed);
    if (signPath.length > 0) {
      const cacheKey: string = base + '|' + signPath;
      this.signedUrlCache.delete(cacheKey);
      this.inFlightSignMap.delete(cacheKey);
    }
  }

  async signMediaUrl(path: string): Promise<ApiResult<string>> {
    const trimmed: string = path.trim();
    if (trimmed.length === 0) {
      const emptyRes: ApiResult<string> = new ApiResult<string>();
      emptyRes.ok = false;
      emptyRes.errorCode = 'INVALID_PATH';
      emptyRes.errorMessage = '媒体路径为空';
      return emptyRes;
    }

    const base: string = this.getBaseUrl();
    if (trimmed.startsWith('/api/media-signed')) {
      const directRes: ApiResult<string> = new ApiResult<string>();
      directRes.ok = true;
      directRes.statusCode = 200;
      directRes.data = base + trimmed;
      return directRes;
    }
    if (trimmed.startsWith(base + '/api/media-signed')) {
      const directRes: ApiResult<string> = new ApiResult<string>();
      directRes.ok = true;
      directRes.statusCode = 200;
      directRes.data = trimmed;
      return directRes;
    }

    let signPath: string = trimmed;
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      if (trimmed.startsWith(base + '/')) {
        signPath = trimmed.substring(base.length);
      } else {
        const extRes: ApiResult<string> = new ApiResult<string>();
        extRes.ok = true;
        extRes.statusCode = 200;
        extRes.data = trimmed;
        return extRes;
      }
    }

    const now: number = Date.now();
    const cacheKey: string = base + '|' + signPath;
    const cached: SignedUrlCacheEntry | undefined = this.signedUrlCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > now + 15000 && cached.url.length > 0) {
      const hitRes: ApiResult<string> = new ApiResult<string>();
      hitRes.ok = true;
      hitRes.statusCode = 200;
      hitRes.data = cached.url;
      return hitRes;
    }

    const existingInFlight: Promise<ApiResult<string>> | undefined = this.inFlightSignMap.get(cacheKey);
    if (existingInFlight !== undefined) {
      return await existingInFlight;
    }

    const reqPromise: Promise<ApiResult<string>> = this.doSignMediaUrl(base, signPath, cacheKey);
    this.inFlightSignMap.set(cacheKey, reqPromise);
    try {
      return await reqPromise;
    } finally {
      if (this.inFlightSignMap.get(cacheKey) === reqPromise) {
        this.inFlightSignMap.delete(cacheKey);
      }
    }
  }

  private async doSignMediaUrl(base: string, signPath: string, cacheKey: string): Promise<ApiResult<string>> {
    const payload: MediaSignPayload = { paths: [signPath] };
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/media-sign',
      http.RequestMethod.POST,
      JSON.stringify(payload),
      15000
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<string>(raw, '获取媒体签名地址失败');
    }

    try {
      const json: MediaSignResponseJson = JSON.parse(raw.body) as MediaSignResponseJson;
      let signedRel: string = '';
      if (json.urls !== undefined) {
        const mapped: string | undefined = json.urls[signPath];
        if (mapped !== undefined && mapped.trim().length > 0) {
          signedRel = mapped.trim();
        }
      }
      if (signedRel.length === 0) {
        return this.failResult<string>(raw, '媒体签名结果为空');
      }
      let fullUrl: string = signedRel;
      if (!signedRel.startsWith('http://') && !signedRel.startsWith('https://')) {
        fullUrl = base + (signedRel.startsWith('/') ? signedRel : ('/' + signedRel));
      }

      if (this.signedUrlCache.size > 200) {
        this.signedUrlCache.clear();
      }
      const now: number = Date.now();
      const entry: SignedUrlCacheEntry = new SignedUrlCacheEntry();
      entry.url = fullUrl;
      const respExpMs: number = numVal(json.expMs);
      const maxLocalTtl: number = now + 7200000;
      entry.expiresAt = (respExpMs > now) ? (respExpMs < maxLocalTtl ? respExpMs : maxLocalTtl) : (now + 180000);
      this.signedUrlCache.set(cacheKey, entry);

      const res: ApiResult<string> = new ApiResult<string>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = fullUrl;
      return res;
    } catch (err) {
      return this.failResult<string>(raw, '解析媒体签名响应失败');
    }
  }

  async createSession(
    sessionId: string,
    title: string,
    modelId: string,
    projectId: string,
    agentId: string = 'main'
  ): Promise<ApiResult<boolean>> {
    const now: number = Date.now();
    const resolvedAgentId: string = agentId.trim().length > 0 ? agentId.trim() : 'main';
    const payload: CreateSessionPayload = {
      agentId: resolvedAgentId,
      title: title,
      createdAt: now,
      lastAt: now
    };
    if (modelId.length > 0) {
      payload.modelId = modelId;
    }
    if (projectId.length > 0) {
      payload.projectId = projectId;
    }
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/sessions/' + encodeURIComponent(sessionId),
      http.RequestMethod.PUT,
      JSON.stringify(payload)
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<boolean>(raw, '创建会话失败');
    }
    const res: ApiResult<boolean> = new ApiResult<boolean>();
    res.ok = true;
    res.statusCode = raw.statusCode;
    res.data = true;
    return res;
  }

  async patchSession(
    sessionId: string,
    title: string | null,
    modelId: string | null,
    pinned: boolean | null,
    archived: boolean | null
  ): Promise<ApiResult<boolean>> {
    const payload: PatchSessionPayload = {};
    if (title !== null) {
      payload.title = title;
    }
    if (modelId !== null) {
      payload.modelId = modelId;
    }
    if (pinned !== null) {
      payload.pinned = pinned;
    }
    if (archived !== null) {
      payload.archived = archived;
    }
    const patchMethodObj: Object = 'PATCH';
    const patchMethod: http.RequestMethod = patchMethodObj as http.RequestMethod;
    let raw: RawHttpResult = await this.requestAuthenticated(
      '/api/sessions/' + encodeURIComponent(sessionId),
      patchMethod,
      JSON.stringify(payload)
    );
    if ((raw.statusCode < 200 || raw.statusCode >= 300) && archived !== null && pinned === null && title === null && modelId === null) {
      const batchPayload: BatchSessionPayload = {
        ids: [sessionId],
        action: archived ? 'archive' : 'unarchive'
      };
      raw = await this.requestAuthenticated(
        '/api/sessions/batch',
        http.RequestMethod.POST,
        JSON.stringify(batchPayload)
      );
    }
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<boolean>(raw, '更新会话失败');
    }
    const res: ApiResult<boolean> = new ApiResult<boolean>();
    res.ok = true;
    res.statusCode = raw.statusCode;
    res.data = true;
    return res;
  }

  async deleteSession(sessionId: string): Promise<ApiResult<boolean>> {
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/sessions/' + encodeURIComponent(sessionId),
      http.RequestMethod.DELETE,
      null
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<boolean>(raw, '删除会话失败');
    }
    const res: ApiResult<boolean> = new ApiResult<boolean>();
    res.ok = true;
    res.statusCode = raw.statusCode;
    res.data = true;
    return res;
  }

  async markSessionRead(sessionId: string): Promise<ApiResult<boolean>> {
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/read',
      http.RequestMethod.POST,
      '{}'
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<boolean>(raw, '标记已读失败');
    }
    const res: ApiResult<boolean> = new ApiResult<boolean>();
    res.ok = true;
    res.statusCode = raw.statusCode;
    res.data = true;
    return res;
  }

  async listProjects(): Promise<ApiResult<ChatProject[]>> {
    const raw: RawHttpResult = await this.requestAuthenticated('/api/chat-projects', http.RequestMethod.GET, null);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<ChatProject[]>(raw, '获取项目列表失败');
    }
    try {
      const json: ProjectsResponseJson = JSON.parse(raw.body) as ProjectsResponseJson;
      const list: ChatProject[] = [];
      if (json.projects !== undefined && Array.isArray(json.projects)) {
        for (let i: number = 0; i < json.projects.length; i++) {
          list.push(mapProjectJson(json.projects[i]));
        }
      }
      const res: ApiResult<ChatProject[]> = new ApiResult<ChatProject[]>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = list;
      return res;
    } catch (err) {
      return this.failResult<ChatProject[]>(raw, '解析项目列表失败');
    }
  }

  async createProject(name: string, instructions: string): Promise<ApiResult<ChatProject>> {
    const payload: CreateProjectPayload = { name: name.trim(), instructions: instructions };
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/chat-projects',
      http.RequestMethod.POST,
      JSON.stringify(payload)
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<ChatProject>(raw, '创建项目失败');
    }
    try {
      const json: ProjectsResponseJson = JSON.parse(raw.body) as ProjectsResponseJson;
      const proj: ChatProject = json.project !== undefined ? mapProjectJson(json.project) : new ChatProject();
      const res: ApiResult<ChatProject> = new ApiResult<ChatProject>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = proj;
      return res;
    } catch (err) {
      return this.failResult<ChatProject>(raw, '解析项目信息失败');
    }
  }

  async listModels(): Promise<ApiResult<ModelInfo[]>> {
    const raw: RawHttpResult = await this.requestAuthenticated('/api/public/models', http.RequestMethod.GET, null);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<ModelInfo[]>(raw, '获取模型列表失败');
    }
    try {
      const json: ModelsResponseJson = JSON.parse(raw.body) as ModelsResponseJson;
      const list: ModelInfo[] = [];
      if (json.models !== undefined && Array.isArray(json.models)) {
        for (let i: number = 0; i < json.models.length; i++) {
          list.push(mapModelJson(json.models[i], false));
        }
      }
      if (json.locked_models !== undefined && Array.isArray(json.locked_models)) {
        for (let i: number = 0; i < json.locked_models.length; i++) {
          list.push(mapModelJson(json.locked_models[i], true));
        }
      }
      const res: ApiResult<ModelInfo[]> = new ApiResult<ModelInfo[]>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = list;
      return res;
    } catch (err) {
      return this.failResult<ModelInfo[]>(raw, '解析模型列表失败');
    }
  }

  async listAgents(): Promise<ApiResult<AgentInfo[]>> {
    const raw: RawHttpResult = await this.requestAuthenticated('/api/agents', http.RequestMethod.GET, null);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<AgentInfo[]>(raw, '获取专家列表失败');
    }
    try {
      const json: AgentsResponseJson = JSON.parse(raw.body) as AgentsResponseJson;
      const list: AgentInfo[] = [];
      if (json.agents !== undefined && Array.isArray(json.agents)) {
        for (let i: number = 0; i < json.agents.length; i++) {
          const item: AgentJson = json.agents[i];
          const a: AgentInfo = new AgentInfo();
          a.id = strVal(item.id);
          a.name = strVal(item.name);
          a.model = strVal(item.model);
          a.description = strVal(item.description);
          list.push(a);
        }
      }
      const res: ApiResult<AgentInfo[]> = new ApiResult<AgentInfo[]>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = list;
      return res;
    } catch (err) {
      return this.failResult<AgentInfo[]>(raw, '解析专家列表失败');
    }
  }

  async listBoardProjects(): Promise<ApiResult<BoardProject[]>> {
    const raw: RawHttpResult = await this.requestAuthenticated('/api/board/projects', http.RequestMethod.GET, null);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<BoardProject[]>(raw, '获取任务项目失败');
    }
    try {
      const json: BoardProjectsResponseJson = JSON.parse(raw.body) as BoardProjectsResponseJson;
      const list: BoardProject[] = [];
      if (json.items !== undefined && Array.isArray(json.items)) {
        for (let i: number = 0; i < json.items.length; i++) {
          const item: BoardProjectJson = json.items[i];
          const bp: BoardProject = new BoardProject();
          bp.id = strVal(item.id);
          bp.key = strVal(item.key);
          bp.name = strVal(item.name);
          bp.description = strVal(item.description);
          list.push(bp);
        }
      }
      const res: ApiResult<BoardProject[]> = new ApiResult<BoardProject[]>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = list;
      return res;
    } catch (err) {
      return this.failResult<BoardProject[]>(raw, '解析任务项目失败');
    }
  }

  async listBoardTickets(projectId: string, status: string): Promise<ApiResult<BoardTicket[]>> {
    const parts: string[] = [];
    if (projectId.length > 0) {
      parts.push('projectId=' + encodeURIComponent(projectId));
    }
    if (status.length > 0) {
      parts.push('status=' + encodeURIComponent(status));
    }
    const qs: string = parts.length > 0 ? ('?' + parts.join('&')) : '';
    const raw: RawHttpResult = await this.requestAuthenticated('/api/board/tickets' + qs, http.RequestMethod.GET, null);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<BoardTicket[]>(raw, '获取任务列表失败');
    }
    try {
      const json: BoardTicketsResponseJson = JSON.parse(raw.body) as BoardTicketsResponseJson;
      const list: BoardTicket[] = [];
      if (json.items !== undefined && Array.isArray(json.items)) {
        for (let i: number = 0; i < json.items.length; i++) {
          list.push(mapTicketJson(json.items[i]));
        }
      }
      const res: ApiResult<BoardTicket[]> = new ApiResult<BoardTicket[]>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = list;
      return res;
    } catch (err) {
      return this.failResult<BoardTicket[]>(raw, '解析任务列表失败');
    }
  }

  async createBoardTicket(
    projectId: string,
    type: string,
    title: string,
    body: string,
    priority: string
  ): Promise<ApiResult<BoardTicket>> {
    const payload: CreateTicketPayload = {
      projectId: projectId,
      type: type.length > 0 ? type : 'task',
      title: title.trim(),
      body: body,
      priority: priority.length > 0 ? priority : 'medium'
    };
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/board/tickets',
      http.RequestMethod.POST,
      JSON.stringify(payload)
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<BoardTicket>(raw, '创建任务失败');
    }
    try {
      const json: BoardTicketsResponseJson = JSON.parse(raw.body) as BoardTicketsResponseJson;
      const ticket: BoardTicket = json.ticket !== undefined ? mapTicketJson(json.ticket) : new BoardTicket();
      const res: ApiResult<BoardTicket> = new ApiResult<BoardTicket>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = ticket;
      return res;
    } catch (err) {
      return this.failResult<BoardTicket>(raw, '解析任务响应失败');
    }
  }

  async approveBoardTicket(ticketId: string, expectedVersion: number): Promise<ApiResult<BoardTicket>> {
    const payload: ApproveTicketPayload = { expectedVersion: expectedVersion };
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/board/tickets/' + encodeURIComponent(ticketId) + '/approve',
      http.RequestMethod.POST,
      JSON.stringify(payload)
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<BoardTicket>(raw, '审批任务失败');
    }
    try {
      const json: BoardTicketsResponseJson = JSON.parse(raw.body) as BoardTicketsResponseJson;
      const ticket: BoardTicket = json.ticket !== undefined ? mapTicketJson(json.ticket) : new BoardTicket();
      const res: ApiResult<BoardTicket> = new ApiResult<BoardTicket>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = ticket;
      return res;
    } catch (err) {
      return this.failResult<BoardTicket>(raw, '解析审批响应失败');
    }
  }

  async listPendingDecisions(): Promise<ApiResult<PendingDecision[]>> {
    const raw: RawHttpResult = await this.requestAuthenticated('/api/me/pending-decisions', http.RequestMethod.GET, null);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<PendingDecision[]>(raw, '获取待审批列表失败');
    }
    try {
      const json: PendingDecisionsResponseJson = JSON.parse(raw.body) as PendingDecisionsResponseJson;
      const list: PendingDecision[] = [];
      if (json.items !== undefined && Array.isArray(json.items)) {
        for (let i: number = 0; i < json.items.length; i++) {
          const item: PendingDecisionJson = json.items[i];
          const d: PendingDecision = new PendingDecision();
          d.id = strVal(item.id);
          d.source = strVal(item.source);
          d.sourceId = strVal(item.sourceId).length > 0 ? strVal(item.sourceId) : strVal(item.source_id);
          d.title = strVal(item.title);
          d.summary = strVal(item.summary);
          d.detail = strVal(item.detail).length > 0 ? strVal(item.detail) : strVal(item.description);
          d.status = strVal(item.status);
          d.riskLevel = strVal(item.riskLevel).length > 0 ? strVal(item.riskLevel) : strVal(item.risk_level);
          d.targetId = strVal(item.targetId).length > 0 ? strVal(item.targetId) : strVal(item.target_id);
          d.createdAt = parseTimestampMs(item.createdAt !== undefined && item.createdAt !== null ? item.createdAt : item.created_at);
          d.expiresAt = parseTimestampMs(item.expiresAt !== undefined && item.expiresAt !== null ? item.expiresAt : item.expires_at);
          list.push(d);
        }
      }
      const res: ApiResult<PendingDecision[]> = new ApiResult<PendingDecision[]>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = list;
      return res;
    } catch (err) {
      return this.failResult<PendingDecision[]>(raw, '解析待审批列表失败');
    }
  }

  async resolvePendingDecision(decisionId: string, approve: boolean, reason: string): Promise<ApiResult<boolean>> {
    const payload: ResolveDecisionPayload = {
      decision: approve ? 'approve' : 'deny',
      reason: reason,
      idempotencyKey: 'dec_' + decisionId + '_' + Date.now().toString(36)
    };
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/me/pending-decisions/' + encodeURIComponent(decisionId) + '/resolve',
      http.RequestMethod.POST,
      JSON.stringify(payload)
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<boolean>(raw, '提交审批决策失败');
    }
    const res: ApiResult<boolean> = new ApiResult<boolean>();
    res.ok = true;
    res.statusCode = raw.statusCode;
    res.data = true;
    return res;
  }

  async listCronJobs(): Promise<ApiResult<CronJob[]>> {
    const raw: RawHttpResult = await this.requestAuthenticated('/api/cron', http.RequestMethod.GET, null);
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<CronJob[]>(raw, '获取定时提醒失败');
    }
    try {
      const json: CronJobsResponseJson = JSON.parse(raw.body) as CronJobsResponseJson;
      const list: CronJob[] = [];
      if (json.jobs !== undefined && Array.isArray(json.jobs)) {
        for (let i: number = 0; i < json.jobs.length; i++) {
          list.push(mapCronJson(json.jobs[i]));
        }
      }
      const res: ApiResult<CronJob[]> = new ApiResult<CronJob[]>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = list;
      return res;
    } catch (err) {
      return this.failResult<CronJob[]>(raw, '解析定时提醒失败');
    }
  }

  async createCronJob(label: string, schedule: string, prompt: string, oneshot: boolean): Promise<ApiResult<CronJob>> {
    const payload: CreateCronPayload = {
      label: label.trim(),
      schedule: schedule.trim(),
      prompt: prompt.trim(),
      oneshot: oneshot,
      agent: 'main',
      deliver: 'webchat'
    };
    const selectedModel: string = this.store.getSelectedModelId().trim();
    if (selectedModel.length > 0) {
      payload.model = selectedModel;
    }
    const selectedEffort: string = this.store.getSelectedEffort().trim();
    if (selectedEffort.length > 0) {
      payload.effort = selectedEffort;
    }
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/cron',
      http.RequestMethod.POST,
      JSON.stringify(payload)
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<CronJob>(raw, '创建定时提醒失败');
    }
    try {
      const json: CronJobsResponseJson = JSON.parse(raw.body) as CronJobsResponseJson;
      const job: CronJob = json.job !== undefined
        ? mapCronJson(json.job)
        : (json.id !== undefined ? mapCronJson(json as CronJobJson) : new CronJob());
      const res: ApiResult<CronJob> = new ApiResult<CronJob>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = job;
      return res;
    } catch (err) {
      return this.failResult<CronJob>(raw, '解析定时提醒响应失败');
    }
  }

  async toggleCronJob(jobId: string, enabled: boolean): Promise<ApiResult<CronJob>> {
    const payload: ToggleCronPayload = { enabled: enabled };
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/cron/' + encodeURIComponent(jobId),
      http.RequestMethod.PUT,
      JSON.stringify(payload)
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<CronJob>(raw, '更新定时提醒状态失败');
    }
    try {
      const json: CronJobsResponseJson = JSON.parse(raw.body) as CronJobsResponseJson;
      const job: CronJob = json.job !== undefined ? mapCronJson(json.job) : new CronJob();
      const res: ApiResult<CronJob> = new ApiResult<CronJob>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = job;
      return res;
    } catch (err) {
      return this.failResult<CronJob>(raw, '解析定时提醒响应失败');
    }
  }

  async deleteCronJob(jobId: string): Promise<ApiResult<boolean>> {
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/cron/' + encodeURIComponent(jobId),
      http.RequestMethod.DELETE,
      null
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<boolean>(raw, '删除定时提醒失败');
    }
    const res: ApiResult<boolean> = new ApiResult<boolean>();
    res.ok = true;
    res.statusCode = raw.statusCode;
    res.data = true;
    return res;
  }

  async runCronJobNow(jobId: string): Promise<ApiResult<boolean>> {
    const raw: RawHttpResult = await this.requestAuthenticated(
      '/api/cron/' + encodeURIComponent(jobId) + '/run',
      http.RequestMethod.POST,
      '{}'
    );
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<boolean>(raw, '立即触发定时提醒失败');
    }
    const res: ApiResult<boolean> = new ApiResult<boolean>();
    res.ok = true;
    res.statusCode = raw.statusCode;
    res.data = true;
    return res;
  }

  async uploadFile(filename: string, mimeType: string, data: ArrayBuffer): Promise<ApiResult<MediaAttachment>> {
    const safeMime: string = mimeType.length > 0 ? mimeType : 'application/octet-stream';
    const url: string = this.getBaseUrl() + '/api/uploads';
    const buildHeaders = (tok: string): Record<string, string> => {
      const h: Record<string, string> = this.buildAuthHeaders(safeMime, tok);
      if (filename.length > 0) {
        h['X-Filename'] = encodeURIComponent(filename);
      }
      return h;
    };
    let raw: RawHttpResult = new RawHttpResult();
    let refreshedOnce: boolean = false;
    for (let attempt: number = 0; attempt <= 5; attempt++) {
      const usedToken: string = this.store.getAccessToken();
      raw = await this.executeRaw(url, http.RequestMethod.POST, buildHeaders(usedToken), data, 60000);
      if (raw.statusCode === 401 && !refreshedOnce && this.store.getRefreshToken().length > 0) {
        refreshedOnce = true;
        const refreshed: boolean = await this.refreshTokenSingleFlight(usedToken);
        if (refreshed) {
          raw = await this.executeRaw(url, http.RequestMethod.POST, buildHeaders(''), data, 60000);
        }
      }
      if (raw.statusCode === 503 && attempt < 5) {
        const waitSec: number = raw.retryAfterSec > 0 ? raw.retryAfterSec : (attempt + 1);
        const waitMs: number = waitSec * 1000 > 8000 ? 8000 : waitSec * 1000;
        await delayMs(waitMs);
        continue;
      }
      break;
    }
    if (raw.statusCode < 200 || raw.statusCode >= 300) {
      return this.failResult<MediaAttachment>(raw, '上传文件失败');
    }
    try {
      const json: UploadResponseJson = JSON.parse(raw.body) as UploadResponseJson;
      const att: MediaAttachment = new MediaAttachment();
      att.url = strVal(json.url);
      att.mimeType = strVal(json.mimeType).length > 0 ? strVal(json.mimeType) : safeMime;
      att.size = numVal(json.size) > 0 ? numVal(json.size) : data.byteLength;
      att.filename = filename;
      att.kind = inferMediaKindFromMime(att.mimeType);
      const res: ApiResult<MediaAttachment> = new ApiResult<MediaAttachment>();
      res.ok = true;
      res.statusCode = raw.statusCode;
      res.data = att;
      return res;
    } catch (err) {
      return this.failResult<MediaAttachment>(raw, '解析上传响应失败');
    }
  }
}

let sharedApiSingleton: ClarvyApiClient | null = null;

export function getSharedApiClient(): ClarvyApiClient {
  if (sharedApiSingleton === null) {
    sharedApiSingleton = new ClarvyApiClient(getSharedStore());
  }
  return sharedApiSingleton;
}
