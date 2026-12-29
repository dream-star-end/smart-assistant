import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { asset } from '@kit.AssetStoreKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo } from '@kit.CoreFileKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import {
  AuthTokens,
  ChatMessage,
  DEFAULT_SERVER_URL,
  MediaAttachment,
  OptionGroup,
  OptionItem,
  PermissionRequestItem,
  SessionMeta,
  ToolItem,
  UserProfile
} from '../model/Models';

const DOMAIN: number = 0x0000;
const TAG: string = 'ClarvyStore';
const PREF_NAME: string = 'clarvy_store_v1';
const DEFAULT_BASE_URL: string = DEFAULT_SERVER_URL;

const KEY_BASE_URL: string = 'base_url';
const KEY_ACCESS_TOKEN: string = 'access_token';
const KEY_REFRESH_TOKEN: string = 'refresh_token';
const KEY_ACCESS_EXP: string = 'access_exp';
const KEY_REFRESH_EXP: string = 'refresh_exp';
const KEY_USER_JSON: string = 'user_profile_json';
const KEY_THEME_MODE: string = 'theme_mode';
const KEY_HAPTIC_ENABLED: string = 'haptic_enabled';
const KEY_MODEL_ID: string = 'selected_model_id';
const KEY_EFFORT: string = 'selected_effort';
const KEY_ACTIVE_SESSION: string = 'active_session_id';
const KEY_CACHED_SESSIONS: string = 'cached_sessions_json';
const KEY_CACHED_MSG_INDEX: string = 'cached_msg_index_json';
const PREFIX_CACHED_MSG: string = 'cached_msg_';
const KEY_PKCE_STATE: string = 'pending_pkce_state';
const KEY_PKCE_VERIFIER: string = 'pending_pkce_verifier';
const KEY_PKCE_ORIGIN: string = 'pending_pkce_origin';
const KEY_PKCE_CREATED_AT: string = 'pending_pkce_created_at';
const ASSET_ALIAS_PKCE_VERIFIER: string = 'clarvy_pkce_verifier_v1';
const PKCE_TTL_MS: number = 15 * 60 * 1000;
const MESSAGE_SAVE_DEBOUNCE_MS: number = 500;
const ASSET_ALIAS_ACCESS: string = 'clarvy_access_token_v1';
const ASSET_ALIAS_REFRESH: string = 'clarvy_refresh_token_v1';
const ASSET_MAX_SECRET_BYTES: number = 1024;

export class PendingPkceState {
  state: string = '';
  codeVerifier: string = '';
  origin: string = '';
  createdAt: number = 0;
}

function safeCacheFileId(sessionId: string): string {
  let out: string = '';
  let hash: number = 2166136261;
  for (let i: number = 0; i < sessionId.length; i++) {
    const c: number = sessionId.charCodeAt(i);
    hash = ((hash ^ c) * 16777619) >>> 0;
    const isSafe: boolean =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 45 ||
      c === 95;
    if (out.length < 64) {
      out += isSafe ? sessionId.charAt(i) : '_';
    }
  }
  if (out.length === 0) {
    return 's_' + hash.toString(16);
  }
  return out + '_' + hash.toString(16);
}

function stringToUtf8Bytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i: number = 0; i < input.length; i++) {
    let code: number = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xC0 | (code >> 6));
      bytes.push(0x80 | (code & 0x3F));
    } else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < input.length) {
      const next: number = input.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        const cp: number = ((code - 0xD800) << 10) + (next - 0xDC00) + 0x10000;
        bytes.push(0xF0 | (cp >> 18));
        bytes.push(0x80 | ((cp >> 12) & 0x3F));
        bytes.push(0x80 | ((cp >> 6) & 0x3F));
        bytes.push(0x80 | (cp & 0x3F));
        i += 1;
      } else {
        bytes.push(0xEF, 0xBF, 0xBD);
      }
    } else {
      bytes.push(0xE0 | (code >> 12));
      bytes.push(0x80 | ((code >> 6) & 0x3F));
      bytes.push(0x80 | (code & 0x3F));
    }
  }
  const out: Uint8Array = new Uint8Array(bytes.length);
  for (let i: number = 0; i < bytes.length; i++) {
    out[i] = bytes[i];
  }
  return out;
}

function utf8BytesToString(bytes: Uint8Array): string {
  const chars: string[] = [];
  let i: number = 0;
  while (i < bytes.length) {
    const b0: number = bytes[i];
    if (b0 < 0x80) {
      chars.push(String.fromCharCode(b0));
      i += 1;
    } else if ((b0 & 0xE0) === 0xC0 && i + 1 < bytes.length) {
      const b1: number = bytes[i + 1];
      const cp: number = ((b0 & 0x1F) << 6) | (b1 & 0x3F);
      chars.push(String.fromCharCode(cp));
      i += 2;
    } else if ((b0 & 0xF0) === 0xE0 && i + 2 < bytes.length) {
      const b1: number = bytes[i + 1];
      const b2: number = bytes[i + 2];
      const cp: number = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
      chars.push(String.fromCharCode(cp));
      i += 3;
    } else if ((b0 & 0xF8) === 0xF0 && i + 3 < bytes.length) {
      const b1: number = bytes[i + 1];
      const b2: number = bytes[i + 2];
      const b3: number = bytes[i + 3];
      const cp: number = ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F);
      const offset: number = cp - 0x10000;
      chars.push(String.fromCharCode(0xD800 + (offset >> 10)));
      chars.push(String.fromCharCode(0xDC00 + (offset & 0x3FF)));
      i += 4;
    } else {
      i += 1;
    }
  }
  return chars.join('');
}

interface UserProfileDto {
  id?: string;
  email?: string;
  role?: string;
  displayName?: string;
  avatarUrl?: string;
  credits?: string;
  walletCredits?: string;
  periodCredits?: string;
  emailVerified?: boolean;
  studioAvailable?: boolean;
}

interface SessionMetaDto {
  id?: string;
  agentId?: string;
  title?: string;
  modelId?: string;
  projectId?: string;
  runState?: string;
  lastOutcome?: string;
  lastErrorCode?: string;
  lastMessagePreview?: string;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  createdAt?: number;
  lastAt?: number;
  updatedAt?: number;
  messageCount?: number;
}

interface MediaDto {
  kind?: string;
  url?: string;
  mimeType?: string;
  filename?: string;
  size?: number;
}

interface ToolDto {
  blockId?: string;
  toolName?: string;
  summary?: string;
  inputPreview?: string;
  output?: string;
  preview?: string;
  isError?: boolean;
  running?: boolean;
  durationMs?: number;
}

interface OptionItemDto {
  label?: string;
  desc?: string;
}

interface OptionGroupDto {
  question?: string;
  multi?: boolean;
  options?: OptionItemDto[];
}

interface AnswerPairDto {
  key: string;
  value: string;
}

interface PermissionDto {
  requestId?: string;
  peerId?: string;
  toolName?: string;
  inputPreview?: string;
  computerReason?: string;
  expiresAt?: number;
  approvalInvalid?: boolean;
  behavior?: string;
  settledReason?: string;
  isAskUserQuestion?: boolean;
  settled?: boolean;
  serverSettled?: boolean;
  questions?: OptionGroupDto[];
  selectedAnswers?: AnswerPairDto[];
}

interface ChatMessageDto {
  id?: string;
  clientMessageId?: string;
  localKey?: string;
  role?: string;
  text?: string;
  thinkingText?: string;
  status?: string;
  errorCode?: string;
  errorTitle?: string;
  errorMessage?: string;
  nextSuggestion?: string;
  ts?: number;
  thinkingDurationMs?: number;
  thinkingExpanded?: boolean;
  streaming?: boolean;
  media?: MediaDto[];
  tools?: ToolDto[];
  optionGroups?: OptionGroupDto[];
  permission?: PermissionDto | null;
}

function normalizeUrl(raw: string): string {
  let trimmed: string = raw.trim();
  if (trimmed.length === 0) {
    return DEFAULT_BASE_URL;
  }
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    trimmed = 'https://' + trimmed;
  }
  while (trimmed.endsWith('/')) {
    trimmed = trimmed.substring(0, trimmed.length - 1);
  }
  return trimmed.length > 0 ? trimmed : DEFAULT_BASE_URL;
}

function userToDto(u: UserProfile): UserProfileDto {
  const dto: UserProfileDto = {
    id: u.id,
    email: u.email,
    role: u.role,
    displayName: u.displayName,
    avatarUrl: u.avatarUrl,
    credits: u.credits,
    walletCredits: u.walletCredits,
    periodCredits: u.periodCredits,
    emailVerified: u.emailVerified,
    studioAvailable: u.studioAvailable
  };
  return dto;
}

function dtoToUser(dto: UserProfileDto): UserProfile {
  const u: UserProfile = new UserProfile();
  u.id = dto.id !== undefined ? dto.id : '';
  u.email = dto.email !== undefined ? dto.email : '';
  u.role = dto.role !== undefined ? dto.role : '';
  u.displayName = dto.displayName !== undefined ? dto.displayName : '';
  u.avatarUrl = dto.avatarUrl !== undefined ? dto.avatarUrl : '';
  u.credits = dto.credits !== undefined ? dto.credits : '';
  u.walletCredits = dto.walletCredits !== undefined ? dto.walletCredits : '';
  u.periodCredits = dto.periodCredits !== undefined ? dto.periodCredits : '';
  u.emailVerified = dto.emailVerified === true;
  u.studioAvailable = dto.studioAvailable === true;
  return u;
}

function sessionToDto(s: SessionMeta): SessionMetaDto {
  const dto: SessionMetaDto = {
    id: s.id,
    agentId: s.agentId,
    title: s.title,
    modelId: s.modelId,
    projectId: s.projectId,
    runState: s.runState,
    lastOutcome: s.lastOutcome,
    lastErrorCode: s.lastErrorCode,
    lastMessagePreview: s.lastMessagePreview,
    pinned: s.pinned,
    archived: s.archived,
    unread: s.unread,
    createdAt: s.createdAt,
    lastAt: s.lastAt,
    updatedAt: s.updatedAt,
    messageCount: s.messageCount
  };
  return dto;
}

function dtoToSession(dto: SessionMetaDto): SessionMeta {
  const s: SessionMeta = new SessionMeta();
  s.id = dto.id !== undefined ? dto.id : '';
  s.agentId = dto.agentId !== undefined && dto.agentId.length > 0 ? dto.agentId : 'main';
  s.title = dto.title !== undefined ? dto.title : '';
  s.modelId = dto.modelId !== undefined ? dto.modelId : '';
  s.projectId = dto.projectId !== undefined ? dto.projectId : '';
  s.runState = dto.runState !== undefined && dto.runState.length > 0 ? dto.runState : 'idle';
  s.lastOutcome = dto.lastOutcome !== undefined ? dto.lastOutcome : '';
  s.lastErrorCode = dto.lastErrorCode !== undefined ? dto.lastErrorCode : '';
  s.lastMessagePreview = dto.lastMessagePreview !== undefined ? dto.lastMessagePreview : '';
  s.pinned = dto.pinned === true;
  s.archived = dto.archived === true;
  s.unread = dto.unread === true;
  s.createdAt = dto.createdAt !== undefined ? dto.createdAt : 0;
  s.lastAt = dto.lastAt !== undefined ? dto.lastAt : 0;
  s.updatedAt = dto.updatedAt !== undefined ? dto.updatedAt : 0;
  s.messageCount = dto.messageCount !== undefined ? dto.messageCount : 0;
  return s;
}

function optionGroupsToDto(groups: OptionGroup[]): OptionGroupDto[] {
  const out: OptionGroupDto[] = [];
  for (let i: number = 0; i < groups.length; i++) {
    const g: OptionGroup = groups[i];
    const items: OptionItemDto[] = [];
    for (let j: number = 0; j < g.options.length; j++) {
      const opt: OptionItem = g.options[j];
      const itemDto: OptionItemDto = { label: opt.label, desc: opt.desc };
      items.push(itemDto);
    }
    const gDto: OptionGroupDto = {
      question: g.question,
      multi: g.multi,
      options: items
    };
    out.push(gDto);
  }
  return out;
}

function dtoToOptionGroups(dtos: OptionGroupDto[] | undefined): OptionGroup[] {
  const out: OptionGroup[] = [];
  if (dtos === undefined || !Array.isArray(dtos)) {
    return out;
  }
  for (let i: number = 0; i < dtos.length; i++) {
    const gDto: OptionGroupDto = dtos[i];
    const g: OptionGroup = new OptionGroup();
    g.question = gDto.question !== undefined ? gDto.question : '';
    g.multi = gDto.multi === true;
    if (gDto.options !== undefined && Array.isArray(gDto.options)) {
      for (let j: number = 0; j < gDto.options.length; j++) {
        const oDto: OptionItemDto = gDto.options[j];
        const o: OptionItem = new OptionItem();
        o.label = oDto.label !== undefined ? oDto.label : '';
        o.desc = oDto.desc !== undefined ? oDto.desc : '';
        g.options.push(o);
      }
    }
    out.push(g);
  }
  return out;
}

function messageToDto(m: ChatMessage): ChatMessageDto {
  const mediaList: MediaDto[] = [];
  for (let i: number = 0; i < m.media.length; i++) {
    const med: MediaAttachment = m.media[i];
    const medDto: MediaDto = {
      kind: med.kind,
      url: med.url,
      mimeType: med.mimeType,
      filename: med.filename,
      size: med.size
    };
    mediaList.push(medDto);
  }
  const toolList: ToolDto[] = [];
  for (let i: number = 0; i < m.tools.length; i++) {
    const t: ToolItem = m.tools[i];
    const tDto: ToolDto = {
      blockId: t.blockId,
      toolName: t.toolName,
      summary: t.summary,
      inputPreview: t.inputPreview,
      output: t.output.length > 2000 ? t.output.substring(0, 2000) : t.output,
      preview: t.preview,
      isError: t.isError,
      running: false,
      durationMs: t.durationMs
    };
    toolList.push(tDto);
  }
  let permDto: PermissionDto | null = null;
  if (m.permission !== null) {
    const p: PermissionRequestItem = m.permission;
    const answers: AnswerPairDto[] = [];
    p.selectedAnswers.forEach((v: string, k: string) => {
      const pair: AnswerPairDto = { key: k, value: v };
      answers.push(pair);
    });
    permDto = {
      requestId: p.requestId,
      peerId: p.peerId,
      toolName: p.toolName,
      inputPreview: p.inputPreview,
      computerReason: p.computerReason,
      expiresAt: p.expiresAt,
      approvalInvalid: p.approvalInvalid,
      behavior: p.behavior,
      settledReason: p.settledReason,
      isAskUserQuestion: p.isAskUserQuestion,
      settled: p.settled,
      serverSettled: p.serverSettled,
      questions: optionGroupsToDto(p.questions),
      selectedAnswers: answers
    };
  }
  const dto: ChatMessageDto = {
    id: m.id,
    clientMessageId: m.clientMessageId,
    localKey: m.localKey,
    role: m.role,
    text: m.text,
    thinkingText: m.thinkingText,
    status: m.status,
    errorCode: m.errorCode,
    errorTitle: m.errorTitle,
    errorMessage: m.errorMessage,
    nextSuggestion: m.nextSuggestion,
    ts: m.ts,
    thinkingDurationMs: m.thinkingDurationMs,
    thinkingExpanded: m.thinkingExpanded,
    streaming: false,
    media: mediaList,
    tools: toolList,
    optionGroups: optionGroupsToDto(m.optionGroups),
    permission: permDto
  };
  return dto;
}

function dtoToMessage(dto: ChatMessageDto): ChatMessage {
  const m: ChatMessage = new ChatMessage();
  m.id = dto.id !== undefined ? dto.id : '';
  m.clientMessageId = dto.clientMessageId !== undefined ? dto.clientMessageId : '';
  m.localKey = dto.localKey !== undefined ? dto.localKey : '';
  m.role = dto.role !== undefined ? dto.role : '';
  m.text = dto.text !== undefined ? dto.text : '';
  m.thinkingText = dto.thinkingText !== undefined ? dto.thinkingText : '';
  m.status = dto.status !== undefined ? dto.status : '';
  m.errorCode = dto.errorCode !== undefined ? dto.errorCode : '';
  m.errorTitle = dto.errorTitle !== undefined ? dto.errorTitle : '';
  m.errorMessage = dto.errorMessage !== undefined ? dto.errorMessage : '';
  m.nextSuggestion = dto.nextSuggestion !== undefined ? dto.nextSuggestion : '';
  m.ts = dto.ts !== undefined ? dto.ts : 0;
  m.thinkingDurationMs = dto.thinkingDurationMs !== undefined ? dto.thinkingDurationMs : 0;
  m.thinkingExpanded = dto.thinkingExpanded === true;
  m.streaming = false;
  if (dto.media !== undefined && Array.isArray(dto.media)) {
    for (let i: number = 0; i < dto.media.length; i++) {
      const md: MediaDto = dto.media[i];
      const med: MediaAttachment = new MediaAttachment();
      med.kind = md.kind !== undefined ? md.kind : '';
      med.url = md.url !== undefined ? md.url : '';
      med.mimeType = md.mimeType !== undefined ? md.mimeType : '';
      med.filename = md.filename !== undefined ? md.filename : '';
      med.size = md.size !== undefined ? md.size : 0;
      m.media.push(med);
    }
  }
  if (dto.tools !== undefined && Array.isArray(dto.tools)) {
    for (let i: number = 0; i < dto.tools.length; i++) {
      const td: ToolDto = dto.tools[i];
      const t: ToolItem = new ToolItem();
      t.blockId = td.blockId !== undefined ? td.blockId : '';
      t.toolName = td.toolName !== undefined ? td.toolName : '';
      t.summary = td.summary !== undefined ? td.summary : '';
      t.inputPreview = td.inputPreview !== undefined ? td.inputPreview : '';
      t.output = td.output !== undefined ? td.output : '';
      t.preview = td.preview !== undefined ? td.preview : '';
      t.isError = td.isError === true;
      t.running = td.running === true;
      t.durationMs = td.durationMs !== undefined ? td.durationMs : 0;
      m.tools.push(t);
    }
  }
  m.optionGroups = dtoToOptionGroups(dto.optionGroups);
  if (dto.permission !== undefined && dto.permission !== null) {
    const pd: PermissionDto = dto.permission;
    const p: PermissionRequestItem = new PermissionRequestItem();
    p.requestId = pd.requestId !== undefined ? pd.requestId : '';
    p.peerId = pd.peerId !== undefined ? pd.peerId : '';
    p.toolName = pd.toolName !== undefined ? pd.toolName : '';
    p.inputPreview = pd.inputPreview !== undefined ? pd.inputPreview : '';
    p.computerReason = pd.computerReason !== undefined ? pd.computerReason : '';
    p.expiresAt = pd.expiresAt !== undefined ? pd.expiresAt : 0;
    p.approvalInvalid = pd.approvalInvalid === true;
    p.behavior = pd.behavior !== undefined ? pd.behavior : '';
    p.settledReason = pd.settledReason !== undefined ? pd.settledReason : '';
    p.isAskUserQuestion = pd.isAskUserQuestion === true;
    p.settled = pd.settled === true;
    p.serverSettled = pd.serverSettled !== undefined ? pd.serverSettled === true : p.settled;
    p.questions = dtoToOptionGroups(pd.questions);
    if (pd.selectedAnswers !== undefined && Array.isArray(pd.selectedAnswers)) {
      for (let i: number = 0; i < pd.selectedAnswers.length; i++) {
        const pair: AnswerPairDto = pd.selectedAnswers[i];
        p.selectedAnswers.set(pair.key, pair.value);
      }
    }
    m.permission = p;
  }
  return m;
}

function originCacheTag(baseUrl: string): string {
  const normalized: string = normalizeUrl(baseUrl).toLowerCase();
  let hash: number = 2166136261;
  for (let i: number = 0; i < normalized.length; i++) {
    hash = ((hash ^ normalized.charCodeAt(i)) * 16777619) >>> 0;
  }
  return hash.toString(16);
}

export class ClarvyStore {
  private prefs: preferences.Preferences | null = null;
  private filesDir: string = '';
  private msgCacheDirReady: boolean = false;
  private baseUrl: string = DEFAULT_BASE_URL;
  private accessToken: string = '';
  private refreshToken: string = '';
  private accessExp: number = 0;
  private refreshExp: number = 0;
  private user: UserProfile | null = null;
  private themeMode: string = 'system';
  private hapticEnabled: boolean = true;
  private selectedModelId: string = '';
  private selectedEffort: string = '';
  private activeSessionId: string = '';
  private cachedSessions: SessionMeta[] = [];
  private cachedMsgIndex: string[] = [];
  private cachedMessagesMap: Map<string, ChatMessage[]> = new Map<string, ChatMessage[]>();
  private pendingSavePayloads: Map<string, ChatMessage[]> = new Map<string, ChatMessage[]>();
  private pendingSaveTimerId: number = -1;

  private getMsgCacheDir(): string {
    return this.filesDir.length > 0 ? (this.filesDir + '/msg_cache') : '';
  }

  private getMsgCacheFilePath(sessionId: string): string {
    const dir: string = this.getMsgCacheDir();
    if (dir.length === 0 || sessionId.length === 0) {
      return '';
    }
    const originTag: string = originCacheTag(this.baseUrl);
    return dir + '/msg_' + originTag + '_' + safeCacheFileId(sessionId) + '.json';
  }

  private async ensureMsgCacheDir(): Promise<boolean> {
    const dir: string = this.getMsgCacheDir();
    if (dir.length === 0) {
      return false;
    }
    if (this.msgCacheDirReady) {
      return true;
    }
    try {
      await fileIo.mkdir(dir);
      this.msgCacheDirReady = true;
      return true;
    } catch (_err) {
      try {
        if (fileIo.accessSync(dir)) {
          this.msgCacheDirReady = true;
          return true;
        }
      } catch (_accessErr) {
        // Ignore access error
      }
      return false;
    }
  }

  private async writeJsonFileAsync(filePath: string, content: string): Promise<boolean> {
    if (filePath.length === 0) {
      return false;
    }
    let f: fileIo.File | null = null;
    try {
      const mode: number = fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC | fileIo.OpenMode.WRITE_ONLY;
      f = await fileIo.open(filePath, mode);
      await fileIo.write(f.fd, content);
      return true;
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'writeJsonFileAsync failed: %{public}s', e.message);
      return false;
    } finally {
      if (f !== null) {
        try {
          await fileIo.close(f);
        } catch (_closeErr) {
          // Ignore close errors
        }
      }
    }
  }

  private async unlinkFileQuietly(filePath: string): Promise<void> {
    if (filePath.length === 0) {
      return;
    }
    try {
      await fileIo.unlink(filePath);
    } catch (_err) {
      // Ignore missing file
    }
  }

  private async clearDirFilesQuietly(dirPath: string): Promise<void> {
    if (dirPath.length === 0) {
      return;
    }
    try {
      const entries: string[] = await fileIo.listFile(dirPath);
      for (let i: number = 0; i < entries.length; i++) {
        await this.unlinkFileQuietly(dirPath + '/' + entries[i]);
      }
    } catch (_err) {
      // Ignore missing directory
    }
  }

  async init(context: common.UIAbilityContext): Promise<void> {
    try {
      this.filesDir = context.filesDir !== undefined ? context.filesDir : '';
      const opts: preferences.Options = { name: PREF_NAME };
      this.prefs = await preferences.getPreferences(context, opts);
      this.baseUrl = normalizeUrl(this.readString(KEY_BASE_URL, DEFAULT_BASE_URL));

      const prefAccess: string = this.readString(KEY_ACCESS_TOKEN, '');
      const prefRefresh: string = this.readString(KEY_REFRESH_TOKEN, '');
      const assetSecrets: string[] = await Promise.all<string>([
        this.readAssetSecret(ASSET_ALIAS_ACCESS),
        this.readAssetSecret(ASSET_ALIAS_REFRESH)
      ]);
      const assetAccess: string = assetSecrets[0];
      const assetRefresh: string = assetSecrets[1];

      let prefsDirty: boolean = false;
      if (assetAccess.length > 0) {
        this.accessToken = assetAccess;
      } else {
        this.accessToken = prefAccess;
        if (prefAccess.length > 0) {
          const migrated: boolean = await this.writeAssetSecret(ASSET_ALIAS_ACCESS, prefAccess);
          if (migrated && this.prefs !== null) {
            try {
              await this.prefs.delete(KEY_ACCESS_TOKEN);
              prefsDirty = true;
            } catch (_migErr) {
              // Ignore cleanup error
            }
          }
        }
      }

      if (assetRefresh.length > 0) {
        this.refreshToken = assetRefresh;
      } else {
        this.refreshToken = prefRefresh;
        if (prefRefresh.length > 0) {
          const migrated: boolean = await this.writeAssetSecret(ASSET_ALIAS_REFRESH, prefRefresh);
          if (migrated && this.prefs !== null) {
            try {
              await this.prefs.delete(KEY_REFRESH_TOKEN);
              prefsDirty = true;
            } catch (_migErr) {
              // Ignore cleanup error
            }
          }
        }
      }

      this.accessExp = this.readNumber(KEY_ACCESS_EXP, 0);
      this.refreshExp = this.readNumber(KEY_REFRESH_EXP, 0);
      this.themeMode = this.readString(KEY_THEME_MODE, 'system');
      this.hapticEnabled = this.readBoolean(KEY_HAPTIC_ENABLED, true);
      this.selectedModelId = this.readString(KEY_MODEL_ID, '');
      this.selectedEffort = this.readString(KEY_EFFORT, '');
      this.activeSessionId = this.readString(KEY_ACTIVE_SESSION, '');

      const userJson: string = this.readString(KEY_USER_JSON, '');
      if (userJson.length > 0) {
        try {
          const parsedUser: UserProfileDto = JSON.parse(userJson) as UserProfileDto;
          this.user = dtoToUser(parsedUser);
        } catch (err) {
          this.user = null;
        }
      }

      const sessionsJson: string = this.readString(KEY_CACHED_SESSIONS, '');
      if (sessionsJson.length > 0) {
        try {
          const arr: SessionMetaDto[] = JSON.parse(sessionsJson) as SessionMetaDto[];
          if (Array.isArray(arr)) {
            const list: SessionMeta[] = [];
            for (let i: number = 0; i < arr.length; i++) {
              list.push(dtoToSession(arr[i]));
            }
            this.cachedSessions = list;
          }
        } catch (err) {
          this.cachedSessions = [];
        }
      }

      const idxJson: string = this.readString(KEY_CACHED_MSG_INDEX, '');
      if (idxJson.length > 0) {
        try {
          const idxArr: string[] = JSON.parse(idxJson) as string[];
          if (Array.isArray(idxArr)) {
            this.cachedMsgIndex = idxArr;
          }
        } catch (err) {
          this.cachedMsgIndex = [];
        }
      }

      // One-time silent migration of legacy inline Preferences message payloads into filesDir/msg_cache/
      if (this.prefs !== null && this.cachedMsgIndex.length > 0 && this.filesDir.length > 0) {
        let migratedAny: boolean = false;
        const dirOk: boolean = await this.ensureMsgCacheDir();
        if (dirOk) {
          for (let i: number = 0; i < this.cachedMsgIndex.length; i++) {
            const sid: string = this.cachedMsgIndex[i];
            const legacyKey: string = PREFIX_CACHED_MSG + sid;
            const legacyJson: string = this.readString(legacyKey, '');
            if (legacyJson.length > 0) {
              const targetPath: string = this.getMsgCacheFilePath(sid);
              const wrote: boolean = await this.writeJsonFileAsync(targetPath, legacyJson);
              if (wrote) {
                try {
                  await this.prefs.delete(legacyKey);
                  migratedAny = true;
                } catch (_delErr) {
                  // Ignore delete error
                }
              }
            }
          }
        }
        if (migratedAny) {
          prefsDirty = true;
        }
      }

      if (prefsDirty && this.prefs !== null) {
        try {
          await this.prefs.flush();
        } catch (_flushErr) {
          // Ignore flush error
        }
      }

      // Warm active session messages asynchronously so first paint avoids sync disk read
      const warmSid: string = this.activeSessionId.length > 0
        ? this.activeSessionId
        : (this.cachedSessions.length > 0 ? this.cachedSessions[0].id : '');
      if (warmSid.length > 0) {
        await this.preloadCachedMessagesAsync(warmSid);
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.error(DOMAIN, TAG, 'init preferences failed: %{public}s', e.message);
    }
  }

  private parseCachedMessagesJson(raw: string): ChatMessage[] {
    if (raw.length === 0) {
      return [];
    }
    try {
      const dtos: ChatMessageDto[] = JSON.parse(raw) as ChatMessageDto[];
      if (Array.isArray(dtos)) {
        const list: ChatMessage[] = [];
        for (let i: number = 0; i < dtos.length; i++) {
          list.push(dtoToMessage(dtos[i]));
        }
        return list;
      }
    } catch (_err) {
      return [];
    }
    return [];
  }

  async preloadCachedMessagesAsync(sessionId: string): Promise<void> {
    if (sessionId.length === 0 || this.cachedMessagesMap.has(sessionId)) {
      return;
    }
    const filePath: string = this.getMsgCacheFilePath(sessionId);
    if (filePath.length > 0) {
      try {
        const raw: string = await fileIo.readText(filePath);
        if (raw.length > 0) {
          const parsed: ChatMessage[] = this.parseCachedMessagesJson(raw);
          this.cachedMessagesMap.set(sessionId, parsed);
          return;
        }
      } catch (_err) {
        // File may not exist yet; fall through
      }
    }
  }

  private readString(key: string, defVal: string): string {
    if (this.prefs === null) {
      return defVal;
    }
    try {
      const val: preferences.ValueType = this.prefs.getSync(key, defVal);
      return typeof val === 'string' ? val : defVal;
    } catch (err) {
      return defVal;
    }
  }

  private readNumber(key: string, defVal: number): number {
    if (this.prefs === null) {
      return defVal;
    }
    try {
      const val: preferences.ValueType = this.prefs.getSync(key, defVal);
      return typeof val === 'number' ? val : defVal;
    } catch (err) {
      return defVal;
    }
  }

  private readBoolean(key: string, defVal: boolean): boolean {
    if (this.prefs === null) {
      return defVal;
    }
    try {
      const val: preferences.ValueType = this.prefs.getSync(key, defVal);
      return typeof val === 'boolean' ? val : defVal;
    } catch (err) {
      return defVal;
    }
  }

  private async putAndFlushBoolean(key: string, val: boolean): Promise<void> {
    if (this.prefs === null) {
      return;
    }
    try {
      await this.prefs.put(key, val);
      await this.prefs.flush();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'put boolean %{public}s failed: %{public}s', key, e.message);
    }
  }

  private async putAndFlushString(key: string, val: string): Promise<void> {
    if (this.prefs === null) {
      return;
    }
    try {
      await this.prefs.put(key, val);
      await this.prefs.flush();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'put string %{public}s failed: %{public}s', key, e.message);
    }
  }

  private async putAndFlushNumber(key: string, val: number): Promise<void> {
    if (this.prefs === null) {
      return;
    }
    try {
      await this.prefs.put(key, val);
      await this.prefs.flush();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'put number %{public}s failed: %{public}s', key, e.message);
    }
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async setBaseUrl(url: string): Promise<void> {
    const nextUrl: string = normalizeUrl(url);
    if (nextUrl !== this.baseUrl) {
      if (this.pendingSaveTimerId !== -1) {
        clearTimeout(this.pendingSaveTimerId);
        this.pendingSaveTimerId = -1;
      }
      this.pendingSavePayloads.clear();
      this.cachedMessagesMap.clear();
      this.cachedSessions = [];
    }
    this.baseUrl = nextUrl;
    await this.putAndFlushString(KEY_BASE_URL, this.baseUrl);
  }

  getAccessToken(): string {
    return this.accessToken;
  }

  getRefreshToken(): string {
    return this.refreshToken;
  }

  getAccessExp(): number {
    return this.accessExp;
  }

  getRefreshExp(): number {
    return this.refreshExp;
  }

  hasSession(): boolean {
    return this.accessToken.length > 0 || this.refreshToken.length > 0;
  }

  private async writeAssetSecret(alias: string, secret: string): Promise<boolean> {
    if (secret.length === 0) {
      await this.removeAssetSecret(alias);
      return true;
    }
    const secretBytes: Uint8Array = stringToUtf8Bytes(secret);
    if (secretBytes.length === 0 || secretBytes.length > ASSET_MAX_SECRET_BYTES) {
      return false;
    }
    try {
      const attr: asset.AssetMap = new Map();
      attr.set(asset.Tag.ALIAS, stringToUtf8Bytes(alias));
      attr.set(asset.Tag.SECRET, secretBytes);
      attr.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
      attr.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
      await asset.add(attr);
      return true;
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'AssetStore write fallback for %{public}s: %{public}s', alias, e.message);
      return false;
    }
  }

  private async readAssetSecret(alias: string): Promise<string> {
    try {
      const query: asset.AssetMap = new Map();
      query.set(asset.Tag.ALIAS, stringToUtf8Bytes(alias));
      query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
      const list: Array<asset.AssetMap> = await asset.query(query);
      if (list !== undefined && list.length > 0) {
        const val: asset.Value | undefined = list[0].get(asset.Tag.SECRET);
        if (val !== undefined && val instanceof Uint8Array) {
          return utf8BytesToString(val);
        }
      }
      return '';
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        // Silent fallback when asset does not exist or emulator lacks TEE
      }
      return '';
    }
  }

  private async removeAssetSecret(alias: string): Promise<void> {
    try {
      const query: asset.AssetMap = new Map();
      query.set(asset.Tag.ALIAS, stringToUtf8Bytes(alias));
      await asset.remove(query);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        // Ignore missing alias or unsupported environment
      }
    }
  }

  async saveTokens(tokens: AuthTokens): Promise<void> {
    this.accessToken = tokens.accessToken;
    this.refreshToken = tokens.refreshToken;
    this.accessExp = tokens.accessExp;
    this.refreshExp = tokens.refreshExp;

    const accessInAsset: boolean = await this.writeAssetSecret(ASSET_ALIAS_ACCESS, this.accessToken);
    const refreshInAsset: boolean = await this.writeAssetSecret(ASSET_ALIAS_REFRESH, this.refreshToken);

    if (this.prefs === null) {
      return;
    }
    try {
      if (accessInAsset) {
        await this.prefs.delete(KEY_ACCESS_TOKEN);
      } else {
        await this.prefs.put(KEY_ACCESS_TOKEN, this.accessToken);
      }
      if (refreshInAsset) {
        await this.prefs.delete(KEY_REFRESH_TOKEN);
      } else {
        await this.prefs.put(KEY_REFRESH_TOKEN, this.refreshToken);
      }
      await this.prefs.put(KEY_ACCESS_EXP, this.accessExp);
      await this.prefs.put(KEY_REFRESH_EXP, this.refreshExp);
      await this.prefs.flush();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'saveTokens failed: %{public}s', e.message);
    }
  }

  async saveManualToken(token: string): Promise<void> {
    this.accessToken = token.trim();
    this.refreshToken = '';
    this.accessExp = 0;
    this.refreshExp = 0;

    const accessInAsset: boolean = await this.writeAssetSecret(ASSET_ALIAS_ACCESS, this.accessToken);
    await this.removeAssetSecret(ASSET_ALIAS_REFRESH);

    if (this.prefs === null) {
      return;
    }
    try {
      if (accessInAsset) {
        await this.prefs.delete(KEY_ACCESS_TOKEN);
      } else {
        await this.prefs.put(KEY_ACCESS_TOKEN, this.accessToken);
      }
      await this.prefs.delete(KEY_REFRESH_TOKEN);
      await this.prefs.put(KEY_ACCESS_EXP, 0);
      await this.prefs.put(KEY_REFRESH_EXP, 0);
      await this.prefs.flush();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'saveManualToken failed: %{public}s', e.message);
    }
  }

  async clearAuth(): Promise<void> {
    this.accessToken = '';
    this.refreshToken = '';
    this.accessExp = 0;
    this.refreshExp = 0;
    this.user = null;

    await this.removeAssetSecret(ASSET_ALIAS_ACCESS);
    await this.removeAssetSecret(ASSET_ALIAS_REFRESH);

    if (this.prefs === null) {
      return;
    }
    try {
      await this.prefs.delete(KEY_ACCESS_TOKEN);
      await this.prefs.delete(KEY_REFRESH_TOKEN);
      await this.prefs.delete(KEY_ACCESS_EXP);
      await this.prefs.delete(KEY_REFRESH_EXP);
      await this.prefs.delete(KEY_USER_JSON);
      await this.prefs.flush();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'clearAuth failed: %{public}s', e.message);
    }
  }

  getUser(): UserProfile | null {
    return this.user;
  }

  async saveUser(user: UserProfile): Promise<void> {
    this.user = user;
    const json: string = JSON.stringify(userToDto(user));
    await this.putAndFlushString(KEY_USER_JSON, json);
  }

  getThemeMode(): string {
    return this.themeMode;
  }

  async setThemeMode(mode: string): Promise<void> {
    if (mode === 'light' || mode === 'dark' || mode === 'system') {
      this.themeMode = mode;
    } else {
      this.themeMode = 'system';
    }
    await this.putAndFlushString(KEY_THEME_MODE, this.themeMode);
  }

  isHapticEnabled(): boolean {
    return this.hapticEnabled;
  }

  async setHapticEnabled(enabled: boolean): Promise<void> {
    this.hapticEnabled = enabled;
    await this.putAndFlushBoolean(KEY_HAPTIC_ENABLED, enabled);
  }

  getSelectedModelId(): string {
    return this.selectedModelId;
  }

  async setSelectedModelId(id: string): Promise<void> {
    this.selectedModelId = id;
    await this.putAndFlushString(KEY_MODEL_ID, id);
  }

  getSelectedEffort(): string {
    return this.selectedEffort;
  }

  async setSelectedEffort(effort: string): Promise<void> {
    this.selectedEffort = effort;
    await this.putAndFlushString(KEY_EFFORT, effort);
  }

  getActiveSessionId(): string {
    return this.activeSessionId;
  }

  async setActiveSessionId(id: string): Promise<void> {
    this.activeSessionId = id;
    await this.putAndFlushString(KEY_ACTIVE_SESSION, id);
  }

  getCachedSessions(): SessionMeta[] {
    return this.cachedSessions.slice();
  }

  async saveCachedSessions(sessions: SessionMeta[]): Promise<void> {
    const cappedCount: number = sessions.length > 80 ? 80 : sessions.length;
    const copyList: SessionMeta[] = [];
    const dtoList: SessionMetaDto[] = [];
    for (let i: number = 0; i < cappedCount; i++) {
      copyList.push(sessions[i]);
      dtoList.push(sessionToDto(sessions[i]));
    }
    this.cachedSessions = copyList;
    const json: string = JSON.stringify(dtoList);
    await this.putAndFlushString(KEY_CACHED_SESSIONS, json);
  }

  async savePendingPkce(state: string, codeVerifier: string, origin: string): Promise<void> {
    const now: number = Date.now();
    const verifierInAsset: boolean = await this.writeAssetSecret(ASSET_ALIAS_PKCE_VERIFIER, codeVerifier);
    if (this.prefs === null) {
      return;
    }
    try {
      await this.prefs.put(KEY_PKCE_STATE, state);
      await this.prefs.put(KEY_PKCE_ORIGIN, origin);
      await this.prefs.put(KEY_PKCE_CREATED_AT, now);
      if (verifierInAsset) {
        await this.prefs.delete(KEY_PKCE_VERIFIER);
      } else {
        await this.prefs.put(KEY_PKCE_VERIFIER, codeVerifier);
      }
      await this.prefs.flush();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'savePendingPkce failed: %{public}s', e.message);
    }
  }

  async consumePendingPkce(): Promise<PendingPkceState | null> {
    const state: string = this.readString(KEY_PKCE_STATE, '');
    const origin: string = this.readString(KEY_PKCE_ORIGIN, '');
    const createdAt: number = this.readNumber(KEY_PKCE_CREATED_AT, 0);
    const prefVerifier: string = this.readString(KEY_PKCE_VERIFIER, '');
    const assetVerifier: string = await this.readAssetSecret(ASSET_ALIAS_PKCE_VERIFIER);
    const verifier: string = assetVerifier.length > 0 ? assetVerifier : prefVerifier;

    await this.clearPendingPkce();

    if (state.length === 0 || verifier.length === 0) {
      return null;
    }
    if (createdAt > 0 && (Date.now() - createdAt) > PKCE_TTL_MS) {
      return null;
    }
    const out: PendingPkceState = new PendingPkceState();
    out.state = state;
    out.codeVerifier = verifier;
    out.origin = origin;
    out.createdAt = createdAt;
    return out;
  }

  async clearPendingPkce(): Promise<void> {
    await this.removeAssetSecret(ASSET_ALIAS_PKCE_VERIFIER);
    if (this.prefs === null) {
      return;
    }
    try {
      await this.prefs.delete(KEY_PKCE_STATE);
      await this.prefs.delete(KEY_PKCE_VERIFIER);
      await this.prefs.delete(KEY_PKCE_ORIGIN);
      await this.prefs.delete(KEY_PKCE_CREATED_AT);
      await this.prefs.flush();
    } catch (_err) {
      // Ignore cleanup errors
    }
  }

  getCachedMessages(sessionId: string): ChatMessage[] {
    if (sessionId.length === 0) {
      return [];
    }
    const mem: ChatMessage[] | undefined = this.cachedMessagesMap.get(sessionId);
    if (mem !== undefined) {
      const cloned: ChatMessage[] = [];
      for (let i: number = 0; i < mem.length; i++) {
        cloned.push(mem[i].clone());
      }
      return cloned;
    }
    const filePath: string = this.getMsgCacheFilePath(sessionId);
    if (filePath.length > 0) {
      try {
        if (fileIo.accessSync(filePath)) {
          const fileRaw: string = fileIo.readTextSync(filePath);
          if (fileRaw.length > 0) {
            const list: ChatMessage[] = this.parseCachedMessagesJson(fileRaw);
            this.cachedMessagesMap.set(sessionId, list);
            const cloned: ChatMessage[] = [];
            for (let i: number = 0; i < list.length; i++) {
              cloned.push(list[i].clone());
            }
            return cloned;
          }
        }
      } catch (_fileErr) {
        // Fallback to legacy preferences key if file read fails
      }
    }
    const raw: string = this.readString(PREFIX_CACHED_MSG + sessionId, '');
    if (raw.length === 0) {
      return [];
    }
    const list: ChatMessage[] = this.parseCachedMessagesJson(raw);
    if (list.length > 0) {
      this.cachedMessagesMap.set(sessionId, list);
      const cloned: ChatMessage[] = [];
      for (let i: number = 0; i < list.length; i++) {
        cloned.push(list[i].clone());
      }
      return cloned;
    }
    return [];
  }

  scheduleSaveMessages(sessionId: string, messages: ChatMessage[]): void {
    if (sessionId.length === 0) {
      return;
    }
    const startIdx: number = messages.length > 60 ? messages.length - 60 : 0;
    const trimmed: ChatMessage[] = messages.slice(startIdx);
    this.cachedMessagesMap.set(sessionId, trimmed);
    this.pendingSavePayloads.set(sessionId, trimmed);
    if (this.pendingSaveTimerId !== -1) {
      clearTimeout(this.pendingSaveTimerId);
      this.pendingSaveTimerId = -1;
    }
    this.pendingSaveTimerId = setTimeout((): void => {
      this.pendingSaveTimerId = -1;
      this.flushScheduledMessages();
    }, MESSAGE_SAVE_DEBOUNCE_MS);
  }

  flushScheduledMessages(): void {
    if (this.pendingSaveTimerId !== -1) {
      clearTimeout(this.pendingSaveTimerId);
      this.pendingSaveTimerId = -1;
    }
    if (this.pendingSavePayloads.size === 0) {
      return;
    }
    const sessionIds: string[] = [];
    const lists: ChatMessage[][] = [];
    this.pendingSavePayloads.forEach((msgs: ChatMessage[], sid: string) => {
      sessionIds.push(sid);
      lists.push(msgs);
    });
    this.pendingSavePayloads.clear();
    for (let i: number = 0; i < sessionIds.length; i++) {
      this.saveCachedMessages(sessionIds[i], lists[i]).catch((_err: BusinessError): void => {
        // Logged inside saveCachedMessages
      });
    }
  }

  async deleteCachedMessages(sessionId: string): Promise<void> {
    if (sessionId.length === 0) {
      return;
    }
    this.pendingSavePayloads.delete(sessionId);
    this.cachedMessagesMap.delete(sessionId);
    let idxChanged: boolean = false;
    for (let i: number = this.cachedMsgIndex.length - 1; i >= 0; i--) {
      if (this.cachedMsgIndex[i] === sessionId) {
        this.cachedMsgIndex.splice(i, 1);
        idxChanged = true;
      }
    }
    await this.unlinkFileQuietly(this.getMsgCacheFilePath(sessionId));
    if (this.prefs !== null) {
      try {
        await this.prefs.delete(PREFIX_CACHED_MSG + sessionId);
        if (idxChanged) {
          await this.prefs.put(KEY_CACHED_MSG_INDEX, JSON.stringify(this.cachedMsgIndex));
        }
        await this.prefs.flush();
      } catch (_err) {
        // Ignore cleanup error
      }
    }
  }

  async saveCachedMessages(sessionId: string, messages: ChatMessage[]): Promise<void> {
    if (sessionId.length === 0) {
      return;
    }
    this.pendingSavePayloads.delete(sessionId);
    const startIdx: number = messages.length > 60 ? messages.length - 60 : 0;
    const copyList: ChatMessage[] = [];
    const dtoList: ChatMessageDto[] = [];
    for (let i: number = startIdx; i < messages.length; i++) {
      const msg: ChatMessage = messages[i];
      copyList.push(msg);
      dtoList.push(messageToDto(msg));
    }
    this.cachedMessagesMap.set(sessionId, copyList);

    // True LRU: move existing sessionId to tail
    let existingIdx: number = -1;
    for (let i: number = 0; i < this.cachedMsgIndex.length; i++) {
      if (this.cachedMsgIndex[i] === sessionId) {
        existingIdx = i;
        break;
      }
    }
    let indexChanged: boolean = false;
    if (existingIdx >= 0) {
      if (existingIdx !== this.cachedMsgIndex.length - 1) {
        this.cachedMsgIndex.splice(existingIdx, 1);
        this.cachedMsgIndex.push(sessionId);
        indexChanged = true;
      }
    } else {
      this.cachedMsgIndex.push(sessionId);
      indexChanged = true;
      while (this.cachedMsgIndex.length > 30) {
        const evicted: string | undefined = this.cachedMsgIndex.shift();
        if (evicted !== undefined) {
          this.cachedMessagesMap.delete(evicted);
          await this.unlinkFileQuietly(this.getMsgCacheFilePath(evicted));
          if (this.prefs !== null) {
            try {
              await this.prefs.delete(PREFIX_CACHED_MSG + evicted);
            } catch (_err) {
              // Ignore eviction error
            }
          }
        }
      }
    }

    const payloadJson: string = JSON.stringify(dtoList);
    let wroteToFile: boolean = false;
    if (await this.ensureMsgCacheDir()) {
      wroteToFile = await this.writeJsonFileAsync(this.getMsgCacheFilePath(sessionId), payloadJson);
    }

    if (this.prefs === null) {
      return;
    }
    try {
      if (!wroteToFile) {
        await this.prefs.put(PREFIX_CACHED_MSG + sessionId, payloadJson);
        indexChanged = true;
      }
      if (indexChanged) {
        await this.prefs.put(KEY_CACHED_MSG_INDEX, JSON.stringify(this.cachedMsgIndex));
        await this.prefs.flush();
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'saveCachedMessages failed: %{public}s', e.message);
    }
  }

  getCachedSessionCount(): number {
    if (this.cachedSessions.length > 0) {
      return this.cachedSessions.length;
    }
    return this.cachedMsgIndex.length;
  }

  formatCacheSize(): string {
    const count: number = this.cachedMsgIndex.length > 0
      ? this.cachedMsgIndex.length
      : this.cachedSessions.length;
    if (count <= 0) {
      return '暂无本地缓存';
    }
    return '已缓存 ' + count.toString() + ' 段对话';
  }

  async clearCaches(): Promise<void> {
    if (this.pendingSaveTimerId !== -1) {
      clearTimeout(this.pendingSaveTimerId);
      this.pendingSaveTimerId = -1;
    }
    this.pendingSavePayloads.clear();
    this.cachedSessions = [];
    this.cachedMessagesMap.clear();
    const oldKeys: string[] = this.cachedMsgIndex.slice();
    this.cachedMsgIndex = [];

    await this.clearDirFilesQuietly(this.getMsgCacheDir());
    if (this.filesDir.length > 0) {
      await this.clearDirFilesQuietly(this.filesDir + '/downloads');
    }

    if (this.prefs === null) {
      return;
    }
    try {
      await this.prefs.delete(KEY_CACHED_SESSIONS);
      await this.prefs.delete(KEY_CACHED_MSG_INDEX);
      for (let i: number = 0; i < oldKeys.length; i++) {
        await this.prefs.delete(PREFIX_CACHED_MSG + oldKeys[i]);
      }
      await this.prefs.flush();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'clearCaches failed: %{public}s', e.message);
    }
  }
}

let sharedStoreSingleton: ClarvyStore | null = null;

export function getSharedStore(): ClarvyStore {
  if (sharedStoreSingleton === null) {
    sharedStoreSingleton = new ClarvyStore();
  }
  return sharedStoreSingleton;
}
